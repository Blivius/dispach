/**
 * `mcp [agent]`: the agent's MCP endpoint over stdio.
 *
 * The server already answers MCP at `POST /v1/agents/:id/mcp` (decisions 20.1–20.4). Some clients
 * only launch a command (a desktop plugin's stdio entry, Claude Desktop), so this relays each
 * JSON-RPC line from stdin to that endpoint and writes the answer to stdout. It is not a second MCP
 * server: every tool, capability check and refusal is the endpoint's own (decision 20.7).
 *
 * The token is found on this machine the way `stop` finds it (`hostToken`), so a client is
 * configured with a command and never with a secret. With no agent named, the one agent served here
 * is used, because a plugin cannot know what its user called theirs; none or several is an answer
 * naming what to do, never a guess. The first agent found is then kept for the life of the process,
 * so a second agent being served later cannot move a client mid-conversation. The host is looked up
 * per message, so a restart of the server does not need the client restarted.
 *
 * stdout carries only JSON-RPC. A failure nobody can be answered about (a notification) goes to
 * stderr, which MCP clients keep as the server's log.
 */

import { createInterface } from "node:readline"
import { BRAND } from "@dispach/core"
import { EXIT_OK } from "#lib/const"
import { agentIdFor, hostToken, liveHostOf, liveHosts, manifestForId } from "#lib/lifecycle"
import { shellQuote } from "#lib/render"
import { agentRefOf } from "#lib/sandbox"

export interface McpCommandOptions {
    /** The agent to bridge. Absent: the one agent served on this machine. */
    readonly manifestPath?: string
    readonly store?: string
    /** For tests: where lines come from and go. Defaults to the process's stdio. */
    readonly input?: NodeJS.ReadableStream
    readonly write?: (line: string) => void
    readonly warn?: (line: string) => void
    readonly fetch?: typeof fetch
}

type RelayOptions = Pick<McpCommandOptions, "manifestPath" | "store" | "fetch" | "warn">

type Id = string | number | null

/** Longer than the endpoint's longest wait (230 s), so its own timeout is the one that answers. */
const RELAY_TIMEOUT_MS = 250_000

const CHECK_SERVER = `Check the server with \`${BRAND.slug} status\` and its log with \`${BRAND.slug} logs\`.`

interface Target {
    readonly agentId: string
    readonly baseUrl: string
    readonly manifestPath?: string
}

interface Refusal {
    readonly message: string
    readonly code: string
    readonly hint: string
}

function rpcError(id: Id, code: number, message: string, data: Omit<Refusal, "message">): string {
    return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data } })
}

/** "…on this machine", or the store that was read, so a wrong `--store` is visible in the answer. */
function where(store: string | undefined): string {
    return store === undefined ? "on this machine" : `in ${store}`
}

function notServing(agentId: string, manifestPath: string | undefined, store?: string): Refusal {
    const ref = shellQuote(manifestPath === undefined ? agentId : agentRefOf(manifestPath))
    return {
        message: `${agentId} is not being served ${where(store)}, so its MCP endpoint is not reachable.`,
        code: "mcp_agent_not_serving",
        hint: `Start it with \`${BRAND.slug} serve ${ref}\`, or check \`${BRAND.slug} status\`.`,
    }
}

/**
 * The relay for one process: each line goes to the named agent's host, or with no name to the one
 * agent served here, kept once found.
 */
