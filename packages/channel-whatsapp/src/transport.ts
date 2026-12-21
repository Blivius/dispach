/**
 * The WhatsApp `ChannelTransport`: Baileys over the WhatsApp Web protocol.
 *
 * ## What is different from every other channel here
 *
 * **Pairing is a conversation with a person, not a credential in a file.** Telegram is a token you
 * paste once; WhatsApp is a QR code somebody has to scan with a phone, and the code rotates roughly
 * every twenty seconds. That is the whole reason `ChannelStatus` has a `needs_input` member and an
 * `input` payload beside it — built, wired through the agent resource, the `serve` banner and the
 * web panel, and until now produced by nothing. This is its first producer.
 *
 * Two consequences follow and neither is optional. `issuedAt` is the runtime's and is always
 * present, so a page opened a minute after the code was issued can show it as stale rather than as
 * broken; and the payload is *stored* by the hub, so a browser that opens after the QR was emitted
 * still has it. A channel that only ever emitted the code would be pairable exclusively by whoever
 * happened to be watching at the right second.
 *
 * ## The loop
 *
 * `start()` returns once **running**, not once connected — the same rule Telegram follows, and
 * sharper here: a pairing can take minutes of human time, and awaiting it would make boot wait on
 * somebody finding their phone. Everything after that happens on Baileys' event stream, and the
 * reconnect loop catches everything and never ends on its own. A loop that throws and returns leaves
 * a process that is running, reports nothing, and receives nothing forever.
 *
 * ## `loggedOut` is the one disconnect that is not transient
 *
 * Every other close is retried. `loggedOut` means the session was revoked — from the phone, or by
 * WhatsApp — and the stored credentials are now *worse than nothing*: reconnecting with them fails
 * forever and never issues a new QR, which is the "stuck with no QR" state that is the whole failure
 * mode worth caring about here. So they are deleted and pairing starts again from scratch.
 */

import { randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
// Types only: a runtime import would bundle a second copy of core into this plugin. See index.ts.
import type {
    ChannelHost,
    ChannelLimits,
    ChannelTransport,
    InboundQuote,
    OutboundMessage,
    RawInbound,
    SendResult,
} from "@dispach/core"
import { bareJid, numberOf, phoneJidOf } from "./jid.ts"
import { GroupPeople } from "./people.ts"

export { bareJid, numberOf, phoneJidOf } from "./jid.ts"

/**
 * The longest part a reply is sent in, in UTF-16 code units — 4,000, not WhatsApp's own 65,536.
 *
 * It was the provider's number until a pilot measured long replies arriving cut off at about 3,800
 * characters (VelaCrew Issue 31, 2026-12-08). Dispach sent each as one message and nothing here cut
 * it, so where it was cut is not known; parts the size Telegram takes arrive whole either way, and
 * are also how a phone reads a long answer.
 */
const MAX_MESSAGE_CHARS = 4_000

/**
 * Between chunks. Higher than Telegram's 350 ms on purpose: this is an unofficial client on an
 * account that can be banned, and a burst of messages is the shape that gets one flagged.
 */
const MIN_SEND_INTERVAL_MS = 1_000

/** After a dropped connection. Capped, because a client that stops trying never comes back. */
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000] as const

/**
 * Refused pairings before this stops asking.
 *
 * Low on purpose. Each attempt is a failed pairing recorded against a real WhatsApp number, and a
 * banned number has no appeal — so the cost of one attempt too many is far higher than the cost of
 * asking somebody to run the command again. Three is enough to ride out a single bad response and
 * far short of anything that looks like abuse.
 */
const MAX_PAIRING_REJECTIONS = 3

/** How many of our own sent message ids to remember, so a reply is never read back as input. */
const SENT_ID_MEMORY = 512

/** Group messages kept whole, so a reply can quote one and a reaction can name it. */
const RECENT_MEMORY = 512

/**
 * How old a message WhatsApp kept for us may be and still be handed on.
 *
 * A day, which is not how long one stays worth answering: core decides that (`maxAgeMs`), and reports
 * what it leaves unanswered. This only keeps a long absence from being reported a message at a time.
 */
const LATE_LIMIT_MS = 24 * 60 * 60_000

/**
 * What every message id this transport sends begins with.
 *
 * `sentIds` knows only what *this* process sent since it started. Two agents paired to one account
 * each see the other's reply in the chat with yourself as `fromMe`, in the owner's own chat, with
 * an id neither recorded — exactly what the owner typing looks like — so each answered the other
 * without end; and one agent restarted mid-conversation had forgotten its own last replies. An id
 * that says "an agent sent this" needs no memory and no shared state. `3EB0` is how every web
 * client's id starts, so the mark sits after it: eight hex digits a person's client produces by
 * chance once in four billion messages.
 */
const AGENT_ID_MARK = "3EB0A6E7C0DE"

/** A message id for an outgoing message: the mark, then 28 random hex digits (40 in all, as Baileys' own). */
export function agentMessageId(): string {
    return `${AGENT_ID_MARK}${randomBytes(14).toString("hex").toUpperCase()}`
}

/** Whether an agent's transport sent the message with this id — this one or any other. */
export function isAgentMessageId(id: string): boolean {
    return id.startsWith(AGENT_ID_MARK)
}

/**
 * How long a QR is offered before the next one replaces it.
 *
 * WhatsApp rotates it at roughly this interval and Baileys emits each one; this is what a reader
 * is told so a code nobody scanned in time reads as expired rather than as a broken scanner.
 */
const QR_TTL_MS = 60_000

/**
 * How long a pairing code is offered before it is treated as lapsed.
 *
 * Longer than the QR's, because the two rotate differently: WhatsApp reissues a QR every twenty
 * seconds or so, while a code is requested once and stays typeable for minutes. Generous rather
 * than exact — the cost of saying "expired" early is somebody discarding a code that still works.
 */
const PAIRING_CODE_TTL_MS = 180_000

/** How long to let the socket settle before asking for a code. Baileys' examples use the same. */
const PAIRING_CODE_DELAY_MS = 3_000

/** Baileys' `loggedOut`, inlined so the bundle does not depend on the enum's runtime shape. */
const LOGGED_OUT = 401
/**
 * WhatsApp asking the client to reconnect, as it does right after pairing and now and then on a
 * healthy session (Baileys' `restartRequired`). Planned, so it is neither a failure nor a disconnect
 * worth showing (pilot.13): it read as a brief "disconnected" on every occurrence.
 */
const RESTART_REQUIRED = 515
/** WhatsApp refusing the Web client version the socket announced, before any QR. */
const VERSION_REFUSED = 405
/** How long a connect waits for the current WhatsApp Web version before using Baileys' own. */
const VERSION_FETCH_MS = 5000

type VersionFetcher = (options: {
    signal?: AbortSignal
}) => Promise<{ version?: unknown; isLatest?: boolean }>

/**
 * The WhatsApp Web version to announce, or `undefined` for the one Baileys was built with.
 *
 * WhatsApp refuses an old version with a 405 before any QR, and Baileys' built-in one goes stale
 * between its releases: on 2026-12-01 rc14's `[2,3000,1043857760]` was refused on every attempt and
 * the current one paired every time. So each connect asks web.whatsapp.com, as Baileys' own helper
 * does. Never blocking: a failed, slow or unconfirmed answer falls back to the built-in version, so
 * an outage on that page costs at most five seconds and never a connect.
 */
export async function currentWebVersion(
    fetchLatest: VersionFetcher | undefined,
    timeoutMs = VERSION_FETCH_MS,
): Promise<[number, number, number] | undefined> {
    if (fetchLatest === undefined) return undefined
    try {
        const latest = await fetchLatest({ signal: AbortSignal.timeout(timeoutMs) })
        const v = latest.version
        const valid =
            Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0)
        // Baileys returns its built-in version with `isLatest: false` when the page could not be read.
        return latest.isLatest === true && valid ? (v as [number, number, number]) : undefined
    } catch {
        return undefined
    }
}

/**
 * Measured, reproduced at three levels, and said out loud rather than left to a README.
 *
 * Under Bun the WebSocket **opens** and Baileys' handshake never completes: no QR, no error, no
 * close — the same bundle gets a QR under Node in about two seconds. A raw `ws` probe to
 * `wss://web.whatsapp.com/ws/chat` opens under both, so it is not the transport layer and not this
 * code; it is somewhere inside the Noise handshake. Bun also warns that `ws`'s `upgrade` and
 * `unexpected-response` events are unimplemented, which is a real gap and may or may not be this one.
 *
 * That is why nothing this project ships runs under Bun: the npm bin, the brew formula and the
 * container image all run under Node since 0.1.3. What still reaches this line is `bun run
 * src/index.ts` from a checkout, and a channel that connects to nothing and reports nothing is the
 * exact failure this runtime exists to refuse — so it is named at start, as an error rather than a
 * refusal, because the cause is somebody else's and may be fixed without a release here.
 */
const BUN_LIMITATION = {
    code: "whatsapp_bun_unsupported",
    message:
        "WhatsApp pairing does not complete under Bun — the socket opens and the handshake never finishes.",
    hint: "Measured against the same bundle: it pairs under Node in about two seconds and never under Bun. Every shipped install (npm, brew, the container) runs under Node; this process is running from a checkout with `bun run`. Use `node` — or the installed command — instead. It keeps trying regardless, in case the cause is fixed upstream.",
} as const

