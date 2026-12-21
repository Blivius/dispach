/**
 * Binding channels to agents: inbound becomes a turn, a turn becomes a delivery.
 *
 * Core owns this rather than each channel package, for the same reason it owns `allowFrom` and
 * chunking: a policy implemented once per transport is a policy two transports can disagree about.
 * A channel package supplies bytes in and bytes out. Everything between is here.
 *
 * **Channels start after `runtime.ready` and never block it.** A bad bot token must not make a
 * runtime unbootable — an orchestrator watching `/v1/ready` would see a Telegram outage as a dead
 * process and restart it into the same outage. So `start()` returns once transports are *running*,
 * not once they are connected, and a connection failure arrives as `agent.channel.error` while the
 * HTTP surface keeps serving.
 *
 * Turns are **serialised per session**. Two messages arriving while a turn is in flight would
 * otherwise run concurrently against one history, and both would read the same prior state and
 * append over each other. The queue is per session key rather than global so one slow conversation
 * cannot stall another.
 */

import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import type {
    ChannelBinding,
    ChannelErrorDetail,
    ChannelHost,
    ChannelInput,
    ChannelStatus,
    ChannelTransport,
    InboundMessage,
    InboundQuote,
    IssuedChannelInput,
    RawInbound,
    WebhookDelivery,
    WebhookOutcome,
} from "../channels/channel.ts"
import {
    type DocumentReader,
    fileNote,
    MAX_FILE_BYTES,
    MAX_FILES_PER_MESSAGE,
    plainText,
    safeFileName,
    saveInbound,
    sizeLabel,
} from "../channels/documents.ts"
import {
    bareMention,
    groupTalk,
    quotedNote,
    saysStop,
    senderKey,
    speakerOf,
    spoken,
    wordsOnly,
} from "../channels/group.ts"
import { type InboundDecision, Inbox, isAllowed } from "../channels/inbox.ts"
import { Outbox } from "../channels/outbox.ts"
import {
    ConfigError,
    fileTooLarge,
    GovernorError,
    imageRefused,
    isHarnessError,
} from "../errors.ts"
import type { EventBus } from "../events/bus.ts"
import { endNote } from "../loop/turn-end.ts"
import type { EnvSource } from "../manifest/env.ts"
import { imageFromBytes, MAX_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE } from "../media/image-input.ts"
import type { ImageInput } from "../model/provider.ts"
import { formatSessionKey } from "../store/session-key.ts"
import type { DeliveryAttachment, DeliveryReplyTo, OutboxStore } from "../store/store.ts"
import type { ChannelClaimData, ChannelClaimOutcome } from "../webhooks/webhooks.ts"
import type { Agent } from "./agent.ts"
import { Job, Lane } from "./channel-lane.ts"
import { type OwnerTarget, type Question, Questions, type Reply } from "./questions.ts"

/**
 * How a channel package is registered, mirroring `ToolProviderFactory`.
 *
 * A factory rather than an instance because `packages/core` may not import a sibling package, and a
 * transport needs the agent's own directory and resolved environment — which exist only once its
 * manifest is loaded.
 */
export type ChannelFactory = (context: ChannelFactoryContext) => ChannelTransport

export interface ChannelFactoryContext {
    readonly agentId: string
    /** The manifest's directory, never `process.cwd()`. Same reasoning as `ToolContext.dir`. */
    readonly dir: string
    readonly env: EnvSource
    /** The channel's manifest entry, minus the fields core validated. */
    readonly config: Readonly<Record<string, unknown>>
    readonly id: string
}

/** Telegram's indicator lapses after ~5 s, so it is refreshed while a turn runs. */
const TYPING_INTERVAL_MS = 4_000
/** One photo's download, bounded so a stalled provider cannot hold the conversation's queue. */
const PHOTO_FETCH_MS = 30_000
/** A 20 MB file over a slow link. */
const FILE_FETCH_MS = 120_000
/** Reading a long PDF's text. Past it the file is saved and the turn told it was not read. */
const FILE_READ_MS = 60_000
/** How far back a photo or a file somebody sent to the group still belongs to the question after it. */
const NEARBY_MEDIA_MS = 10 * 60_000
/** A mention with no words, when its author had just said something: long enough for one more line. */
const MENTION_AFTER_WORDS_MS = 4_000
/** A mention with no words and nothing before it: the question is still being typed. */
const MENTION_BEFORE_WORDS_MS = 30_000
/** How recent "had just said something" is. */
const WORDS_BEFORE_MENTION_MS = 2 * 60_000
/** Group messages remembered when `groupHistory` shows none: enough to join a mention to its question. */
const MIN_OVERHEARD = 10

const NOT_ANSWERED = "Sorry, I couldn't answer that. Please try again later."
const NOT_FINISHED = "Sorry, I couldn't finish that. Please try again later."
const DECLINED = "Sorry, I can't help with that one."
/** What somebody whose question was waiting is told when the agent reloads or goes away. */
const AGAIN = "I was restarted before I could answer that. Please send it again."
const RAN_LONG =
    "That took longer than I'm allowed, so I stopped. Could you ask for a smaller part of it?"

export interface ChannelHubOptions {
    readonly bus: EventBus
    readonly outboxStore: OutboxStore
    /**
     * The embedder's `channel.claim` hook (decision 19.1), asked before `allowFrom` for a sender on a
     * channel's `claim` list. The webhook dispatcher's `claim` in a runtime; absent claims nothing.
     */
    readonly claim?: (agentId: string, data: ChannelClaimData) => Promise<ChannelClaimOutcome>
    /** How long a delivery may sit unsent before the poll loop notices. */
    readonly pollIntervalMs?: number
    /** How long a question to the owner may wait. `QUESTION_TTL_MS` when absent. */
    readonly questionTtlMs?: number
    /**
     * Reads a received file's text beyond plain text (decision 20.13). Absent, a PDF or a Word file
     * is still saved and the turn is told its text was not read.
     */
    readonly documentReader?: DocumentReader
}

/**
 * A channel's last report, kept so a reader that arrives afterwards still gets it.
 *
 * `input` is stored rather than left on the event for one reason: a browser that opens *after* a
 * QR was emitted would otherwise see `needs_input` with nothing to render and no way to ask for
 * it. It carries `issuedAt` so a stale payload can be shown as stale instead of as broken.
 */
interface ChannelState {
    readonly status: ChannelStatus
    readonly detail?: string
    readonly input?: IssuedChannelInput
}

interface Bound {
    readonly agent: Agent
    readonly bindings: readonly ChannelBinding[]
    readonly inboxes: ReadonlyMap<string, Inbox>
    readonly outbox: Outbox
    readonly status: Map<string, ChannelState>
}

/** A question with no words at all: the group's talk above it is all there is to go on. */
const NO_WORDS =
    "(mentioned you and wrote nothing else; if what was said above is what they mean, answer that, and otherwise ask what they need)"

function bindingOf(bound: Bound, transport: ChannelTransport): ChannelBinding | undefined {
    return bound.bindings.find((binding) => binding.transport.id === transport.id)
}

/** Something stable to key a one-off line by, so a provider replay cannot send it twice. */
function idOf(raw: RawInbound): string {
    return raw.providerMessageId ?? raw.receivedAt
}

/** In a group, the message an answer is for. One to one there is nothing to tell apart. */
function answering(raw: RawInbound): { readonly replyTo?: DeliveryReplyTo } {
    if (raw.group !== true || raw.providerMessageId === undefined) return {}
    return {
        replyTo: {
            providerMessageId: raw.providerMessageId,
            ...(raw.senderId === undefined ? {} : { senderId: raw.senderId }),
            text: raw.text.slice(0, 500),
        },
    }
}

function hasMedia(said: Pick<RawInbound, "images" | "files"> | undefined): boolean {
    return (said?.images?.length ?? 0) > 0 || (said?.files?.length ?? 0) > 0
}

/** What the same person added while the turn ran, as the turn should read it. */
function heardSince(job: Job<Bound>): string | undefined {
    const more = job.unread()
    if (more.length === 0) return undefined
    job.reads.push(...more)
    return `[Sent while you were working on this, by the same person. Nobody has seen an answer yet, so give one that covers all of it; where this changes what was asked before, do it this way.]\n${more
        .map((raw) => spoken(speakerOf(raw), raw.text))
        .join("\n")}`
}

/** What the person is told when a turn failed, after whatever it had managed to say. */
function failureWords(code: string | undefined, reply: string): string {
    if (code === "model_refused") return reply.trim() === "" ? DECLINED : ""
    return reply.trim() === "" ? NOT_ANSWERED : NOT_FINISHED
}

export class ChannelHub {
    readonly #bus: EventBus
    readonly #outboxStore: OutboxStore
    readonly #claim: ChannelHubOptions["claim"]
    readonly #documentReader: DocumentReader | undefined
    readonly #pollIntervalMs: number | undefined
    readonly #agents = new Map<string, Bound>()
    /** One per conversation: its queue, and what was said there. See the file comment. */
    readonly #lanes = new Map<string, Lane<Bound>>()
    readonly #questions: Questions
    #started = false
    #stopped = false

