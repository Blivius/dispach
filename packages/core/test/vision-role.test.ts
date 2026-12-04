/**
 * `model.vision` reads images for a role that cannot (decision 19.3): Amazon Ergo is text-only, and a
 * photo sent to an agent on it was refused outright.
 *
 * Asserted on the request bodies at the end of the pipeline — the main model's request must carry
 * the description and no image — because a field threaded through `send` can be dropped by a spread
 * while every layer's own test stays green (root CLAUDE.md).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "../src/brand.ts"
import type { ChannelHost } from "../src/channels/channel.ts"
import { EventBus } from "../src/events/bus.ts"
import type { AnyEvent } from "../src/events/types.ts"
import { readImages } from "../src/media/image-input.ts"
import type { FetchLike } from "../src/model/provider.ts"
import type { ChannelFactory } from "../src/runtime/channels.ts"
import { Runtime } from "../src/runtime/runtime.ts"
import { describe, expect, test } from "./_harness.ts"

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const SEEN = "A receipt from Tesco, total £12.40."

function agent(vision: boolean): string {
    const dir = mkdtempSync(join(tmpdir(), "vision-role-"))
    mkdirSync(join(dir, "files"), { recursive: true })
    writeFileSync(join(dir, "files", "shot.png"), PNG)
    const role = vision
        ? `
  vision:
    id: gpt-4o-mini
    baseUrl: https://vision.example.com/v1
    apiKeyEnv: MODEL_API_KEY`
        : ""
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: test
model:
  main:
    id: llama3.1:8b
    baseUrl: https://api.example.com/v1
    apiKeyEnv: MODEL_API_KEY${role}
channels:
  - type: stub
    id: tg
    allowFrom: ["*"]
`,
    )
    return dir
}

/** The vision endpoint describes; the main one answers. `visionFails` makes the first a 500. */
function recorder(visionFails = false) {
    const main: string[] = []
    const vision: string[] = []
    const fetch: FetchLike = async (url, init) => {
        const body = String(init?.body ?? "")
        const fromVision = String(url).startsWith("https://vision.example.com")
        ;(fromVision ? vision : main).push(body)
        if (fromVision && visionFails) return new Response("down", { status: 500 })
        const text = fromVision ? SEEN : "It cost £12.40."
        const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
        return new Response(`${frame}data: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
        })
    }
    return { main, vision, fetch }
}

describe("model.vision", () => {
    test("an API turn: the vision role describes, the blind main model gets text only", async () => {
        const dir = agent(true)
        const { main, vision, fetch } = recorder()
        const events: AnyEvent[] = []
        const bus = new EventBus({ runtimeId: "rt_test" })
        bus.on("*", (event) => {
            events.push(event)
        })
        const runtime = await Runtime.create({
            agents: [join(dir, "agent.yaml")],
            env: { MODEL_API_KEY: "k" },
            fetch,
            bus,
        })
        try {
            const test = runtime.agent("test")
            expect(test?.refusesImages()).toBeUndefined()
            const images = await readImages(dir, [{ path: "files/shot.png" }])
            await test?.send("how much was it?", { sessionKey: "api:v", images })

            expect(vision.length).toBe(1)
            expect(vision[0]).toContain("image_url")
            expect(main.length).toBe(1)
            expect(main[0]).toContain(`[Image 1: ${SEEN}]`)
            expect(main[0]).toContain("how much was it?")
            expect(main[0]).not.toContain("image_url")
            // The vision call is an ordinary, billable model call.
            const results = events.filter((event) => event.type === "model.result")
            expect(results.map((event) => (event.data as { model: string }).model).sort()).toEqual([
                "gpt-4o-mini",
                "llama3.1:8b",
            ])
        } finally {
            await runtime.stop()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    test("a vision role that fails refuses the way a blind agent always did", async () => {
        const dir = agent(true)
        const { main, fetch } = recorder(true)
        const runtime = await Runtime.create({
            agents: [join(dir, "agent.yaml")],
            env: { MODEL_API_KEY: "k" },
            fetch,
        })
        try {
            const images = await readImages(dir, [{ path: "files/shot.png" }])
            let code: string | undefined
            try {
                await runtime.agent("test")?.send("how much?", { sessionKey: "api:f", images })
            } catch (error) {
                code = (error as { code?: string }).code
            }
            expect(code).toBe("model_no_vision")
            expect(main.length).toBe(0)
        } finally {
            await runtime.stop()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    test("no vision role: refused as before", async () => {
        const dir = agent(false)
        const { fetch } = recorder()
        const runtime = await Runtime.create({
            agents: [join(dir, "agent.yaml")],
            env: { MODEL_API_KEY: "k" },
            fetch,
        })
        try {
            expect(runtime.agent("test")?.refusesImages()?.code).toBe("model_no_vision")
        } finally {
            await runtime.stop()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    test("a channel photo: described, then the turn runs on text", async () => {
        const dir = agent(true)
        const { main, vision, fetch } = recorder()
        let host: ChannelHost | undefined
        const sent: string[] = []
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
                return { ok: true as const, providerMessageId: String(sent.length) }
            },
        })
        const runtime = await Runtime.create({
            agents: [join(dir, "agent.yaml")],
            env: { MODEL_API_KEY: "k" },
            fetch,
            channels: { stub },
            startChannels: true,
        })
        try {
            host?.receive({
                peerId: "42",
                text: "what is this?",
                images: [{ fetch: async () => PNG }],
                receivedAt: new Date().toISOString(),
            })
            await new Promise((resolve) => setTimeout(resolve, 200))
            expect(vision.length).toBe(1)
            expect(main.length).toBe(1)
            expect(main[0]).toContain(`[Image 1: ${SEEN}]`)
            expect(main[0]).not.toContain("image_url")
            expect(sent).toEqual(["It cost £12.40."])
        } finally {
            await runtime.stop()
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
