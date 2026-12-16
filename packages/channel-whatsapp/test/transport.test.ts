/**
 * The WhatsApp transport, with Baileys injected. **Nothing here reaches WhatsApp.**
 *
 * The parts worth testing are the ones a live pairing would make hardest to reach: the QR becoming
 * `needs_input`, a `loggedOut` close wiping the session, an ordinary close reconnecting, and the
 * message mapping. Every one of those is a state transition on an event stream, so a fake socket
 * that emits the events is a *better* test than a real pairing, which can only be driven by hand.
 *
 * It also runs the conformance suite directly. `packages/cli/test/plugin-conformance.test.ts`
 * iterates `BUILT_IN_PLUGINS`, and this plugin is deliberately in neither that table nor the
 * binary — so it would be the one plugin the suite skips.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    agentFiles,
    type ChannelHost,
    type ChannelInput,
    type ChannelStatus,
    commandReach,
    isLinkRefusal,
} from "@dispach/core"
import { conformance } from "@dispach/core/testing"
import plugin, { allowFromProblem, whatsappChannel } from "../src/index.ts"
import {
    agentMessageId,
    type BaileysApi,
    type ConnectionUpdate,
    currentWebVersion,
    isAgentMessageId,
    jidOf,
    type MessagesUpsert,
    numberOf,
    toInbound,
    type WhatsAppSocket,
    withPhoneJids,
} from "../src/transport.ts"

const dirs: string[] = []
let authDir = ""

beforeEach(() => {
    authDir = join(mkdtempSync(join(tmpdir(), "wa-")), "session")
    dirs.push(authDir)
})
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Recorded {
    readonly status: ChannelStatus
    readonly detail?: string
    readonly input?: ChannelInput
}

function recorder(): {
    host: ChannelHost
    states: Recorded[]
    received: unknown[]
    errors: unknown[]
} {
    const states: Recorded[] = []
    const received: unknown[] = []
    const errors: unknown[] = []
    const host = {
        receive: (message: unknown) => received.push(message),
        status: (status: ChannelStatus, detail?: string, input?: ChannelInput) =>
            states.push({
                status,
                ...(detail === undefined ? {} : { detail }),
                ...(input === undefined ? {} : { input }),
            }),
        error: (detail: unknown) => errors.push(detail),
    } as unknown as ChannelHost
    return { host, states, received, errors }
}

/** A socket whose events a test drives by hand. One connection attempt per `connect` call. */
function fakeBaileys(lids: Record<string, string> = {}): {
    api: BaileysApi
    connects: number
    emit: (update: ConnectionUpdate) => void
    deliver: (upsert: MessagesUpsert) => void
    saveCreds: () => Promise<void>
    sent: { jid: string; text: string; image?: string; voice?: boolean }[]
    /** The message ids the transport asked Baileys to send under. */
    ids: string[]
} {
    const handlers: {
        update?: (update: ConnectionUpdate) => void
        creds?: () => void | Promise<void>
        messages?: (upsert: MessagesUpsert) => void
    } = {}
    const sent: { jid: string; text: string; image?: string; voice?: boolean }[] = []
    const ids: string[] = []
    const state = { connects: 0 }

    const socket: WhatsAppSocket = {
        // One `on` for three differently-typed events, which is what the overloads on the real
        // interface exist to keep apart. The cast is confined to this fake.
        ev: {
            on: (event: string, handler: unknown) => {
                if (event === "connection.update")
                    handlers.update = handler as (update: ConnectionUpdate) => void
                if (event === "creds.update") handlers.creds = handler as () => void
                if (event === "messages.upsert")
                    handlers.messages = handler as (upsert: MessagesUpsert) => void
            },
        } as unknown as WhatsAppSocket["ev"],
        sendMessage: async (jid, content, options) => {
            if (options?.messageId !== undefined) ids.push(options.messageId)
            sent.push(
                "text" in content
                    ? { jid, text: content.text }
                    : "audio" in content
                      ? { jid, text: "", voice: content.ptt && content.mimetype.includes("opus") }
                      : { jid, text: content.caption ?? "", image: content.mimetype },
            )
            return { key: { id: "WA1" } }
        },
        sendPresenceUpdate: async () => {},
        logout: async () => {},
        end: () => {},
        signalRepository: { lidMapping: { getPNForLID: async (lid) => lids[lid] ?? null } },
    }

    return {
        api: {
            download: async () => new Uint8Array([7, 7]),
            connect: async ({ onUpdate, onCreds, onMessages }) => {
                state.connects += 1
                socket.ev.on("connection.update", onUpdate)
                socket.ev.on("creds.update", onCreds)
                socket.ev.on("messages.upsert", onMessages)
                return socket
            },
        },
        get connects() {
            return state.connects
        },
        emit: (update) => handlers.update?.(update),
        deliver: (upsert) => handlers.messages?.(upsert),
        saveCreds: async () => {
            await handlers.creds?.()
        },
        sent,
        ids,
    }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5))

function transport(api: BaileysApi) {
    return whatsappChannel({
        id: "wa",
        agentId: "test",
        dir: authDir,
        env: {},
        config: { authDir, api },
    })
}

describe("pairing — the first producer of needs_input", () => {
    test("a QR becomes needs_input with its payload and an expiry", async () => {
        const fake = fakeBaileys()
        const { host, states } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()

        fake.emit({ qr: "2@abc/def" })
        const waiting = states.find((entry) => entry.status === "needs_input")
        expect(waiting?.input?.kind).toBe("qr")
        // The **raw payload**, not a rendering: a terminal wants an ASCII block and a browser wants
        // an <img>, and a transport that picked one would be wrong for the other.
        expect(waiting?.input?.payload).toBe("2@abc/def")
        // An expiry, because WhatsApp rotates the code — a page showing one with no way to tell it
        // is stale reads as a broken scanner rather than an old picture.
        expect(waiting?.input?.expiresAt).toBeDefined()
        await channel.stop()
    })

    test("start returns before anything is paired", async () => {
        // The rule every channel here follows, and sharper for this one: pairing is a person
        // finding their phone, so awaiting it would make boot wait on human time.
        //
        // It reports **nothing** of its own here: `ChannelHub.startAgent` emits `starting` for
        // every transport just before calling this, and emitting a second one printed the line
        // twice on the serve banner.
        const fake = fakeBaileys()
        const { host, states } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        expect(states).toEqual([])
        await channel.stop()
    })

    test("an open connection reports connected", async () => {
        const fake = fakeBaileys()
        const { host, states } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        fake.emit({ connection: "open" })
        expect(states.some((entry) => entry.status === "connected")).toBe(true)
        await channel.stop()
    })
})

