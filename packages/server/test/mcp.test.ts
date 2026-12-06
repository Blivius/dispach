/**
 * MCP inbound (phase 38, `docs/28-SPEC-MCP-INBOUND.md`): an agent answers MCP clients at
 * `POST /v1/agents/:id/mcp`.
 *
 * The property worth guarding is that MCP adds no authority: a tool runs its route's handler as the
 * caller, so a key's scope and capabilities hold through MCP exactly as over HTTP. Those tests reach
 * for what the scope forbids, and each goes red if `internal` stops carrying the principal.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type ChannelFactory, type ChannelHost, type KeyScope, Runtime } from "@dispach/core"
import { createApprovalRegistry } from "../src/approvals.ts"
import { createHandler } from "../src/handler.ts"
import { cleanupWorkspaces, ENV, harness, recordingFetch, replyFetch } from "./harness.ts"

afterAll(cleanupWorkspaces)

const TOKEN = "t_operator"
const MCP = "/v1/agents/assistant/mcp"

type Call = Awaited<ReturnType<typeof harness>>["call"]

interface Rpc {
    status: number
    body: {
        result?: Record<string, unknown>
        error?: { code: number; message: string; data?: Record<string, unknown> }
    }
}

async function rpc(
    call: Call,
    method: string,
    params: Record<string, unknown> = {},
    init: { token?: string; headers?: Record<string, string>; id?: number | null } = {},
): Promise<Rpc> {
    const message =
        init.id === null
            ? { jsonrpc: "2.0", method, params }
            : { jsonrpc: "2.0", id: init.id ?? 1, method, params }
    const response = await call("POST", MCP, {
        body: message,
        ...(init.token === undefined ? {} : { token: init.token }),
        ...(init.headers === undefined ? {} : { headers: init.headers }),
    })
    const text = await response.text()
    return { status: response.status, body: text === "" ? {} : JSON.parse(text) }
}

async function toolNames(call: Call, token?: string): Promise<string[]> {
    const { body } = await rpc(call, "tools/list", {}, token === undefined ? {} : { token })
    return ((body.result?.tools ?? []) as { name: string }[]).map((t) => t.name)
}

async function callTool(
    call: Call,
    name: string,
    args: Record<string, unknown>,
    token?: string,
): Promise<{ isError: boolean; value: Record<string, unknown>; text: string }> {
    const { body } = await rpc(
        call,
        "tools/call",
        { name, arguments: args },
        token === undefined ? {} : { token },
    )
    const result = body.result as {
        isError: boolean
        structuredContent: Record<string, unknown>
        content: { text: string }[]
    }
    return {
        isError: result.isError,
        value: result.structuredContent,
        text: result.content[0]?.text ?? "",
    }
}

async function keyWith(call: Call, scope?: KeyScope): Promise<string> {
    const response = await call("POST", "/v1/keys", {
        body: { label: "mcp", ...(scope === undefined ? {} : { scope }) },
    })
    const body = (await response.json()) as { secret?: string; error?: unknown }
    if (body.secret === undefined) throw new Error(`minting failed: ${JSON.stringify(body.error)}`)
    return body.secret
}

describe("the protocol", () => {
    test("initialize answers a legacy client; a notification is 202; GET is 405", async () => {
        const { call } = await harness({ token: TOKEN })
        const init = await rpc(call, "initialize", { protocolVersion: "2025-06-18" })
        expect(init.status).toBe(200)
        expect(init.body.result?.protocolVersion).toBe("2025-06-18")
        expect(init.body.result?.capabilities).toEqual({ tools: { listChanged: false } })

        const unknown = await rpc(call, "initialize", { protocolVersion: "1999-01-01" })
        expect(unknown.body.result?.protocolVersion).toBe("2025-11-25")

        const note = await rpc(call, "notifications/initialized", {}, { id: null })
        expect(note.status).toBe(202)

        const get = await call("GET", MCP)
        expect(get.status).toBe(405)
    })

    test("the stateless shape: version in _meta and the header, checked against each other", async () => {
        const { call } = await harness({ token: TOKEN })
        const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }
        const ok = await rpc(
            call,
            "tools/list",
            { _meta: meta },
            { headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" } },
        )
        expect(ok.status).toBe(200)
        expect(ok.body.result?.cacheScope).toBe("private")

        const mismatch = await rpc(
            call,
            "tools/list",
            { _meta: meta },
            { headers: { "mcp-protocol-version": "2025-11-25" } },
        )
        expect(mismatch.status).toBe(400)
        expect(mismatch.body.error?.code).toBe(-32020)

        const wrongMethod = await rpc(call, "tools/list", {}, { headers: { "mcp-method": "ping" } })
        expect(wrongMethod.body.error?.code).toBe(-32020)

        const unsupported = await rpc(call, "tools/list", {
            _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" },
        })
        expect(unsupported.status).toBe(400)
        expect(unsupported.body.error?.code).toBe(-32022)
        expect(unsupported.body.error?.data?.supported).toContain("2026-07-28")
    })

    test("batches, junk and unknown methods are refused with a hint", async () => {
        const { call } = await harness({ token: TOKEN })
        const batch = await call("POST", MCP, { body: [{ jsonrpc: "2.0", id: 1, method: "ping" }] })
        expect(batch.status).toBe(400)
        const nope = await rpc(call, "resources/list")
        expect(nope.body.error?.code).toBe(-32601)
        expect(nope.body.error?.data?.hint).toContain("tools/call")
        const ping = await rpc(call, "ping")
        expect(ping.body.result).toEqual({})
    })

    test("no credential, no MCP", async () => {
        const { call } = await harness({ token: TOKEN })
        const response = await call("POST", MCP, {
            token: null,
            body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        })
        expect(response.status).toBe(401)
    })
})

describe("tools", () => {
    test("ask runs a turn through POST /messages and returns the reply", async () => {
        const { call } = await harness({ token: TOKEN, fetch: replyFetch("hello over mcp") })
        expect(await toolNames(call)).toEqual([
            "ask",
            "get_turn",
            "list_approvals",
            "decide_approval",
        ])
        const asked = await callTool(call, "ask", { text: "hi", waitSeconds: 20 })
        expect(asked.isError).toBe(false)
        expect(asked.value.status).toBe("done")
        expect(asked.value.text).toBe("hello over mcp")
        expect(asked.value.sessionKey).toBe("mcp:operator")

        const turn = await callTool(call, "get_turn", { turnId: asked.value.turnId })
        expect(turn.value.status).toBe("done")
    })

    test("a turn that fails is a tool error carrying the turn's code and hint", async () => {
        const failing = (async () =>
            new Response("down", { status: 500 })) as unknown as typeof fetch
        const { call } = await harness({ token: TOKEN, fetch: failing })
        const asked = await callTool(call, "ask", { text: "hi", waitSeconds: 20 })
        expect(asked.isError).toBe(true)
        expect(asked.text).toContain("ended with error")
        expect(asked.text).toContain("hint:")
    })

    test("a bad argument is a tool error whose text carries the hint", async () => {
        const { call } = await harness({ token: TOKEN })
        const bad = await callTool(call, "ask", { text: "" })
        expect(bad.isError).toBe(true)
        expect(bad.text).toContain("mcp_argument_invalid")
        expect(bad.text).toContain("hint:")
    })

    test("decide_approval releases a turn blocked on an approval", async () => {
        const approvals = createApprovalRegistry()
        const { call } = await harness({
            token: TOKEN,
            approvals,
            manifest: `apiVersion: dispach/v1
id: assistant
name: Assistant
model:
  main:
    id: gpt-4o-mini
    baseUrl: https://api.example.com/v1
    apiKeyEnv: MODEL_API_KEY
tools:
  pinned: [now, memory_write]
  policy:
    mode: ask
`,
            fetch: recordingFetch([
                "I'll save that.\nACTION: memory_write\ntext: a note worth keeping\nEND",
                "done",
            ]).fetch,
        })
        const started = await callTool(call, "ask", { text: "remember this", waitSeconds: 1 })
        expect(started.value.status).toBe("running")
        expect((started.value.approvals as unknown[]).length).toBe(1)

        const listed = await callTool(call, "list_approvals", {})
        const pending = (listed.value.approvals as { approvalId: string }[])[0]
        expect(pending).toBeDefined()
        const decided = await callTool(call, "decide_approval", {
            approvalId: pending?.approvalId,
            granted: true,
        })
        expect(decided.isError).toBe(false)

        const finished = await callTool(call, "get_turn", {
            turnId: started.value.turnId,
            waitSeconds: 20,
        })
        expect(finished.value.status).toBe("done")
        expect(finished.value.reason).toBe("final")
        // Every step's prose, joined (`delivery.reply: all`): the second step's answer ends it.
        expect(String(finished.value.text).endsWith("done")).toBe(true)
    })
})

describe("MCP adds no authority", () => {
    test("a read-only key is refused at the route, as any state-changing POST refuses one", async () => {
        const { call } = await harness({ token: TOKEN })
        const reader = await keyWith(call, { can: ["read"] })
        const response = await call("POST", MCP, {
            token: reader,
            body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        })
        expect(response.status).toBe(403)
    })

    test("a chat-only key sees no read tools, and calling one answers as an unknown tool", async () => {
        const { call } = await harness({ token: TOKEN })
        const talker = await keyWith(call, { can: ["chat"] })
        expect(await toolNames(call, talker)).toEqual(["ask", "decide_approval"])
        const refused = await callTool(call, "get_turn", { turnId: "t_x" }, talker)
        expect(refused.isError).toBe(true)
        expect(refused.text).toContain("mcp_tool_unknown")
    })

    test("a session-scoped key cannot ask outside its prefix, and can inside it", async () => {
        const { call } = await harness({ token: TOKEN, fetch: replyFetch("scoped reply") })
        const scoped = await keyWith(call, { sessions: "team_42:" })
        const outside = await callTool(call, "ask", { text: "hi", session: "team_7:x" }, scoped)
        expect(outside.isError).toBe(true)
        const inside = await callTool(
            call,
            "ask",
            { text: "hi", session: "team_42:x", waitSeconds: 20 },
            scoped,
        )
        expect(inside.value.text).toBe("scoped reply")
    })

    test("a key cannot read a turn in a session it does not reach", async () => {
        const { call } = await harness({ token: TOKEN, fetch: replyFetch("secret") })
        const mine = await callTool(call, "ask", {
            text: "hi",
            session: "team_7:x",
            waitSeconds: 20,
        })
        const scoped = await keyWith(call, { sessions: "team_42:" })
        const peek = await callTool(call, "get_turn", { turnId: mine.value.turnId }, scoped)
        expect(peek.isError).toBe(true)
        expect(peek.text).toContain("turn_not_found")
    })

    test("a key scoped to another agent cannot reach this one's MCP at all", async () => {
        const { call, runtime } = await harness({ token: TOKEN })
        await runtime.store.agentState.disable("switched-off", new Date().toISOString(), "test")
        const elsewhere = await keyWith(call, { agents: ["switched-off"] })
        const response = await call("POST", MCP, {
            token: elsewhere,
            body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        })
        expect(response.status).toBe(404)
    })
})

describe("the owner tools", () => {
    test("listed with an owner target; a reply is readable only by the key that asked", async () => {
        const dir = mkdtempSync(join(tmpdir(), "mcp-owner-"))
        writeFileSync(
            join(dir, "agent.yaml"),
            `apiVersion: dispach/v1
id: assistant
model:
  main:
    id: gpt-4o-mini
    baseUrl: https://api.example.com/v1
    apiKeyEnv: MODEL_API_KEY
channels:
  - type: stub
    id: tg
    allowFrom: ["*"]
delivery:
  targets:
    owner: { channel: tg, to: "42" }
`,
        )
        const sent: string[] = []
        let host: ChannelHost | undefined
        const stub: ChannelFactory = (context) => ({
            id: context.id,
            type: "stub",
            limits: { maxMessageChars: 4096, idempotentSend: false },
            start: async (h: ChannelHost) => {
                host = h
            },
            stop: async () => {},
            send: async (message) => {
                sent.push(message.text)
                return { ok: true as const }
            },
        })
        const runtime = await Runtime.create({
            agents: [join(dir, "agent.yaml")],
            env: ENV,
            fetch: replyFetch(),
            channels: { stub },
            startChannels: true,
        })
        const handler = createHandler({ runtime, token: TOKEN })
        const call: Call = (method, path, init = {}) =>
            handler(
                new Request(`http://127.0.0.1:7420${path}`, {
                    method,
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${init.token ?? TOKEN}`,
                    },
                    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
                }),
            )
        try {
            expect(await toolNames(call)).toContain("ask_owner")
            // The owner chat is the session `tg:42`; a key narrowed elsewhere never gets the owner tools.
            const narrowed = await keyWith(call, { sessions: "team_42:" })
            expect(await toolNames(call, narrowed)).not.toContain("ask_owner")
            expect(await toolNames(call, narrowed)).not.toContain("notify_owner")
            const asker = await keyWith(call, { can: ["read", "chat"] })
            const other = await keyWith(call, { can: ["read", "chat"] })

            const asked = await callTool(
                call,
                "ask_owner",
                { question: "Ship it?", waitSeconds: 0 },
                asker,
            )
            expect(asked.value.status).toBe("pending")
            expect(sent[0]).toContain("Ship it?")

            const stranger = await callTool(
                call,
                "get_reply",
                { questionId: asked.value.questionId },
                other,
            )
            expect(stranger.isError).toBe(true)
            expect(stranger.text).toContain("question_not_found")

            host?.receive({
                peerId: "42",
                text: "yes",
                providerMessageId: "m1",
                receivedAt: new Date().toISOString(),
            })
            const answered = await callTool(
                call,
                "get_reply",
                { questionId: asked.value.questionId, waitSeconds: 5 },
                asker,
            )
            expect(answered.value).toEqual({
                status: "answered",
                questionId: asked.value.questionId,
                answer: "yes",
            })

            const notified = await callTool(call, "notify_owner", { text: "Done." }, asker)
            expect(notified.value).toEqual({ delivered: true })
            expect(sent.at(-1)).toBe("Done.")
        } finally {
            await runtime.stop("test")
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
