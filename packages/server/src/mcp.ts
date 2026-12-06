/**
 * MCP inbound: an agent answers MCP clients at `POST /v1/agents/:id/mcp` (decisions 20.1–20.4,
 * `docs/28-SPEC-MCP-INBOUND.md`).
 *
 * **An encoding of `/v1`, not a new authority.** Every tool that has an HTTP route reaches it through
 * `call`, which runs the route's own handler as the same principal. So scopes, capabilities and
 * 404-not-403 hold exactly as they do over HTTP, and a fix to a route is a fix here. Only the owner
 * tools go to the hub directly, because no route exists for them; they require `chat`, the
 * capability `POST /messages` needs to `deliver` anywhere.
 *
 * **Two protocol shapes.** 2026-07-28 is stateless: no handshake, the version in `_meta` and the
 * `MCP-Protocol-Version` header on every request. Clients still on 2025-11-25 open with
 * `initialize`. Both are answered; no session id is minted, because the state that matters (turns,
 * questions) is already keyed.
 *
 * Hand-written for decision 14.22's reason: a few methods over one POST, against an SDK whose server
 * had cross-client leak advisories in 2026.
 */

import type { ErrorDetail, OwnerTarget, Reply } from "@dispach/core"
import { formatSessionKey, isHarnessError } from "@dispach/core"
import { can, type Principal, reachesSession } from "./principal.ts"

/** Newest first. The first is the stateless revision; the rest open with `initialize`. */
export const MCP_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"] as const
const LEGACY_DEFAULT = "2025-11-25"

/** Under Claude's 240 s tool limit, so a long wait returns a handle rather than a client timeout. */
const MAX_WAIT_SECONDS = 230
const DEFAULT_WAIT_SECONDS = 45
/** ponytail: polls the turn row. A bus subscription would wake sooner; 250 ms is below what a model notices. */
const POLL_MS = 250

export interface McpOwnerHub {
    ownerTarget(agentId: string): OwnerTarget | undefined
    ask(agentId: string, input: { text: string; askedBy: string }): Promise<{ questionId: string }>
    reply(agentId: string, questionId: string, askedBy: string, waitMs: number): Promise<Reply>
    notify(agentId: string, text: string): Promise<void>
}

export interface McpContext {
    readonly agentId: string
    readonly principal: Principal
    /** A `/v1` request as this principal, through the route table. */
    readonly call: (method: "GET" | "POST", path: string, body?: unknown) => Promise<Response>
    readonly hub: McpOwnerHub
    readonly serverInfo: { readonly name: string; readonly version: string }
}

type Json = Record<string, unknown>
type Outcome =
    | { readonly ok: true; readonly value: Json }
    | { readonly ok: false; readonly error: ErrorDetail }

interface ToolDef {
    readonly name: string
    readonly title: string
    readonly description: string
    readonly capability: "read" | "chat"
    readonly owner?: true
    readonly inputSchema: Json
    readonly annotations: Json
    readonly run: (args: Json, context: McpContext) => Promise<Outcome>
}

const waitSchema = {
    type: "integer",
    minimum: 0,
    maximum: MAX_WAIT_SECONDS,
    description: `Seconds to wait for the result before returning a handle. Default ${DEFAULT_WAIT_SECONDS}.`,
}