describe("the WhatsApp Web version announced on connect", () => {
    // WhatsApp refused Baileys rc14's built-in version with a 405 before any QR (2026-12-01).
    test("the current version is used when the page confirms it", async () => {
        const v = await currentWebVersion(async () => ({
            version: [2, 3000, 1056665813],
            isLatest: true,
        }))
        expect(v).toEqual([2, 3000, 1056665813])
    })

    test("anything less falls back to Baileys' own, so a connect never waits on that page", async () => {
        expect(await currentWebVersion(undefined)).toBeUndefined()
        expect(
            await currentWebVersion(async () => ({ version: [2, 3000, 1], isLatest: false })),
        ).toBeUndefined()
        expect(
            await currentWebVersion(async () => ({ version: "2.3000", isLatest: true })),
        ).toBeUndefined()
        expect(
            await currentWebVersion(async () => {
                throw new Error("offline")
            }),
        ).toBeUndefined()
        const hung = (o: { signal?: AbortSignal }) =>
            new Promise<never>((_, reject) =>
                o.signal?.addEventListener("abort", () => reject(o.signal?.reason)),
            )
        expect(await currentWebVersion(hung, 20)).toBeUndefined()
    })
})

describe("logged out is the one close that is not transient", () => {
    test("the session is wiped so the next pass issues a fresh QR", async () => {
        /**
         * The failure worth all the care: reconnecting with revoked credentials fails forever and
         * never issues a QR, which is a channel that is running, reports nothing useful, and cannot
         * be paired again without somebody finding the directory by hand.
         */
        const fake = fakeBaileys()
        const { host, errors } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        mkdirSync(authDir, { recursive: true })
        writeFileSync(join(authDir, "creds.json"), "{}")
        expect(existsSync(join(authDir, "creds.json"))).toBe(true)

        fake.emit({
            connection: "close",
            lastDisconnect: { error: { output: { statusCode: 401 } } },
        })
        expect(existsSync(authDir)).toBe(false)
        // Found by code, not by position: under Bun a `whatsapp_bun_unsupported` is reported first.
        expect(
            errors.some((error) => (error as { code: string }).code === "whatsapp_logged_out"),
        ).toBe(true)
        await channel.stop()
    })

    test("a 515 restart-required close reconnects without reporting a disconnect (pilot.13)", async () => {
        const closeWith = async (statusCode: number) => {
            const fake = fakeBaileys()
            const { host, states } = recorder()
            const channel = transport(fake.api)
            await channel.start(host)
            await settle()
            const before = fake.connects
            fake.emit({
                connection: "close",
                lastDisconnect: { error: { output: { statusCode } } },
            })
            for (let i = 0; i < 40 && fake.connects === before; i += 1) await settle()
            const reconnected = fake.connects > before
            // Read before `stop()`, which reports its own disconnect.
            const disconnected = states.some((state) => state.status === "disconnected")
            await channel.stop()
            return { reconnected, disconnected }
        }
        expect(await closeWith(515)).toEqual({ reconnected: true, disconnected: false })
        // Any other close still says so.
        expect((await closeWith(503)).disconnected).toBe(true)
    })

    test("any other close keeps the session and reconnects", async () => {
        const fake = fakeBaileys()
        const { host } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        mkdirSync(authDir, { recursive: true })
        writeFileSync(join(authDir, "creds.json"), "{}")

        fake.emit({
            connection: "close",
            lastDisconnect: { error: { output: { statusCode: 503 } } },
        })
        // Kept: a network blip is not a revoked pairing, and deleting the session over one would
        // make every flaky connection cost a manual re-scan.
        expect(existsSync(join(authDir, "creds.json"))).toBe(true)
        await channel.stop()
    })
})

describe("credentials are 0600, every time Baileys writes one", () => {
    test("not once at creation — a new signal key arrives at the process umask", async () => {
        const fake = fakeBaileys()
        const { host } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        mkdirSync(authDir, { recursive: true })
        const key = join(authDir, "pre-key-1.json")
        writeFileSync(key, "{}", { mode: 0o644 })
        expect(statSync(key).mode & 0o777).toBe(0o644)

        await fake.saveCreds()
        // A session file *is* the paired device, so it follows the same rule `.env` does.
        expect(statSync(key).mode & 0o777).toBe(0o600)
        expect(statSync(authDir).mode & 0o777).toBe(0o700)
        await channel.stop()
    })
})

describe("the message mapping", () => {
    const base = { key: { remoteJid: "8801711223344@s.whatsapp.net", id: "M1" } }

    test("plain text, with the handle in the one spelling allowFrom matches", () => {
        const raw = toInbound({ ...base, pushName: "Ada", message: { conversation: "hello" } })
        expect(raw?.text).toBe("hello")
        expect(raw?.peerId).toBe("8801711223344@s.whatsapp.net")
        // Digits, no `+`: `isAllowed` folds case and drops one leading `@` and nothing strips a
        // plus, so this is the only spelling an entry somebody typed can match — and it is what
        // the refusal message tells them to paste.
        expect(raw?.senderHandle).toBe("8801711223344")
        expect(raw?.senderName).toBe("Ada")
    })

    test("an extended text message and a media caption both carry text", () => {
        expect(
            toInbound({ ...base, message: { extendedTextMessage: { text: "quoted reply" } } })
                ?.text,
        ).toBe("quoted reply")
        expect(toInbound({ ...base, message: { imageMessage: { caption: "look" } } })?.text).toBe(
            "look",
        )
    })

    test("our own messages, groups, status and empty text produce nothing", () => {
        // Each of these is a turn that should not happen rather than a message to drop quietly:
        // answering our own is an agent talking to itself, and a group nobody listed is off.
        expect(
            toInbound({ key: { ...base.key, fromMe: true }, message: { conversation: "mine" } }),
        ).toBeUndefined()
        expect(
            toInbound({ key: { remoteJid: "123@g.us", id: "G" }, message: { conversation: "hi" } }),
        ).toBeUndefined()
        expect(
            toInbound({
                key: { remoteJid: "status@broadcast", id: "S" },
                message: { conversation: "x" },
            }),
        ).toBeUndefined()
        expect(toInbound({ ...base, message: { conversation: "   " } })).toBeUndefined()
        expect(toInbound({ ...base, message: null })).toBeUndefined()
    })

    test("history replayed after a pairing is not answered", async () => {
        /**
         * `append` is WhatsApp syncing days of past conversation into a freshly paired device.
         * Answering it is the worst possible first impression, and it is indistinguishable from
         * live traffic except by this field.
         */
        const fake = fakeBaileys()
        const { host, received } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        fake.deliver({ type: "append", messages: [{ ...base, message: { conversation: "old" } }] })
        expect(received).toEqual([])
        fake.deliver({ type: "notify", messages: [{ ...base, message: { conversation: "new" } }] })
        expect(received).toHaveLength(1)
        await channel.stop()
    })

    test("a device suffix is stripped from the handle", () => {
        // Baileys reports a linked device as `number:12@s.whatsapp.net`; the suffix is about the
        // device, not the person, and leaving it on would make allowFrom match one phone.
        expect(numberOf("8801711223344:12@s.whatsapp.net")).toBe("8801711223344")
        expect(jidOf("8801711223344")).toBe("8801711223344@s.whatsapp.net")
        expect(jidOf("8801711223344@s.whatsapp.net")).toBe("8801711223344@s.whatsapp.net")
    })
})

