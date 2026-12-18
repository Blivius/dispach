/**
 * A turn nobody can answer an approval for asks nobody (decision 21.23).
 *
 * Under `serve` the approver is process-wide, so before this a Telegram or scheduled turn that hit an
 * `ask` waited up to `turnTimeoutMs` for a person in the web console. The assertions read what the
 * *tool* received and how often the approver was called, from a real turn, because `unattended`
 * crosses three hand-built object literals on its way to a tool.
 */

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    BRAND,
    type ChannelFactory,
    type ChannelHost,
    type ChatChunk,
    type ModelTransport,
    Runtime,
    type ToolProviderFactory,
} from "../src/index.ts"
import { describe, expect, sleep, test } from "./_harness.ts"

/** Each turn: call `probe` once, then answer with what the tool returned. */
function scripted(results: string[]): ModelTransport {
    const answered = new Set<string>()
    return {
        create: (context) => ({
            id: context.id,
            async *chat(request): AsyncIterable<ChatChunk> {
                const input = request.messages.findLast((m) => m.role === "user")?.content
                if (!answered.has(String(input))) {
                    answered.add(String(input))
                    yield {
                        type: "tool_call",
                        call: { id: `c${request.messages.length}`, name: "probe", arguments: "{}" },
                    }
                    yield { type: "finish", reason: "tool_calls" }
                    return
                }
                results.push(String(request.messages.at(-1)?.content ?? ""))
                yield { type: "text", delta: "done" }
                yield { type: "finish", reason: "stop" }
            },
        }),
    }
}

function provider(unattended: (boolean | undefined)[]): ToolProviderFactory {
    return () => ({
        id: "rec",
        resolve: async (slugs) =>
            slugs.includes("probe")
                ? [
                      {
                          spec: {
                              slug: "probe",
                              provider: "rec",
                              summary: "Probe.",
                              whenToUse: "Always.",
                              mutating: false,
                              trust: "trusted",
                              trustReason: "test fixture",
                              tags: [],
                              parameters: { type: "object", properties: {} },
                          },
                          handler: async (_args, context) => {
                              unattended.push(context.unattended)
                              return "ran"
                          },
                      },
                  ]
                : [],
    })
}

async function boot(channel = false, mode = "ask", onNoApprover = "deny", approver = true) {
    const dir = mkdtempSync(join(tmpdir(), "unattended-"))
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: careful
model:
  main:
    id: scripted
    api: scripted
    capabilities:
      nativeTools: true
tools:
  dialect: native
  providers:
    rec: {}
  pinned: [probe]
  policy:
    mode: ${mode}
    onNoApprover: ${onNoApprover}
${channel ? "channels:\n  - type: stub\n    id: tg\n    allowFrom: ['*']\n" : ""}`,
    )
    const seen: (boolean | undefined)[] = []
    const results: string[] = []
    let asked = 0
    let host: ChannelHost | undefined
    const stub: ChannelFactory = (context) => ({
        id: context.id,
        type: "stub",
        limits: { maxMessageChars: 4096, idempotentSend: false },
        start: async (h: ChannelHost) => {
            host = h
        },
        stop: async () => {},
        send: async () => ({ ok: true as const, providerMessageId: "1" }),
    })
    const runtime = await Runtime.create({
        agents: [join(dir, "agent.yaml")],
        env: {},
        store: ":memory:",
        modelTransports: { scripted: scripted(results) },
        toolProviders: { rec: provider(seen) },
        channels: { stub },
        startChannels: channel,
        ...(approver
            ? {
                  approve: async () => {
                      asked += 1
                      return true
                  },
              }
            : {}),
    })
    return { runtime, seen, results, asked: () => asked, host: () => host }
}

describe("an unattended turn asks nobody", () => {
    test("an API turn asks the approver; the same turn unattended is refused at once", async () => {
        const { runtime, seen, results, asked } = await boot()
        await runtime.agent("careful").send("one", {})
        expect(asked()).toBe(1)
        expect(seen).toEqual([false])

        await runtime.agent("careful").send("two", { unattended: true })
        // Not asked a second time, and not run: `ask` fell to `onNoApprover: deny`.
        expect(asked()).toBe(1)
        expect(seen).toEqual([false])
        expect(results.at(-1)).toContain("Nobody is available to ask")
        await runtime.stop()
    })

    test("a tool in an unattended turn is told so, which is what a handoff passes on", async () => {
        const { runtime, seen } = await boot(false, "allow")
        await runtime.agent("careful").send("attended", {})
        await runtime.agent("careful").send("unattended", { unattended: true })
        expect(seen).toEqual([false, true])
        await runtime.stop()
    })

    test("a channel turn is unattended", async () => {
        const { runtime, asked, host, results } = await boot(true)
        host()?.receive({
            peerId: "1",
            senderId: "1",
            senderName: "Ada",
            text: "from telegram",
            receivedAt: new Date().toISOString(),
        })
        for (let i = 0; i < 50 && results.length === 0; i += 1) await sleep(10)
        expect(asked()).toBe(0)
        expect(results.at(-1)).toContain("Nobody is available to ask")
        await runtime.stop()
    })

    test("under onNoApprover: wait, a channel turn and an unattended send keep the approver (21.63)", async () => {
        const { runtime, asked, host, results, seen } = await boot(true, "ask", "wait")
        host()?.receive({
            peerId: "1",
            senderId: "1",
            senderName: "Ada",
            text: "from telegram",
            receivedAt: new Date().toISOString(),
        })
        for (let i = 0; i < 50 && results.length === 0; i += 1) await sleep(10)
        expect(asked()).toBe(1)
        expect(results.at(-1)).toBe("ran")
        await runtime.agent("careful").send("unattended", { unattended: true })
        expect(asked()).toBe(2)
        // Its tools are still told nobody is at this turn, so a member or peer it reaches decides by
        // its own onNoApprover rather than inheriting this agent's wait.
        expect(seen).toEqual([true, true])
        await runtime.stop()
    })

    test("onNoApprover: wait with no approver at all refuses, as deny does", async () => {
        const { runtime, seen, results } = await boot(false, "ask", "wait", false)
        await runtime.agent("careful").send("one", {})
        expect(seen).toEqual([])
        expect(results.at(-1)).toContain("Nobody is available to ask")
        await runtime.stop()
    })
})
