/**
 * Voice notes in and photos out, against a fake Bot API that records what it was sent.
 */

import { describe, expect, test } from "bun:test"
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentFiles, type ChannelHost, commandReach, type RawInbound } from "@dispach/core"
import { TelegramApi } from "../src/api.ts"
import { telegramChannel } from "../src/index.ts"
import { TelegramTransport } from "../src/transport.ts"

const TOKEN = "123456:AAtest-token-never-real"

function bot() {
    const calls: { url: string; body: RequestInit["body"] }[] = []
    const fetchLike = async (input: string, init?: RequestInit): Promise<Response> => {
        calls.push({ url: input, body: init?.body })
        if (input.endsWith("/getFile")) {
            return Response.json({ ok: true, result: { file_path: "voice/file_7.oga" } })
        }
        if (input.includes("/file/bot")) return new Response(new Uint8Array([1, 2, 3]))
        return Response.json({ ok: true, result: { message_id: 9, chat: { id: 1 }, date: 0 } })
    }
    const transport = new TelegramTransport({
        id: "tg",
        token: TOKEN,
        mode: "webhook",
        webhookUrl: "https://bot.test/hook",
        api: new TelegramApi({ token: TOKEN, fetch: fetchLike }),
    })
    const received: RawInbound[] = []
    const host = {
        receive: (message: RawInbound) => received.push(message),
        status: () => {},
        error: () => {},
    } as unknown as ChannelHost
    return { transport, host, received, calls }
}

describe("Telegram media", () => {
    test("a voice note arrives as audio, and is downloaded only when asked", async () => {
        const { transport, host, received, calls } = bot()
        await transport.start(host)
        await transport.webhook({
            headers: {},
            body: {
                update_id: 1,
                message: {
                    message_id: 5,
                    from: { id: 42, is_bot: false, first_name: "Ada" },
                    chat: { id: 42, type: "private" },
                    date: 1_700_000_000,
                    voice: { file_id: "F1", duration: 3, mime_type: "audio/ogg", file_size: 900 },
                },
            },
        })
        expect(received).toHaveLength(1)
        const audio = received[0]?.audio
        expect(received[0]?.text).toBe("")
        expect(audio?.durationS).toBe(3)
        expect(audio?.sizeBytes).toBe(900)
        expect(calls.some((call) => call.url.endsWith("/getFile"))).toBe(false)

        const bytes = await audio?.fetch(new AbortController().signal)
        expect([...(bytes ?? [])]).toEqual([1, 2, 3])
        expect(calls.at(-1)?.url).toBe(`https://api.telegram.org/file/bot${TOKEN}/voice/file_7.oga`)
    })

    test("a photo arrives as its largest size that fits, with its caption, downloaded only when asked", async () => {
        const { transport, host, received, calls } = bot()
        await transport.start(host)
        const before = calls.length
        await transport.webhook({
            headers: {},
            body: {
                update_id: 2,
                message: {
                    message_id: 6,
                    from: { id: 42, is_bot: false, first_name: "Ada" },
                    chat: { id: 42, type: "private" },
                    date: 1_700_000_000,
                    caption: "what is this?",
                    photo: [
                        { file_id: "small", width: 90, height: 90, file_size: 1_000 },
                        { file_id: "large", width: 1280, height: 1280, file_size: 200_000 },
                        { file_id: "huge", width: 9000, height: 9000, file_size: 9_000_000 },
                    ],
                },
            },
        })
        expect(received).toHaveLength(1)
        expect(received[0]?.text).toBe("what is this?")
        const images = received[0]?.images ?? []
        expect(images.map((image) => image.sizeBytes)).toEqual([200_000])
        expect(calls.length).toBe(before)

        await images[0]?.fetch(new AbortController().signal)
        expect(String(calls.find((call) => call.url.endsWith("/getFile"))?.body)).toContain("large")
    })

    test("an uncaptioned photo is still a message, and so is an uncaptioned file (decision 20.13)", async () => {
        const { transport, host, received } = bot()
        await transport.start(host)
        const send = (update_id: number, extra: object) =>
            transport.webhook({
                headers: {},
                body: {
                    update_id,
                    message: {
                        message_id: update_id,
                        from: { id: 42, is_bot: false, first_name: "Ada" },
                        chat: { id: 42, type: "private" },
                        date: 1_700_000_000,
                        ...extra,
                    },
                },
            })
        await send(3, { document: { file_id: "D", mime_type: "image/png", file_size: 10 } })
        await send(4, {
            document: {
                file_id: "P",
                file_name: "quote.pdf",
                mime_type: "application/pdf",
                file_size: 2048,
            },
        })
        expect(received.map((message) => message.images?.length)).toEqual([1, undefined])
        expect(received[0]?.files).toBeUndefined()
        const [file] = received[1]?.files ?? []
        expect(file?.name).toBe("quote.pdf")
        expect(file?.mimeType).toBe("application/pdf")
        expect(file?.sizeBytes).toBe(2048)
    })

    test("a file is downloaded only when asked, through getFile", async () => {
        const { transport, host, received, calls } = bot()
        await transport.start(host)
        await transport.webhook({
            headers: {},
            body: {
                update_id: 9,
                message: {
                    message_id: 9,
                    from: { id: 42, is_bot: false, first_name: "Ada" },
                    chat: { id: 42, type: "private" },
                    date: 1_700_000_000,
                    caption: "the quote",
                    document: { file_id: "DOC9", file_name: "q.docx" },
                },
            },
        })
        expect(received[0]?.text).toBe("the quote")
        expect(calls.some((call) => call.url.endsWith("/getFile"))).toBe(false)
        const bytes = await received[0]?.files?.[0]?.fetch(new AbortController().signal)
        expect([...(bytes ?? [])]).toEqual([1, 2, 3])
        expect(String(calls.find((call) => call.url.endsWith("/getFile"))?.body)).toContain("DOC9")
    })

    test("an attachment is sent as a photo in the thread, with the chunk's text as its caption", async () => {
        const { transport, calls } = bot()
        const dir = mkdtempSync(join(tmpdir(), "tg-media-"))
        const path = join(dir, "cube.png")
        writeFileSync(path, new Uint8Array([0x89, 0x50]))
        const result = await transport.send({
            channelId: "tg",
            recipient: "-1001",
            text: "",
            thread: "12",
            attachment: { path, mimeType: "image/png" },
            idempotencyKey: "k",
            chunkIndex: 1,
            chunkTotal: 2,
        })
        expect(result).toEqual({ ok: true, providerMessageId: "9" })
        const call = calls.at(-1)
        expect(call?.url.endsWith("/sendPhoto")).toBe(true)
        const form = call?.body as FormData
        expect(form.get("chat_id")).toBe("-1001")
        expect(form.get("message_thread_id")).toBe("12")
        expect((form.get("photo") as File).name).toBe("cube.png")
        // An empty caption is not sent: Telegram would render it as a blank line under the photo.
        expect(form.has("caption")).toBe(false)
    })

    test("an audio attachment goes out as a voice note, not a photo or a file (pilot.15)", async () => {
        const { transport, calls } = bot()
        const dir = mkdtempSync(join(tmpdir(), "tg-media-"))
        const path = join(dir, "reply.ogg")
        writeFileSync(path, new Uint8Array([0x4f, 0x67, 0x67, 0x53]))
        const result = await transport.send({
            channelId: "tg",
            recipient: "42",
            text: "",
            attachment: { path, mimeType: "audio/ogg; codecs=opus" },
            idempotencyKey: "k",
            chunkIndex: 0,
            chunkTotal: 1,
        })
        expect(result).toEqual({ ok: true, providerMessageId: "9" })
        const call = calls.at(-1)
        expect(call?.url.endsWith("/sendVoice")).toBe(true)
        const form = call?.body as FormData
        expect((form.get("voice") as File).name).toBe("reply.ogg")
        expect(transport.limits.voiceNotes).toBe(true)
    })
})