describe("groups: listed, and only when spoken to", () => {
    const GROUP = "120363012345678901@g.us"
    const own = new Set(["8809999000000@s.whatsapp.net", "77001122@lid"])
    const listed = { ownJids: own, sentIds: [] as string[], groups: new Set([GROUP]) }
    const inGroup = (text: string, contextInfo?: object, extra: object = {}) => ({
        key: {
            remoteJid: GROUP,
            id: "G1",
            participant: "55501@lid",
            participantAlt: "8801711223344@s.whatsapp.net",
            ...extra,
        },
        pushName: "Ada",
        message: { extendedTextMessage: { text, ...(contextInfo ? { contextInfo } : {}) } },
    })

    test("an @mention in a listed group is a turn: the group is the peer, the member the sender", () => {
        const raw = toInbound(
            inGroup("@77001122 what's on today?", { mentionedJid: ["77001122@lid"] }),
            listed,
        )
        expect(raw).toMatchObject({
            peerId: GROUP,
            senderId: "8801711223344@s.whatsapp.net",
            // The phone form, so allowFrom written from a contact card matches the member.
            senderHandle: "8801711223344",
            senderName: "Ada",
            group: true,
            // The mention that addressed the agent is not part of the question.
            text: "what's on today?",
        })
    })

    test("a reply to one of the agent's messages is a turn too, by its mark or by memory", () => {
        expect(
            toInbound(inGroup("and tomorrow?", { stanzaId: agentMessageId() }), listed)?.text,
        ).toBe("and tomorrow?")
        expect(
            toInbound(inGroup("and tomorrow?", { stanzaId: "WA9" }), {
                ...listed,
                sentIds: ["WA9"],
            }),
        ).toBeDefined()
    })

    test("everything else in a group produces nothing", () => {
        // Chatter, a mention of somebody else, a reply to a person, an unlisted group, and the owner
        // typing from their phone, which is them talking rather than the agent being asked.
        expect(toInbound(inGroup("lunch?"), listed)).toBeUndefined()
        expect(
            toInbound(inGroup("@555 lunch?", { mentionedJid: ["555@s.whatsapp.net"] }), listed),
        ).toBeUndefined()
        expect(toInbound(inGroup("ok", { stanzaId: "3EB0PERSON" }), listed)).toBeUndefined()
        const mention = inGroup("@77001122 hi", { mentionedJid: ["77001122@lid"] })
        expect(toInbound(mention, { ...listed, groups: new Set() })).toBeUndefined()
        expect(toInbound(mention, { ownJids: own, sentIds: [] })).toBeUndefined()
        expect(
            toInbound(
                inGroup("@77001122 hi", { mentionedJid: ["77001122@lid"] }, { fromMe: true }),
                listed,
            ),
        ).toBeUndefined()
    })

    test("a mention in an unlisted group is reported once, with the line to add", async () => {
        const fake = fakeBaileys()
        const { host, received, errors } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        const asked = inGroup("hi", { stanzaId: agentMessageId() })
        fake.deliver({ type: "notify", messages: [asked, asked, inGroup("chatter")] })
        expect(received).toEqual([])
        // Under `bun test` the Bun limitation is reported too; only the group's error is asserted.
        const named = errors.filter(
            (e) => (e as { code?: string }).code === "whatsapp_group_not_allowed",
        )
        expect(named).toHaveLength(1)
        expect(JSON.stringify(named[0])).toContain(`groups: [\\"${GROUP}\\"]`)
        await channel.stop()
    })

    test("a listed group's reply goes back to the group", async () => {
        const fake = fakeBaileys()
        const channel = whatsappChannel({
            id: "wa",
            agentId: "test",
            dir: authDir,
            env: {},
            config: { authDir, api: fake.api, groups: [GROUP] },
        })
        const { host, received } = recorder()
        await channel.start(host)
        await settle()
        fake.deliver({
            type: "notify",
            messages: [inGroup("hi", { stanzaId: agentMessageId() })],
        })
        expect(received).toHaveLength(1)
        fake.emit({ connection: "open" })
        await channel.send({
            channelId: "wa",
            recipient: GROUP,
            text: "hello all",
            idempotencyKey: "k",
            chunkIndex: 0,
            chunkTotal: 1,
        })
        expect(fake.sent.at(-1)).toEqual({ jid: GROUP, text: "hello all" })
        await channel.stop()
    })

    test("a groups entry that is not a group JID is refused where it was written", () => {
        const make = (groups: unknown) => () =>
            whatsappChannel({
                id: "wa",
                agentId: "test",
                dir: authDir,
                env: {},
                config: { authDir, groups },
            })
        expect(make(["8801711223344"])).toThrow(/group JID/)
        expect(make("120363012345678901@g.us")).toThrow(/group JID/)
        expect(make([GROUP, "8801711223344-1600000000@g.us"])).not.toThrow()
    })
})