const TOOLS: readonly ToolDef[] = [
    {
        name: "ask",
        title: "Ask this agent",
        description:
            "Send this agent a message and start a turn. Returns the reply if the turn finishes within waitSeconds, otherwise a turnId to pass to get_turn.",
        capability: "chat",
        inputSchema: {
            type: "object",
            properties: {
                text: { type: "string", description: "The message." },
                session: {
                    type: "string",
                    description:
                        "A session key to continue a conversation. Defaults to this caller's own.",
                },
                waitSeconds: waitSchema,
            },
            required: ["text"],
        },
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
        },
        run: async (args, context) => {
            const text = stringArg(args, "text")
            if (!text.ok) return text
            const session = optionalString(args, "session")
            if (!session.ok) return session
            const response = await context.call("POST", agentPath(context, "/messages"), {
                text: text.value,
                sessionKey: session.value ?? defaultSession(context.principal),
            })
            if (response.status !== 202) return errorOf(response)
            const accepted = (await response.json()) as { turnId: string }
            return waitTurn(context, accepted.turnId, waitArg(args), true)
        },
    },
    {
        name: "get_turn",
        title: "Get a turn",
        description:
            "The status and reply of a turn started with ask, and any approvals it is waiting on. Waits up to waitSeconds for it to finish.",
        capability: "read",
        inputSchema: {
            type: "object",
            properties: { turnId: { type: "string" }, waitSeconds: waitSchema },
            required: ["turnId"],
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        run: async (args, context) => {
            const turnId = stringArg(args, "turnId")
            if (!turnId.ok) return turnId
            return waitTurn(context, turnId.value, waitArg(args, 0), false)
        },
    },
    {
        name: "list_approvals",
        title: "List pending approvals",
        description: "Tool calls this agent is waiting on a person to approve, oldest first.",
        capability: "read",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, openWorldHint: false },
        run: async (_args, context) => {
            const response = await context.call("GET", agentPath(context, "/approvals"))
            return response.ok
                ? { ok: true, value: (await response.json()) as Json }
                : errorOf(response)
        },
    },
    {
        name: "decide_approval",
        title: "Approve or deny a tool call",
        description:
            "Answer one pending approval from list_approvals. granted true lets the call run; false refuses it.",
        capability: "chat",
        inputSchema: {
            type: "object",
            properties: { approvalId: { type: "string" }, granted: { type: "boolean" } },
            required: ["approvalId", "granted"],
        },
        annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: false,
        },
        run: async (args, context) => {
            const approvalId = stringArg(args, "approvalId")
            if (!approvalId.ok) return approvalId
            if (typeof args.granted !== "boolean") {
                return invalid("granted", "granted must be true or false.")
            }
            const response = await context.call(
                "POST",
                agentPath(context, `/approvals/${encodeURIComponent(approvalId.value)}`),
                { granted: args.granted },
            )
            return response.ok
                ? { ok: true, value: (await response.json()) as Json }
                : errorOf(response)
        },
    },
    {
        name: "notify_owner",
        title: "Notify the owner",
        description:
            "Send this agent's owner a message on the agent's channel. Nothing is waited for.",
        capability: "chat",
        owner: true,
        inputSchema: {
            type: "object",
            properties: { text: { type: "string", description: "What to tell the owner." } },
            required: ["text"],
        },
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
        },
        run: async (args, context) => {
            const text = stringArg(args, "text")
            if (!text.ok) return text
            return guarded(async () => {
                await context.hub.notify(context.agentId, text.value)
                return { delivered: true }
            })
        },
    },
    {
        name: "ask_owner",
        title: "Ask the owner",
        description:
            "Ask this agent's owner a question on the agent's channel. The owner's next message there is the answer. Returns it if it arrives within waitSeconds, otherwise a questionId to pass to get_reply.",
        capability: "chat",
        owner: true,
        inputSchema: {
            type: "object",
            properties: {
                question: {
                    type: "string",
                    description: "The question, written for a person reading it on their phone.",
                },
                waitSeconds: waitSchema,
            },
            required: ["question"],
        },
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
        },
        run: async (args, context) => {
            const question = stringArg(args, "question")
            if (!question.ok) return question
            const askedBy = askerOf(context.principal)
            return guarded(async () => {
                const { questionId } = await context.hub.ask(context.agentId, {
                    text: question.value,
                    askedBy,
                })
                const reply = await context.hub.reply(
                    context.agentId,
                    questionId,
                    askedBy,
                    waitArg(args) * 1000,
                )
                return replyValue(questionId, reply)
            })
        },
    },
    {
        name: "get_reply",
        title: "Get the owner's reply",
        description:
            "The owner's answer to a question from ask_owner. Waits up to waitSeconds for it.",
        capability: "read",
        owner: true,
        inputSchema: {
            type: "object",
            properties: { questionId: { type: "string" }, waitSeconds: waitSchema },
            required: ["questionId"],
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        run: async (args, context) => {
            const questionId = stringArg(args, "questionId")
            if (!questionId.ok) return questionId
            const reply = await context.hub.reply(
                context.agentId,
                questionId.value,
                askerOf(context.principal),
                waitArg(args, 0) * 1000,
            )
            if (reply.kind === "not_found") {
                return {
                    ok: false,
                    error: {
                        code: "question_not_found",
                        message: `No question ${questionId.value} is waiting for this caller.`,
                        hint: "It was abandoned after 24 hours, lost when the server restarted, or asked with a different key. Ask again with ask_owner.",
                    },
                }
            }
            return { ok: true, value: replyValue(questionId.value, reply) }
        },
    },
]