/**
 * Whether this session has been accepted by the phone, whether or not login has finished.
 *
 * **`registered` alone was the bug.** After the code is typed, `pair-success` arrives, Baileys
 * writes `account` (and `me`, `platform`, `signalIdentities`) and logs *"expect to restart the
 * connection"*; WhatsApp then closes with 515 and login completes on the reconnect — and only
 * *then* does `messages-recv.js` set `registered = true`. On that reconnect `registered` is still
 * false, so a guard reading it requested a **second** code, and `requestPairingCode` overwrites
 * `me` and starts a fresh pairing on top of the one that was about to finish. Measured on a real
 * session: the phone listed the device, and the creds on disk held `me` and `pairingCode` and none
 * of the pair-success fields — the state that second request leaves behind.
 *
 * `account` is written by pair-success and by nothing else, so it is the signal. Unknown reads as
 * paired, for the reason `#requestCode` already gives: treating a working session as unpaired is
 * the worse of the two errors.
 */
function pairedOnDisk(socket: WhatsAppSocket): boolean {
    const creds = socket.authState?.creds
    if (creds === undefined) return true
    return creds.registered === true || (creds.account !== undefined && creds.account !== null)
}

/** True under Bun. `Bun` is a global the runtime defines and Node does not. */
function onBun(): boolean {
    return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"
}

/**
 * The slice of Baileys this transport uses.
 *
 * Declared rather than imported as types, because the package is loaded through a dynamic import —
 * the socket is not constructed until `start()`, so a manifest that names the channel but never
 * runs it pays nothing, and an agent that never uses WhatsApp never loads 6.8 MB of it.
 */
export interface WhatsAppSocket {
    ev: {
        on(event: "connection.update", handler: (update: ConnectionUpdate) => void): void
        on(event: "creds.update", handler: () => void | Promise<void>): void
        on(event: "messages.upsert", handler: (upsert: MessagesUpsert) => void): void
    }
    sendMessage(
        jid: string,
        content:
            | { text: string; mentions?: string[] }
            | { image: Uint8Array; mimetype: string; caption?: string; mentions?: string[] }
            | { audio: Uint8Array; mimetype: string; ptt: boolean }
            /** An empty `text` takes the reaction off. */
            | { react: { text: string; key: NonNullable<WhatsAppMessage["key"]> } },
        /** Baileys takes the id from here when given one, instead of generating its own. */
        options?: { messageId?: string; quoted?: WhatsAppMessage },
    ): Promise<{ key?: { id?: string } } | undefined>
    sendPresenceUpdate(presence: string, jid?: string): Promise<void>
    logout(): Promise<void>
    end(error?: Error): void
    /** What WhatsApp knows of a group the account is in. Optional: a stub has none. */
    groupMetadata?(jid: string): Promise<{ subject?: string } | undefined>
    /**
     * Ask WhatsApp for an eight-character code to type into the phone, instead of a QR to scan.
     *
     * Optional because it is a property of the installed Baileys rather than of this interface —
     * a build without it must degrade to the QR, not fail to start.
     */
    requestPairingCode?(phoneNumber: string): Promise<string>
    /**
     * Baileys' own view of this session. Absent on a stub.
     *
     * Two fields matter and they are set at different moments. `account` is written by
     * `pair-success` — the phone accepted the code — and survives the restart WhatsApp then
     * demands. `registered` is written only once login completes on the connection *after* that
     * restart. In between, a session is paired and not yet registered, and that window is where
     * a guard reading only `registered` asks for a second code.
     */
    authState?: { creds?: { registered?: boolean; account?: unknown } }
    /**
     * The linked account, once connected. `id` is a phone JID or a LID; `lid` is the LID form when
     * Baileys knows it. Both are needed to recognise the owner's own messages, because WhatsApp
     * addresses the same chat by either depending on the peer.
     */
    user?: { id: string; lid?: string }
    /**
     * Baileys' own LID to phone-number map, learnt from usync and history. Optional: a stub has none,
     * and a sender who hides their number has no entry in it.
     */
    signalRepository?: { lidMapping?: { getPNForLID(lid: string): Promise<string | null> } }
}

export interface ConnectionUpdate {
    connection?: "close" | "connecting" | "open"
    qr?: string
    lastDisconnect?: { error?: { output?: { statusCode?: number }; message?: string } }
}

export interface MessagesUpsert {
    type: string
    messages: readonly WhatsAppMessage[]
}

export interface WhatsAppMessage {
    key?: {
        remoteJid?: string | null
        /**
         * The other spelling of `remoteJid`. WhatsApp now addresses many chats by **LID** — an
         * opaque per-account id ending `@lid` — and carries the phone-number form here, or the
         * reverse. Reading only `remoteJid` reports a LID's digits as the sender, which matches
         * nobody's `allowFrom`.
         */
        remoteJidAlt?: string | null
        fromMe?: boolean | null
        id?: string | null
        /** In a group, the member who wrote it. LID or phone form, like `remoteJid`. */
        participant?: string | null
        /** The other spelling of `participant`, as `remoteJidAlt` is of `remoteJid`. */
        participantAlt?: string | null
    }
    pushName?: string | null
    messageTimestamp?: number | { toNumber(): number } | null
    message?: WhatsAppBody | null
}

/** What a message says, in whichever of Baileys' shapes. */
export type WhatsAppBody = {
    conversation?: string | null
    extendedTextMessage?: { text?: string | null; contextInfo?: ContextInfo | null } | null
    imageMessage?: {
        caption?: string | null
        fileLength?: number | { toNumber(): number } | null
        contextInfo?: ContextInfo | null
    } | null
    videoMessage?: { caption?: string | null; contextInfo?: ContextInfo | null } | null
    documentMessage?: {
        caption?: string | null
        fileName?: string | null
        mimetype?: string | null
        fileLength?: number | { toNumber(): number } | null
        contextInfo?: ContextInfo | null
    } | null
    /** A voice note (`ptt`) or an audio file. OGG/Opus for a voice note. */
    audioMessage?: {
        mimetype?: string | null
        seconds?: number | null
        fileLength?: number | { toNumber(): number } | null
        contextInfo?: ContextInfo | null
    } | null
    /**
     * A file sent with a caption arrives wrapped: the document and its caption are inside. Read
     * through `bodyOf`; before it was, such a file and its caption were dropped (VelaCrew PL-15).
     */
    documentWithCaptionMessage?: Wrapped | null
    /** How a group with disappearing messages wraps some of them. */
    ephemeralMessage?: Wrapped | null
    viewOnceMessage?: Wrapped | null
    viewOnceMessageV2?: Wrapped | null
    /** A poll, in each version WhatsApp has sent one as. */
    pollCreationMessage?: Poll | null
    pollCreationMessageV2?: Poll | null
    pollCreationMessageV3?: Poll | null
    /** A message about a message: `type` 0 deletes the one `key` names, 14 gives it new words. */
    protocolMessage?: {
        type?: number | null
        key?: { id?: string | null } | null
        editedMessage?: WhatsAppBody | null
    } | null
    /** Some clients wrap an edit's `protocolMessage` in this. */
    editedMessage?: Wrapped | null
}

type Wrapped = { message?: WhatsAppBody | null }
type Poll = {
    name?: string | null
    options?: readonly { optionName?: string | null }[] | null
    contextInfo?: ContextInfo | null
}

const PROTOCOL_DELETE = 0
const PROTOCOL_EDIT = 14

/** The message's own content, out of whatever Baileys keeps around it: a caption, a timer, an edit. */
export function bodyOf(message: Pick<WhatsAppMessage, "message">): WhatsAppBody | undefined {
    let body = message.message ?? undefined
    // Bounded: a message wrapped in itself would otherwise never end.
    for (let depth = 0; depth < 5; depth += 1) {
        const inner =
            body?.documentWithCaptionMessage?.message ??
            body?.ephemeralMessage?.message ??
            body?.viewOnceMessage?.message ??
            body?.viewOnceMessageV2?.message ??
            body?.editedMessage?.message
        if (inner === null || inner === undefined) break
        body = inner
    }
    return body
}

const pollOf = (body: WhatsAppBody | undefined): Poll | undefined =>
    body?.pollCreationMessage ??
    body?.pollCreationMessageV2 ??
    body?.pollCreationMessageV3 ??
    undefined

/** The words in a message, whichever kind carries them. */
function wordsOf(body: WhatsAppBody | undefined): string {
    const poll = pollOf(body)
    return (
        body?.conversation ??
        body?.extendedTextMessage?.text ??
        body?.imageMessage?.caption ??
        body?.videoMessage?.caption ??
        body?.documentMessage?.caption ??
        (poll === undefined
            ? ""
            : `Poll: ${poll.name ?? ""} (${(poll.options ?? []).map((option) => option.optionName).join(" / ")})`)
    )
}

/** What a message says about other messages and people: whom it @mentions, which one it replies to. */
export interface ContextInfo {
    /** Every JID the message @mentions, LID or phone form. */
    mentionedJid?: readonly string[] | null
    /** The id of the message this one replies to. */
    stanzaId?: string | null
    /** Who wrote that message, LID or phone form, and what it said. */
    participant?: string | null
    quotedMessage?: WhatsAppBody | null
}