describe("sending", () => {
    test("a bare number is addressed as a JID, and the provider id is reported", async () => {
        const fake = fakeBaileys()
        const { host } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        const result = await channel.send({
            channelId: "wa",
            recipient: "8801711223344",
            text: "hello",
            idempotencyKey: "k1",
            chunkIndex: 0,
            chunkTotal: 1,
        })
        expect(result.ok).toBe(true)
        expect(fake.sent[0]?.jid).toBe("8801711223344@s.whatsapp.net")
        // Sent under an id any agent's transport recognises as an agent's.
        expect(fake.ids).toHaveLength(1)
        expect(isAgentMessageId(fake.ids[0] ?? "")).toBe(true)
        await channel.stop()
    })

    test("sending before the link is up is retryable, so the outbox holds it", async () => {
        const fake = fakeBaileys()
        const channel = transport(fake.api)
        const result = await channel.send({
            channelId: "wa",
            recipient: "8801711223344",
            text: "hello",
            idempotencyKey: "k1",
            chunkIndex: 0,
            chunkTotal: 1,
        })
        expect(result.ok).toBe(false)
        if (!result.ok) expect(result.retryable).toBe(true)
        await channel.stop()
    })

    test("idempotentSend is false, and that is the honest answer", () => {
        // Baileys generates the message id client-side and WhatsApp does not promise to
        // deduplicate a re-sent one. `true` would convert the outbox's visible `uncertain` flag
        // into a silent duplicate.
        const fake = fakeBaileys()
        expect(transport(fake.api).limits.idempotentSend).toBe(false)
    })

    test("a long reply goes in parts of at most 4,000 characters", () => {
        // Issue 31: replies sent whole (65,536) arrived cut off at about 3,800.
        const fake = fakeBaileys()
        expect(transport(fake.api).limits.maxMessageChars).toBe(4_000)
    })
})

describe("the plugin", () => {
    test("passes the conformance suite it would otherwise be the only plugin to skip", async () => {
        const result = await conformance(plugin)
        expect(result.findings.filter((finding) => finding.level === "error")).toEqual([])
        expect(result.ok).toBe(true)
        expect(result.registered).toEqual(["channel:whatsapp"])
        // `setup` imports nothing and opens nothing — Baileys is loaded on `start`, so an agent
        // that names this channel and never runs it pays none of 7 MB.
        expect(result.setupMs).toBeLessThan(50)
    })

    test("declares the access it actually takes", async () => {
        const result = await conformance(plugin)
        expect(result.declared.permissions.map((entry) => entry.kind).sort()).toEqual([
            "fs",
            "network",
        ])
    })

    test("its version matches package.json, which changesets moves and this file does not", async () => {
        const manifest = await import("../package.json")
        expect(plugin.version).toBe(manifest.default.version)
    })
})

describe("an allowFrom entry WhatsApp could never match", () => {
    test("the digits-only spelling is the one that works", () => {
        expect(allowFromProblem("8801711223344")).toBeUndefined()
        expect(allowFromProblem("*")).toBeUndefined()
        expect(allowFromProblem("8801711223344@s.whatsapp.net")).toBeUndefined()
    })

    test("a + or spaces is named with the spelling to use instead", () => {
        // The Telegram `@handle`-against-a-numeric-chat-id trap in another provider's clothes: it
        // connects perfectly and refuses the one person it was set up for.
        expect(allowFromProblem("+8801711223344")).toContain("8801711223344")
        expect(allowFromProblem("+880 171 122 3344")).toContain("digits only")
        expect(allowFromProblem("not-a-number")).toContain("not a WhatsApp number")
    })
})

describe("the runtime it will not pair under is named, not left to a README", () => {
    /**
     * Measured at three levels: the same bundle gets a QR under Node in about two seconds and never
     * under Bun, and a raw `ws` probe to WhatsApp opens under both — so it is not the transport
     * layer and not this code. It is why every shipped install runs under Node since 0.1.3; what
     * still reaches Bun is `bun run` from a checkout.
     *
     * A channel that connects to nothing and reports nothing is precisely the failure this runtime
     * refuses, so it is reported at start. An error rather than a refusal: the cause is somebody
     * else's and may be fixed without a release here, so it keeps trying.
     */
    test("under Bun it says so, and starts anyway", async () => {
        const fake = fakeBaileys()
        const { host, errors, states } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()

        const named = errors.find(
            (error) => (error as { code: string }).code === "whatsapp_bun_unsupported",
        )
        // This suite runs under Bun, which is what makes the assertion meaningful here and what
        // would make it wrong to assert the *absence* of the error on a Node runner.
        expect(
            typeof (globalThis as { Bun?: unknown }).Bun === "undefined" || named !== undefined,
        ).toBe(true)
        if (named !== undefined) {
            // The remedy, not just the symptom: which runtime does work.
            expect((named as { hint: string }).hint).toContain("Node")
        }
        // Reported and still connecting — a refusal would make a fix upstream need a release here.
        fake.emit({ connection: "open" })
        expect(states.some((entry) => entry.status === "connected")).toBe(true)
        await channel.stop()
    })
})