/**
 * The tools this caller may see: its capabilities allow them, and the owner ones need a target this
 * caller's scope reaches. Those three write into and read from the owner chat's own session, which no
 * `/v1` route checks for them, so a key narrowed to other sessions must not get them.
 */
export function visibleTools(
    context: Pick<McpContext, "agentId" | "principal" | "hub">,
): readonly ToolDef[] {
    const target = context.hub.ownerTarget(context.agentId)
    const reachesOwner =
        target !== undefined &&
        reachesSession(
            context.principal,
            formatSessionKey({ channel: target.channel, peerId: target.to }),
        )
    return TOOLS.filter(
        (tool) => can(context.principal, tool.capability) && (tool.owner !== true || reachesOwner),
    )
}

export async function handleMcp(request: Request, context: McpContext): Promise<Response> {
    let message: unknown
    try {
        message = await request.json()
    } catch {
        return rpcError(null, -32700, "The body is not JSON.", 400, {
            hint: "Send one JSON-RPC 2.0 request per POST.",
        })
    }
    if (Array.isArray(message)) {
        return rpcError(null, -32600, "Batches are not accepted.", 400, {
            hint: "Send one JSON-RPC request or notification per POST, as the MCP transport requires.",
        })
    }
    if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
        return rpcError(null, -32600, "Not a JSON-RPC 2.0 request.", 400, {
            hint: 'Send {"jsonrpc":"2.0","id":1,"method":"tools/list"}.',
        })
    }
    const id = (message.id ?? null) as string | number | null
    const method = message.method
    const params = isObject(message.params) ? message.params : {}

    // A notification is accepted and answered with nothing, whatever it is.
    if (!("id" in message)) return new Response(null, { status: 202 })

    if (method === "initialize") {
        const requested =
            typeof params.protocolVersion === "string" ? params.protocolVersion : undefined
        const version =
            requested !== undefined &&
            (MCP_VERSIONS as readonly string[]).slice(1).includes(requested)
                ? requested
                : LEGACY_DEFAULT
        return rpcResult(id, {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: context.serverInfo,
        })
    }

    const refused = checkVersion(request, method, params)
    if (refused !== undefined) return refused(id)

    switch (method) {
        case "ping":
            return rpcResult(id, {})
        case "server/discover":
            return rpcResult(id, {
                supportedVersions: MCP_VERSIONS,
                capabilities: { tools: { listChanged: false } },
                serverInfo: context.serverInfo,
            })
        case "tools/list":
            return rpcResult(id, {
                tools: visibleTools(context).map(
                    ({ name, title, description, inputSchema, annotations }) => ({
                        name,
                        title,
                        description,
                        inputSchema,
                        annotations: { title, ...annotations },
                    }),
                ),
                // The list depends on the key and the manifest, so nothing should share or keep it.
                ttlMs: 0,
                cacheScope: "private",
            })
        case "tools/call":
            return rpcResult(id, await callTool(params, context))
        default:
            return rpcError(id, -32601, `Method ${method} is not supported.`, 200, {
                code: "mcp_method_unknown",
                hint: "This server answers initialize, ping, server/discover, tools/list and tools/call.",
            })
    }
}

