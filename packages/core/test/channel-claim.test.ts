/**
 * The `channel.claim` hook (decision 19.1): an embedder answers a listed sender's message before
 * `allowFrom` and the turn — an assignee's "Done" handled by the backend, with one reply, instead of
 * a turn that asks "what do you mean?".
 *
 * Asserted through a booted runtime, because the defect worth guarding is plumbing: `claim` has to
 * travel from the manifest through the binding into the `Inbox`, and the hook from the webhook
 * dispatcher into the hub. A unit test on either end passes with the wire between them cut.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "../src/brand.ts"
import type { ChannelHost } from "../src/channels/channel.ts"
import { EventBus } from "../src/events/bus.ts"
import type { AnyEvent } from "../src/events/types.ts"
import type { ChannelFactory } from "../src/runtime/channels.ts"
import { Runtime } from "../src/runtime/runtime.ts"
import { verifyWebhook } from "../src/webhooks/webhooks.ts"
import { describe, expect, test } from "./_harness.ts"

const HOOK = "http://127.0.0.1:9/claim"
const SECRET = "whsec_c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0"
const ASSIGNEE = "8801711223344"

function stub(report: (host: ChannelHost) => void, sent: string[]): ChannelFactory {
    return (context) => ({
        id: context.id,
        type: "stub",
        limits: { maxMessageChars: 4096, idempotentSend: false },
        start: async (host: ChannelHost) => {
            report(host)
        },
        stop: async () => {},
        send: async (message) => {
            sent.push(message.text)
            return { ok: true as const, providerMessageId: String(sent.length) }
        },
    })
}

type Answer = { status: number; body: unknown } | "hang"

async function booted(options: { claim?: readonly string[]; subscribe?: boolean; answer: Answer }) {
    const dir = mkdtempSync(join(tmpdir(), "channel-claim-"))
    const claim = options.claim === undefined ? "" : `\n    claim: ${JSON.stringify(options.claim)}`
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: owned
model:
  main:
    id: test-model
    baseUrl: https://example.invalid/v1
    apiKeyEnv: MODEL_API_KEY
channels:
  - type: stub
    id: wa
    allowFrom: []${claim}
`,
        "utf8",
    )
    const events: AnyEvent[] = []
    const calls: { url: string; headers: Headers; body: string }[] = []
    const sent: string[] = []
    let host: ChannelHost | undefined
    const bus = new EventBus({ runtimeId: "rt_test" })
    bus.on("*", (event) => {
        events.push(event)
    })
    const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        calls.push({
            url: String(input),
            headers: new Headers(init?.headers),
            body: String(init?.body ?? ""),
        })
        if (String(input) !== HOOK) return new Response("no model here", { status: 500 })
        if (options.answer === "hang") {
            return new Promise((_, reject) =>
                init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
            )
        }
        return new Response(JSON.stringify(options.answer.body), { status: options.answer.status })
    }
    const runtime = await Runtime.create({
        agents: [join(dir, "agent.yaml")],
        env: {
            MODEL_API_KEY: "test-key",
            [`${BRAND.envPrefix}WEBHOOK_ALLOW`]: "127.0.0.1/32",
            [`${BRAND.envPrefix}CLAIM_TIMEOUT_MS`]: "50",
        },
        bus,
        fetch,
        channels: { stub: stub((h) => (host = h), sent) },
        startChannels: true,
    })
    if (options.subscribe !== false) {
        await runtime.store.webhooks.create({
            subscriptionId: "wh_claim",
            url: HOOK,
            secret: SECRET,
            types: ["channel.claim"],
            createdAt: new Date().toISOString(),
        })
        await runtime.webhooks.changed()
    }
    if (host === undefined) throw new Error("the stub never started")
    const live = host
    return {
        say: async (text: string, peer = ASSIGNEE, id = `m${Math.random()}`) => {
            live.receive({
                peerId: peer,
                senderHandle: peer,
                text,
                providerMessageId: id,
                receivedAt: new Date().toISOString(),
            })
            await new Promise((resolve) => setTimeout(resolve, 150))
        },
        hookCalls: () => calls.filter((call) => call.url === HOOK),
        modelCalls: () => calls.filter((call) => call.url !== HOOK),
        of: (type: string) => events.filter((event) => event.type === type),
        sent,
        history: () => runtime.store.messages.history("owned", `wa:${ASSIGNEE}`),
        cleanup: async () => {
            await runtime.stop("test")
            rmSync(dir, { recursive: true, force: true })
        },
    }
}

describe("channel.claim", () => {
    test("handled: no turn, the reply goes out, both lines land in the session", async () => {
        const run = await booted({
            claim: [ASSIGNEE],
            answer: { status: 200, body: { action: "handled", reply: "Got it, marked done." } },
        })
        try {
            await run.say("Done")
            const [call] = run.hookCalls()
            expect(run.hookCalls().length).toBe(1)
            const body = JSON.parse(call?.body ?? "{}")
            expect(body.type).toBe("channel.claim")
            expect(body.data.text).toBe("Done")
            expect(body.data.sessionKey).toBe(`wa:${ASSIGNEE}`)
            expect(
                verifyWebhook({
                    secret: SECRET,
                    id: call?.headers.get("webhook-id") ?? "",
                    timestamp: Number(call?.headers.get("webhook-timestamp")),
                    body: call?.body ?? "",
                    signature: call?.headers.get("webhook-signature") ?? "",
                }),
            ).toBe(true)
            expect(run.modelCalls()).toEqual([])
            expect(run.of("agent.channel.rejected")).toEqual([])
            expect(run.of("agent.channel.claimed").length).toBe(1)
            expect(run.sent).toEqual(["Got it, marked done."])
            const history = await run.history()
            expect(history.map((m) => [m.role, m.content])).toEqual([
                ["user", "Done"],
                ["assistant", "Got it, marked done."],
            ])
        } finally {
            await run.cleanup()
        }
    })

    test("pass: allowFrom decides as before", async () => {
        const run = await booted({
            claim: [ASSIGNEE],
            answer: { status: 200, body: { action: "pass" } },
        })
        try {
            await run.say("What is the address?")
            expect(run.hookCalls().length).toBe(1)
            expect(run.of("agent.channel.rejected").length).toBe(1)
            expect(run.of("agent.channel.error")).toEqual([])
            expect(run.sent).toEqual([])
        } finally {
            await run.cleanup()
        }
    })

    test("a hook that does not answer in time passes, and says so", async () => {
        const run = await booted({ claim: [ASSIGNEE], answer: "hang" })
        try {
            await run.say("Done")
            const errors = run.of("agent.channel.error")
            expect(errors.length).toBe(1)
            expect((errors[0]?.data as { code?: string } | undefined)?.code).toBe(
                "channel_claim_failed",
            )
            expect(run.of("agent.channel.rejected").length).toBe(1)
        } finally {
            await run.cleanup()
        }
    })

    test("a bad answer passes, and says so", async () => {
        const run = await booted({ claim: [ASSIGNEE], answer: { status: 500, body: {} } })
        try {
            await run.say("Done")
            expect(run.of("agent.channel.error").length).toBe(1)
            expect(run.of("agent.channel.rejected").length).toBe(1)
        } finally {
            await run.cleanup()
        }
    })

    test("a sender not on the claim list is never offered", async () => {
        const run = await booted({
            claim: [ASSIGNEE],
            answer: { status: 200, body: { action: "handled" } },
        })
        try {
            await run.say("hello", "15551234567")
            expect(run.hookCalls()).toEqual([])
            expect(run.of("agent.channel.rejected").length).toBe(1)
        } finally {
            await run.cleanup()
        }
    })

    test("no subscription listing the hook: nothing is asked", async () => {
        const run = await booted({
            claim: ["*"],
            subscribe: false,
            answer: { status: 200, body: { action: "handled" } },
        })
        try {
            await run.say("Done")
            expect(run.hookCalls()).toEqual([])
            expect(run.of("agent.channel.claimed")).toEqual([])
        } finally {
            await run.cleanup()
        }
    })

    test("a replayed message is refused as a duplicate before the hook", async () => {
        const run = await booted({
            claim: [ASSIGNEE],
            answer: { status: 200, body: { action: "handled" } },
        })
        try {
            await run.say("Done", ASSIGNEE, "same")
            await run.say("Done", ASSIGNEE, "same")
            expect(run.hookCalls().length).toBe(1)
            const rejected = run.of("agent.channel.rejected")
            expect(rejected.length).toBe(1)
            expect((rejected[0]?.data as { reason?: string } | undefined)?.reason).toBe("duplicate")
        } finally {
            await run.cleanup()
        }
    })
})