describe("pairing by code, when a number says which account to link", () => {
    /**
     * WhatsApp's alternative to scanning: an eight-character code typed into the phone under
     * Linked devices. It is the only route that works on a surface which cannot draw a barcode,
     * and the better one everywhere else — which is why `pairWith` exists.
     *
     * **`pairWith` is not `allowFrom`.** The first is the account the agent runs as; the second is
     * who may talk to it. Folding them together is the documented "chat not found" class of
     * failure one field over, so they are separate fields and this file asserts both behaviours.
     */
    function codeSocket(options: {
        registered: boolean
        account?: unknown
        code?: string
        fail?: boolean
    }) {
        const asked: string[] = []
        const base = fakeBaileys()
        const api: BaileysApi = {
            connect: async (args) => {
                const socket = await base.api.connect(args)
                return Object.assign(socket, {
                    authState: {
                        creds: {
                            registered: options.registered,
                            ...(options.account === undefined ? {} : { account: options.account }),
                        },
                    },
                    requestPairingCode: async (number: string) => {
                        asked.push(number)
                        if (options.fail === true) throw new Error("bad number")
                        return options.code ?? "K7Q2M4XP"
                    },
                })
            },
        }
        return { api, asked, emit: base.emit }
    }

    function withPairing(api: BaileysApi, pairWith: string) {
        return whatsappChannel({
            id: "wa",
            agentId: "test",
            dir: authDir,
            env: {},
            // The three-second settle is a seam for exactly this: sleeping it here would trade a
            // fast file for a slow one and teach everybody to skip it.
            config: { authDir, api, pairWith, pairingDelayMs: 0 },
        })
    }

    test("an unpaired session asks for a code and reports it as needs_input", async () => {
        const socket = codeSocket({ registered: false })
        const { host, states } = recorder()
        const channel = withPairing(socket.api, "8801711223344")
        await channel.start(host)
        await settle()

        expect(socket.asked).toEqual(["8801711223344"])
        const waiting = states.find((state) => state.status === "needs_input")
        expect(waiting?.input?.kind).toBe("pairing_code")
        expect(waiting?.input?.payload).toBe("K7Q2M4XP")
        // The sentence has to say where to type it; a bare code is a string with no instructions.
        expect(waiting?.detail).toContain("Linked devices")
        await channel.stop()
    })

    /**
     * The guard that matters. This runs inside the **reconnect loop**, so every transient close
     * reaches it — and asking a live session to pair again is at best wasted and at worst logs the
     * device out.
     */
    test("a session already linked is never asked to pair again", async () => {
        const socket = codeSocket({ registered: true })
        const { host } = recorder()
        const channel = withPairing(socket.api, "8801711223344")
        await channel.start(host)
        await settle()

        expect(socket.asked).toEqual([])
        await channel.stop()
    })

    /**
     * **The bug that broke the first real pairing.** After the code is typed, `pair-success`
     * writes `account` and WhatsApp closes with 515; login completes on the reconnect, and only
     * then is `registered` set. On that reconnect a guard reading `registered` asked for a
     * *second* code, and `requestPairingCode` overwrites `me` — a fresh pairing on top of the one
     * about to finish. The phone listed the device; our creds held `me` and `pairingCode` and none
     * of the pair-success fields. `account` is the field pair-success writes and nothing else does.
     */
    test("a session the phone has accepted is not asked to pair again while login finishes", async () => {
        const socket = codeSocket({ registered: false, account: { details: "…" } })
        const { host } = recorder()
        const channel = withPairing(socket.api, "8801711223344")
        await channel.start(host)
        await settle()

        expect(socket.asked).toEqual([])
        await channel.stop()
    })

    /**
     * Baileys keeps emitting `qr` on the same socket whether or not a code was requested, roughly
     * every twenty seconds. Honouring both makes the code vanish from the panel mid-entry, which
     * reads as the pairing having failed.
     */
    test("the QR that keeps arriving does not displace the code", async () => {
        const socket = codeSocket({ registered: false })
        const { host, states } = recorder()
        const channel = withPairing(socket.api, "8801711223344")
        await channel.start(host)
        // **Before the code arrives as well as after.** Baileys emits its first QR inside the
        // settle wait, so suppressing only afterwards showed a barcode and then replaced it with a
        // code — which reads as the first one having failed.
        socket.emit({ qr: "2@duringthewait" })
        await settle()
        socket.emit({ qr: "2@somethingelse" })
        await settle()

        const kinds = states
            .filter((state) => state.status === "needs_input")
            .map((state) => state.input?.kind)
        expect(kinds).toEqual(["pairing_code"])
        await channel.stop()
    })

    /**
     * A failed request does not take the connection down: the QR path is live on the same socket,
     * so a channel that cannot get a code can still be paired by scanning. Turning this into a
     * reconnect would take the QR away too.
     */
    test("a refused request is reported and leaves the QR path working", async () => {
        const socket = codeSocket({ registered: false, fail: true })
        const { host, states, errors } = recorder()
        const channel = withPairing(socket.api, "8801711223344")
        await channel.start(host)
        await settle()
        expect(errors.length).toBeGreaterThan(0)

        socket.emit({ qr: "2@fallback" })
        await settle()
        const waiting = states.find((state) => state.input?.kind === "qr")
        expect(waiting?.input?.payload).toBe("2@fallback")
        await channel.stop()
    })

    /**
     * **Normalised, not refused — a reversal.** The first version refused `+880 1711 223344`, on
     * the reasoning that one spelling is easier to match than two. That put the burden on the
     * person: a number reads off a contact card with a `+` and spaces, means exactly one thing, and
     * OpenClaw folds it ("E.164-style, normalised internally"). So does this now. What is still
     * refused is a value with no number in it, because `requestPairingCode` fails opaquely on one.
     */
    test("a number with a + and spaces is folded to digits, and a non-number is refused", async () => {
        const socket = codeSocket({ registered: false })
        const channel = withPairing(socket.api, "+880 1711-223344")
        const { host } = recorder()
        await channel.start(host)
        await settle()
        expect(socket.asked).toEqual(["8801711223344"])
        await channel.stop()

        expect(() => withPairing(fakeBaileys().api, "not-a-number")).toThrow(/pairWith/)
    })
})