async function callTool(params: Json, context: McpContext): Promise<Json> {
    const name = typeof params.name === "string" ? params.name : ""
    const tool = visibleTools(context).find((t) => t.name === name)
    if (tool === undefined) {
        // A tool this key may not see answers as one that does not exist.
        return toolError({
            code: "mcp_tool_unknown",
            message: `There is no tool named "${name}" for this caller.`,
            hint: "Call tools/list for the tools this key reaches. The owner tools appear only when the agent declares delivery.targets.owner.",
        })
    }
    const args = isObject(params.arguments) ? params.arguments : {}
    const outcome = await tool.run(args, context)
    if (!outcome.ok) return toolError(outcome.error)
    return {
        content: [{ type: "text", text: JSON.stringify(outcome.value, null, 2) }],
        structuredContent: outcome.value,
        isError: false,
    }
}

/**
 * The stateless revision's per-request checks: the version in `_meta` must be one this server speaks,
 * and the headers mirroring the body must agree with it. A legacy request carries no `_meta` version
 * and is checked only on its header.
 */
function checkVersion(
    request: Request,
    method: string,
    params: Json,
): ((id: string | number | null) => Response) | undefined {
    const meta = isObject(params._meta) ? params._meta : {}
    const bodyVersion = meta["io.modelcontextprotocol/protocolVersion"]
    const header = request.headers.get("mcp-protocol-version") ?? undefined
    const version = typeof bodyVersion === "string" ? bodyVersion : header
    if (typeof bodyVersion === "string" && header !== undefined && header !== bodyVersion) {
        return (id) =>
            rpcError(
                id,
                -32020,
                "The MCP-Protocol-Version header does not match the request body.",
                400,
                {
                    hint: "Send the same version in the header and in _meta.",
                },
            )
    }
    const methodHeader = request.headers.get("mcp-method")
    if (methodHeader !== null && methodHeader !== method) {
        return (id) =>
            rpcError(id, -32020, "The Mcp-Method header does not match the request body.", 400, {
                hint: "Send the JSON-RPC method in the Mcp-Method header unchanged.",
            })
    }
    if (version !== undefined && !(MCP_VERSIONS as readonly string[]).includes(version)) {
        return (id) =>
            rpcError(id, -32022, `Protocol version ${version} is not supported.`, 400, {
                code: "mcp_version_unsupported",
                supported: MCP_VERSIONS,
                requested: version,
                hint: `This server speaks ${MCP_VERSIONS.join(", ")}.`,
            })
    }
    return undefined
}

async function waitTurn(
    context: McpContext,
    turnId: string,
    waitSeconds: number,
    fresh: boolean,
): Promise<Outcome> {
    const deadline = Date.now() + waitSeconds * 1000
    for (;;) {
        const response = await context.call(
            "GET",
            agentPath(context, `/turns/${encodeURIComponent(turnId)}`),
        )
        // A turn row is written a moment after `POST /messages` answers 202, so a fresh turn's 404 is
        // "not yet"; for a turnId the caller brought, it is the answer.
        if (response.status === 404 && fresh && Date.now() < deadline) {
            await sleep(POLL_MS)
            continue
        }
        if (response.status === 404 && fresh) {
            return { ok: true, value: { status: "running", turnId } }
        }
        if (!response.ok) return errorOf(response)
        const turn = (await response.json()) as {
            status: string
            text: string
            sessionKey: string
            errorCode?: string
            errorMessage?: string
            errorHint?: string
        }
        // A turn that failed is a tool error, carrying the turn's own code and hint: "done" with empty
        // text would be a failure that says nothing about what went wrong.
        if (turn.status !== "running" && turn.errorCode !== undefined) {
            return {
                ok: false,
                error: {
                    code: turn.errorCode,
                    message: `Turn ${turnId} ended with ${turn.status}: ${turn.errorMessage ?? "no message"}`,
                    hint:
                        turn.errorHint ??
                        "The agent's event stream and GET /v1/agents/:id/turns/:turnId carry the cause.",
                },
            }
        }
        if (turn.status !== "running") {
            return {
                ok: true,
                value: {
                    status: "done",
                    turnId,
                    sessionKey: turn.sessionKey,
                    reason: turn.status,
                    text: turn.text,
                },
            }
        }
        if (Date.now() >= deadline) {
            return {
                ok: true,
                value: {
                    status: "running",
                    turnId,
                    sessionKey: turn.sessionKey,
                    approvals: await approvalsIn(context, turn.sessionKey),
                },
            }
        }
        await sleep(POLL_MS)
    }
}