/** What `start()` needs from Baileys. Injected whole so a test never loads the real package. */
export interface BaileysApi {
    connect(options: {
        readonly authDir: string
        /** The bracketed half of the Linked-devices label. `Ubuntu` when absent. */
        readonly deviceName?: string
        readonly onUpdate: (update: ConnectionUpdate) => void
        readonly onCreds: () => void | Promise<void>
        readonly onMessages: (upsert: MessagesUpsert) => void
    }): Promise<WhatsAppSocket>
    /**
     * A message's media, decrypted. Optional so a test double need not implement it; without it a
     * voice note is reported to the sender as one that could not be fetched.
     */
    download?(message: WhatsAppMessage): Promise<Uint8Array>
}

export interface WhatsAppTransportOptions {
    readonly id: string
    /** Where Baileys keeps the paired session. Absolute by the time it reaches here. */
    readonly authDir: string
    /**
     * The number of the WhatsApp account this agent becomes a linked device of, digits only.
     *
     * Set it and pairing is an **eight-character code typed into the phone** instead of a QR to
     * scan — which is the only route that works at all when the surface offering it cannot draw a
     * QR, and the better one everywhere else.
     *
     * **This is not `allowFrom`, and the two must never be folded together.** `allowFrom` is the
     * inbound gate: who may talk to the agent. This is the account it *runs as*. They are usually
     * different people, and conflating them is the documented "chat not found" class of failure
     * one field over.
     */
    readonly pairWith?: string
    /**
     * What the phone shows under *Linked devices*, in the bracket: `Google Chrome (<deviceName>)`.
     *
     * The left token is a protobuf enum the phone renders from `platformType`, so it cannot carry
     * a name; the bracket is `browser[0]`, the one free-text slot. Optional and off by default
     * because WhatsApp validates the pairing-by-code request against canonical browser labels and
     * **some accounts refuse a non-standard one** (Baileys #2560, OpenWA #1666): the code is
     * issued, the phone says it could not link, and the socket is closed as logged out. The
     * refusal names this field when it is set.
     */
    readonly deviceName?: string
    /**
     * Group JIDs (`…@g.us`) the agent may answer in. Empty, it answers in none: a group is mostly
     * people nobody put in `allowFrom`, and the agent may hold tools. In a listed group it answers
     * only a message that @mentions it or replies to it, and `allowFrom` still applies to the member.
     */
    readonly groups?: readonly string[]
    /** Injected by the tests, which never reach WhatsApp. */
    readonly api?: BaileysApi
    /**
     * How long to let the socket settle before asking for a pairing code.
     *
     * A seam for the same reason `api` is one: the wait is three seconds of real time, and a suite
     * that actually slept it would trade a fast check for a slow one and teach everybody to skip
     * the file. Nothing in a manifest sets this.
     */
    readonly pairingDelayMs?: number
}

export class WhatsAppTransport implements ChannelTransport {
    readonly id: string
    readonly type = "whatsapp"
    readonly limits: ChannelLimits = {
        maxMessageChars: MAX_MESSAGE_CHARS,
        // **Honest `false`.** Baileys generates the message id client-side, and WhatsApp does not
        // promise to deduplicate a re-sent one — so declaring `true` would convert the outbox's
        // visible `uncertain` flag into a silent duplicate, which is strictly worse than the
        // ambiguity it would be hiding.
        idempotentSend: false,
        attachments: true,
        voiceNotes: true,
        minSendIntervalMs: MIN_SEND_INTERVAL_MS,
    }

    /**
     * The paired account may always talk to its own agent. Set from `pairWith`, because the
     * person who typed the code is the account, and an empty `allowFrom` refused exactly them.
     */
    readonly alwaysAllow: readonly string[]
    readonly #authDir: string
    readonly #pairWith: string | undefined
    readonly #deviceName: string | undefined
    readonly #pairingDelayMs: number
    readonly #groups: ReadonlySet<string>
    /** Unlisted groups already reported, so a busy one is named once rather than on every mention. */
    readonly #reportedGroups = new Set<string>()
    /** Listed groups' names, so each message from one says what people call it (`peerName`). */
    readonly #groupNames = new Map<string, { name?: string; at: number }>()
    readonly #api: BaileysApi | undefined
    /** The API the connect loop is using, injected or loaded — what downloads a voice note. */
    #loaded: BaileysApi | undefined

    #host: ChannelHost | undefined
    #socket: WhatsAppSocket | undefined
    /** Inbound batches waiting on a LID lookup, so a later message is never received before them. */
    #inbound: Promise<void> | undefined
    #running = false
    #failures = 0
    /**
     * A code has been issued for this socket, so the QR updates that keep arriving are ignored.
     *
     * Baileys emits `qr` on the same connection whether or not a pairing code was requested, and
     * it reissues roughly every twenty seconds. Without this the channel's status alternates
     * between the code somebody is typing and a barcode they did not ask for — and the code
     * disappears from the panel mid-entry, which reads as the pairing having failed.
     *
     * Per socket, cleared on reconnect, because a fresh socket needs a fresh code.
     *
     * Set **before** the request rather than after it, because the settle wait is three seconds and
     * Baileys emits its first QR inside that window: without it the panel showed a barcode, then
     * replaced it with a code, which reads as the first one having failed. Cleared again if the
     * request is refused, since the QR is then the only route left and suppressing it would leave
     * a channel offering nothing at all.
     */
    #codeIssued = false
    /**
     * Whether this attempt began from a session WhatsApp had already registered.
     *
     * **This, and not "has it connected yet", is what tells a revocation from a refused pairing.**
     * The first version used a connection having opened in *this process*, which is a different
     * question and got the documented case backwards: credentials revoked from the phone while the
     * process was down produce a `loggedOut` on the very first connect, and that must still wipe
     * and offer a fresh code — it is the stuck-with-no-QR state the branch exists for.
     *
     * Unknown counts as registered, which is the same default `#requestCode` takes and for the same
     * reason: treating a working session as unpaired is the worse of the two errors.
     */
    #startedRegistered = true
    /** Consecutive `loggedOut` closes on a session that has never connected. */
    #pairingRejections = 0
    /** Set when pairing has been refused enough times to stop asking. Ends the reconnect loop. */
    #pairingGivenUp = false
    /**
     * The linked account's own identities, normalised. Filled from `socket.user` on open.
     *
     * What makes a self-chat answerable: the owner typing to themselves arrives as `fromMe` on a
     * chat whose peer is one of these, and that is the one `fromMe` message the agent must read.
     */
    #ownJids = new Set<string>()
    /**
     * Ids of messages this transport sent, so its own replies are never read back as input.
     *
     * A ring rather than a growing set: an agent that answers for a week would otherwise hold
     * every id it ever sent. Baileys ids are unique per session, so recent is enough.
     */
    #sentIds: string[] = []
    /** Names, for mentions in both directions. */
    readonly #people = new GroupPeople()
    /** Group messages by id, oldest first. See `RECENT_MEMORY`. */
    readonly #recent = new Map<string, WhatsAppMessage>()
    #loop: Promise<void> | undefined
    /** Set by a 515 close, so the loop reconnects without backing off. */
    #restartNow = false

    constructor(options: WhatsAppTransportOptions) {
        this.id = options.id
        this.#authDir = options.authDir
        this.#pairWith = options.pairWith
        this.#deviceName = options.deviceName
        this.alwaysAllow =
            options.pairWith === undefined || options.pairWith === "" ? [] : [options.pairWith]
        this.#pairingDelayMs = options.pairingDelayMs ?? PAIRING_CODE_DELAY_MS
        this.#groups = new Set(options.groups ?? [])
        this.#api = options.api
    }