describe("the chat with yourself is the agent's conversation", () => {
    /**
     * Reported the moment pairing first worked: the agent showed as a linked device on the phone
     * and answered nothing. The owner had opened the chat with themselves — the obvious first
     * test for an agent linked to your own number — and every message they typed arrived as
     * `fromMe`, because they *are* the account. The filter written to stop the agent answering
     * its own echo discarded all of it.
     */
    const me = "8801711223344@s.whatsapp.net"
    const context = { ownJids: new Set([me]), sentIds: ["SENT-1"] }
    const at = (jid: string, extra: Record<string, unknown> = {}) => ({
        key: { remoteJid: jid, fromMe: true, id: "IN-1", ...extra },
        message: { conversation: "hello agent" },
    })

    test("the owner typing to themselves is read", () => {
        const raw = toInbound(at(me), context)
        expect(raw?.text).toBe("hello agent")
        expect(raw?.senderHandle).toBe("8801711223344")
    })

    test("the agent's own reply is not read back, even in that chat", () => {
        expect(toInbound(at(me, { id: "SENT-1" }), context)).toBeUndefined()
    })

    /**
     * Two agents were paired to one number, and in its chat with yourself each read the other's
     * reply as the owner typing: `fromMe`, the owner's own chat, an id it never sent. Fifteen
     * replies in a minute, each answering the last. The same hole let one agent answer its own
     * replies after a restart, when the ids it remembered were gone.
     */
    test("another agent's reply in that chat is not the owner typing", () => {
        const theirs = agentMessageId()
        expect(context.sentIds).not.toContain(theirs)
        expect(toInbound(at(me, { id: theirs }), context)).toBeUndefined()
        expect(
            toInbound(at(me, { id: theirs }), { ownJids: new Set([me]), sentIds: [] }),
        ).toBeUndefined()
    })

    test("what the owner types is never mistaken for an agent's", () => {
        // A phone's id, and a web client's: `3EB0` and then anything but the mark.
        expect(toInbound(at(me, { id: "A5F0C1D2E3B4A5968778695A4B3C2D1E" }), context)?.text).toBe(
            "hello agent",
        )
        expect(toInbound(at(me, { id: "3EB0C431F8A2D09B7E6A" }), context)?.text).toBe("hello agent")
        expect(isAgentMessageId(agentMessageId())).toBe(true)
        expect(agentMessageId()).toMatch(/^3EB0[0-9A-F]{36}$/)
        expect(agentMessageId()).not.toBe(agentMessageId())
    })

    test("the mark means nothing on a message somebody else sent", () => {
        const raw = toInbound({
            key: { remoteJid: "15551234567@s.whatsapp.net", fromMe: false, id: agentMessageId() },
            message: { conversation: "hello" },
        })
        expect(raw?.text).toBe("hello")
    })

    test("the owner talking to somebody else from their phone is not the agent's business", () => {
        expect(toInbound(at("15551234567@s.whatsapp.net"), context)).toBeUndefined()
    })

    test("a linked device's suffix does not hide the owner", () => {
        // The account is `…@s.whatsapp.net`; this phone is `…:12@s.whatsapp.net`. Same person.
        expect(toInbound(at("8801711223344:12@s.whatsapp.net"), context)?.text).toBe("hello agent")
    })

    /**
     * WhatsApp now addresses many chats by LID — an opaque id ending `@lid` — and carries the
     * phone form in `remoteJidAlt`. Read only `remoteJid` and the sender is a LID's digits, which
     * is nobody's phone number and matches nobody's `allowFrom`. Nothing to do with self-chat: it
     * broke every third-party sender under LID addressing too.
     */
    test("a LID-addressed chat reports the phone number, from the alternate JID", () => {
        const raw = toInbound(
            {
                key: {
                    remoteJid: "236700000000001@lid",
                    remoteJidAlt: "15551234567@s.whatsapp.net",
                    id: "L1",
                },
                message: { conversation: "hi" },
            },
            context,
        )
        expect(raw?.senderHandle).toBe("15551234567")
        // Delivery goes back to the form Baileys can route.
        expect(raw?.peerId).toBe("15551234567@s.whatsapp.net")
    })

    test("a LID with no phone form takes the number Baileys learnt for it", async () => {
        const lookup = {
            getPNForLID: async (lid: string) =>
                lid === "236700000000001@lid" ? "15551234567@s.whatsapp.net" : null,
        }
        const known = await withPhoneJids(
            {
                key: { remoteJid: "236700000000001@lid", id: "L2" },
                message: { conversation: "hi" },
            },
            lookup,
        )
        expect(toInbound(known, context)?.senderHandle).toBe("15551234567")
        // A hidden number has no entry: the message is unchanged, still the LID.
        const hidden = { key: { remoteJid: "999@lid", id: "L3" }, message: { conversation: "hi" } }
        expect(await withPhoneJids(hidden, lookup)).toBe(hidden)
        // A failed lookup changes nothing either.
        const broken = { getPNForLID: async () => Promise.reject(new Error("store closed")) }
        expect(await withPhoneJids(hidden, broken)).toBe(hidden)
    })

    test("a LID-only message waits for its number and keeps its place in line", async () => {
        const fake = fakeBaileys({ "236700000000001@lid": "15551234567@s.whatsapp.net" })
        const { host, received } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        fake.deliver({
            type: "notify",
            messages: [
                {
                    key: { remoteJid: "236700000000001@lid", id: "A" },
                    message: { conversation: "first" },
                },
            ],
        })
        fake.deliver({
            type: "notify",
            messages: [
                {
                    key: { remoteJid: "15550000000@s.whatsapp.net", id: "B" },
                    message: { conversation: "second" },
                },
            ],
        })
        await settle()
        const got = received as { text: string; senderHandle?: string }[]
        expect(got.map((m) => m.text)).toEqual(["first", "second"])
        expect(got[0]?.senderHandle).toBe("15551234567")
        await channel.stop()
    })

    test("the owner under LID addressing is still the owner", () => {
        const lidContext = { ownJids: new Set([me, "236700000000009@lid"]), sentIds: [] }
        const raw = toInbound(
            {
                key: { remoteJid: "236700000000009@lid", remoteJidAlt: me, fromMe: true, id: "X" },
                message: { conversation: "via lid" },
            },
            lidContext,
        )
        expect(raw?.text).toBe("via lid")
    })
})

describe("a refused pairing stops rather than hammering the number", () => {
    /**
     * Measured in the container on 2026-09-22: three codes in fifteen seconds, each invalidated by
     * a `loggedOut` before anybody could finish typing the one before it. Nobody can enter eight
     * characters in seven seconds, so pairing could never complete — and every pass was another
     * failed pairing recorded against a real WhatsApp number, which decision 8.4 says is what gets
     * an account banned with no appeal.
     *
     * The cause was one branch: `loggedOut` never touched `#failures`, because it was written for
     * the case where a *person* revoked a working session. A refused pairing wears the same status
     * code and is the opposite situation.
     */
    /**
     * A socket reporting `registered: false` — a session that has **never paired**, which is the
     * whole scenario. A fake with no `authState` reads as registered by design, because treating a
     * working session as unpaired is the worse error, so it would exercise the revocation branch
     * instead and prove nothing about this one.
     */
    function rejecting(registered = false) {
        const base = fakeBaileys()
        const api: BaileysApi = {
            connect: async (args) => {
                const socket = await base.api.connect(args)
                return Object.assign(socket, { authState: { creds: { registered } } })
            },
        }
        return {
            api,
            emit: base.emit,
            refuse: () =>
                base.emit({
                    connection: "close",
                    lastDisconnect: { error: { output: { statusCode: 401 } } },
                }),
        }
    }

    function channelFor(api: BaileysApi) {
        return whatsappChannel({
            id: "wa",
            agentId: "test",
            dir: authDir,
            env: {},
            config: { authDir, api, pairWith: "8801711223344", pairingDelayMs: 0 },
        })
    }

    test("it gives up by name after a few refusals, instead of looping", async () => {
        const socket = rejecting()
        const { host, states, errors } = recorder()
        const channel = channelFor(socket.api)
        await channel.start(host)
        await settle()

        for (let attempt = 0; attempt < 6; attempt += 1) {
            socket.refuse()
            await settle()
        }

        const refused = errors.find(
            (entry) => (entry as { code?: string }).code === "whatsapp_pairing_refused",
        )
        expect(refused).toBeDefined()
        expect(states.some((state) => state.status === "error")).toBe(true)
        await channel.stop()
    })

    /**
     * The other half, and the reason this is a *distinction* rather than a cap: a session that
     * really did connect and was then revoked from the phone must still wipe and pair again. That
     * is the stuck-with-no-QR state the logout branch exists for.
     */
    /**
     * The same distinction on the other branch: a 401 on a session pair-success has accepted is a
     * revocation (wipe, offer a fresh code), never a refused pairing — even though `registered`
     * is still false on the reconnect where it would arrive.
     */
    test("a 401 after pair-success is a revocation, not a refusal", async () => {
        const base = fakeBaileys()
        const api: BaileysApi = {
            connect: async (args) => {
                const socket = await base.api.connect(args)
                return Object.assign(socket, {
                    authState: { creds: { registered: false, account: { details: "…" } } },
                })
            },
        }
        const { host, errors } = recorder()
        const channel = channelFor(api)
        await channel.start(host)
        await settle()
        base.emit({
            connection: "close",
            lastDisconnect: { error: { output: { statusCode: 401 } } },
        })
        await settle()
        const codes = errors.map((entry) => (entry as { code?: string }).code)
        expect(codes).toContain("whatsapp_logged_out")
        expect(codes).not.toContain("whatsapp_pairing_refused")
        await channel.stop()
    })

    test("a revocation of a registered session still re-pairs", async () => {
        const socket = rejecting(true)
        const { host, errors } = recorder()
        const channel = channelFor(socket.api)
        await channel.start(host)
        await settle()

        socket.refuse()
        await settle()

        expect(
            errors.some((entry) => (entry as { code?: string }).code === "whatsapp_logged_out"),
        ).toBe(true)
        expect(
            errors.some(
                (entry) => (entry as { code?: string }).code === "whatsapp_pairing_refused",
            ),
        ).toBe(false)
        await channel.stop()
    })
})