export function createRelay(options: RelayOptions): (line: string) => Promise<string | undefined> {
    let pinned: { readonly agentId: string; readonly manifestPath?: string } | undefined =
        options.manifestPath === undefined
            ? undefined
            : { agentId: agentIdFor(options.manifestPath), manifestPath: options.manifestPath }
    const warn = options.warn ?? ((line: string) => process.stderr.write(`${line}\n`))

    async function targetOf(): Promise<Target | Refusal> {
        if (pinned !== undefined) {
            const host = await liveHostOf(pinned.agentId, options.store)
            if (host?.baseUrl === undefined) {
                return notServing(pinned.agentId, pinned.manifestPath, options.store)
            }
            return { ...pinned, baseUrl: host.baseUrl }
        }
        // A host serving no agent holds a `~` lease; no agent id can start with one.
        const served = (await liveHosts(options.store)).filter(
            (lease) => !lease.agentId.startsWith("~") && lease.baseUrl !== undefined,
        )
        const only = served.length === 1 ? served[0] : undefined
        if (only?.baseUrl !== undefined) {
            const manifestPath = manifestForId(only.agentId)
            pinned = {
                agentId: only.agentId,
                ...(manifestPath === undefined ? {} : { manifestPath }),
            }
            return { ...pinned, baseUrl: only.baseUrl }
        }
        if (served.length === 0) {
            return {
                message: `No agent is being served ${where(options.store)}, so there is no MCP endpoint to reach.`,
                code: "mcp_agent_not_serving",
                hint: `Start one with \`${BRAND.slug} serve <agent>\`, or check \`${BRAND.slug} status\`.`,
            }
        }
        // What to type for each: the sandbox directory, or the path, never an id that may not resolve.
        const refs = served
            .map((lease) => {
                const manifestPath = manifestForId(lease.agentId)
                return shellQuote(
                    manifestPath === undefined ? lease.agentId : agentRefOf(manifestPath),
                )
            })
            .sort()
        return {
            message: `Several agents are served here (${refs.join(", ")}), and none was named.`,
            code: "mcp_agent_ambiguous",
            hint: `Name one: \`${BRAND.slug} mcp ${refs[0]}\`.`,
        }
    }

    async function forward(line: string, id: Id, isRequest: boolean): Promise<string | undefined> {
        const target = await targetOf()
        if (!("baseUrl" in target)) {
            if (isRequest) {
                return rpcError(id, -32603, target.message, {
                    code: target.code,
                    hint: target.hint,
                })
            }
            warn(`${target.message} ${target.hint}`)
            return undefined
        }

        // With no manifest found, `hostToken("")` falls back to the exported token.
        const token = hostToken(target.manifestPath ?? "")
        let response: Response
        try {
            response = await (options.fetch ?? fetch)(
                `${target.baseUrl}/v1/agents/${encodeURIComponent(target.agentId)}/mcp`,
                {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        accept: "application/json, text/event-stream",
                        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
                    },
                    body: line,
                    signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
                },
            )
        } catch (err) {
            const message = `The server at ${target.baseUrl} did not answer: ${String(err)}`
            if (isRequest) {
                return rpcError(id, -32603, message, {
                    code: "mcp_relay_failed",
                    hint: CHECK_SERVER,
                })
            }
            warn(`${message} ${CHECK_SERVER}`)
            return undefined
        }

        if (response.status === 202) return undefined
        const text = await response.text()
        let body: Record<string, unknown>
        try {
            body = JSON.parse(text) as Record<string, unknown>
        } catch {
            body = {}
        }
        // The endpoint's own JSON-RPC answer, success or error, goes back unchanged.
        if (body.jsonrpc === "2.0") return isRequest ? JSON.stringify(body) : undefined
        // Anything else is the HTTP layer refusing before MCP ran: a 401, a 403, a 404, or no JSON.
        const error = (body.error ?? {}) as { code?: string; message?: string; hint?: string }
        // Found by lease alone, an agent outside the sandbox has no `.env` this side can read.
        const unfound =
            response.status === 401 && target.manifestPath === undefined
                ? `Name its agent.yaml so its token can be found: \`${BRAND.slug} mcp path/to/agent.yaml\`.`
                : undefined
        const message = error.message ?? `The server answered ${response.status} with no MCP reply.`
        const data = {
            code: error.code ?? "mcp_relay_failed",
            hint: unfound ?? error.hint ?? CHECK_SERVER,
        }
        if (isRequest) return rpcError(id, -32603, message, data)
        warn(`${message} ${data.hint}`)
        return undefined
    }

    return async (line) => {
        let message: unknown
        try {
            message = JSON.parse(line)
        } catch {
            return rpcError(null, -32700, "The line is not JSON.", {
                code: "mcp_line_not_json",
                hint: "Send one JSON-RPC 2.0 message per line, with no line breaks inside it.",
            })
        }
        // A batch would otherwise read as a notification and its sender would wait forever.
        if (typeof message !== "object" || message === null || Array.isArray(message)) {
            return rpcError(null, -32600, "The line is not one JSON-RPC message.", {
                code: "mcp_line_not_message",
                hint: "Send one JSON-RPC 2.0 object per line; MCP has no batches.",
            })
        }
        const isRequest = "id" in message
        const id = (isRequest ? (message as { id: Id }).id : null) ?? null
        try {
            return await forward(line, id, isRequest)
        } catch (err) {
            // Whatever throws (an unreadable store, a body that will not read), the client gets an
            // answer rather than a bridge that exited under it.
            const text = `The bridge could not relay this message: ${String(err)}`
            if (isRequest) {
                return rpcError(id, -32603, text, { code: "mcp_relay_failed", hint: CHECK_SERVER })
            }
            warn(`${text} ${CHECK_SERVER}`)
            return undefined
        }
    }
}

/** One line, one answer, for a caller with no process to keep the agent for. */
export async function relay(line: string, options: RelayOptions): Promise<string | undefined> {
    return await createRelay(options)(line)
}

export async function mcpCommand(options: McpCommandOptions): Promise<number> {
    const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`))
    const relayLine = createRelay(options)
    const lines = createInterface({ input: options.input ?? process.stdin, crlfDelay: Infinity })
    const pending = new Set<Promise<void>>()
    // Each line is relayed as it arrives, so a ping is answered while a long `ask` waits.
    for await (const line of lines) {
        if (line.trim() === "") continue
        const task = relayLine(line).then((answer) => {
            if (answer !== undefined) write(answer)
        })
        pending.add(task)
        void task.finally(() => pending.delete(task))
    }
    await Promise.all(pending)
    return EXIT_OK
}