    constructor(options: ChannelHubOptions) {
        this.#bus = options.bus
        this.#outboxStore = options.outboxStore
        this.#claim = options.claim
        this.#documentReader = options.documentReader
        this.#pollIntervalMs = options.pollIntervalMs
        this.#questions = new Questions({
            ...(options.questionTtlMs === undefined ? {} : { ttlMs: options.questionTtlMs }),
            onAbandon: (question, reason, next) => {
                this.#bus.emit(
                    "question.abandoned",
                    { questionId: question.id, reason },
                    { agentId: question.agentId },
                )
                if (next !== undefined) void this.#putQuestion(next)
            },
        })
    }

    /**
     * Register an agent's channels. Constructs transports; connects nothing.
     *
     * Called during boot, which is why it must stay free of I/O — a factory allocates an object and
     * reads its config, and the first packet leaves in `start()`.
     */
    register(agent: Agent, bindings: readonly ChannelBinding[]): void {
        const enabled = bindings.filter((binding) => binding.enabled)
        if (enabled.length === 0) return

        const inboxes = new Map<string, Inbox>()
        const transports = new Map<string, ChannelTransport>()
        const status = new Map<string, ChannelState>()
        for (const binding of enabled) {
            // A broken channel is `error` from the moment it registers, not from the moment
            // something starts it. `run` starts no channels, so the default `starting` would have
            // told every read-only surface that a channel with a missing credential was on its way
            // up — and "starting" for something that will never start is the shape slot 2's own
            // rule exists to prevent.
            if (binding.broken !== undefined) {
                status.set(binding.transport.id, {
                    status: "error",
                    detail: binding.broken.message,
                })
            }
            transports.set(binding.transport.id, binding.transport)
            inboxes.set(
                binding.transport.id,
                new Inbox({
                    channelId: binding.transport.id,
                    channelType: binding.transport.type,
                    // The manifest's list plus whoever the transport vouches for — the account
                    // owner, for a channel paired to a number. Merged here so the gate stays one
                    // function and `allowFrom` keeps meaning "who else".
                    ...(() => {
                        const vouched = binding.transport.alwaysAllow ?? []
                        const listed = binding.allowFrom ?? []
                        const merged = [...listed, ...vouched]
                        return merged.length === 0 ? {} : { allowFrom: merged }
                    })(),
                    ...(binding.claim === undefined ? {} : { claim: binding.claim }),
                    ...(binding.maxAgeMs === undefined ? {} : { maxAgeMs: binding.maxAgeMs }),
                }),
            )
        }

        this.#agents.set(agent.id, {
            agent,
            bindings: enabled,
            inboxes,
            outbox: new Outbox({
                store: this.#outboxStore,
                bus: this.#bus,
                channels: transports,
                ...(this.#pollIntervalMs === undefined
                    ? {}
                    : { pollIntervalMs: this.#pollIntervalMs }),
            }),
            // A broken channel is `error` from the moment it registers, not from the moment
            // something starts it. `run` starts no channels, so the default `starting` would have
            // told every read-only surface that a channel with a missing credential was on its way
            // up — and "starting" for something that will never start is the shape slot 2's own
            // rule exists to prevent.
            status,
        })
    }

    get size(): number {
        return this.#agents.size
    }

    /**
     * Channel ids that could not be constructed — the ones whose transport is a placeholder.
     *
     * Distinct from "status is error", which a working channel reaches on a network failure and
     * recovers from. This is permanent for the lifetime of the agent, which is why slot 2 needs
     * exactly this list and not that one.
     */
    brokenOf(agentId: string): readonly string[] {
        const bound = this.#agents.get(agentId)
        if (bound === undefined) return []
        return bound.bindings
            .filter((binding) => binding.broken !== undefined)
            .map((binding) => binding.transport.id)
    }

    /**
     * Whether `start()` has been called — that is, whether anything is actually listening.
     *
     * Not derivable from `statusOf`, and assuming it was is how decision 5.17's bug survived its
     * own fix. `statusOf` reports every *registered* binding, which `run` has just as much as
     * `serve` does, so `statusOf(id).length > 0` answers "is a channel configured" and was being
     * read as "is a channel running". Slot 2 then told an agent under `run` that its Telegram
     * channel was connected in this session, which is the precise sentence 5.17 exists to prevent.
     */
    get started(): boolean {
        return this.#started
    }

    /**
     * Channel ids and their last reported state, for `GET /v1/agents/:id`.
     *
     * Returns `detail` and `input` as well as the status, because a field the runtime has stored
     * and does not hand back is one a client can only learn by having been subscribed at the
     * right moment — which for `needs_input` means a page that missed the QR can never render it.
     */
    statusOf(agentId: string): readonly ({ id: string; type: string } & ChannelState)[] {
        const bound = this.#agents.get(agentId)
        if (bound === undefined) return []
        return bound.bindings.map((binding) => ({
            id: binding.transport.id,
            type: binding.transport.type,
            ...(bound.status.get(binding.transport.id) ?? { status: "starting" as const }),
        }))
    }

    /**
     * Recover in-flight deliveries, then start every transport. Call **after** `runtime.ready`.
     *
     * Recovery runs before any transport, so a reply the previous process may not have delivered
     * goes out before new work arrives — a person who asked a question and saw nothing gets the
     * answer, rather than the answer arriving after their follow-up.
     */
    async start(): Promise<void> {
        if (this.#started || this.#stopped) return
        this.#started = true

        for (const agentId of this.#agents.keys()) await this.startAgent(agentId)
    }

    /**
     * Start one agent's transports, whether or not the hub has been started before.
     *
     * Extracted from `start()` rather than duplicated, because this is the path an agent adopted
     * into a **running** server takes and the two must not drift: a channel that connects on boot
     * and not on adoption is the "provisioned and silently unreachable" failure the always-on model
     * exists to remove. `start()` is a loop over this, so there is one place a transport starts.
     *
     * A no-op when the hub is stopped, and when the agent has no enabled channels — `register`
     * stores nothing for an agent with none, so this is also how "adopt an agent with no channels"
     * costs nothing rather than needing a caller-side check.
     */
    async startAgent(agentId: string): Promise<void> {
        // **`#started` is a precondition, not just a flag `start()` sets.** Without this an agent
        // adopted into a `run`-mode runtime opened a Telegram long-poll, because `adopt` calls this
        // unconditionally — which is exactly the surprise `startChannels` exists to prevent, and
        // the reason a one-shot `run --input` would then hang on exit. Found by the test asserting
        // an adopted agent's channels stay registered-and-not-started.
        if (!this.#started || this.#stopped) return
        const bound = this.#agents.get(agentId)
        if (bound === undefined) return
        // Scoped to this agent, not to every row in the file. Two runtimes can share a store,
        // and recovering the other one's in-flight chunk makes it re-send a message it has
        // already delivered.
        await bound.outbox.recover([agentId])
        bound.outbox.start(agentId)

        for (const binding of bound.bindings) {
            const transport = binding.transport
            const host = this.#hostFor(agentId, transport)
            // `starting` is skipped for a broken channel and its placeholder still started: the
            // state already says why, and overwriting it with "coming up" would be a lie for one
            // frame — but the *announcement* is what `serve` prints, and a broken channel nobody
            // announced is the seeded-but-silent half of this. The placeholder's `start` reports
            // `error` with the detail and the hint, on the path every channel already uses.
            if (binding.broken === undefined) host.status("starting")
            // Not awaited as a group: one transport failing to start must not prevent the
            // others, and `start` is specified to return once running rather than connected.
            try {
                await transport.start(host)
            } catch (cause) {
                host.status("error", cause instanceof Error ? cause.message : String(cause))
                host.error({
                    code: "channel_start_failed",
                    message: `Channel "${transport.id}" (${transport.type}) failed to start: ${
                        cause instanceof Error ? cause.message : String(cause)
                    }`,
                    hint: "The runtime is still serving — a channel that cannot start never blocks readiness. Check the channel's credentials and network access, then reload the agent.",
                    field: `channels[${transport.id}]`,
                })
            }
        }
    }

    /**
     * Stop and forget one agent's channels, for an agent being disposed or replaced.
     *
     * The transports go down and the **outbox poll loop stops**, which is the half easy to miss: it
     * is a `setInterval` scoped to one agent, so a hub that forgot the bindings and left the loop
     * running would keep draining rows for an agent this process no longer hosts — and after a
     * `replace` there would be two loops on one agent's queue, which is the double-send the
     * idempotency key exists to make survivable rather than routine.
     *
     * Unsent rows are left in the store on purpose. They are durable and keyed, so the replacement
     * agent's outbox recovers them on `startAgent`; dropping them would lose a reply somebody is
     * waiting for in order to make a teardown look tidy.
     */
    /**
     * Forget one channel's stored pairing, if it has one.
     *
     * Returns what happened rather than throwing on a channel that cannot be reset: "this channel
     * has nothing to forget" is an ordinary answer for Telegram, not a fault, and a caller offering
     * the action for every channel would otherwise have to know which kinds have a pairing.
     *
     * The transport is **not restarted** here. A reset leaves it running with no session, which is
     * the state a first start produces — so the reconnect loop offers pairing again on its own, and
     * this method does not need to know how any particular channel gets back to that point.
     */
    async reset(
        agentId: string,
        channelId: string,
    ): Promise<"reset" | "unsupported" | "no-such-channel"> {
        const bound = this.#agents.get(agentId)
        const binding = bound?.bindings.find((entry) => entry.transport.id === channelId)
        if (binding === undefined) return "no-such-channel"
        if (binding.transport.reset === undefined) return "unsupported"
        await binding.transport.reset()
        return "reset"
    }

    async unregister(agentId: string): Promise<void> {
        const bound = this.#agents.get(agentId)
        if (bound === undefined) return
        this.#agents.delete(agentId)
        // Its conversations go too, before the transports, a reload's as much as a removal's: a mention
        // still waiting for its words holds a timer that would otherwise fire after the agent's store
        // closed, and queue a turn nothing catches. Closing takes its mark off while the transport can
        // still say so, and a question still waiting is told to come again through it.
        const prefix = `${agentId}␟`
        for (const [key, lane] of [...this.#lanes]) {
            if (!key.startsWith(prefix)) continue
            lane.close()
            // The key is `{channel}:{peer}`, and a channel id is a slug.
            const channel = key.slice(prefix.length).split(":", 1)[0] ?? ""
            const transport = bound.bindings.find((b) => b.transport.id === channel)?.transport
            for (const job of lane.jobs) {
                if (transport !== undefined) await this.#drop(bound, transport, job)
                job.end("withdrawn")
            }
            this.#lanes.delete(key)
        }
        bound.outbox.stop()
        for (const binding of bound.bindings) {
            try {
                await binding.transport.stop()
            } catch {
                // Best-effort, exactly as in `stop()`: a transport that throws has already been
                // told to stop, and the agent is going away either way.
            }
        }
    }

    /**
     * A question its agent is going away from, a reload included: while the transport still runs its
     * mark comes off and its author is asked to send it again, and either way the operator is told.
     * Not one ended by its author, finished, or whose answer is already on its way out.
     */
    async #drop(
        bound: Bound,
        transport: ChannelTransport,
        job: Job<Bound>,
        running = true,
    ): Promise<void> {
        if (job.ended !== undefined || job.delivering || job.state === "done") return
        // Ended before anything is awaited, so its own turn, reaching the gates meanwhile, stops there.
        job.end("withdrawn")
        const agentId = bound.agent.id
        let told = false
        if (running) {
            for (const raw of job.acks.splice(0)) this.#react(transport, raw, "")
            try {
                await this.#say(bound, transport, job.asked, AGAIN, `again:${idOf(job.asked)}`)
                told = true
            } catch {
                // Said in the event below instead.
            }
        }
        this.#bus.emit(
            "agent.channel.error",
            {
                channelId: transport.id,
                code: "channel_turn_dropped",
                message: `A message from ${transport.id} was waiting for its turn when agent "${agentId}" was reloaded or removed, so it was not answered${
                    told
                        ? "; its sender was asked to send it again"
                        : ", and its sender could not be told"
                }.`,
                hint: "A reload or a removal ends what is waiting rather than answering it on the new instance. The sender has to send it again; nothing else is needed.",
                peerId: job.asked.peerId,
            },
            { agentId },
        )
    }

    /** A fault in handling one message, reported rather than left to end the process. */
    #failed(agentId: string, channel: string, peerId: string, cause: unknown): void {
        this.#bus.emit(
            "agent.channel.error",
            {
                channelId: channel,
                code: "channel_message_failed",
                message: `A message from ${channel} could not be handled: ${
                    cause instanceof Error ? cause.message : String(cause)
                }`,
                hint: "It was not answered, and its sender may not have been told. The runtime kept running; the cause is a fault in it rather than in the message, so report it with the agent's manifest.",
                peerId,
            },
            { agentId },
        )
    }

    async stop(): Promise<void> {
        if (this.#stopped) return
        this.#stopped = true
        this.#questions.shutdown()
        for (const lane of this.#lanes.values()) lane.close()
        for (const bound of this.#agents.values()) {
            bound.outbox.stop()
            for (const binding of bound.bindings) {
                try {
                    await binding.transport.stop()
                } catch {
                    // Shutdown is best-effort. A transport that throws on stop has already been
                    // told to stop, and reporting it would be the last event before exit anyway.
                }
            }
        }
    }

    /**
     * Queue a reply for delivery and drain immediately.
     *
     * Public because the API surface needs it: `POST /v1/agents/:id/messages` with a `deliver`
     * target goes out the same queue as a channel reply, and a second path would be a second set
     * of idempotency semantics.
     */
    async deliver(input: {
        readonly agentId: string
        readonly sessionKey: string
        readonly channelId: string
        readonly recipient: string
        readonly text: string
        readonly turnId?: string
        readonly key?: string
        readonly thread?: string
        /** Files the turn produced, sent after the text. See `EnqueueReply.attachments`. */
        readonly attachments?: readonly DeliveryAttachment[]
    }): Promise<{ readonly inserted: boolean }> {
        const bound = this.#agents.get(input.agentId)
        if (bound === undefined) {
            throw new Error(
                `Agent "${input.agentId}" has no channels configured, so there is nowhere to deliver to. ` +
                    'hint: add a channels entry to its manifest, or use deliver: "none" and read the reply from the API response.',
            )
        }
        const { inserted } = await bound.outbox.enqueueReport({
            agentId: input.agentId,
            sessionKey: input.sessionKey,
            channelId: input.channelId,
            recipient: input.recipient,
            text: input.text,
            ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
            ...(input.key === undefined ? {} : { key: input.key }),
            ...(input.thread === undefined ? {} : { thread: input.thread }),
            ...(input.attachments === undefined || input.attachments.length === 0
                ? {}
                : { attachments: input.attachments }),
        })
        await bound.outbox.drain(input.agentId)
        return { inserted }
    }

    /** Whether this agent has a running channel with this id. A disabled one is never constructed. */
    hasChannel(agentId: string, channelId: string): boolean {
        return (
            this.#agents
                .get(agentId)
                ?.bindings.some((binding) => binding.transport.id === channelId) === true
        )
    }

    /**
     * Route a webhook delivery to the transport that owns the channel id.
     *
     * Returns 404 for an unknown agent or channel rather than describing which of the two was
     * wrong: this endpoint is reachable by anyone who can guess a URL, and a probe that
     * distinguishes "no such agent" from "no such channel" enumerates the runtime for free.
     */
    async handleWebhook(
        agentId: string,
        channelId: string,
        delivery: WebhookDelivery,
    ): Promise<WebhookOutcome> {
        const transport = this.#agents
            .get(agentId)
            ?.bindings.find((binding) => binding.transport.id === channelId)?.transport

        if (transport?.webhook === undefined) {
            return { status: 404, detail: "no such webhook" }
        }
        return transport.webhook(delivery)
    }

    #hostFor(agentId: string, transport: ChannelTransport): ChannelHost {
        const bound = this.#agents.get(agentId)
        return {
            receive: (raw) => {
                // Deliberately not awaited. A long-poll's read loop must not stall behind turn
                // execution, or one slow turn stops the runtime from seeing any further updates.
                void this.#onInbound(agentId, transport, raw).catch((cause: unknown) =>
                    this.#failed(agentId, transport.id, raw.peerId, cause),
                )
            },
            status: (status: ChannelStatus, detail?: string, input?: ChannelInput) => {
                /**
                 * A `needs_input` with nothing to act on keeps the previous state.
                 *
                 * The overloads on `ChannelHost.status` make this unreachable from TypeScript; a
                 * plugin written in JavaScript arrives here. Recording it would replace a state a
                 * client can render ("connected") with one it cannot, which is a channel that
                 * looks broken rather than one that is waiting — so the refusal is reported and
                 * the state is left alone rather than the other way round.
                 */
                if (status === "needs_input" && input === undefined) {
                    this.#bus.emit(
                        "agent.channel.error",
                        {
                            channelId: transport.id,
                            code: "channel_input_missing",
                            message: `Channel "${transport.id}" (${transport.type}) reported needs_input with no input to act on.`,
                            hint: 'Pass the payload: host.status("needs_input", "scan to link", { kind: "qr", payload: "…" }). A status nobody can act on is indistinguishable from a hang.',
                        },
                        { agentId },
                    )
                    return
                }
                const issued: IssuedChannelInput | undefined =
                    input === undefined
                        ? undefined
                        : { ...input, issuedAt: new Date().toISOString() }
                bound?.status.set(transport.id, {
                    status,
                    ...(detail === undefined ? {} : { detail }),
                    ...(issued === undefined ? {} : { input: issued }),
                })
                this.#bus.emit(
                    "agent.channel.status",
                    {
                        channelId: transport.id,
                        channelType: transport.type,
                        status,
                        ...(detail === undefined ? {} : { detail }),
                        ...(issued === undefined ? {} : { input: issued }),
                    },
                    { agentId },
                )
            },
            error: (detail: ChannelErrorDetail) => {
                this.#bus.emit(
                    "agent.channel.error",
                    { ...detail, channelId: transport.id },
                    { agentId },
                )
            },
            withdraw: (message) => this.#withdraw(agentId, transport, message),
        }
    }

    #laneOf(key: string, groupHistory = 0): Lane<Bound> {
        const limit = Math.max(groupHistory, MIN_OVERHEARD)
        const lane = this.#lanes.get(key) ?? new Lane<Bound>(limit)
        lane.heard.limit = limit
        this.#lanes.set(key, lane)
        return lane
    }

    /** Forget a conversation nobody is waiting in, so the map does not grow with every chat. */
    #tidy(lane: Lane<Bound>): void {
        if (!lane.idle) return
        for (const [key, known] of this.#lanes) if (known === lane) this.#lanes.delete(key)
    }

    /**
     * One message from a transport. Everything up to the queue is synchronous, so two messages are
     * seen in the order they were sent whatever each of them then waits for.
     */
    async #onInbound(
        agentId: string,
        transport: ChannelTransport,
        received: RawInbound,
    ): Promise<void> {
        const bound = this.#agents.get(agentId)
        if (bound === undefined || this.#stopped) return

        const inbox = bound.inboxes.get(transport.id)
        if (inbox === undefined) return

        const now = Date.now()
        const sender = senderKey(received)
        const binding = bindingOf(bound, transport)
        const lane = this.#laneOf(
            `${agentId}␟${inbox.normalise(received).sessionKey}`,
            binding?.groupHistory,
        )

        let raw = received
        if (raw.edited === true && lane.revise(raw)) return
        if (raw.overheard === true) {
            // Group talk, unless its author mentioned the agent a moment ago and said nothing else:
            // then these are the words that mention was about.
            if (!lane.holds(sender)) {
                lane.heard.add(raw, now)
                return
            }
            const { overheard: _overheard, ...asked } = raw
            raw = asked
        } else if (raw.edited === true) {
            // The edit is what mentioned the agent, so until now the message was group talk.
            lane.heard.drop(raw.providerMessageId)
        }

        // Dedupe first and outside the queue: a provider replay must never reach the claim hook, a
        // turn or the queue a second time.
        const duplicate = inbox.duplicate(raw)
        if (duplicate !== undefined) {
            this.#reject(agentId, transport, raw, duplicate)
            this.#tidy(lane)
            return
        }

        const accepted = inbox.authorise(raw).kind === "accept"
        if (bareMention(raw)) {
            const before = lane.heard.lastFrom(sender, now - WORDS_BEFORE_MENTION_MS)
            const marked = accepted && this.#acknowledge(bound, transport, raw)
            lane.hold(
                sender,
                raw,
                before === undefined ? MENTION_BEFORE_WORDS_MS : MENTION_AFTER_WORDS_MS,
                () => {
                    const words = lane.heard.lastFrom(sender, now - WORDS_BEFORE_MENTION_MS)
                    lane.heard.drop(words?.providerMessageId)
                    const { overheard: _overheard, ...asked } = words ?? raw
                    // Its id joins the window, so the same words are never asked twice.
                    if (words !== undefined) inbox.duplicate(asked)
                    const job = new Job(bound, asked, now)
                    if (marked) job.acks.push(raw)
                    this.#enqueue(transport, inbox, lane, job)
                },
                marked ? () => this.#react(transport, raw, "") : undefined,
            )
            return
        }

        // The mention their words belong to, when the agent marked it: one more mark to take off.
        const mention = lane.release(sender)
        // In a group, their own question is running or waiting here: "stop" ends it, and more words
        // join it. Somebody else's message only ever waits its turn. One to one, "stop" is a message
        // like any other, read by the agent in its turn.
        if (accepted && wordsOnly(raw)) {
            const ended = raw.group === true && saysStop(raw.text) ? lane.stop(sender) : []
            if (ended.length > 0) {
                for (const job of ended) {
                    for (const ack of job.acks.splice(0)) this.#react(transport, ack, "")
                }
                if (mention !== undefined) this.#react(transport, mention, "")
                // Said at once and not through the queue, where it would wait behind other people. Only
                // to someone the claim already let through: the embedder decides who is answered first.
                // With no claim to ask, nobody is waiting to be let through.
                if (ended.some((job) => job.passed || job.cleared) || !this.#claimable(inbox, raw))
                    await this.#say(bound, transport, raw, "Stopped.", `stopped:${idOf(raw)}`)
                return
            }
            const own = raw.group === true ? lane.openFor(sender) : undefined
            if (own !== undefined) {
                if (mention !== undefined) own.acks.push(mention)
                if (this.#acknowledge(bound, transport, raw)) own.acks.push(raw)
                if (own.state === "waiting") own.pending.push(raw)
                else this.#join(bound, transport, inbox, lane, own, raw)
                return
            }
        }

        const job = new Job(bound, raw, now)
        if (mention !== undefined) job.acks.push(mention)
        if (accepted && this.#acknowledge(bound, transport, raw)) job.acks.push(raw)
        await this.#enqueue(transport, inbox, lane, job)
    }

    /**
     * One chain per session: a second message waits for the first turn rather than racing it through
     * the same history. The claim runs inside it, so a "Done" and the message after it reach the hook
     * and the agent in the order they were sent.
     */
    #enqueue(
        transport: ChannelTransport,
        inbox: Inbox,
        lane: Lane<Bound>,
        job: Job<Bound>,
    ): Promise<void> {
        lane.jobs.push(job)
        // Never rejects: a next question or a held mention is queued with nobody awaiting it, and a
        // throw left unhandled ends the process under Node.
        return this.#then(lane, async () => {
            try {
                await this.#admit(transport, inbox, lane, job)
            } finally {
                lane.finish(job)
                for (const raw of job.acks.splice(0)) this.#react(transport, raw, "")
                // Said too late for the turn to read: asked again as a turn of its own.
                const [first, ...rest] = job.unread()
                if (first !== undefined) {
                    const next = new Job(job.bound, first, Date.now())
                    next.pending.push(...rest)
                    next.cleared = true
                    void this.#enqueue(transport, inbox, lane, next)
                }
                this.#tidy(lane)
            }
        }).catch((cause: unknown) =>
            this.#failed(job.bound.agent.id, transport.id, job.asked.peerId, cause),
        )
    }

    #then(lane: Lane<Bound>, work: () => Promise<void>): Promise<void> {
        const next = lane.tail.catch(() => {}).then(work)
        lane.tail = next
        return next
    }

    /** Claim, then `allowFrom`, then the age, then the turn: the order decision 19.1 sets. */
    async #admit(
        transport: ChannelTransport,
        inbox: Inbox,
        lane: Lane<Bound>,
        job: Job<Bound>,
    ): Promise<void> {
        // Queued after its agent was reloaded or removed, by words the claim let through late: that
        // agent's channels have stopped, so nothing can be said, only reported.
        if (this.#agents.get(job.bound.agent.id) !== job.bound) {
            await this.#drop(job.bound, transport, job, false)
            return
        }
        const said: InboundMessage[] = []
        for (let raw = job.pending.shift(); raw !== undefined; raw = job.pending.shift()) {
            const message = await this.#passed(transport, inbox, job, raw)
            if (message === undefined) continue
            said.push(message)
            // As each passes, so a stop while the next is with the claim still says so.
            job.passed = true
        }
        // From here what its author adds joins the running turn instead of the list above.
        job.state = "running"
        const left = said.filter((message) => !job.gone(message))
        if (left.length === 0 || job.ended !== undefined) return
        await this.#runTurn(transport, lane, job, left)
    }

    async #passed(
        transport: ChannelTransport,
        inbox: Inbox,
        job: Job<Bound>,
        raw: RawInbound,
    ): Promise<InboundMessage | undefined> {
        const bound = job.bound
        if (!job.cleared && (await this.#claimed(bound, transport, inbox, raw, job)))
            return undefined
        const decision = inbox.authorise(raw)
        if (decision.kind !== "accept") {
            this.#reject(bound.agent.id, transport, raw, decision)
            await this.#tellRefused(bound, transport, inbox, raw)
            return undefined
        }
        if (await this.#answered(bound, transport, decision.message)) return undefined
        // By when it arrived, not by now: a question that waited behind a long answer was on time, and
        // dropping it here told its author nothing and the operator that the channel had been down.
        const stale = inbox.stale(raw, job.arrivedAt)
        if (stale !== undefined) {
            this.#reject(bound.agent.id, transport, raw, stale)
            return undefined
        }
        return decision.message
    }

    /** More words from the person whose turn is running: past the same claim, then into the turn. */
    #join(
        bound: Bound,
        transport: ChannelTransport,
        inbox: Inbox,
        lane: Lane<Bound>,
        job: Job<Bound>,
        raw: RawInbound,
    ): void {
        lane.joins += 1
        job.joining = job.joining.then(async () => {
            try {
                if (await this.#claimed(bound, transport, inbox, raw, job)) return
                if (job.state === "running" && job.ended === undefined) {
                    job.notes.push(raw)
                    return
                }
                // The answer went out while the hook was being asked: a turn of its own, then.
                const next = new Job(bound, raw, Date.now())
                next.cleared = true
                void this.#enqueue(transport, inbox, lane, next)
            } finally {
                lane.joins -= 1
                this.#tidy(lane)
            }
        })
    }

    /** A message was deleted: if its author did, nobody is waiting for its answer any more. */
    #withdraw(
        agentId: string,
        transport: ChannelTransport,
        message: {
            readonly peerId: string
            readonly providerMessageId: string
            readonly senderId?: string
        },
    ): void {
        const lane = this.#lanes.get(
            `${agentId}␟${formatSessionKey({ channel: transport.id, peerId: message.peerId })}`,
        )
        for (const raw of lane?.withdraw(message.providerMessageId, message.senderId) ?? []) {
            this.#react(transport, raw, "")
        }
    }

    /** The channel's `ackReaction` on a group question. True when one was put there, to take off later. */
    #acknowledge(bound: Bound, transport: ChannelTransport, raw: RawInbound): boolean {
        const emoji = bindingOf(bound, transport)?.ackReaction
        if (emoji === undefined || raw.group !== true || transport.react === undefined) return false
        return this.#react(transport, raw, emoji)
    }

    /** Cosmetic, like typing: never awaited, and a failure is not a channel error. */
    #react(transport: ChannelTransport, raw: RawInbound, emoji: string): boolean {
        if (raw.providerMessageId === undefined) return false
        void transport.react?.(raw.peerId, raw.providerMessageId, emoji).catch(() => {})
        return true
    }

    /** One line to the chat a message came from, with no turn behind it. */
    async #say(
        bound: Bound,
        transport: ChannelTransport,
        raw: RawInbound,
        text: string,
        key: string,
    ): Promise<void> {
        await bound.outbox.enqueue({
            agentId: bound.agent.id,
            sessionKey: formatSessionKey({
                channel: transport.id,
                peerId: raw.peerId,
                ...(raw.thread === undefined ? {} : { thread: raw.thread }),
            }),
            channelId: transport.id,
            recipient: raw.peerId,
            key,
            ...(raw.thread === undefined ? {} : { thread: raw.thread }),
            ...answering(raw),
            text,
        })
        await bound.outbox.drain(bound.agent.id)
    }

    // ─── Questions to the owner (decision 20.4, docs/28-SPEC-MCP-INBOUND.md) ────────────────

    /** The agent's `delivery.targets.owner`, or `undefined` when it declares none. */
    ownerTarget(agentId: string): OwnerTarget | undefined {
        return this.#agents.get(agentId)?.agent.manifest.delivery?.targets.owner
    }

    /**
     * Put a question to the owner. Delivered now when nothing else is out, queued behind the one that
     * is otherwise. The answer is the owner's next message in that chat; read it with `reply`.
     */
    async ask(
        agentId: string,
        input: { readonly text: string; readonly askedBy: string },
    ): Promise<{ readonly questionId: string }> {
        const target = this.#requireOwner(agentId)
        const { question, deliverNow } = this.#questions.add({ agentId, ...input, target })
        this.#bus.emit(
            "question.asked",
            { questionId: question.id, channelId: target.channel, queued: !deliverNow },
            { agentId },
        )
        if (deliverNow) await this.#putQuestion(question)
        return { questionId: question.id }
    }

    /** The answer to a question `askedBy` put, waiting up to `waitMs` for it. */
    reply(agentId: string, questionId: string, askedBy: string, waitMs: number): Promise<Reply> {
        return this.#questions.reply(agentId, questionId, askedBy, waitMs)
    }

    /** Tell the owner something. Recorded in that chat's history, delivered through the outbox. */
    async notify(agentId: string, text: string): Promise<void> {
        const target = this.#requireOwner(agentId)
        // One notification is one delivery: nothing re-enqueues it, so a fresh key per call.
        await this.#toOwner(agentId, target, text, `notify:${randomUUID()}`)
    }

    #requireOwner(agentId: string): OwnerTarget {
        const target = this.ownerTarget(agentId)
        if (target === undefined) {
            throw new ConfigError({
                code: "owner_target_missing",
                message: `Agent "${agentId}" has no owner target, so there is nowhere to reach its owner.`,
                hint: 'Add `delivery: { targets: { owner: { channel: <channel id>, to: "<chat id>" } } }` to agent.yaml. `to` is the chat id the owner\'s messages arrive on (`schedules --recipients` lists them), not a handle.',
                field: "delivery.targets.owner",
            })
        }
        return target
    }

    async #putQuestion(question: Question): Promise<void> {
        this.#questions.markAsked(question)
        await this.#toOwner(
            question.agentId,
            question.target,
            `${question.text}\n\n(Your next message here answers this.)`,
            `question:${question.id}`,
        )
    }

    async #toOwner(agentId: string, target: OwnerTarget, text: string, key: string): Promise<void> {
        const bound = this.#agents.get(agentId)
        if (bound === undefined) return
        const sessionKey = formatSessionKey({ channel: target.channel, peerId: target.to })
        await bound.agent.recordDelivered(text, {
            sessionKey: await this.#ownerSession(bound, target.channel, sessionKey, target.to),
        })
        await bound.outbox.enqueue({
            agentId,
            sessionKey,
            channelId: target.channel,
            recipient: target.to,
            text,
            key,
        })
        await bound.outbox.drain(agentId)
    }

    /**
     * The conversation the owner's own turns in this chat run in. Under `sessions.scope: owner` that is
     * `owner:<P>`, not the channel key, so a question, its answer and a notification recorded under the
     * channel key would sit in a session no later turn reads: the agent would never see what Codex
     * reported. Resolved by the function `Agent.send` uses, so the two cannot disagree.
     */
    async #ownerSession(
        bound: Bound,
        channelId: string,
        channelKey: string,
        sender: string,
    ): Promise<string> {
        const type =
            bound.bindings.find((binding) => binding.transport.id === channelId)?.transport.type ??
            channelId
        return bound.agent.resolveSessionKey(channelKey, {
            source: channelId,
            from: { id: `${type}:${sender}`, kind: "user" },
        })
    }

    /**
     * Whether this message answers the question out. Runs after `allowFrom`, so a sender it refuses
     * never answers; only the owner target's own one-to-one chat does, in words. An answer starts no
     * turn: it is recorded in that chat's history, acknowledged, and handed to whoever is waiting.
     */
    async #answered(
        bound: Bound,
        transport: ChannelTransport,
        message: InboundMessage,
    ): Promise<boolean> {
        const agentId = bound.agent.id
        const question = this.#questions.outstanding(agentId)
        if (question === undefined) return false
        const { channel, to } = question.target
        const text = message.text.trim()
        if (
            transport.id !== channel ||
            to === "*" ||
            message.group === true ||
            message.senderKind === "agent" ||
            message.audio !== undefined ||
            message.files !== undefined ||
            text === "" ||
            !isAllowed(message, [to])
        ) {
            return false
        }
        await bound.agent.observe(text, {
            sessionKey: await this.#ownerSession(
                bound,
                transport.id,
                message.sessionKey,
                message.senderId ?? message.peerId,
            ),
            from: {
                id: `${transport.type}:${message.senderId ?? message.peerId}`,
                kind: "user",
                ...(message.senderName === undefined ? {} : { name: message.senderName }),
            },
        })
        const next = this.#questions.answer(question, text)
        this.#bus.emit(
            "question.answered",
            { questionId: question.id, channelId: transport.id },
            { agentId, sessionKey: message.sessionKey },
        )
        await this.#toOwner(agentId, question.target, "Got it, passed on.", `answer:${question.id}`)
        if (next !== undefined) await this.#putQuestion(next)
        return true
    }

    #reject(
        agentId: string,
        transport: ChannelTransport,
        raw: RawInbound,
        decision: Exclude<InboundDecision, { kind: "accept" }>,
    ): void {
        this.#bus.emit(
            "agent.channel.rejected",
            {
                channelId: transport.id,
                reason: decision.kind,
                sender:
                    decision.kind === "duplicate"
                        ? (raw.senderHandle ?? raw.peerId)
                        : decision.sender,
                ...(raw.senderName === undefined ? {} : { senderName: raw.senderName }),
                ...(decision.kind === "duplicate" ? {} : { peerId: raw.peerId }),
                detail:
                    decision.kind === "duplicate"
                        ? `Provider message ${decision.providerMessageId} was already handled.`
                        : decision.reason,
            },
            { agentId },
        )
    }

    /**
     * The channel's `refusedReply`, once per chat: a stranger learns they were refused instead of
     * hearing nothing (VelaCrew PL-18). Addressed to the chat (`peerId`), never the handle, which a
     * Telegram bot cannot message. The fixed key makes the outbox's unique index the "once", so it
     * holds across restarts. A group is skipped: the room did not write, one person did.
     */
    async #tellRefused(
        bound: Bound,
        transport: ChannelTransport,
        inbox: Inbox,
        raw: RawInbound,
    ): Promise<void> {
        const text = bound.bindings.find((b) => b.transport.id === transport.id)?.refusedReply
        if (text === undefined || raw.group === true) return
        try {
            await bound.outbox.enqueue({
                agentId: bound.agent.id,
                sessionKey: inbox.normalise(raw).sessionKey,
                channelId: transport.id,
                recipient: raw.peerId,
                key: "refused-reply",
                ...(raw.thread === undefined ? {} : { thread: raw.thread }),
                text,
            })
            await bound.outbox.drain(bound.agent.id)
        } catch (cause) {
            this.#bus.emit(
                "agent.channel.error",
                {
                    channelId: transport.id,
                    code: "channel_refused_reply_failed",
                    message: `The refusedReply to ${raw.peerId} was not queued: ${
                        cause instanceof Error ? cause.message : String(cause)
                    }`,
                    hint: "The sender was refused as usual and heard nothing. The cause is the outbox's; nothing else is affected.",
                },
                { agentId: bound.agent.id },
            )
        }
    }

    /**
     * Offer the message to the embedder's `channel.claim` hook when its sender is on the channel's
     * `claim` list. True when the hook handled it: no turn runs and `allowFrom` is not asked, the
     * message (and the hook's reply, which goes out through the outbox) is written into the
     * session's history so a later turn there sees it. Any failure is reported and passes.
     */
    async #claimed(
        bound: Bound,
        transport: ChannelTransport,
        inbox: Inbox,
        raw: RawInbound,
        job: Job<Bound>,
    ): Promise<boolean> {
        if (this.#claim === undefined || !this.#claimable(inbox, raw)) return false
        const text = raw.text.trim()
        const agentId = bound.agent.id
        const message = inbox.normalise(raw)
        const outcome = await this.#claim(agentId, {
            channelId: transport.id,
            channelType: transport.type,
            peerId: raw.peerId,
            ...(raw.peerName === undefined ? {} : { peerName: raw.peerName }),
            sessionKey: message.sessionKey,
            text,
            ...(raw.senderId === undefined ? {} : { senderId: raw.senderId }),
            ...(raw.senderHandle === undefined ? {} : { senderHandle: raw.senderHandle }),
            ...(raw.senderName === undefined ? {} : { senderName: raw.senderName }),
            ...(raw.providerMessageId === undefined
                ? {}
                : { providerMessageId: raw.providerMessageId }),
            ...(raw.group === true ? { group: true } : {}),
        })
        if (outcome.kind === "failed") {
            this.#bus.emit(
                "agent.channel.error",
                { ...outcome.detail, channelId: transport.id },
                { agentId },
            )
        }
        if (outcome.kind === "pass" && outcome.note !== undefined) job.note = outcome.note
        if (outcome.kind !== "handled") return false

        const sender = raw.senderHandle ?? raw.peerId
        this.#bus.emit("agent.channel.claimed", { channelId: transport.id, sender }, { agentId })
        await bound.agent.observe(
            raw.group === true ? spoken(speakerOf(raw), raw.text) : raw.text,
            {
                sessionKey: message.sessionKey,
                from: {
                    id: `${transport.type}:${raw.senderId ?? raw.peerId}`,
                    kind: "user",
                    ...(raw.senderName === undefined ? {} : { name: raw.senderName }),
                },
            },
        )
        if (outcome.reply === undefined) return true
        await bound.agent.recordDelivered(outcome.reply, { sessionKey: message.sessionKey })
        await bound.outbox.enqueue({
            agentId,
            sessionKey: message.sessionKey,
            channelId: transport.id,
            recipient: raw.peerId,
            text: outcome.reply,
            // The hook answered this one message: keyed by it, so a replay that slipped past the
            // dedupe window cannot send the acknowledgement twice.
            key: `claim:${raw.providerMessageId ?? message.sessionKey}:${raw.receivedAt}`,
            ...(raw.thread === undefined ? {} : { thread: raw.thread }),
            ...answering(raw),
        })
        await bound.outbox.drain(agentId)
        return true
    }

    /** Whether the `channel.claim` hook is asked about this message at all. */
    #claimable(inbox: Inbox, raw: RawInbound): boolean {
        // Outside a group the hook reads words, so a voice note or a file has nothing for it. In a group
        // it is also how the embedder decides who may ask at all, and a voice note must not slip past.
        const wordless =
            raw.text.trim() === "" || raw.audio !== undefined || raw.files !== undefined
        return (
            this.#claim !== undefined &&
            !(wordless && raw.group !== true) &&
            raw.senderKind !== "agent" &&
            inbox.claims(raw)
        )
    }

    async #runTurn(
        transport: ChannelTransport,
        lane: Lane<Bound>,
        job: Job<Bound>,
        said: readonly InboundMessage[],
    ): Promise<void> {
        // The first is the question and the only one that can carry a file; the rest are words.
        const [message] = said
        if (message === undefined) return
        const bound = job.bound
        const agentId = bound.agent.id
        const group = message.group === true
        job.reads = [...said]
        const stopTyping = this.#startTyping(transport, message.peerId, message.thread)

        let input = message.text
        if (message.audio !== undefined) {
            const heard = await this.#hear(bound, transport, message)
            if (heard === undefined) {
                stopTyping()
                return
            }
            input = heard
        }
        if ((message.files?.length ?? 0) > 0) {
            const read = await this.#read(bound, transport, message)
            if (read === undefined) {
                stopTyping()
                return
            }
            input = input.trim() === "" ? read : `${read}\n\n${input}`
        }
        let images: readonly ImageInput[] = []
        if ((message.images?.length ?? 0) > 0) {
            const seen = await this.#see(bound, transport, message)
            if (seen === undefined) {
                stopTyping()
                return
            }
            images = seen
        }
        // Taken now, so what the group says from here on belongs to the next question.
        const talk = group ? lane.heard.take() : []
        const shown = bindingOf(bound, transport)?.groupHistory ?? 0
        const around = shown === 0 ? [] : talk.slice(-shown)
        const notes = [groupTalk(around.map((entry) => entry.raw)), quotedNote(message)]
        // A photo or a file the question points at without carrying it: in the message it replies to,
        // or the last one the group was sent. Never worth refusing the question over.
        if (images.length === 0 && message.files === undefined && message.audio === undefined) {
            const since = Date.now() - NEARBY_MEDIA_MS
            const source =
                message.quoted !== undefined
                    ? message.quoted
                    : around.findLast((entry) => entry.at >= since && hasMedia(entry.raw))?.raw
            if (source !== undefined && hasMedia(source)) {
                const borrowed = await this.#borrow(bound, transport, message, source)
                notes.push(borrowed.note)
                images = borrowed.images
            }
        }
        // The channel's own model role, when its manifest entry names one (pilot.14). Read from
        // the agent each time, never captured at registration.
        const role = bound.agent.manifest.channels?.find((entry) => entry.id === transport.id)?.role
        // A blind role reads photos through `model.vision` (decision 19.3), here rather than inside
        // `send` so a failure gets the same reply a blind agent always gave the sender.
        if (images.length > 0 && bound.agent.readsImagesThroughVision(role)) {
            try {
                const described = await bound.agent.describeImages(images, {
                    sessionKey: message.sessionKey,
                })
                if (message.images === undefined) notes.push(described)
                else input = `${described}\n\n${input}`
                images = []
            } catch (cause) {
                if (message.images !== undefined) {
                    await this.#unanswered(bound, transport, message, {
                        key: "unseen",
                        reply: "I can't see photos here yet. Could you describe it in words instead?",
                        code: "model_no_vision",
                        what: "A photo",
                        failed: "was not read",
                        cause,
                    })
                    stopTyping()
                    return
                }
                notes.push(
                    "[That photo could not be looked at. Say so if the question is about it.]",
                )
                images = []
            }
        }

        // Everything above waited on a download or a model, and the author may have changed their mind.
        if (job.ended !== undefined) {
            lane.heard.restore(talk)
            stopTyping()
            return
        }

        try {
            const senderId = `${message.channelType}:${message.senderId ?? message.peerId}`
            // In a group the model hears several people in one history, so each message says who.
            input = [
                group ? spoken(speakerOf(message), input.trim() === "" ? NO_WORDS : input) : input,
                ...said.slice(1).map((more) => spoken(speakerOf(more), more.text)),
            ].join("\n")
            const context = notes.filter((note) => note !== undefined).join("\n\n")
            const result = await bound.agent.send(input, {
                sessionKey: message.sessionKey,
                source: transport.id,
                signal: job.controller.signal,
                ...(group ? { group: true, interject: () => heardSince(job) } : {}),
                ...(context === "" ? {} : { runtimeNote: context }),
                ...(job.note === undefined ? {} : { turnNote: job.note }),
                ...(message.audio === undefined ? {} : { inputKind: "voice" as const }),
                ...(role === undefined ? {} : { role }),
                ...(images.length === 0 ? {} : { images }),
                // A remote agent is an agent sender: untrusted text and no acting participant, which
                // `participantOf` derives from `from` — so nothing it says can act for a person.
                ...(message.senderKind === "agent"
                    ? {
                          from: {
                              id: senderId,
                              kind: "agent" as const,
                              ...(message.senderName === undefined
                                  ? {}
                                  : { name: message.senderName }),
                          },
                      }
                    : {
                          // The person the channel authenticated, never the conversation: in a group
                          // the peer is the group. Keyed by channel *type* so an embedder maps one
                          // namespace per provider.
                          participant: {
                              id: senderId,
                              ...(message.senderName === undefined
                                  ? {}
                                  : { name: message.senderName }),
                              via: "channel" as const,
                              // The handle only, never the peer id: in a group the peer is the group,
                              // and a group id written into `allowFrom` must not make every member the
                              // owner. The person's own id is already `id`.
                              ...(message.senderHandle === undefined || message.senderHandle === ""
                                  ? {}
                                  : { handles: [message.senderHandle] }),
                          },
                      }),
            })
            stopTyping()
            // Stopped or deleted by its author: they were told, or they asked for nothing.
            if (job.ended !== undefined) return
            // A failed turn leaves nothing in the history, so what the group said goes back for the next.
            if (result.reason === "error") lane.heard.restore(talk)

            // An empty reply is still a turn that happened; it is just not something to send. A
            // zero-length message is an error at every provider, and delivering one would turn a
            // quiet turn into a channel error.
            //
            // Unless the turn was cut short, in which case there is something to say and silence is
            // the worst available answer: on a channel nobody can see an exit code, a status line or
            // a log file, so a turn stopped by its step budget with no prose to show delivered
            // *nothing at all* — indistinguishable from a bot that is down.
            const note = endNote(result.reason, {
                steps: result.steps,
                durationMs: result.durationMs,
            })
            // `delivery.reply: final` sends the last step's prose alone when there is one.
            const reply =
                bound.agent.manifest.delivery?.reply === "final" && result.finalText !== undefined
                    ? result.finalText
                    : result.text
            const failed = result.reason === "error"
            // `endNote` names manifest settings, which is for an operator's own chat. A group is people.
            const ended = failed
                ? failureWords(result.error?.code, reply)
                : group && note !== undefined && reply.trim() === ""
                  ? RAN_LONG
                  : undefined
            const text = failed
                ? [reply.trim(), ended].filter((part) => part !== "").join("\n\n")
                : reply.trim() === ""
                  ? (ended ?? note ?? "")
                  : reply
            const attachments = result.attachments ?? []
            if (failed) {
                this.#turnFailed(
                    bound,
                    transport,
                    message,
                    result.error?.message ?? "no reason given",
                )
            }
            if (text === "" && attachments.length === 0) return

            job.delivering = true
            await bound.outbox.enqueue({
                agentId,
                // The key the turn ran in, which `sessions.scope` may have moved into the person's
                // conversation. Only the dedupe group and the event context; the target is below.
                sessionKey: result.sessionKey ?? message.sessionKey,
                channelId: transport.id,
                recipient: message.peerId,
                turnId: result.turnId,
                ...(message.thread === undefined ? {} : { thread: message.thread }),
                ...answering(job.reads.at(-1) ?? message),
                text,
                ...(attachments.length === 0 ? {} : { attachments }),
            })
            await bound.outbox.drain(agentId)
            if (message.audio !== undefined && reply.trim() !== "" && !failed) {
                await this.#speak(
                    bound,
                    transport,
                    message,
                    reply,
                    result.turnId,
                    result.sessionKey ?? message.sessionKey,
                )
            }
        } catch (cause) {
            stopTyping()
            lane.heard.restore(talk)
            if (job.ended !== undefined) return
            this.#turnFailed(
                bound,
                transport,
                message,
                cause instanceof Error ? cause.message : String(cause),
            )
            // Shutting down cut the turn short, and the store it would be told through is closing too.
            if (this.#stopped) return
            // Nothing ran or nothing finished, and the person is waiting either way. A governor refusal
            // is told in their words rather than the manifest's; the event above carries the field name.
            const text =
                cause instanceof GovernorError
                    ? cause.code === "agent_at_capacity"
                        ? "I'm busy with other conversations right now. Please send that again in a moment."
                        : "I've reached my usage limit for now, so I can't answer that yet. Please try again later."
                    : NOT_ANSWERED
            // No turn ran, so no turn id; the enqueuer runs once per refusal.
            job.delivering = true
            await this.#say(bound, transport, message, text, `refused:${Date.now()}`)
        }
    }

    /**
     * The turn failing is already reported by the loop; what is added here is that it failed *on a
     * channel*, where a person was waiting and was told only that it did.
     */
    #turnFailed(
        bound: Bound,
        transport: ChannelTransport,
        message: InboundMessage,
        why: string,
    ): void {
        this.#bus.emit(
            "agent.channel.error",
            {
                channelId: transport.id,
                code: "channel_turn_failed",
                message: `A turn from ${transport.id} failed: ${why}`,
                hint: "The sender was told it did not work and asked to try again. The turn's own error event carries the cause; this one records that a waiting person was affected.",
                peerId: message.peerId,
            },
            { agentId: bound.agent.id, sessionKey: message.sessionKey },
        )
    }

    /**
     * A photo or a file the question is about and does not carry. The same readers a message's own media
     * goes through, but a failure is a line the model reads rather than a refusal: nobody asked the
     * agent to open it, so nobody should be told to send it again instead of getting an answer.
     */
    async #borrow(
        bound: Bound,
        transport: ChannelTransport,
        message: InboundMessage,
        source: RawInbound | InboundQuote,
    ): Promise<{ readonly note: string; readonly images: readonly ImageInput[] }> {
        const whose = "fromAgent" in source && source.fromAgent ? "you" : speakerOf(source)
        const [photo] = source.images ?? []
        try {
            if (photo !== undefined) {
                if (bound.agent.refusesImages() !== undefined) {
                    return {
                        note: `[The photo ${whose} sent can't be looked at here.]`,
                        images: [],
                    }
                }
                if (photo.sizeBytes !== undefined && photo.sizeBytes > MAX_IMAGE_BYTES) {
                    return {
                        note: `[The photo ${whose} sent is too large to look at.]`,
                        images: [],
                    }
                }
                const bytes = await photo.fetch(AbortSignal.timeout(PHOTO_FETCH_MS))
                return {
                    note: `[The photo ${whose} sent comes with this message.]`,
                    images: [imageFromBytes(bytes, "photo")],
                }
            }
            const [file] = source.files ?? []
            if (file === undefined) return { note: "", images: [] }
            const name = safeFileName(file.name, file.mimeType)
            if (file.sizeBytes !== undefined && file.sizeBytes > MAX_FILE_BYTES) {
                throw fileTooLarge(name, file.sizeBytes)
            }
            const bytes = await file.fetch(AbortSignal.timeout(FILE_FETCH_MS))
            if (bytes.byteLength > MAX_FILE_BYTES) throw fileTooLarge(name, bytes.byteLength)
            const workspaceDir = resolve(bound.agent.dir, bound.agent.manifest.context.workspace)
            const saved = await saveInbound(workspaceDir, message.receivedAt, name, bytes)
            const facts = { name, bytes: bytes.byteLength, saved }
            const read = await this.#textOf(bound, transport, message, facts, file.mimeType, bytes)
            return { note: spoken(`[A file ${whose} sent]`, fileNote(facts, read)), images: [] }
        } catch (cause) {
            this.#bus.emit(
                "agent.channel.error",
                {
                    channelId: transport.id,
                    code: isHarnessError(cause) ? cause.code : "nearby_media_failed",
                    message: `A photo or file near a question on ${transport.id} was not read: ${
                        cause instanceof Error ? cause.message : String(cause)
                    }`,
                    hint: "The question was answered without it, and the agent was told it could not be opened.",
                },
                { agentId: bound.agent.id, sessionKey: message.sessionKey },
            )
            return {
                note: `[What ${whose} sent could not be opened. Say so if the question is about it.]`,
                images: [],
            }
        }
    }

    /**
     * The reply to a voice note, as a voice note too (pilot.15), sent after the text.
     *
     * After rather than instead: the text is already delivered, so a person never waits on the
     * synthesis to read the answer, and a speech failure costs the audio alone — reported to the
     * operator, never to the sender, who has their answer. Its own delivery key, so a retried turn
     * does not speak twice and the text's chunks keep theirs.
     */
    async #speak(
        bound: Bound,
        transport: ChannelTransport,
        message: InboundMessage,
        reply: string,
        turnId: string,
        sessionKey: string,
    ): Promise<void> {
        if (!bound.agent.canSpeak || transport.limits.voiceNotes !== true) return
        try {
            const files = await bound.agent.speak(reply, { sessionKey, turnId })
            if (files.length === 0) return
            await bound.outbox.enqueue({
                agentId: bound.agent.id,
                sessionKey,
                channelId: transport.id,
                recipient: message.peerId,
                key: `voice:${turnId}`,
                ...(message.thread === undefined ? {} : { thread: message.thread }),
                text: "",
                attachments: files,
            })
            await bound.outbox.drain(bound.agent.id)
        } catch (cause) {
            this.#bus.emit(
                "agent.channel.error",
                {
                    channelId: transport.id,
                    code: isHarnessError(cause) ? cause.code : "media_failed",
                    message: `The reply to a voice note on ${transport.id} was not spoken: ${
                        cause instanceof Error ? cause.message : String(cause)
                    }`,
                    hint: isHarnessError(cause)
                        ? cause.hint
                        : "The text reply was delivered; only the voice note is missing. Check media.speech's provider and credentials.",
                },
                { agentId: bound.agent.id, sessionKey: message.sessionKey },
            )
        }
    }

    /**
     * A voice note as the turn's input, or `undefined` once the sender has been told why not.
     *
     * Framed as a transcription, because the model should know it is reading what a machine heard:
     * a misheard name is then a thing it can ask about rather than a fact. A failure is a reply in
     * the sender's words and an `agent.channel.error` in the operator's, carrying the hint — never
     * silence, which is what a hung transcription used to produce for good.
     */
    async #hear(
        bound: Bound,
        transport: ChannelTransport,
        message: InboundMessage,
    ): Promise<string | undefined> {
        const audio = message.audio
        if (audio === undefined) return message.text
        try {
            const transcript = await bound.agent.transcribe(audio, {
                sessionKey: message.sessionKey,
            })
            const caption = message.text.trim()
            return `[Voice note, transcribed]\n${transcript}${caption === "" ? "" : `\n\n${caption}`}`
        } catch (cause) {
            const code = isHarnessError(cause) ? cause.code : "media_failed"
            const reply =
                code === "media_transcription_unconfigured"
                    ? "I can't listen to voice notes here yet. Could you type that instead?"
                    : code === "media_timeout"
                      ? "I couldn't transcribe that voice note in time. Could you send it again, or type it?"
                      : code === "media_audio_too_large"
                        ? "That voice note is too long for me to transcribe. Could you send a shorter one, or type it?"
                        : code === "media_transcript_empty"
                          ? "I couldn't hear anything in that voice note. Could you try again?"
                          : "I couldn't transcribe that voice note. Could you type it instead?"
            await this.#unanswered(bound, transport, message, {
                key: "unheard",
                reply,
                code,
                what: "A voice note",
                failed: "was not transcribed",
                cause,
            })
            return undefined
        }
    }

    /**
     * A message's photos, read for the turn, or `undefined` once the sender has been told why not.
     *
     * Read here rather than by the transport because the checks are the API's: the model must read
     * images (`refusesImages`, asked before anything is downloaded), each photo is size-capped and
     * typed by its bytes. Past `MAX_IMAGES_PER_MESSAGE` the rest are not fetched — an album of ten is
     * still a message somebody wants answered.
     */
    async #see(
        bound: Bound,
        transport: ChannelTransport,
        message: InboundMessage,
    ): Promise<readonly ImageInput[] | undefined> {
        const photos = (message.images ?? []).slice(0, MAX_IMAGES_PER_MESSAGE)
        const tell = (reply: string, code: string, cause: unknown) =>
            this.#unanswered(bound, transport, message, {
                key: "unseen",
                reply,
                code,
                what: "A photo",
                failed: "was not read",
                cause,
            })
        const blind = bound.agent.refusesImages()
        if (blind !== undefined) {
            await tell(
                "I can't see photos here yet. Could you describe it in words instead?",
                blind.code,
                blind,
            )
            return undefined
        }
        const images: ImageInput[] = []
        try {
            for (const [index, photo] of photos.entries()) {
                const ref = photos.length === 1 ? "photo" : `photo ${index + 1}`
                if (photo.sizeBytes !== undefined && photo.sizeBytes > MAX_IMAGE_BYTES) {
                    // Refused from the provider's own figure, so the download never happens.
                    throw imageRefused(
                        "image_too_large",
                        `"${ref}" is ${photo.sizeBytes} bytes; an image may be at most ${MAX_IMAGE_BYTES}.`,
                        "The sender was asked for a smaller one.",
                    )
                }
                const bytes = await photo.fetch(AbortSignal.timeout(PHOTO_FETCH_MS))
                images.push(imageFromBytes(bytes, ref))
            }
        } catch (cause) {
            const code = isHarnessError(cause) ? cause.code : "image_fetch_failed"
            await tell(
                code === "image_too_large"
                    ? "That photo is too large for me to read. Could you send a smaller one?"
                    : code === "image_unsupported"
                      ? "I can only read PNG, JPEG, GIF and WebP photos. Could you send it as one of those?"
                      : "I couldn't download that photo. Could you send it again?",
                code,
                cause,
            )
            return undefined
        }
        return images
    }

    /**
     * A message's files as the turn's input, or `undefined` once the sender has been told why not.
     *
     * Each is fetched, saved under `inbox/<date>/` in the agent's workspace, and read: plain text by
     * core, anything else by the host's `DocumentReader`. A file too big, or one that cannot be
     * fetched or saved, stops the message and tells the sender, like a photo. A file that saved but
     * whose text could not be read still reaches the turn, saying so, because the file is there.
     */
    async #read(
        bound: Bound,
        transport: ChannelTransport,
        message: InboundMessage,
    ): Promise<string | undefined> {
        const files = (message.files ?? []).slice(0, MAX_FILES_PER_MESSAGE)
        const workspaceDir = resolve(bound.agent.dir, bound.agent.manifest.context.workspace)
        const notes: string[] = []
        for (const file of files) {
            const name = safeFileName(file.name, file.mimeType)
            let bytes: Uint8Array
            let saved: string
            try {
                if (file.sizeBytes !== undefined && file.sizeBytes > MAX_FILE_BYTES) {
                    // Refused from the provider's own figure, so the download never happens.
                    throw fileTooLarge(name, file.sizeBytes)
                }
                bytes = await file.fetch(AbortSignal.timeout(FILE_FETCH_MS))
                if (bytes.byteLength > MAX_FILE_BYTES) throw fileTooLarge(name, bytes.byteLength)
                saved = await saveInbound(workspaceDir, message.receivedAt, name, bytes)
            } catch (cause) {
                const code = isHarnessError(cause) ? cause.code : "file_fetch_failed"
                await this.#unanswered(bound, transport, message, {
                    key: "unopened",
                    reply:
                        code === "file_too_large"
                            ? `That file is over ${sizeLabel(MAX_FILE_BYTES)}, so I couldn't open it. Could you send a smaller one, or a link to it?`
                            : "I couldn't open that file. Could you send it again?",
                    code,
                    what: `The file ${name}`,
                    failed: "was not received",
                    cause,
                })
                return undefined
            }
            const facts = { name, bytes: bytes.byteLength, saved }
            notes.push(
                fileNote(
                    facts,
                    await this.#textOf(bound, transport, message, facts, file.mimeType, bytes),
                ),
            )
        }
        return notes.join("\n\n")
    }

    /** A saved file's text, or why the turn gets none. A reader that fails is reported, never fatal. */
    async #textOf(
        bound: Bound,
        transport: ChannelTransport,
        message: InboundMessage,
        file: { readonly name: string; readonly saved: string },
        mimeType: string | undefined,
        bytes: Uint8Array,
    ): Promise<{ readonly text: string } | { readonly unread: string }> {
        const input = { bytes, name: file.name, ...(mimeType === undefined ? {} : { mimeType }) }
        try {
            const text =
                plainText(input) ??
                (await this.#documentReader?.read(input, AbortSignal.timeout(FILE_READ_MS)))
            if (text === undefined) {
                return { unread: "Its text can't be read here; the saved file is all there is." }
            }
            if (text.trim() === "") {
                return { unread: "No text could be read from it; it may be a scan or a picture." }
            }
            return { text }
        } catch (cause) {
            this.#bus.emit(
                "agent.channel.error",
                {
                    channelId: transport.id,
                    code: "file_unreadable",
                    message: `The text of ${file.saved} from ${transport.id} was not read: ${
                        cause instanceof Error ? cause.message : String(cause)
                    }`,
                    hint: "The file was saved and the turn was told its text could not be read. A damaged or password-protected file does this.",
                    peerId: message.peerId,
                },
                { agentId: bound.agent.id, sessionKey: message.sessionKey },
            )
            return {
                unread: "Its text could not be read; it may be damaged or password-protected.",
            }
        }
    }

    /** No turn ran for this message: tell the sender in their words, the operator in the event. */
    async #unanswered(
        bound: Bound,
        transport: ChannelTransport,
        message: InboundMessage,
        why: {
            readonly key: string
            readonly reply: string
            readonly code: string
            readonly what: string
            readonly failed: string
            readonly cause: unknown
        },
    ): Promise<void> {
        await bound.outbox.enqueue({
            agentId: bound.agent.id,
            sessionKey: message.sessionKey,
            channelId: transport.id,
            recipient: message.peerId,
            // No turn ran. The provider's id makes a redelivered message collide with this reply.
            key: `${why.key}:${message.providerMessageId ?? Date.now()}`,
            ...(message.thread === undefined ? {} : { thread: message.thread }),
            ...answering(message),
            text: why.reply,
        })
        await bound.outbox.drain(bound.agent.id)
        this.#bus.emit(
            "agent.channel.error",
            {
                channelId: transport.id,
                code: why.code,
                message: `${why.what} from ${transport.id} ${why.failed}: ${
                    why.cause instanceof Error ? why.cause.message : String(why.cause)
                }`,
                hint: isHarnessError(why.cause)
                    ? why.cause.hint
                    : "The sender was told. The provider's own error is above.",
                // The chat it is about, as `channel_turn_failed` names it: a session key can't be split
                // back into it where the provider's id has colons in it (Teams).
                peerId: message.peerId,
            },
            { agentId: bound.agent.id, sessionKey: message.sessionKey },
        )
    }

    /** Returns a stop function. Never throws, never awaited by the turn. */
    #startTyping(transport: ChannelTransport, recipient: string, thread?: string): () => void {
        if (transport.typing === undefined) return () => {}

        const tick = () => {
            void transport.typing?.(recipient, thread).catch(() => {
                // Cosmetic. A failed indicator must not surface as a channel error, or a provider
                // that rate-limits the indicator would fill the event stream during normal use.
            })
        }
        tick()
        const timer = setInterval(tick, TYPING_INTERVAL_MS)
        timer.unref?.()
        return () => {
            clearInterval(timer)
        }
    }
}