describe("deviceName is the bracket of the Linked-devices label", () => {
    /**
     * The phone renders `<PlatformType enum> (<browser[0]>)`, so the only name a person can give the
     * device is slot 0 — and the transport hands it to Baileys through `connect`, which is the seam
     * the fake records. Asserted at that seam rather than on the option, because a name that stopped
     * at the transport would pass every other test and pair as "Ubuntu".
     */
    test("reaches the socket's connect options", async () => {
        let seen: string | undefined = "unset"
        const fake = fakeBaileys()
        const api: BaileysApi = {
            connect: async (args) => {
                seen = args.deviceName
                return await fake.api.connect(args)
            },
        }
        const named = whatsappChannel({
            id: "wa",
            agentId: "test",
            dir: authDir,
            env: {},
            config: { authDir, api, deviceName: "milo" },
        })
        const { host } = recorder()
        await named.start(host)
        await settle()
        expect(seen).toBe("milo")
        await named.stop()

        // Absent stays absent, so the canonical `Ubuntu` default lives in one place: `loadBaileys`.
        seen = "unset"
        const plain = whatsappChannel({
            id: "wa",
            agentId: "test",
            dir: authDir,
            env: {},
            config: { authDir, api },
        })
        await plain.start(recorder().host)
        await settle()
        expect(seen).toBeUndefined()
        await plain.stop()
    })

    test("a name the protocol cannot carry is refused where it is written", () => {
        for (const bad of ["x".repeat(33), "milo\u{1F600}", "tab\there"]) {
            expect(() =>
                whatsappChannel({
                    id: "wa",
                    agentId: "test",
                    dir: authDir,
                    env: {},
                    config: { authDir, deviceName: bad },
                }),
            ).toThrow(/deviceName/)
        }
    })
})

describe("media", () => {
    const base = { key: { remoteJid: "8801711223344@s.whatsapp.net", id: "V1" } }

    test("a voice note arrives as audio with no words, and its bytes come from Baileys on demand", async () => {
        const fake = fakeBaileys()
        const { host, received } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        fake.deliver({
            type: "notify",
            messages: [
                {
                    ...base,
                    message: {
                        audioMessage: {
                            mimetype: "audio/ogg; codecs=opus",
                            seconds: 4,
                            fileLength: 1200,
                        },
                    },
                },
            ],
        })
        const raw = received[0] as {
            text: string
            audio?: {
                mimeType: string
                durationS?: number
                sizeBytes?: number
                fetch(signal: AbortSignal): Promise<Uint8Array>
            }
        }
        expect(raw.text).toBe("")
        expect(raw.audio?.mimeType).toBe("audio/ogg; codecs=opus")
        expect(raw.audio?.durationS).toBe(4)
        expect(raw.audio?.sizeBytes).toBe(1200)
        expect([...((await raw.audio?.fetch(new AbortController().signal)) ?? [])]).toEqual([7, 7])
        await channel.stop()
    })

    test("a photo arrives as an image, with or without a caption, and its bytes come from Baileys on demand", async () => {
        const fake = fakeBaileys()
        const { host, received } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        fake.deliver({
            type: "notify",
            messages: [
                { ...base, message: { imageMessage: { caption: "look", fileLength: 5000 } } },
                { ...base, key: { ...base.key, id: "V2" }, message: { imageMessage: {} } },
                {
                    ...base,
                    key: { ...base.key, id: "V3" },
                    message: { documentMessage: { mimetype: "application/pdf" } },
                },
            ],
        })
        const raws = received as {
            text: string
            images?: { sizeBytes?: number; fetch(signal: AbortSignal): Promise<Uint8Array> }[]
        }[]
        // The PDF is no photo: it arrives as a file (decision 20.13), where it used to be dropped.
        expect(raws.map((raw) => [raw.text, raw.images?.length])).toEqual([
            ["look", 1],
            ["", 1],
            ["", undefined],
        ])
        expect(raws[0]?.images?.[0]?.sizeBytes).toBe(5000)
        const bytes = await raws[1]?.images?.[0]?.fetch(new AbortController().signal)
        expect([...(bytes ?? [])]).toEqual([7, 7])
        await channel.stop()
    })

    test("a file arrives as a file, captioned or not, and its bytes come from Baileys on demand (PL-15)", async () => {
        const fake = fakeBaileys()
        const { host, received } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        const pdf = {
            fileName: "quote.pdf",
            mimetype: "application/pdf",
            fileLength: { toNumber: () => 2048 },
        }
        fake.deliver({
            type: "notify",
            messages: [
                { ...base, message: { documentMessage: pdf } },
                // How WhatsApp sends a file with a caption: the document inside a wrapper.
                {
                    ...base,
                    key: { ...base.key, id: "W2" },
                    message: {
                        documentWithCaptionMessage: {
                            message: { documentMessage: { ...pdf, caption: "the quote" } },
                        },
                    },
                },
            ],
        })
        const raws = received as {
            text: string
            files?: {
                name?: string
                mimeType?: string
                sizeBytes?: number
                fetch(signal: AbortSignal): Promise<Uint8Array>
            }[]
        }[]
        expect(raws.map((raw) => raw.text)).toEqual(["", "the quote"])
        for (const raw of raws) {
            const [file] = raw.files ?? []
            expect(file?.name).toBe("quote.pdf")
            expect(file?.mimeType).toBe("application/pdf")
            expect(file?.sizeBytes).toBe(2048)
        }
        const bytes = await raws[1]?.files?.[0]?.fetch(new AbortController().signal)
        expect([...(bytes ?? [])]).toEqual([7, 7])
        await channel.stop()
    })

    test("an attachment is sent as an image, captioned by the chunk's text", async () => {
        const fake = fakeBaileys()
        const { host } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        const path = join(authDir, "cube.png")
        writeFileSync(path, new Uint8Array([0x89, 0x50]))
        const result = await channel.send({
            channelId: "wa",
            recipient: "8801711223344",
            text: "",
            attachment: { path, mimeType: "image/png" },
            idempotencyKey: "k1",
            chunkIndex: 1,
            chunkTotal: 2,
        })
        expect(result.ok).toBe(true)
        expect(fake.sent[0]).toEqual({
            jid: "8801711223344@s.whatsapp.net",
            text: "",
            image: "image/png",
        })
        await channel.stop()
    })

    test("an audio attachment goes out as a voice note (ptt, Ogg/Opus) (pilot.15)", async () => {
        const fake = fakeBaileys()
        const { host } = recorder()
        const channel = transport(fake.api)
        await channel.start(host)
        await settle()
        const path = join(authDir, "reply.ogg")
        writeFileSync(path, new Uint8Array([0x4f, 0x67]))
        const result = await channel.send({
            channelId: "wa",
            recipient: "8801711223344",
            text: "",
            attachment: { path, mimeType: "audio/ogg" },
            idempotencyKey: "k1",
            chunkIndex: 0,
            chunkTotal: 1,
        })
        expect(result.ok).toBe(true)
        expect(fake.sent[0]).toEqual({ jid: "8801711223344@s.whatsapp.net", text: "", voice: true })
        expect(channel.limits.voiceNotes).toBe(true)
        await channel.stop()
    })
})

