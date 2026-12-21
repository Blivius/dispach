/**
 * Files sent on a channel (decision 20.13, VelaCrew PL-15, 2026-12-08: a PDF sent on WhatsApp or
 * Telegram never reached the agent). Saved under `inbox/<date>/` in the workspace, read into the
 * turn's input.
 *
 * Booted, like `channel-max-age.test.ts`: the file travels from the transport through the gate to
 * the turn, and what the model was sent is the proof.
 */

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "../src/brand.ts"
import type { ChannelHost, InboundFile, OutboundMessage } from "../src/channels/channel.ts"
import { type DocumentReader, safeFileName, sizeLabel } from "../src/channels/documents.ts"
import { EventBus } from "../src/events/bus.ts"
import type { AnyEvent } from "../src/events/types.ts"
import type { ChannelFactory } from "../src/runtime/channels.ts"
import { Runtime } from "../src/runtime/runtime.ts"
import { afterEach, describe, expect, test } from "./_harness.ts"

/** `channel_message_failed` is a fault the hub caught: an assertion thrown in a stub lands there too. */
const faults: AnyEvent[] = []
afterEach(() => {
    expect(faults.splice(0)).toEqual([])
})

const DAY = "2026-12-08"
const bytesOf = (text: string) => new TextEncoder().encode(text)

async function booted(documentReader?: DocumentReader) {
    const dir = mkdtempSync(join(tmpdir(), "channel-files-"))
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: reader
model:
  main:
    id: test-model
    baseUrl: https://example.invalid/v1
    apiKeyEnv: MODEL_API_KEY
channels:
  - type: stub
    id: wa
    allowFrom: ["*"]
`,
        "utf8",
    )
    const events: AnyEvent[] = []
    const sent: OutboundMessage[] = []
    const prompts: string[] = []
    let host: ChannelHost | undefined
    const bus = new EventBus({ runtimeId: "rt_test" })
    bus.on("*", (event) => {
        events.push(event)
        if (event.type === "agent.channel.error" && event.data.code === "channel_message_failed")
            faults.push(event)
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
        fetch: async (_url, init) => {
            prompts.push(String(init?.body ?? ""))
            return new Response("no model here", { status: 500 })
        },
        channels: { stub },
        startChannels: true,
        ...(documentReader === undefined ? {} : { documentReader }),
    })
    if (host === undefined) throw new Error("the stub never started")
    const live = host
    return {
        runtime,
        events,
        sent,
        workspace: join(dir, "workspace"),
        prompt: () => prompts.join("\n"),
        send: async (files: InboundFile[], text = "") => {
            live.receive({
                peerId: "8801711223344",
                senderHandle: "8801711223344",
                text,
                files,
                providerMessageId: `m${Math.random()}`,
                receivedAt: `${DAY}T09:30:00.000Z`,
            })
            await new Promise((resolve) => setTimeout(resolve, 200))
        },
    }
}

const file = (name: string, content: string, mimeType?: string): InboundFile => ({
    name,
    ...(mimeType === undefined ? {} : { mimeType }),
    fetch: async () => bytesOf(content),
})

const pdfReader: DocumentReader = {
    read: async (input) =>
        input.name.endsWith(".pdf")
            ? `the PDF's words, ${input.bytes.byteLength} bytes`
            : undefined,
}

