/**
 * `channels[].maxAgeMs`: what piled up while a channel was down is not answered late (VelaCrew
 * Issue 19, 2026-12-08: WhatsApp reconnected and answered messages from hours before).
 *
 * Booted rather than unit-tested, like `channel-claim.test.ts`: the field has to travel from the
 * manifest through the binding into the `Inbox`, and a test on the inbox alone passes with that
 * wire cut. A turn is detected by its model call, which is the cost being avoided.
 */

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "../src/brand.ts"
import type { ChannelHost } from "../src/channels/channel.ts"
import { Inbox } from "../src/channels/inbox.ts"
import { EventBus } from "../src/events/bus.ts"
import type { AnyEvent } from "../src/events/types.ts"
import type { ChannelFactory } from "../src/runtime/channels.ts"
import { Runtime } from "../src/runtime/runtime.ts"
import { describe, expect, test } from "./_harness.ts"

const TEN_MINUTES = 600_000

function stub(report: (host: ChannelHost) => void): ChannelFactory {
    return (context) => ({
        id: context.id,
        type: "stub",
        limits: { maxMessageChars: 4096, idempotentSend: false },
        start: async (host: ChannelHost) => {
            report(host)
        },
        stop: async () => {},
        send: async () => ({ ok: true as const, providerMessageId: "1" }),
    })
}

async function booted(maxAgeMs?: number) {
    const dir = mkdtempSync(join(tmpdir(), "channel-max-age-"))
    const field = maxAgeMs === undefined ? "" : `\n    maxAgeMs: ${maxAgeMs}`
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: aging
model:
  main:
    id: test-model
    baseUrl: https://example.invalid/v1
    apiKeyEnv: MODEL_API_KEY
channels:
  - type: stub
    id: wa
    allowFrom: ["*"]${field}
`,
        "utf8",
    )
    const events: AnyEvent[] = []
    let modelCalls = 0
    let host: ChannelHost | undefined
    const bus = new EventBus({ runtimeId: "rt_test" })
    bus.on("*", (event) => {
        events.push(event)
    })
    const fetch = async (): Promise<Response> => {
        modelCalls += 1
        return new Response("no model here", { status: 500 })
    }
    const runtime = await Runtime.create({
        agents: [join(dir, "agent.yaml")],
        env: { MODEL_API_KEY: "test-key" },
        bus,
        fetch,
        channels: { stub: stub((h) => (host = h)) },
        startChannels: true,
    })
    if (host === undefined) throw new Error("the stub never started")
    const live = host
    return {
        runtime,
        events,
        modelCalls: () => modelCalls,
        say: async (agoMs: number) => {
            live.receive({
                peerId: "8801711223344",
                senderHandle: "8801711223344",
                text: "are you there?",
                providerMessageId: `m${Math.random()}`,
                receivedAt: new Date(Date.now() - agoMs).toISOString(),
            })
            await new Promise((resolve) => setTimeout(resolve, 150))
        },
    }
}

const rejected = (events: AnyEvent[]) =>
    events.filter((event) => event.type === "agent.channel.rejected").map((event) => event.data)

describe("a channel with maxAgeMs", () => {
    test("an old message gets no turn and is reported as stale", async () => {
        const { runtime, events, modelCalls, say } = await booted(TEN_MINUTES)
        await say(2 * 3_600_000)
        expect(modelCalls()).toBe(0)
        const [refusal] = rejected(events)
        expect(refusal?.reason).toBe("stale")
        expect(refusal?.sender).toBe("8801711223344")
        expect(String(refusal?.detail)).toContain("maxAgeMs")
        await runtime.stop()
    })

    test("a message within the window is answered", async () => {
        const { runtime, events, modelCalls, say } = await booted(TEN_MINUTES)
        await say(60_000)
        expect(modelCalls()).toBeGreaterThan(0)
        expect(rejected(events).length).toBe(0)
        await runtime.stop()
    })
})

describe("a channel without maxAgeMs", () => {
    test("answers a message however old, as before", async () => {
        const { runtime, events, modelCalls, say } = await booted()
        await say(3 * 86_400_000)
        expect(modelCalls()).toBeGreaterThan(0)
        expect(rejected(events).length).toBe(0)
        await runtime.stop()
    })
})

describe("the age is the provider's timestamp against now", () => {
    const inbox = new Inbox({ channelId: "wa", channelType: "stub", maxAgeMs: TEN_MINUTES })
    const sentAgo = (ms: number) => ({
        peerId: "p",
        text: "hi",
        receivedAt: new Date(1_000_000_000_000 - ms).toISOString(),
    })

    test("exactly at the limit is still answered; past it is not", () => {
        expect(inbox.stale(sentAgo(TEN_MINUTES), 1_000_000_000_000)).toBeUndefined()
        expect(inbox.stale(sentAgo(TEN_MINUTES + 1000), 1_000_000_000_000)?.kind).toBe("stale")
    })

    test("a timestamp ahead of now (a phone's clock) counts as new", () => {
        expect(inbox.stale(sentAgo(-3_600_000), 1_000_000_000_000)).toBeUndefined()
    })
})