describe("the session folder and a link a confined command planted", () => {
    let own = ""
    let theirs = ""

    beforeEach(() => {
        const root = mkdtempSync(join(tmpdir(), "wa-links-"))
        dirs.push(root)
        own = join(root, "own")
        theirs = join(root, "other", "session")
        mkdirSync(own)
        mkdirSync(theirs, { recursive: true })
        writeFileSync(join(theirs, "creds.json"), "theirs", { mode: 0o644 })
    })

    const channelIn = (api: BaileysApi, authDir: string, confine = true) =>
        whatsappChannel({
            id: "wa",
            agentId: "test",
            dir: own,
            env: {},
            config: { authDir, api },
            ...(confine ? { files: agentFiles(commandReach({ confine: "agent" }, own)) } : {}),
        })
    const refusals = (errors: unknown[]) =>
        errors.filter((error) => (error as { code: string }).code === "link_leads_outside")

    test("Baileys is not started on another agent's session", async () => {
        symlinkSync(theirs, join(own, "session"))
        const { host, errors } = recorder()
        const fake = fakeBaileys()
        const channel = channelIn(fake.api, "./session")
        await channel.start(host)
        await settle()
        expect(fake.connects).toBe(0)
        expect(refusals(errors)).toHaveLength(1)
        await channel.stop()
    })

    test("nor with one of its files a link to another agent's", async () => {
        mkdirSync(join(own, "session"))
        symlinkSync(join(theirs, "creds.json"), join(own, "session", "creds.json"))
        const { host, errors } = recorder()
        const fake = fakeBaileys()
        const channel = channelIn(fake.api, "./session")
        await channel.start(host)
        await settle()
        expect(fake.connects).toBe(0)
        expect(refusals(errors)).toHaveLength(1)
        await channel.stop()

        // Without confine both are followed, as they always were.
        const plain = fakeBaileys()
        const unconfined = channelIn(plain.api, "./session", false)
        await unconfined.start(recorder().host)
        await settle()
        expect(plain.connects).toBe(1)
        await unconfined.stop()
    })

    test("a link planted while connected is reported at the next save, and not given 0600", async () => {
        const { host, errors } = recorder()
        const fake = fakeBaileys()
        const channel = channelIn(fake.api, "./session")
        await channel.start(host)
        await settle()
        expect(fake.connects).toBe(1)
        symlinkSync(join(theirs, "creds.json"), join(own, "session", "creds.json"))
        await fake.saveCreds()
        expect(refusals(errors)).toHaveLength(1)
        expect(statSync(join(theirs, "creds.json")).mode & 0o777).toBe(0o644)
        await channel.stop()
    })

    test("a wipe never reaches another agent's session", async () => {
        mkdirSync(join(own, "state"))
        const { host, errors } = recorder()
        const fake = fakeBaileys()
        const channel = channelIn(fake.api, "./state/session")
        await channel.start(host)
        await settle()
        rmSync(join(own, "state"), { recursive: true })
        symlinkSync(join(theirs, ".."), join(own, "state"))

        fake.emit({
            connection: "close",
            lastDisconnect: { error: { output: { statusCode: 401 } } },
        })
        expect(refusals(errors)).toHaveLength(1)
        // It does not claim the credentials were deleted.
        expect(
            errors.some((error) => (error as { code: string }).code === "whatsapp_logged_out"),
        ).toBe(false)
        const asked = await channel.reset?.().then(
            () => undefined,
            (error: unknown) => error,
        )
        expect(isLinkRefusal(asked)).toBe(true)
        expect(readFileSync(join(theirs, "creds.json"), "utf8")).toBe("theirs")
        await channel.stop()
    })

    test("an attachment that became a link is not sent, and not retried", async () => {
        const path = join(own, "cube.png")
        symlinkSync(join(theirs, "creds.json"), path)
        const send = async (confine: boolean, mimeType: string) => {
            const fake = fakeBaileys()
            const channel = channelIn(fake.api, "./session", confine)
            await channel.start(recorder().host)
            await settle()
            const result = await channel.send({
                channelId: "wa",
                recipient: "8801711223344",
                text: "",
                attachment: { path, mimeType },
                idempotencyKey: "k",
                chunkIndex: 0,
                chunkTotal: 1,
            })
            await channel.stop()
            return { result, sent: fake.sent.length }
        }
        for (const mimeType of ["image/png", "audio/ogg"]) {
            const refused = await send(true, mimeType)
            expect(refused.result).toMatchObject({
                ok: false,
                retryable: false,
                error: { code: "link_leads_outside" },
            })
            expect(refused.sent).toBe(0)
        }
        expect((await send(false, "image/png")).sent).toBe(1)
    })
})