    /**
     * Begin connecting. Returns once running, never once paired.
     *
     * The connection is established on a detached loop for the reason every channel here follows and
     * one more: pairing is a person finding their phone, and a boot that waited for that is a boot
     * that never finishes on a fresh install.
     */
    async start(host: ChannelHost): Promise<void> {
        if (this.#running) return
        this.#running = true
        this.#host = host
        // No `status("starting")` here: `ChannelHub.startAgent` emits it for every transport just
        // before calling this, and a second one printed the line twice on the serve banner.
        if (onBun()) host.error(BUN_LIMITATION)
        this.#loop = this.#connect(host)
    }

    async stop(): Promise<void> {
        if (!this.#running) return
        this.#running = false
        try {
            // `end`, never `logout`: logging out **revokes the pairing**, so a restart would need
            // somebody to scan a QR again. Stopping a process is not a decision to unpair.
            this.#socket?.end()
        } catch {
            // Best effort — the process is going away either way.
        }
        this.#socket = undefined
        // **Released here rather than waited for.** The loop parks on a promise that a
        // `connection: "close"` event resolves, and `stop()` awaits the loop — so leaving it to the
        // provider to emit that event makes our own shutdown depend on a socket we have just told
        // to end. It hung for the full test timeout the first time this ran, which is what a
        // process that will not exit looks like from outside.
        this.#resolveClosed?.()
        this.#resolveClosed = undefined
        await this.#loop?.catch(() => {})
        this.#loop = undefined
        this.#host?.status("disconnected")
        this.#host = undefined
    }

    async send(message: OutboundMessage): Promise<SendResult> {
        const socket = this.#socket
        if (socket === undefined) {
            return {
                ok: false,
                // Retryable: the outbox holds it and the reconnect loop is still trying. A reply
                // written while the link was down should arrive when it comes back, not be lost.
                retryable: true,
                error: {
                    code: "whatsapp_not_connected",
                    message: `Channel "${this.id}" is not connected to WhatsApp.`,
                    hint: "The reconnect loop keeps trying and the outbox holds this message. If it never connects, the pairing was probably revoked — check the channel's status, which carries the QR when one is waiting to be scanned.",
                },
            }
        }
        try {
            const attachment = message.attachment
            const to = jidOf(message.recipient)
            const { text, mentions } = to.endsWith("@g.us")
                ? this.#people.tagged(to, message.text)
                : { text: message.text, mentions: [] }
            const tags = mentions.length === 0 ? {} : { mentions }
            const quoted = message.replyTo === undefined ? undefined : this.#quotable(to, message)
            const sent = await socket.sendMessage(
                to,
                attachment === undefined
                    ? { text, ...tags }
                    : attachment.mimeType.startsWith("audio/")
                      ? // `ptt` is what makes it a voice note — the waveform bubble — rather than an
                        // audio file; WhatsApp plays it only as Ogg/Opus, which media.speech returns.
                        {
                            audio: await readFile(attachment.path),
                            mimetype: "audio/ogg; codecs=opus",
                            ptt: true,
                        }
                      : {
                            image: await readFile(attachment.path),
                            mimetype: attachment.mimeType,
                            ...(text === "" ? {} : { caption: text, ...tags }),
                        },
                { messageId: agentMessageId(), ...(quoted === undefined ? {} : { quoted }) },
            )
            const id = sent?.key?.id
            if (id !== undefined && id !== null) {
                this.#sentIds.push(id)
                if (this.#sentIds.length > SENT_ID_MEMORY) this.#sentIds.shift()
            }
            return id === undefined || id === null
                ? { ok: true }
                : { ok: true, providerMessageId: id }
        } catch (cause) {
            return {
                ok: false,
                retryable: true,
                error: {
                    code: "whatsapp_send_failed",
                    message: cause instanceof Error ? cause.message : String(cause),
                    hint: "Retried, because an unclassified failure from an unofficial client is not one known to be permanent. A recipient that does not exist on WhatsApp fails this way too, and that one will not recover — check the number against `allowFrom`.",
                },
            }
        }
    }

    /**
     * Forget the pairing: delete the session and drop the socket so the loop offers a QR again.
     *
     * Safe while running and while stopped, which the interface requires and which matters here
     * because the useful moment is *while* it is connected to the wrong phone. It does not call
     * Baileys' `logout()`: that asks WhatsApp to revoke the device and needs a live connection, so
     * it fails exactly when somebody most wants this — when the session is broken. Deleting the
     * credentials achieves the local half unconditionally, and the phone's linked-devices screen is
     * where a stale entry is removed.
     */
    async reset(): Promise<void> {
        this.#wipeCredentials()
        try {
            this.#socket?.end()
        } catch {
            // Best effort: the session is already gone, and the loop reconnects either way.
        }
        this.#socket = undefined
        this.#failures = 0
        this.#host?.status("disconnected", "unpaired — scan the next QR to link a device")
        // Releases the loop's wait so it reconnects immediately rather than after the next close
        // event, which a socket we have just ended may never send.
        this.#resolveClosed?.()
        this.#resolveClosed = undefined
    }

    async typing(recipient: string): Promise<void> {
        await this.#socket?.sendPresenceUpdate("composing", jidOf(recipient))
    }

    async react(recipient: string, providerMessageId: string, emoji: string): Promise<void> {
        const key = this.#recent.get(providerMessageId)?.key
        // WhatsApp finds a group message by its author too, so one this process never saw has no key.
        if (key === undefined) return
        await this.#socket?.sendMessage(
            jidOf(recipient),
            { react: { text: emoji, key } },
            { messageId: agentMessageId() },
        )
    }

    /** The message a reply answers, as WhatsApp sent it, or rebuilt from the delivery after a restart. */
    #quotable(to: string, message: OutboundMessage): WhatsAppMessage | undefined {
        const asked = message.replyTo
        if (asked === undefined) return undefined
        return (
            this.#recent.get(asked.providerMessageId) ?? {
                key: {
                    remoteJid: to,
                    id: asked.providerMessageId,
                    fromMe: false,
                    ...(asked.senderId === undefined ? {} : { participant: asked.senderId }),
                },
                message: { conversation: asked.text ?? "" },
            }
        )
    }