describe("a file sent on a channel", () => {
    test("a text file is saved under inbox/<date>/ and its whole text reaches the turn", async () => {
        const { runtime, workspace, prompt, send } = await booted()
        await send([file("notes.md", "Buy milk.\nCall the plumber.")], "see my notes")
        const saved = join(workspace, "inbox", DAY, "notes.md")
        expect(readFileSync(saved, "utf8")).toBe("Buy milk.\nCall the plumber.")
        expect(prompt()).toContain(`saved to inbox/${DAY}/notes.md`)
        expect(prompt()).toContain("Call the plumber.")
        expect(prompt()).toContain("see my notes")
        await runtime.stop()
    })

    test("a PDF is read by the host's reader, and a file with no caption still gets a turn", async () => {
        const { runtime, workspace, prompt, send } = await booted(pdfReader)
        await send([file("report.pdf", "%PDF-1.4 fake", "application/pdf")])
        expect(existsSync(join(workspace, "inbox", DAY, "report.pdf"))).toBe(true)
        expect(prompt()).toContain("the PDF's words, 13 bytes")
        expect(prompt()).toContain("[End of report.pdf]")
        await runtime.stop()
    })

    test("without a reader a PDF is saved and the turn is told its text was not read", async () => {
        const { runtime, workspace, prompt, send } = await booted()
        await send([file("report.pdf", "%PDF-1.4 fake", "application/pdf")])
        expect(existsSync(join(workspace, "inbox", DAY, "report.pdf"))).toBe(true)
        expect(prompt()).toContain("can't be read here")
        await runtime.stop()
    })

    test("a reader that fails is reported, and the turn still runs, told why", async () => {
        const { runtime, events, prompt, send } = await booted({
            read: async () => {
                throw new Error("bad xref")
            },
        })
        await send([file("broken.pdf", "%PDF-", "application/pdf")])
        expect(prompt()).toContain("could not be read")
        const error = events.find((e) => e.type === "agent.channel.error")
        expect(error?.data.code).toBe("file_unreadable")
        // The chat it is about, as the other file errors name it.
        expect(error?.data.peerId).toBe("8801711223344")
        await runtime.stop()
    })

    test("a scan with no text says so", async () => {
        const { runtime, prompt, send } = await booted({ read: async () => "  \n " })
        await send([file("scan.pdf", "%PDF-", "application/pdf")])
        expect(prompt()).toContain("may be a scan")
        await runtime.stop()
    })

    test("a second file with the same name that day is saved beside the first", async () => {
        const { runtime, workspace, send } = await booted()
        await send([file("list.txt", "one")])
        await send([file("list.txt", "two")])
        const second = join(workspace, "inbox", DAY, "list (2).txt")
        // The second message waits behind the first turn in its session's queue.
        for (let i = 0; i < 50 && !existsSync(second); i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 100))
        }
        expect(readFileSync(join(workspace, "inbox", DAY, "list.txt"), "utf8")).toBe("one")
        expect(readFileSync(join(workspace, "inbox", DAY, "list (2).txt"), "utf8")).toBe("two")
        await runtime.stop()
    })

    test("over 20 MB is refused from the provider's size: never fetched, sender told, no turn", async () => {
        const { runtime, events, sent, prompt, send } = await booted(pdfReader)
        let fetched = false
        await send([
            {
                name: "huge.pdf",
                sizeBytes: 21 * 1024 * 1024,
                fetch: async () => {
                    fetched = true
                    return bytesOf("x")
                },
            },
        ])
        expect(fetched).toBe(false)
        expect(prompt()).toBe("")
        expect(sent[0]?.text).toContain("over 20 MB,")
        const error = events.find((e) => e.type === "agent.channel.error")
        expect(error?.data.code).toBe("file_too_large")
        // The chat it is about, for an embedder that can't split a session key with colons in its id.
        expect(typeof error?.data.peerId).toBe("string")
        await runtime.stop()
    })

    test("a download that fails tells the sender and runs no turn", async () => {
        const { runtime, sent, prompt, send } = await booted()
        await send([
            {
                name: "a.txt",
                fetch: async () => {
                    throw new Error("media key expired")
                },
            },
        ])
        expect(prompt()).toBe("")
        expect(sent[0]?.text).toBe("I couldn't open that file. Could you send it again?")
        await runtime.stop()
    })
})

describe("a received file's name", () => {
    test("keeps only the last path segment and no reserved characters", () => {
        expect(safeFileName("../../etc/passwd", undefined)).toBe("passwd")
        expect(safeFileName("C:\\Users\\me\\q3:report?.pdf", undefined)).toBe("q3report.pdf")
    })

    test("an empty or dot-only name takes its type's extension", () => {
        expect(safeFileName(undefined, "application/pdf")).toBe("file.pdf")
        expect(safeFileName("..", undefined)).toBe("file")
    })

    test("a long name is cut to 120 characters with its extension kept", () => {
        const name = safeFileName(`${"a".repeat(300)}.docx`, undefined)
        expect(name.length).toBe(120)
        expect(name.endsWith(".docx")).toBe(true)
    })
})

describe("sizeLabel", () => {
    test("a whole number of megabytes has no .0, a fraction keeps one place", () => {
        expect(sizeLabel(20 * 1024 * 1024)).toBe("20 MB")
        expect(sizeLabel(2.1 * 1024 * 1024)).toBe("2.1 MB")
        expect(sizeLabel(340 * 1024)).toBe("340 KB")
        expect(sizeLabel(12)).toBe("12 bytes")
    })
})