/** The approvals waiting in one session. Empty when this key may not read them. */
async function approvalsIn(context: McpContext, sessionKey: string): Promise<readonly unknown[]> {
    const response = await context.call("GET", agentPath(context, "/approvals"))
    if (!response.ok) return []
    const body = (await response.json()) as { approvals: { sessionKey: string }[] }
    return body.approvals.filter((approval) => approval.sessionKey === sessionKey)
}

function replyValue(questionId: string, reply: Reply): Json {
    return reply.kind === "answered"
        ? { status: "answered", questionId, answer: reply.answer }
        : { status: "pending", questionId }
}

/** `operator` for the server's own credential, else the key: what binds a question to its asker. */
function askerOf(principal: Principal): string {
    return principal.kind === "key" ? `key:${principal.keyId}` : "operator"
}

function defaultSession(principal: Principal): string {
    return `mcp:${principal.kind === "key" ? principal.keyId : "operator"}`
}

function agentPath(context: McpContext, rest: string): string {
    return `/v1/agents/${encodeURIComponent(context.agentId)}${rest}`
}

async function guarded(work: () => Promise<Json>): Promise<Outcome> {
    try {
        return { ok: true, value: await work() }
    } catch (error) {
        if (isHarnessError(error)) return { ok: false, error: error.toDetail() }
        throw error
    }
}

async function errorOf(response: Response): Promise<Outcome> {
    const body = (await response.json().catch(() => ({}))) as { error?: ErrorDetail }
    return {
        ok: false,
        error: body.error ?? {
            code: "mcp_upstream_failed",
            message: `The route answered ${response.status} with no error body.`,
            hint: "The server's log has the cause.",
        },
    }
}

function toolError(error: ErrorDetail): Json {
    // A model reads the text, never the envelope, so the hint goes in the text.
    const text = `${error.code}: ${error.message}${error.hint === undefined ? "" : `\nhint: ${error.hint}`}`
    return { content: [{ type: "text", text }], structuredContent: { error }, isError: true }
}

function stringArg(
    args: Json,
    key: string,
): { ok: true; value: string } | { ok: false; error: ErrorDetail } {
    const value = args[key]
    if (typeof value !== "string" || value.trim() === "")
        return invalid(key, `${key} must be a non-empty string.`)
    return { ok: true, value }
}

function optionalString(
    args: Json,
    key: string,
): { ok: true; value: string | undefined } | { ok: false; error: ErrorDetail } {
    if (args[key] === undefined) return { ok: true, value: undefined }
    return stringArg(args, key)
}

function waitArg(args: Json, fallback = DEFAULT_WAIT_SECONDS): number {
    const value = args.waitSeconds
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback
    return Math.min(MAX_WAIT_SECONDS, Math.max(0, Math.floor(value)))
}

function invalid(field: string, message: string): { ok: false; error: ErrorDetail } {
    return {
        ok: false,
        error: {
            code: "mcp_argument_invalid",
            message,
            hint: "Check the tool's inputSchema from tools/list.",
            field,
        },
    }
}

function rpcResult(id: string | number | null, result: Json): Response {
    return Response.json({ jsonrpc: "2.0", id, result })
}

function rpcError(
    id: string | number | null,
    code: number,
    message: string,
    status: number,
    data: Json,
): Response {
    return Response.json({ jsonrpc: "2.0", id, error: { code, message, data } }, { status })
}

function isObject(value: unknown): value is Json {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