    /**
     * Connect, and keep reconnecting. The only thing that ends this is `stop()`.
     *
     * Baileys hands back a socket whose events carry everything; a close is either transient (retry
     * with backoff) or `loggedOut` (wipe and start pairing again). Anything thrown here is caught and
     * retried, because a loop that returns leaves a channel that is registered, reports nothing and
     * receives nothing.
     */
    async #connect(host: ChannelHost): Promise<void> {
        while (this.#running && !this.#pairingGivenUp) {
            try {
                const api = this.#api ?? (await loadBaileys())
                this.#loaded = api
                mkdirSync(this.#authDir, { recursive: true, mode: 0o700 })
                // **Decided before the socket exists, not once a code is in hand.** The intent to
                // pair by code is known from the configuration, and Baileys starts emitting QRs as
                // soon as it connects — so a flag set after the request leaves a window in which a
                // barcode reaches the panel and is then replaced, which reads as a failed attempt.
                // `#requestCode` clears it again if the request is refused.
                this.#codeIssued = this.#pairWith !== undefined && this.#pairWith !== ""
                const socket = await api.connect({
                    authDir: this.#authDir,
                    ...(this.#deviceName === undefined ? {} : { deviceName: this.#deviceName }),
                    onUpdate: (update) => this.#onUpdate(host, update),
                    onCreds: () => this.#secureAuthDir(),
                    onMessages: (upsert) => this.#onMessages(host, upsert),
                })
                this.#socket = socket
                // Captured before anything can change it: `creds.update` fires during pairing, so
                // reading this at close time would report the state pairing left behind rather than
                // the one it started from.
                this.#startedRegistered = pairedOnDisk(socket)
                await this.#requestCode(host, socket)
                // Returns once the socket exists. Everything after this is events, and the loop
                // only comes round again when one of them says the connection closed.
                await this.#closed()
            } catch (cause) {
                if (!this.#running) return
                this.#report(host, cause)
            }
            if (!this.#running) return
            // A restart WhatsApp asked for is taken at once; anything else backs off.
            const now = this.#restartNow
            this.#restartNow = false
            if (!now) await sleep(this.#backoff())
        }
    }

    /**
     * Ask for a pairing code, when a number was configured and this session is not already linked.
     *
     * **Guarded on `registered`, which is the whole correctness of it.** Asking again on a session
     * that is already paired is at best wasted and at worst logs the device out — and this runs
     * inside the reconnect loop, so every transient close would reach it. Baileys' own creds are
     * the authority; a build that does not expose them is treated as *registered* rather than not,
     * because re-pairing a working channel is the worse of the two errors.
     *
     * A failure here is reported and **not** rethrown: the QR path is still live on the same
     * socket, so a channel that cannot get a code can still be paired by scanning. Turning that
     * into a reconnect would take the QR away too.
     */
    async #requestCode(host: ChannelHost, socket: WhatsAppSocket): Promise<void> {
        const number = this.#pairWith
        if (number === undefined || number === "") return
        if (pairedOnDisk(socket)) return
        if (typeof socket.requestPairingCode !== "function") {
            host.status(
                "needs_input",
                `channel "${this.id}" is set to pair by code and this build of baileys cannot`,
                {
                    kind: "qr",
                    payload: "",
                    expiresAt: new Date(Date.now() + QR_TTL_MS).toISOString(),
                },
            )
            return
        }
        try {
            // WhatsApp refuses a request that arrives before the socket has finished opening, and
            // the refusal is a close rather than an error — indistinguishable from a network fault
            // at the point it surfaces. Baileys' own examples wait; so does this.
            await sleep(this.#pairingDelayMs)
            if (!this.#running) return
            const code = await socket.requestPairingCode(number)
            host.status(
                "needs_input",
                `enter this code on WhatsApp for +${number} — Linked devices › Link with phone number`,
                {
                    kind: "pairing_code",
                    payload: code,
                    expiresAt: new Date(Date.now() + PAIRING_CODE_TTL_MS).toISOString(),
                },
            )
        } catch (cause) {
            // The QR is the only route left, so it must start reaching the host again.
            this.#codeIssued = false
            this.#report(host, cause)
        }
    }

    /** Resolves when `connection: "close"` is seen, which is what `#onUpdate` sets. */
    #closed(): Promise<void> {
        /**
         * **Already stopped means already closed**, and without this the loop parks forever.
         *
         * `stop()` resolves whatever promise this last handed out — but between `api.connect`
         * returning and this being called there is a window with no promise to resolve, so a
         * `stop()` landing in it resolved nothing and the `await this.#loop` inside it then waited
         * on a promise nobody would ever settle. The window was one await wide and grew to two when
         * pairing-code requests landed between them, at which point a test that stops immediately
         * after starting hung for its full timeout — which is exactly what a process that will not
         * exit looks like from outside, and is the same failure `stop()` already carries a comment
         * about.
         */
        if (!this.#running) return Promise.resolve()
        return new Promise((resolve) => {
            this.#resolveClosed = resolve
        })
    }
    #resolveClosed: (() => void) | undefined

    #onUpdate(host: ChannelHost, update: ConnectionUpdate): void {
        if (update.qr !== undefined && update.qr !== "" && !this.#codeIssued) {
            // **The first producer of `needs_input`.** The payload is the raw QR string — the
            // caller renders it, because a terminal wants an ASCII block and a browser wants an
            // <img>, and a transport that picked one would be wrong for the other.
            host.status("needs_input", `scan to pair channel "${this.id}"`, {
                kind: "qr",
                payload: update.qr,
                expiresAt: new Date(Date.now() + QR_TTL_MS).toISOString(),
            })
            return
        }

        if (update.connection === "open") {
            this.#pairingRejections = 0
            this.#failures = 0
            const me = this.#socket?.user
            this.#ownJids.clear()
            if (me?.id !== undefined) this.#ownJids.add(bareJid(me.id))
            if (me?.lid !== undefined) this.#ownJids.add(bareJid(me.lid))
            for (const group of this.#groups) this.#lookUpGroupName(group)
            host.status("connected", "paired")
            return
        }

        if (update.connection === "close") {
            const code = update.lastDisconnect?.error?.output?.statusCode
            if (code === LOGGED_OUT) {
                /**
                 * **Two different events wear this status code, and treating them alike burns the
                 * number.**
                 *
                 * A session that *had* connected and is now logged out was revoked by a person, on
                 * the phone's linked-devices screen. Wiping and pairing again is exactly right.
                 *
                 * A session that has **never** connected and is logged out had its *pairing attempt*
                 * refused. Wiping and retrying immediately is then a loop: measured in the container
                 * at three codes in fifteen seconds, each invalidated before anybody could finish
                 * typing the one before it — and every pass is another failed pairing against a real
                 * WhatsApp number, which decision 8.4 says is the thing that gets an account banned
                 * with no appeal. The old code never touched `#failures` here, so the backoff stayed
                 * at one second forever.
                 *
                 * So a refused pairing counts, backs off, and eventually stops asking.
                 */
                this.#wipeCredentials()
                if (this.#startedRegistered) {
                    this.#pairingRejections = 0
                    host.status("disconnected", "logged out — pairing again, scan the next QR")
                    host.error({
                        code: "whatsapp_logged_out",
                        message: `Channel "${this.id}" was logged out of WhatsApp.`,
                        hint: "The stored session was revoked — from the phone's linked-devices screen, or by WhatsApp. The saved credentials have been deleted and a new QR follows; scan it to pair again.",
                    })
                } else {
                    this.#pairingRejections += 1
                    this.#failures += 1
                    if (this.#pairingRejections >= MAX_PAIRING_REJECTIONS) {
                        this.#pairingGivenUp = true
                        host.status(
                            "error",
                            `pairing refused ${this.#pairingRejections} times — not asking again`,
                        )
                        host.error({
                            code: "whatsapp_pairing_refused",
                            message: `WhatsApp refused ${this.#pairingRejections} pairing attempts for channel "${this.id}" and none completed.`,
                            hint: onBun()
                                ? "This is what the Bun limitation looks like from the outside: a code is issued and invalidated seconds later. Pair using the npm-installed package, whose bin runs under Node, then bring the paired session back. Retrying here only spends failed pairings against the number."
                                : this.#deviceName !== undefined
                                  ? `deviceName is set ("${this.#deviceName}"), and some accounts refuse a non-standard device name under pairing-by-code. Remove deviceName from the channel and pair again; check the number too. Repeated failed pairings are the thing that gets an account restricted, so this stops rather than continuing.`
                                  : "Check that the number is the one WhatsApp is registered to, in digits with no +. Repeated failed pairings are the thing that gets an account restricted, so this stops rather than continuing.",
                        })
                    } else {
                        host.status("disconnected", "pairing refused — trying once more")
                    }
                }
            } else if (code === RESTART_REQUIRED) {
                // Reconnects at once, with no status change and no failure counted.
                this.#restartNow = true
            } else {
                this.#failures += 1
                // Reported on the first failure and every eighth after it, so a long outage leaves
                // a trail without burying every other event in the stream.
                if (this.#failures === 1 || this.#failures % 8 === 0) {
                    host.status(
                        "disconnected",
                        code === VERSION_REFUSED
                            ? "WhatsApp refused this client's Web version (405)"
                            : (update.lastDisconnect?.error?.message ?? "connection closed"),
                    )
                }
            }
            this.#socket = undefined
            this.#resolveClosed?.()
            this.#resolveClosed = undefined
        }
    }

    #onMessages(host: ChannelHost, upsert: MessagesUpsert): void {
        // `notify` is a live message. `append` is one WhatsApp kept while this device was away, and
        // also what a fresh pairing replays: days of conversation, and answering that is the worst
        // possible first impression. So it counts only on a session that was already paired, and only
        // for as long as `LATE_LIMIT_MS`; whether it is still worth an answer is core's decision.
        const late = upsert.type === "append"
        if (upsert.type !== "notify" && !(late && this.#startedRegistered)) return
        const messages = late ? upsert.messages.filter(isRecent) : upsert.messages
        if (messages.length === 0) return
        // A LID with no phone form beside it: ask Baileys' map for the number first. Batches then
        // queue behind each other, so the lookup never reorders a conversation.
        const lookup = this.#socket?.signalRepository?.lidMapping
        if (this.#inbound === undefined && (lookup === undefined || !messages.some(lacksPhone))) {
            this.#deliver(host, messages, late)
            return
        }
        const run: Promise<void> = (this.#inbound ?? Promise.resolve())
            .then(async () => {
                const found = await Promise.all(
                    messages.map(async (message) => ({
                        message: await withPhoneJids(message, lookup),
                        phones: await phonesOf(message, lookup),
                    })),
                )
                for (const { message, phones } of found) {
                    this.#deliver(host, [message], late, phones)
                }
            })
            .catch(() => undefined)
            .finally(() => {
                if (this.#inbound === run) this.#inbound = undefined
            })
        this.#inbound = run
    }

    #deliver(
        host: ChannelHost,
        messages: readonly WhatsAppMessage[],
        late = false,
        phones?: ReadonlyMap<string, string>,
    ): void {
        const context: InboundContext = {
            ownJids: this.#ownJids,
            sentIds: this.#sentIds,
            groups: this.#groups,
            people: this.#people,
            ...(phones === undefined ? {} : { phones }),
        }
        for (const arrived of messages) {
            const about = bodyOf(arrived)?.protocolMessage
            const id = about?.key?.id
            const peerId = arrived.key?.remoteJid
            if (about !== null && about !== undefined) {
                if (typeof id !== "string" || typeof peerId !== "string") continue
                if (about.type === PROTOCOL_DELETE) {
                    this.#recent.delete(id)
                    const inGroup = peerId.endsWith("@g.us")
                    // A group admin may delete anybody's message, so who deleted it goes with it: a
                    // question is withdrawn only by the person who asked it.
                    const by = arrived.key?.participant
                    if (inGroup && (by === null || by === undefined || by === "")) continue
                    host.withdraw?.({
                        peerId: inGroup ? peerId : phoneJidOf(peerId, arrived.key?.remoteJidAlt),
                        providerMessageId: id,
                        ...(inGroup && typeof by === "string"
                            ? { senderId: phoneJidOf(by, arrived.key?.participantAlt) }
                            : {}),
                    })
                    continue
                }
                // One to one, an edit changes words the agent has already been given.
                if (about.type !== PROTOCOL_EDIT || !peerId.endsWith("@g.us")) continue
            }
            const edited = about?.type === PROTOCOL_EDIT && typeof id === "string"
            // An edit changes a message only when its author sent it. One whose original is no longer
            // remembered is passed on, and core checks it against what it still holds.
            const original = edited ? this.#recent.get(id) : undefined
            if (original !== undefined && authorOf(original) !== authorOf(arrived)) continue
            const message: WhatsAppMessage = edited
                ? { ...arrived, key: { ...arrived.key, id }, message: about.editedMessage ?? null }
                : arrived
            // An edit of a message not remembered is not remembered either: its sender would become
            // the author every later edit is checked against, whoever really wrote it.
            if (!edited || original !== undefined) this.#remember(message)
            const raw = toInbound(message, context) ?? overheardOf(message, context)
            if (raw === undefined) {
                this.#reportUnlistedGroup(host, message, context)
                continue
            }
            const peerName = raw.group === true ? this.#groupNameOf(raw.peerId) : undefined
            host.receive({
                ...raw,
                ...(peerName === undefined ? {} : { peerName }),
                ...this.#mediaOf(message),
                ...(raw.quoted === undefined
                    ? {}
                    : { quoted: this.#quotedMedia(message, raw.quoted) }),
                ...(edited ? { edited: true as const } : {}),
                ...(late ? { late: true as const } : {}),
            })
        }
    }

    /**
     * A listed group's name as last looked up, and a fresh look-up when there is none or it is an hour
     * old: the name rides on the next message rather than holding this one up.
     */
    #groupNameOf(group: string): string | undefined {
        const known = this.#groupNames.get(group)
        if (known === undefined || Date.now() - known.at > GROUP_NAME_TTL_MS)
            this.#lookUpGroupName(group)
        return known?.name
    }

    #lookUpGroupName(group: string): void {
        const asked = this.#socket?.groupMetadata?.(group)
        if (asked === undefined) return
        const before = this.#groupNames.get(group)
        // Marked as asked at once, so a burst of messages asks once.
        this.#groupNames.set(group, {
            ...(before?.name === undefined ? {} : { name: before.name }),
            at: Date.now(),
        })
        void groupName(asked).then((name) => {
            if (name !== undefined) this.#groupNames.set(group, { name, at: Date.now() })
        })
    }

    /** Keep a listed group's message and its author's name: what a later reply or mention needs. */
    #remember(message: WhatsAppMessage): void {
        const { remoteJid: group, id, participant, participantAlt } = message.key ?? {}
        if (typeof group !== "string" || !this.#groups.has(group)) return
        if (typeof participant === "string" && participant !== "") {
            this.#people.see(group, participant, participantAlt, message.pushName)
        }
        if (typeof id !== "string" || message.message === null || message.message === undefined)
            return
        this.#recent.delete(id)
        this.#recent.set(id, message)
        const [oldest] = this.#recent.keys()
        if (this.#recent.size > RECENT_MEMORY && oldest !== undefined) this.#recent.delete(oldest)
    }

    #mediaOf(message: WhatsAppMessage): Pick<RawInbound, "audio" | "images" | "files"> {
        const heard = audioOf(message)
        const seen = imageOf(message)
        const filed = fileOf(message)
        const baileys = this.#loaded
        const fetch = async () => {
            if (baileys?.download === undefined) {
                throw new Error("this Baileys build cannot download media")
            }
            return baileys.download(message)
        }
        return {
            ...(heard === undefined ? {} : { audio: { ...heard, fetch } }),
            ...(seen === undefined ? {} : { images: [{ ...seen, fetch }] }),
            ...(filed === undefined ? {} : { files: [{ ...filed, fetch }] }),
        }
    }

    /** A quoted photo or file. WhatsApp puts the whole message in the quote, keys included. */
    #quotedMedia(message: WhatsAppMessage, quote: InboundQuote): InboundQuote {
        const body = contextInfoOf(message)?.quotedMessage
        if (body === null || body === undefined) return quote
        const key = { ...message.key, id: contextInfoOf(message)?.stanzaId ?? null }
        const { images, files } = this.#mediaOf({ key, message: body })
        return {
            ...quote,
            ...(images === undefined ? {} : { images }),
            ...(files === undefined ? {} : { files }),
        }
    }

    /**
     * Somebody @mentioned the agent in a group it is not allowed in: said once per group, with the
     * line to add, the way a refused sender is. The group's JID is otherwise nowhere a person sees,
     * so its name goes with it: that is what they know the group by.
     */
    #reportUnlistedGroup(
        host: ChannelHost,
        message: WhatsAppMessage,
        context: InboundContext,
    ): void {
        const jid = message.key?.remoteJid
        if (jid === null || jid === undefined || !jid.endsWith("@g.us")) return
        if (context.groups?.has(jid) === true || this.#reportedGroups.has(jid)) return
        if (message.key?.fromMe === true || !addressedToAgent(message, context)) return
        this.#reportedGroups.add(jid)
        const report = (name?: string) =>
            host.error({
                code: "whatsapp_group_not_allowed",
                message: `Channel "${this.id}" was mentioned in a WhatsApp group it is not allowed in: ${jid}.`,
                hint: `Groups are off until listed. To let the agent answer there, add groups: ["${jid}"] to the channel; it then answers only messages that @mention it or reply to it, and allowFrom still decides which members may.`,
                peerId: jid,
                ...(name === undefined ? {} : { peerName: name }),
            })
        const asked = this.#socket?.groupMetadata?.(jid)
        if (asked === undefined) {
            report()
            return
        }
        void groupName(asked).then(report)
    }

    #report(host: ChannelHost, cause: unknown): void {
        this.#failures += 1
        if (this.#failures !== 1 && this.#failures % 8 !== 0) return
        host.status("error", cause instanceof Error ? cause.message : String(cause))
        host.error({
            code: "whatsapp_connect_failed",
            message: `Channel "${this.id}" could not connect: ${cause instanceof Error ? cause.message : String(cause)}`,
            hint: "The loop keeps retrying and the rest of the runtime is unaffected. If it never connects, check network access and whether the paired number is still linked in WhatsApp's linked-devices screen.",
        })
    }

    #backoff(): number {
        const index = Math.min(this.#failures, RECONNECT_BACKOFF_MS.length - 1)
        return RECONNECT_BACKOFF_MS[index] ?? 1_000
    }

    /**
     * Delete the paired session.
     *
     * The whole directory, because Baileys spreads a session across `creds.json` and one file per
     * signal key — leaving any of it behind produces a half-session that fails in ways nobody can
     * diagnose, which is worse than pairing again.
     */
    #wipeCredentials(): void {
        rmSync(this.#authDir, { recursive: true, force: true })
    }

    /**
     * `0600` on every credential file, re-applied whenever Baileys writes one.
     *
     * Not once at creation: `useMultiFileAuthState` writes a new file per signal key as a
     * conversation goes on, and each arrives at the process umask. A session file is a credential —
     * whoever has it *is* the paired device — so this is the same rule `.env` follows at `0600`.
     */
    #secureAuthDir(): void {
        try {
            chmodSync(this.#authDir, 0o700)
            for (const name of readdirSync(this.#authDir)) {
                chmodSync(join(this.#authDir, name), 0o600)
            }
        } catch {
            // A file that vanished between the listing and the chmod is a wipe racing a write, and
            // the next pass covers whatever is left. Not worth failing a connection over.
        }
    }
}

/**
 * One WhatsApp message as the runtime sees it, or `undefined` for one there is nothing to answer.
 *
 * Exported for the test, which asserts on this mapping rather than on a live pairing.
 */
/** What `toInbound` needs to know about this connection that a message does not carry. */
export interface InboundContext {
    /** The linked account's own identities, from `bareJid`. Empty before the first open. */
    readonly ownJids: ReadonlySet<string>
    /** Ids of messages this transport sent. */
    readonly sentIds: readonly string[]
    /** Group JIDs the agent may answer in. Absent or empty: none. */
    readonly groups?: ReadonlySet<string>
    /** Who has written in those groups, to name whom a message mentions. */
    readonly people?: GroupPeople
    /** Phone JIDs Baileys knows for the LIDs this message mentions or quotes. */
    readonly phones?: ReadonlyMap<string, string>
}

const NO_CONTEXT: InboundContext = { ownJids: new Set(), sentIds: [] }

export function toInbound(
    message: WhatsAppMessage,
    context: InboundContext = NO_CONTEXT,
): RawInbound | undefined {
    const jid = message.key?.remoteJid
    if (jid === null || jid === undefined || jid === "") return undefined
    const id = message.key?.id

    /**
     * **`fromMe` is two different things, and the old filter dropped both.**
     *
     * The agent's own replies come back on the stream as `fromMe`, and answering them is an agent
     * talking to itself — that is the case the filter was written for. But **the owner typing in
     * the chat with themselves is also `fromMe`**, because they *are* the account, and that is the
     * one conversation a person linking their own number most expects to work. Measured: a freshly
     * paired agent showed as a linked device and answered nothing, because every message its owner
     * sent it was discarded here as its own echo.
     *
     * So the two are told apart by what only the transport knows: a message an agent sent has an
     * id it recorded or one carrying the agent mark (`AGENT_ID_MARK`), and a chat with the owner
     * has the owner's own JID as its peer. `fromMe` on any
     * *other* chat is the owner talking to a third party from their phone, which is not the
     * agent's conversation and stays skipped. OpenClaw calls this `selfChatMode` and defaults it
     * on.
     */
    if (message.key?.fromMe === true) {
        // Ours by memory, or any agent's by its mark — another agent on this account, or this one
        // before a restart.
        if (
            id !== null &&
            id !== undefined &&
            (context.sentIds.includes(id) || isAgentMessageId(id))
        ) {
            return undefined
        }
        const peer = bareJid(jid)
        const alt = message.key?.remoteJidAlt
        const peerAlt = alt === null || alt === undefined ? undefined : bareJid(alt)
        const isSelfChat =
            context.ownJids.has(peer) || (peerAlt !== undefined && context.ownJids.has(peerAlt))
        if (!isSelfChat) return undefined
    }
    if (jid === "status@broadcast") return undefined
    /**
     * **A group is answered only where it was listed, and only when spoken to.** Listed because most
     * of a group is people nobody put in `allowFrom`; spoken to (an @mention, or a reply to one of
     * the agent's messages) because answering every line of a busy group is noise and a model call
     * each. The same rule Slack and Teams follow in a channel.
     */
    const group = jid.endsWith("@g.us")
    if (group && (!(context.groups?.has(jid) ?? false) || !addressedToAgent(message, context))) {
        return undefined
    }
    if (group) return groupInbound(message, jid, context)

    const body = bodyOf(message)
    const text = wordsOf(body)
    // A voice note has no words of its own; the runtime transcribes it into some. A photo is shown,
    // and a file is saved and read (decision 20.13).
    if (
        text.trim() === "" &&
        (body?.audioMessage ?? undefined) === undefined &&
        imageOf(message) === undefined &&
        fileOf(message) === undefined
    ) {
        return undefined
    }

    const seconds = sentAt(message)
    const quoted = quoteOf(message, context)

    // **The phone-number form, whichever field carries it.** WhatsApp addresses many chats by LID
    // now and puts the phone form in `remoteJidAlt`, or the reverse; `numberOf` on a LID reports
    // digits that are nobody's phone number, so an `allowFrom` written from a contact card matched
    // no one. Delivery uses the same form, so a reply goes back to a JID Baileys can route.
    const name = message.pushName
    const phoneJid = phoneJidOf(jid, message.key?.remoteJidAlt)
    return {
        ...(id === null || id === undefined ? {} : { providerMessageId: id }),
        peerId: phoneJid,
        // Digits with no `+` — the spelling the JID itself carries. `allowFrom` is normalised the
        // same way on its side now, so `+880…` written from a contact card matches this.
        senderHandle: numberOf(phoneJid),
        ...(name === null || name === undefined || name === "" ? {} : { senderName: name }),
        ...(quoted === undefined ? {} : { quoted }),
        text,
        receivedAt: new Date(seconds === undefined ? Date.now() : seconds * 1000).toISOString(),
    }
}

/**
 * Who wrote a group message: the account's phone JID, whichever field carries it. Bare, because Baileys
 * answers a LID lookup with a device (`8801711223344:0@s.whatsapp.net`) where WhatsApp sends none.
 */
function authorOf(message: WhatsAppMessage): string | undefined {
    const { participant, participantAlt } = message.key ?? {}
    if (participant === null || participant === undefined || participant === "") return undefined
    return bareJid(phoneJidOf(participant, participantAlt))
}

/**
 * A listed group's message: the conversation is the group and the person is the member, so `allowFrom`
 * matches the member's number and a reply goes back to the group.
 *
 * An @mention with nothing after it is a turn to be, not nothing: many people tag first and type the
 * question next, and core waits for it. So a message is `undefined` here only when it has no author.
 */
function groupInbound(
    message: WhatsAppMessage,
    group: string,
    context: InboundContext,
): RawInbound | undefined {
    const { id, participant, participantAlt } = message.key ?? {}
    if (participant === null || participant === undefined || participant === "") return undefined
    const member = phoneJidOf(participant, participantAlt)
    const name = message.pushName
    const seconds = sentAt(message)
    const quoted = quoteOf(message, context)
    // The @mention that addressed the agent is not part of what was asked, and anybody else's says
    // who they are rather than a number.
    const others = (contextInfoOf(message)?.mentionedJid ?? []).filter(
        (jid) => !context.ownJids.has(bareJid(jid)),
    )
    const asked = withoutOwnMentions(wordsOf(bodyOf(message)), context.ownJids)
    const text = context.people?.readable(group, asked, others, context.phones) ?? asked
    return {
        ...(id === null || id === undefined ? {} : { providerMessageId: id }),
        peerId: group,
        senderId: member,
        senderHandle: numberOf(member),
        ...(name === null || name === undefined || name === "" ? {} : { senderName: name }),
        senderTag: tagOf(member),
        group: true,
        ...(quoted === undefined ? {} : { quoted }),
        text,
        receivedAt: new Date(seconds === undefined ? Date.now() : seconds * 1000).toISOString(),
    }
}

/**
 * Something said in a listed group and not to the agent, or `undefined` when there is nothing to know.
 *
 * Another agent's message is included: it is part of the conversation, and "do you agree with Luca's
 * agent?" needs it. This account's own agents are not, since what this one said is in its history.
 */
export function overheardOf(
    message: WhatsAppMessage,
    context: InboundContext,
): RawInbound | undefined {
    const { remoteJid: group, id, fromMe } = message.key ?? {}
    if (typeof group !== "string" || !group.endsWith("@g.us")) return undefined
    if (context.groups?.has(group) !== true) return undefined
    if (typeof id === "string") {
        if (context.sentIds.includes(id) || (fromMe === true && isAgentMessageId(id)))
            return undefined
    }
    if (
        wordsOf(bodyOf(message)).trim() === "" &&
        audioOf(message) === undefined &&
        imageOf(message) === undefined &&
        fileOf(message) === undefined
    ) {
        return undefined
    }
    const raw = groupInbound(message, group, context)
    return raw === undefined ? undefined : { ...raw, overheard: true }
}

/** `+8801711223344`, or what can be said of a member who hides their number. */
function tagOf(jid: string): string {
    const digits = numberOf(jid)
    return jid.endsWith("@s.whatsapp.net") ? `+${digits}` : `hidden number, id ${digits.slice(-4)}`
}

/** The message this one replies to, as WhatsApp quotes it. */
function quoteOf(message: WhatsAppMessage, context: InboundContext): InboundQuote | undefined {
    const info = contextInfoOf(message)
    const body = info?.quotedMessage
    if (info === undefined || body === null || body === undefined) return undefined
    const group = message.key?.remoteJid ?? ""
    const author = info.participant
    const quoted = { message: body }
    const own =
        typeof author === "string" &&
        context.ownJids.has(bareJid(author)) &&
        (context.sentIds.includes(info.stanzaId ?? "") || isAgentMessageId(info.stanzaId ?? ""))
    const name = typeof author === "string" ? context.people?.nameOf(group, author) : undefined
    const phone =
        typeof author !== "string"
            ? undefined
            : phoneJidOf(bareJid(author), context.phones?.get(bareJid(author)))
    const mentioned = contextInfoOf(quoted)?.mentionedJid ?? []
    const words = wordsOf(bodyOf(quoted))
    return {
        ...(own ? { fromAgent: true as const } : {}),
        ...(name === undefined ? {} : { senderName: name }),
        ...(phone === undefined ? {} : { senderTag: tagOf(phone) }),
        text: context.people?.readable(group, words, mentioned, context.phones) ?? words,
    }
}

/** When it was sent, in seconds, as WhatsApp stamps it. */
function sentAt(message: WhatsAppMessage): number | undefined {
    const stamp = message.messageTimestamp
    return typeof stamp === "number"
        ? stamp
        : typeof stamp?.toNumber === "function"
          ? stamp.toNumber()
          : undefined
}

/** Whether a message WhatsApp kept for us is worth handing on at all. One with no date is history. */
function isRecent(message: WhatsAppMessage): boolean {
    const seconds = sentAt(message)
    return seconds !== undefined && Date.now() - seconds * 1000 <= LATE_LIMIT_MS
}

/** How long a report waits for the group's name before going out without it. */
const GROUP_NAME_WAIT_MS = 5_000
/** How old a listed group's name may be before the next message from it looks it up again. */
const GROUP_NAME_TTL_MS = 60 * 60_000

/** A group's name from WhatsApp, or `undefined` when it has none, the query failed, or it took too long. */
async function groupName(
    asked: Promise<{ subject?: string } | undefined>,
): Promise<string | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), GROUP_NAME_WAIT_MS)
        timer.unref?.()
    })
    try {
        const name = (await Promise.race([asked, late]))?.subject?.trim()
        return name === undefined || name === "" ? undefined : name
    } catch {
        return undefined
    } finally {
        clearTimeout(timer)
    }
}

/** Whatever kind of message it is, the part that says whom it mentions and what it replies to. */
function contextInfoOf(message: Pick<WhatsAppMessage, "message">): ContextInfo | undefined {
    const body = bodyOf(message)
    return (
        body?.extendedTextMessage?.contextInfo ??
        body?.imageMessage?.contextInfo ??
        body?.videoMessage?.contextInfo ??
        body?.documentMessage?.contextInfo ??
        body?.audioMessage?.contextInfo ??
        pollOf(body)?.contextInfo ??
        undefined
    )
}

/**
 * Whether a message speaks to the agent: it @mentions the linked account, in either of its forms,
 * or replies to a message this agent sent. Groups mention by LID more and more, which is why both of
 * the account's identities are in `ownJids`.
 *
 * **This** agent, where the mark alone says only *an* agent: with two in a group, a reply to one was
 * answered by both. The author settles it, and is what still works after a restart has forgotten the
 * ids. A quote that names no author counts only when the id is remembered.
 *
 * And never when an agent wrote it. One agent tagging another would otherwise be answered, and the
 * answer answered, with nobody in the group having asked for any of it.
 */
export function addressedToAgent(message: WhatsAppMessage, context: InboundContext): boolean {
    const info = contextInfoOf(message)
    if (info === undefined || isAgentMessageId(message.key?.id ?? "")) return false
    if ((info.mentionedJid ?? []).some((jid) => context.ownJids.has(bareJid(jid)))) return true
    const quoted = info.stanzaId
    if (quoted === null || quoted === undefined) return false
    if (context.sentIds.includes(quoted)) return true
    const author = info.participant
    return (
        isAgentMessageId(quoted) &&
        typeof author === "string" &&
        context.ownJids.has(bareJid(author))
    )
}

/** `@8801711223344 what's on today?` → `what's on today?`, for each of the account's own forms. */
function withoutOwnMentions(text: string, ownJids: ReadonlySet<string>): string {
    let out = text
    for (const jid of ownJids) out = out.replaceAll(`@${numberOf(jid)}`, "")
    // Spaces only: a list's line breaks are what make it a list.
    return out === text
        ? text
        : out
              .replace(/[^\S\n]+/g, " ")
              .replace(/ ?\n ?/g, "\n")
              .trim()
}

/** A voice note's description, without its bytes: those are fetched only if it is transcribed. */
export function audioOf(
    message: WhatsAppMessage,
): { mimeType: string; durationS?: number; sizeBytes?: number } | undefined {
    const audio = bodyOf(message)?.audioMessage
    if (audio === null || audio === undefined) return undefined
    const size = lengthOf(audio.fileLength)
    return {
        mimeType: audio.mimetype ?? "audio/ogg",
        ...(typeof audio.seconds === "number" ? { durationS: audio.seconds } : {}),
        ...(size === undefined ? {} : { sizeBytes: size }),
    }
}

/** A photo's size, without its bytes: an image message, or an image sent as a document. */
export function imageOf(message: WhatsAppMessage): { sizeBytes?: number } | undefined {
    const body = bodyOf(message)
    const document = body?.documentMessage
    const image =
        body?.imageMessage ??
        (document?.mimetype?.startsWith("image/") === true ? document : undefined)
    if (image === null || image === undefined) return undefined
    const size = lengthOf(image.fileLength)
    return size === undefined ? {} : { sizeBytes: size }
}

/** A file that is not an image, without its bytes: a PDF, a spreadsheet. An image is `imageOf`'s. */
export function fileOf(
    message: WhatsAppMessage,
): { name?: string; mimeType?: string; sizeBytes?: number } | undefined {
    const document = bodyOf(message)?.documentMessage
    if (document === null || document === undefined) return undefined
    if (document.mimetype?.startsWith("image/") === true) return undefined
    const size = lengthOf(document.fileLength)
    return {
        ...(document.fileName === null || document.fileName === undefined
            ? {}
            : { name: document.fileName }),
        ...(document.mimetype === null || document.mimetype === undefined
            ? {}
            : { mimeType: document.mimetype }),
        ...(size === undefined ? {} : { sizeBytes: size }),
    }
}

/** Baileys carries a length as a number or a protobuf Long. */
function lengthOf(length: number | { toNumber(): number } | null | undefined): number | undefined {
    return typeof length === "number"
        ? length
        : typeof length?.toNumber === "function"
          ? length.toNumber()
          : undefined
}

type LidLookup = { getPNForLID(lid: string): Promise<string | null> }

const isLidWithoutPhone = (
    jid: string | null | undefined,
    alt: string | null | undefined,
): jid is string => jid?.endsWith("@lid") === true && alt?.endsWith("@s.whatsapp.net") !== true

/** A message whose sender WhatsApp named only by LID, with no phone form beside it. */
export function lacksPhone(message: WhatsAppMessage): boolean {
    const key = message.key
    return (
        isLidWithoutPhone(key?.remoteJid, key?.remoteJidAlt) ||
        isLidWithoutPhone(key?.participant, key?.participantAlt) ||
        lidsNamedIn(message).length > 0
    )
}

/** The LIDs a message mentions or quotes: people who did not write it, so nothing beside them says who. */
function lidsNamedIn(message: WhatsAppMessage): string[] {
    const info = contextInfoOf(message)
    const named = [
        ...(info?.mentionedJid ?? []),
        info?.participant,
        ...(contextInfoOf({ message: info?.quotedMessage ?? null })?.mentionedJid ?? []),
    ]
    return named.filter((jid): jid is string => typeof jid === "string" && jid.endsWith("@lid"))
}

/** Their phone JIDs, for those Baileys has learnt. Keyed by the bare LID. */
async function phonesOf(
    message: WhatsAppMessage,
    lookup: LidLookup | undefined,
): Promise<ReadonlyMap<string, string>> {
    const phones = new Map<string, string>()
    for (const lid of lookup === undefined ? [] : lidsNamedIn(message)) {
        const phone = await lookup?.getPNForLID(bareJid(lid)).catch(() => null)
        if (phone?.endsWith("@s.whatsapp.net") === true) phones.set(bareJid(lid), bareJid(phone))
    }
    return phones
}

/**
 * The message with the phone JID Baileys has learnt for a LID-only sender put where WhatsApp puts it
 * when it sends one (`remoteJidAlt`, `participantAlt`). WhatsApp often sends a first message by LID
 * alone, and a LID's digits are nobody's number: allowFrom never matches it and a refused sender
 * shows as gibberish. A sender who hides their number has no entry and stays a LID. A failed
 * lookup changes nothing.
 */
export async function withPhoneJids(
    message: WhatsAppMessage,
    lookup: LidLookup | undefined,
): Promise<WhatsAppMessage> {
    const key = message.key
    if (key === undefined || lookup === undefined) return message
    const phoneOf = async (jid: string | null | undefined, alt: string | null | undefined) => {
        if (!isLidWithoutPhone(jid, alt)) return undefined
        const pn = await lookup.getPNForLID(jid).catch(() => null)
        return pn?.endsWith("@s.whatsapp.net") === true ? pn : undefined
    }
    const [remote, member] = await Promise.all([
        phoneOf(key.remoteJid, key.remoteJidAlt),
        phoneOf(key.participant, key.participantAlt),
    ])
    if (remote === undefined && member === undefined) return message
    return {
        ...message,
        key: {
            ...key,
            ...(remote === undefined ? {} : { remoteJidAlt: remote }),
            ...(member === undefined ? {} : { participantAlt: member }),
        },
    }
}

/** A recipient as `deliver.to` or a session key spells it, turned into something Baileys accepts. */
export function jidOf(recipient: string): string {
    return recipient.includes("@") ? recipient : `${numberOf(recipient)}@s.whatsapp.net`
}

/**
 * Load Baileys and adapt it to `BaileysApi`.
 *
 * Dynamic, so an agent that names this channel but never starts it pays nothing — and so the 6.8 MB
 * of bundled protocol code is off the path of every command that is not `serve`.
 */
async function loadBaileys(): Promise<BaileysApi> {
    const module = (await import("baileys")) as unknown as BaileysModule
    // CommonJS interop: the package's default export is the namespace under some loaders and the
    // function under others. Reading both is what stops this failing differently under Bun and Node.
    const exported = module.default
    const nested = typeof exported === "function" ? exported.default : undefined
    const make = typeof exported === "function" ? (nested ?? exported) : module.makeWASocket
    const useMultiFileAuthState =
        module.useMultiFileAuthState ??
        (typeof exported === "function" ? exported.useMultiFileAuthState : undefined)
    const fetchLatest =
        module.fetchLatestWaWebVersion ??
        (typeof exported === "function" ? exported.fetchLatestWaWebVersion : undefined)
    const downloadMediaMessage =
        module.downloadMediaMessage ??
        (typeof exported === "function" ? exported.downloadMediaMessage : undefined)
    if (typeof make !== "function" || typeof useMultiFileAuthState !== "function") {
        throw new Error(
            "the installed baileys package does not export makeWASocket and useMultiFileAuthState",
        )
    }

    return {
        ...(downloadMediaMessage === undefined
            ? {}
            : { download: (message) => downloadMediaMessage(message, "buffer", {}) }),
        connect: async ({ authDir, deviceName, onUpdate, onCreds, onMessages }) => {
            const { state, saveCreds } = await useMultiFileAuthState(authDir)
            const version = await currentWebVersion(fetchLatest)
            const socket = make({
                auth: state,
                ...(version === undefined ? {} : { version }),
                // Baileys prints its own QR to stdout by default, which would paint over a
                // rendered frame and put a credential-shaped block in a log file. The runtime
                // carries the payload instead, through `needs_input`.
                printQRInTerminal: false,
                /**
                 * **The device identity, and pairing by code does not work under the default.**
                 *
                 * Baileys defaults to `Browsers.macOS('Chrome')`, and against that
                 * `requestPairingCode` is answered with a close and then a `loggedOut` — measured,
                 * on a fresh session, twice. `Ubuntu/Chrome` pairs. Written as the literal triple
                 * the helper produces rather than importing `Browsers`, so this stays one value
                 * read in one place instead of an interop question on a namespace that already
                 * needs two spellings above.
                 *
                 * Slot 0 is what the phone prints in the bracket of the Linked-devices label; slot
                 * 1 selects a `PlatformType` enum (the "Google Chrome" half) and cannot carry a
                 * name. `deviceName` replaces slot 0 only — the pairing request's
                 * `companion_platform_display` is built from both, and a non-canonical one is
                 * what some accounts refuse, which is why the field is opt-in.
                 */
                browser: [deviceName ?? "Ubuntu", "Chrome", "22.04.4"],
                // Silenced for the same reason: this process has an event bus and a log file of
                // its own, and a second logger writing to stdout is how a TUI gets corrupted.
                logger: silentLogger(),
                markOnlineOnConnect: false,
            })
            socket.ev.on("connection.update", onUpdate)
            socket.ev.on("creds.update", async () => {
                await saveCreds()
                await onCreds()
            })
            socket.ev.on("messages.upsert", onMessages)
            return socket
        },
    }
}

interface BaileysModule {
    default?: BaileysFactory & {
        default?: BaileysFactory
        useMultiFileAuthState?: AuthStateLoader
        downloadMediaMessage?: MediaDownloader
        fetchLatestWaWebVersion?: VersionFetcher
    }
    makeWASocket?: BaileysFactory
    useMultiFileAuthState?: AuthStateLoader
    downloadMediaMessage?: MediaDownloader
    fetchLatestWaWebVersion?: VersionFetcher
}

type MediaDownloader = (
    message: WhatsAppMessage,
    type: "buffer",
    options: Record<string, unknown>,
) => Promise<Uint8Array>

type BaileysFactory = (config: Record<string, unknown>) => WhatsAppSocket
type AuthStateLoader = (
    folder: string,
) => Promise<{ state: unknown; saveCreds: () => Promise<void> }>

/** Pino's shape, doing nothing. A logger that writes to stdout corrupts a rendered frame. */
function silentLogger(): Record<string, unknown> {
    const noop = (): void => {}
    const logger: Record<string, unknown> = {
        level: "silent",
        trace: noop,
        debug: noop,
        info: noop,
        warn: noop,
        error: noop,
        fatal: noop,
    }
    logger.child = () => logger
    return logger
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