describe("an attachment that became a link", () => {
    test("is sent only where the agent's commands are not confined", async () => {
        const own = mkdtempSync(join(tmpdir(), "tg-own-"))
        const secret = join(mkdtempSync(join(tmpdir(), "tg-other-")), "secret.png")
        writeFileSync(secret, "theirs")
        const path = join(own, "cube.png")
        symlinkSync(secret, path)
        const sent: string[] = []
        const send = (confine: boolean, mimeType: string) =>
            telegramChannel({
                id: "tg",
                agentId: "a",
                dir: own,
                env: { T: TOKEN },
                config: { tokenEnv: "T" },
                ...(confine ? { files: agentFiles(commandReach({ confine: "agent" }, own)) } : {}),
            }).send({
                channelId: "tg",
                recipient: "42",
                text: "",
                attachment: { path, mimeType },
                idempotencyKey: "k",
                chunkIndex: 0,
                chunkTotal: 1,
            })
        const real = globalThis.fetch
        globalThis.fetch = (async (url: string) => {
            sent.push(url)
            return Response.json({ ok: true, result: { message_id: 9, chat: { id: 1 }, date: 0 } })
        }) as unknown as typeof fetch
        try {
            for (const mimeType of ["image/png", "audio/ogg"]) {
                const result = await send(true, mimeType)
                expect(result).toMatchObject({
                    ok: false,
                    retryable: false,
                    error: { code: "link_leads_outside" },
                })
            }
            expect(sent).toEqual([])
            expect((await send(false, "image/png")).ok).toBe(true)
            expect(sent).toHaveLength(1)
        } finally {
            globalThis.fetch = real
        }
    })
})
