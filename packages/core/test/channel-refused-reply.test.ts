/**
 * `channels[].refusedReply`: a sender `allowFrom` refuses is told so, once (VelaCrew PL-18,
 * 2026-12-08: a stranger heard nothing and could not tell a refusal from a bot that was down).
 *
 * Booted, like `channel-max-age.test.ts`: the field travels from the manifest through the binding
 * to the outbox, and only a send at the transport proves the whole wire.
 */

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "../src/brand.ts"
import type { ChannelHost, OutboundMessage } from "../src/channels/channel.ts"
import { EventBus } from "../src/events/bus.ts"
import type { AnyEvent } from "../src/events/types.ts"
import type { ChannelFactory } from "../src/runtime/channels.ts"
import { Runtime } from "../src/runtime/runtime.ts"
import { describe, expect, test } from "./_harness.ts"

const SORRY = "Sorry, I only answer people my owner has approved."

async function booted(refusedReply?: string, store?: string) {
    const dir = mkdtempSync(join(tmpdir(), "channel-refused-reply-"))
    const field = refusedReply === undefined ? "" : `\n    refusedReply: "${refusedReply}"`
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: gatekeeper
model:
  main:
    id: test-model
    baseUrl: https://example.invalid/v1
    apiKeyEnv: MODEL_API_KEY
channels:
  - type: stub
    id: tg
    allowFrom: ["@owner"]${field}
`,
        "utf8",
    )
    const events: AnyEvent[] = []
    const sent: OutboundMessage[] = []
    let modelCalls = 0
    let host: ChannelHost | undefined
    const bus = new EventBus({ runtimeId: "rt_test" })
    bus.on("*", (event) => {
        events.push(event)
    })
    const stub: ChannelFactory = (context) => ({
        id: context.id,
        type: "stub",
        limits: { maxMessageChars: 4096, idempotentSend: false },
        start: async (h: ChannelHost) => {
            host = h
        },
        stop: async () => {},
        send: async (message: OutboundMessage) => {
            sent.push(message)
            return { ok: true as const, providerMessageId: `s${sent.length}` }
        },
    })
    const runtime = await Runtime.create({
        agents: [join(dir, "agent.yaml")],
        env: { MODEL_API_KEY: "test-key" },
        bus,
        fetch: async () => {
            modelCalls += 1
            return new Response("no model here", { status: 500 })
        },
        channels: { stub },
        startChannels: true,
        ...(store === undefined ? {} : { store }),
    })
    if (host === undefined) throw new Error("the stub never started")
    const live = host
    return {
        runtime,
        events,
        sent,
        modelCalls: () => modelCalls,
        say: async (from: {
            peerId: string
            senderHandle?: string
            senderName?: string
            group?: boolean
        }) => {
            live.receive({
                ...from,
                text: "hello?",
                providerMessageId: `m${Math.random()}`,
                receivedAt: new Date().toISOString(),
            })
            await new Promise((resolve) => setTimeout(resolve, 150))
        },
    }
}

describe("a channel with refusedReply", () => {
    test("a refused sender is told once, at their chat id, and no turn runs", async () => {
        const { runtime, events, sent, modelCalls, say } = await booted(SORRY)
        await say({ peerId: "4242", senderHandle: "@stranger" })
        await say({ peerId: "4242", senderHandle: "@stranger" })
        expect(modelCalls()).toBe(0)
        expect(sent.length).toBe(1)
        expect(sent[0]?.recipient).toBe("4242")
        expect(sent[0]?.text).toBe(SORRY)
        const refusals = events.filter((e) => e.type === "agent.channel.rejected")
        expect(refusals.length).toBe(2)
        await runtime.stop()
    })

    test("the refusal names the sender as they named themselves, when they did", async () => {
        const { runtime, events, say } = await booted(SORRY)
        await say({ peerId: "4242", senderHandle: "@stranger", senderName: "Rahim" })
        await say({ peerId: "4343", senderHandle: "@nameless" })
        const data = events
            .filter((e) => e.type === "agent.channel.rejected")
            .map((e) => e.data as { sender: string; senderName?: string })
        expect(data[0]?.senderName).toBe("Rahim")
        expect((data[0] as { peerId?: string } | undefined)?.peerId).toBe("4242")
        expect(data[1] !== undefined && "senderName" in data[1]).toBe(false)
        await runtime.stop()
    })

    test("once holds across a restart: the outbox's unique key remembers it", async () => {
        const store = join(mkdtempSync(join(tmpdir(), "refused-store-")), "store.db")
        const first = await booted(SORRY, store)
        await first.say({ peerId: "4242", senderHandle: "@stranger" })
        await first.runtime.stop()
        const second = await booted(SORRY, store)
        await second.say({ peerId: "4242", senderHandle: "@stranger" })
        expect(first.sent.length).toBe(1)
        expect(second.sent.length).toBe(0)
        await second.runtime.stop()
    })

    test("each refused chat gets its own one reply", async () => {
        const { runtime, sent, say } = await booted(SORRY)
        await say({ peerId: "4242", senderHandle: "@stranger" })
        await say({ peerId: "5353", senderHandle: "@another" })
        expect(sent.map((m) => m.recipient)).toEqual(["4242", "5353"])
        await runtime.stop()
    })

    test("a group is never told", async () => {
        const { runtime, sent, say } = await booted(SORRY)
        await say({ peerId: "-100777", senderHandle: "@stranger", group: true })
        expect(sent.length).toBe(0)
        await runtime.stop()
    })

    test("an approved sender gets a turn, not the refusal", async () => {
        const { runtime, sent, modelCalls, say } = await booted(SORRY)
        await say({ peerId: "1111", senderHandle: "@owner" })
        expect(modelCalls()).toBeGreaterThan(0)
        expect(sent.some((m) => m.text === SORRY)).toBe(false)
        await runtime.stop()
    })
})

describe("a channel without refusedReply", () => {
    test("says nothing to a refused sender, as before", async () => {
        const { runtime, events, sent, say } = await booted()
        await say({ peerId: "4242", senderHandle: "@stranger" })
        expect(sent.length).toBe(0)
        expect(events.some((e) => e.type === "agent.channel.rejected")).toBe(true)
        await runtime.stop()
    })
})
