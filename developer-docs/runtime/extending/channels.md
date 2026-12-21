# Channels

A channel is how people (or other agents) reach an agent from outside the HTTP API: a Telegram chat, a Teams conversation, an A2A peer. A channel package is a **transport**. It moves messages to and from one messaging provider and declares a few facts about that provider. Everything between the bytes is core's: who is allowed in, which conversation a message belongs to, ordering, chunking, retries and deduplication. That split is deliberate, so two channels cannot disagree about a policy.

Writing a channel needs a checkout of this repository. The types on this page come from `@dispach/core`, a private workspace package that is not on npm; the published `dispach` package exports only the HTTP client and `./wire`. Packaging the channel as a plugin is covered in [Writing a plugin](writing-a-plugin.md), and how plugins fit together in [Extending Dispach](README.md).

## Who owns what

```mermaid
flowchart LR
  P["provider"] --> T["your transport<br/>webhook or poll"]
  T -->|host.receive| I["inbox<br/>dedupe, allowFrom, session key"]
  I --> Q["one queue per session"] --> R["turn"]
  R --> O["outbox<br/>chunk, key, retry"]
  O -->|send| T
```

| Concern | Owner |
| --- | --- |
| Talking to the provider: polling, webhooks, auth, sending one message | Your transport |
| Classifying a send failure as retryable or not | Your transport |
| Verifying a webhook delivery | Your transport |
| Dropping a redelivered message | Core, by `providerMessageId` |
| `allowFrom`, the inbound gate | Core |
| The session key | Core |
| One turn at a time per conversation | Core |
| Splitting a reply to `maxMessageChars`, delivery keys, retry and backoff | Core (the outbox) |
| Refreshing the typing indicator while a turn runs | Core, if your transport has `typing` |
| Transcribing voice notes, reading photos | Core, through fetchers your transport supplies |

## Registering a channel

A plugin registers a factory under a type name. A manifest's `channels[]` entry selects it by `type`.

```ts
setup(context) {
    context.defineChannel("relay", relayChannel)
}
```

The factory receives a `ChannelFactoryContext` ([`runtime/channels.ts`](../../../packages/core/src/runtime/channels.ts)) and returns a `ChannelTransport` ([`channels/channel.ts`](../../../packages/core/src/channels/channel.ts)):

| Field | What it holds |
| --- | --- |
| `id` | The entry's `id`. Your transport must report it back verbatim. |
| `agentId` | The agent the channel belongs to. |
| `dir` | The agent's directory, for anything the channel must keep (Teams stores each conversation's service URL there). |
| `env` | The agent's environment. Read the variable your config names. |
| `config` | The whole `channels[]` entry minus `type`, `id`, `allowFrom` and `enabled`. A `role` field, when set, is still in it. |

Rules for the factory:

1. **Construct, do not connect.** It runs during boot and during `validate`, which builds channels to check their config. The first packet leaves in `start()`.
2. **Report `id` and `type` exactly as given.** `type` is the name you passed to `defineChannel`. A transport that disagrees is refused with `channel_transport_mismatch`, because both are read elsewhere as facts: `id` becomes the channel segment of every session key, `type` is what `GET /v1/agents/:id` and the `serve` banner report.
3. **Refuse a bad config with a hint.** Throw a `ConfigError` naming the field (`channels[hook].replyUrl`). A secret is an environment variable name in the config, never a value. Reading the token in the factory is fine: a missing one is knowable without a round trip.
4. **A refusal does not stop the agent.** The channel becomes a placeholder that reports `error` with your message, `validate` prints it, the agent starts, and any delivery queued for that channel fails permanently and visibly. An unknown `type` degrades the same way. An entry with `enabled: false` never calls your factory, so a broken channel can always be switched off.

## The transport

| Member | Required | Purpose |
| --- | --- | --- |
| `id`, `type` | yes | As given. |
| `limits` | yes | `maxMessageChars`, `idempotentSend`, and optionally `minSendIntervalMs`, `attachments`, `voiceNotes`. |
| `start(host)` | yes | Begin receiving. Return once running, not once connected. |
| `stop()` | yes | Stop receiving. Called on shutdown, on removal, and before a reload restarts the agent. |
| `send(message, signal?)` | yes | Send one chunk. Return a `SendResult`; do not throw for a provider refusal. |
| `typing?(recipient, thread?)` | no | Show a typing indicator. |
| `react?(recipient, providerMessageId, emoji)` | no | Put an emoji on a message, or take it off with `""`. What `ackReaction` needs. |
| `webhook?(delivery)` | no | Handle one inbound HTTP delivery. Its presence is what makes the webhook route answer for this channel. |
| `reset?()` | no | Forget a pairing the channel obtained itself, such as WhatsApp's linked device. |
| `alwaysAllow?` | no | Senders you vouch for, admitted whatever `allowFrom` says. One case: the account owner of a channel paired to their number. |

## Connecting after readiness

`start(host)` is called only after `runtime.ready`, and only by a process hosting channels (`serve`; `run` registers channels and never starts them). A channel that is down must never make the runtime unbootable, so `start` returns as soon as your loop or listener is running. An orchestrator watching `/v1/ready` sees a ready runtime during a provider outage, and the outage is reported on the channel instead.

Report through the `ChannelHost` you are handed:

| Call | Becomes |
| --- | --- |
| `host.status("starting" \| "connected" \| "disconnected" \| "error", detail?)` | `agent.channel.status`, and the state `GET /v1/agents/:id` returns |
| `host.status("needs_input", detail, { kind, payload, expiresAt? })` | The same, carrying what a person must act on: `kind: "qr"` or `"pairing_code"`. The payload is required, and the runtime stamps `issuedAt`. |
| `host.error({ code, message, hint })` | `agent.channel.error`, for a failure that did not stop the channel. Add `peerId` and `peerName` when it is about one chat |
| `host.receive(raw)` | An inbound message. Never throws, never awaits the turn. |
| `host.withdraw?({ peerId, providerMessageId })` | Its author deleted a message: its question is not answered. |

Core reports `starting` before calling `start`. If `start` throws, the channel is set to `error` and `channel_start_failed` is emitted, and the runtime keeps serving.

A polling or reconnecting loop must never exit on its own. Catch everything, back off, report the first failure and periodically after that, and let only `stop()` end it. A loop that throws and returns leaves a channel that looks fine and receives nothing. Derive "connected" from something cheap and authoritative (Telegram's transport calls `getMe`), not from the first poll, which may hold for thirty seconds.

## Inbound: from a message to a turn

Hand each message to `host.receive` as a `RawInbound`:

| Field | Notes |
| --- | --- |
| `peerId` | The provider's id for the conversation. Becomes the peer segment of the session key and the default reply recipient. |
| `peerName` | The name people gave the conversation, when the provider says (a WhatsApp group's subject). Passed on to `channel.claim`, never to the model. |
| `text` | The words. May be empty when `audio` is present. |
| `receivedAt` | RFC 3339 UTC: the provider's timestamp when it has one. |
| `providerMessageId` | The provider's message id. Supply it when there is one: it is how a redelivery is dropped. |
| `senderHandle`, `senderName` | A human-facing handle (`@ada`, a phone number) and a display name. `allowFrom` matches the handle as well as `peerId`. |
| `senderId` | The person, when it differs from the conversation (a member of a group). Becomes the turn's acting participant, `<type>:<senderId>`. |
| `thread` | A thread or topic id, so a forum topic gets its own session. |
| `group: true` | More people than this sender can read the reply (a WhatsApp or Telegram group, a Slack channel, a Teams group chat or channel). The turn reads memory as a room does (shared scopes only, no private writes), keeps its session key under any `sessions.scope`, and the input reaches the model as `Name (tag): text`. |
| `senderTag` | What tells two people of one name apart, shown beside it: a phone number. The handle when absent. |
| `quoted` | The message this one replies to: its words, its author, its photos and files. |
| `overheard: true` | Said in a group and not to the agent. Starts no turn; shown with the next question where `groupHistory` is set. |
| `edited: true` | New words for a message already delivered under the same `providerMessageId`. |
| `late: true` | It waited at the provider while the channel was away. Not answered past `maxAgeMs`, or 10 minutes. |
| `senderKind: "agent"` | The sender is another agent: its text is fenced as untrusted and the turn acts for nobody. |
| `audio`, `images` | Lazy fetchers; see below. |

Core then applies three steps, in this order ([`channels/inbox.ts`](../../../packages/core/src/channels/inbox.ts)):

1. **Deduplicate** on `providerMessageId`, in a bounded in-memory window of recent ids. It does not survive a restart; the outbox is what stops a duplicate *reply*.
2. **Authorise** against `allowFrom`. Absent or empty permits nobody, `"*"` permits anyone. Matching folds case, makes a leading `@` optional, reduces a phone number to its digits, and checks both `senderHandle` and `peerId`. A refusal is an `agent.channel.rejected` event that names the sender and the line to add, and nothing is persisted.
3. **Route** to the session key `<channel id>:<peerId>[:<thread>]`.

Accepted messages for one session run one turn at a time, in arrival order; different sessions run concurrently. In a group, more words from a person whose question waits or runs join that question instead of queueing behind it. `receive` returns immediately, so a poll loop is never deaf while a turn runs.

**`allowFrom` is inbound-only.** It grants nothing on the way out and denies nothing either. Delivering to a conversation needs the provider to accept the recipient, and nothing in `allowFrom` arranges that. In the worked example, a notice delivered to `grace`, who is not in `allowFrom`, went out normally. Validate a handle against the system that issues it: one that cannot exist matches nobody, and every refusal after that is correct behaviour applied to a wrong fact.

## Outbound: the idempotent outbox

When a turn ends with text, core enqueues the reply, splits it into chunks of at most `limits.maxMessageChars` UTF-16 code units, and gives each chunk a key derived from the session, the channel, the recipient, the turn and the chunk index. Enqueuing the same reply twice is a no-op. Your `send` is handed one chunk at a time as an `OutboundMessage`: `recipient`, `text`, `thread`, `chunkIndex`, `chunkTotal`, `idempotencyKey`, and possibly an `attachment` and, for an answer in a group, `replyTo`: the question to quote.

- **Do not chunk in `send`.** The keys depend on where the outbox split the reply.
- **Do not retry in `send`.** Return `{ ok: false, retryable, error, retryAfterMs? }`. Only the transport knows the provider's taxonomy: a 429 or a 503 is retryable, "chat not found" or "blocked by the user" is not. Pass `retryAfterMs` when the provider names a wait. The outbox backs off (one second up to ten minutes), emits `delivery.retry`, and finally `delivery.failed`. A failed chunk abandons the rest of its reply, reported once.
- **`idempotentSend` is `false` unless the provider deduplicates on a key you send.** A crash between the bytes leaving and the acknowledgement arriving cannot be closed from this side. With `false`, a recovered in-flight row is re-sent and flagged `uncertain` on `delivery.sent`, so a duplicate stays explicable. Claiming `true` without provider support turns that into a silent duplicate.
- **`minSendIntervalMs`** paces sends on the channel to avoid a provider rate limit.

The same outbox carries a schedule's `deliver: {channel, to}` and `POST /v1/agents/:id/messages` with a delivery target. An empty reply is not sent, except that a turn cut short (by its step budget, say) sends a short note rather than silence.

## Webhooks or a long-lived connection

Providers deliver inbound messages one of two ways, and the transport shape follows.

**A long-lived connection** (Telegram's long-poll, Slack's Socket Mode, WhatsApp's socket) starts its loop in `start()` and reports status as it connects and reconnects. Nothing else is needed from the runtime.

**A webhook** is a provider POSTing each message to a public URL. Implement `webhook(delivery)` and the built-in route answers for your channel:

```text
POST /v1/channels/<channel id>/webhook/<agent id>
```

That route is open, because the provider carries no Dispach credential. Before your method runs, the server parses the body as JSON (a non-JSON body is `400 body_not_json` and never reaches you), refuses one over 1,000,000 bytes, and answers `404` for an unknown agent, an unknown channel, or a channel with no `webhook`. You receive `{ body, headers }` with header names lowercased, and return `{ status, detail? }`.

- **Verify every delivery.** Only you know what the provider signs. Return `401` for one that fails, and do nothing with its body: the messages in an unverified body are exactly the ones an attacker chose. Teams verifies the Bot Framework JWT in `authorization`; Telegram checks its secret-token header.
- **Answer fast.** `host.receive` does not wait for the turn, so return `200` immediately; providers retry a slow webhook, and a retry mid-turn is the same message twice.
- **Report the URL.** There is nothing to connect, so `start` can report `connected` with the path in `detail`, as Teams does.

When the built-in route does not fit, declare a **plugin route** with `defineRoute` instead. It is mounted at `/v1/agents/<agent id>/plugins/<plugin name>/<path>`, takes `GET` or `POST`, and its handler receives the raw `Request`.

| Need | Use |
| --- | --- |
| A provider that posts JSON and signs a header you can check | `webhook()` on the transport |
| A signature computed over the raw body bytes | A plugin route: the built-in route hands you parsed JSON, not the bytes |
| A `GET` verification handshake, or a non-JSON body | A plugin route |
| Callers that authenticate with Dispach keys (the `peer` capability, for example) | A plugin route with that `capability` |

A route handler and a transport meet through an object created in `setup`: the transport keeps the `ChannelHost` it was started with, and the route calls `host.receive`. The A2A channel ([`channel-a2a`](../../../packages/channel-a2a/src/index.ts)) is built exactly this way. Writing a route is covered in [Plugin routes](writing-a-plugin.md#plugin-routes), and the server's handling of channel webhooks in [Browsers, CORS, and webhooks](../http-api/browsers-cors-and-webhooks.md#inbound-channel-webhooks).

## Media, attachments and typing

- **Typing.** If the transport has `typing`, core calls it when a turn starts and every four seconds until it ends, and ignores failures. It is cosmetic and never awaited.
- **Voice notes.** Put an `InboundAudio` on the message: `mimeType`, optional `durationS` and `sizeBytes`, and `fetch(signal)` returning the bytes. Core fetches it only after `allowFrom` accepted the sender and only if the agent declares `media.transcription`; otherwise the sender is told in words that the agent cannot listen to voice notes.
- **Photos.** Put `InboundImage`s on `images`: optional `sizeBytes` and `fetch(signal)`. Core reads at most five per message, size-capped, and only when the model reads images; otherwise the sender is told.
- **Files.** Put `InboundFile`s on `files` for anything that is not a photo: optional `name`, `mimeType` and `sizeBytes`, and `fetch(signal)`. Core fetches each only after `allowFrom` accepted the sender, refuses one over 20 MB (from `sizeBytes` before downloading when it is given), saves it under `inbox/<date>/` in the agent's workspace, and puts its text in the turn's input: plain text, CSV, Markdown and JSON by core, PDF, Word, Excel and PowerPoint by the host's `documentReader`. A message with only a file and no caption is still a message.
- **Outbound files.** Set `limits.attachments: true` and `send` may receive `attachment: { path, mimeType }`, with `text` as its caption. Without it, the reply names the file in words. `limits.voiceNotes: true` means an `audio/*` attachment is sent as a playable voice note, which is what lets an agent that speaks answer a voice note with one.

## Configuring it in a manifest

```yaml
plugins:
  - ./plugins/relay/index.js      # the built entry, relative to this manifest's directory
channels:
  - type: relay                   # the name passed to defineChannel
    id: hook                      # unique within the agent; the session key's channel segment
    replyUrl: https://example.com/replies   # your own fields sit beside the common ones
    secretEnv: RELAY_SECRET       # a variable name; the value lives in .env
    allowFrom: ["ada"]            # inbound only
    # enabled: false              # never constructed
    # role: cheap                 # run this channel's turns on another declared model role
```

The common fields are `type`, `id`, `allowFrom`, `enabled` and `role`; everything else is yours to validate. Channel ids must be unique within an agent. Reply text can be narrowed to the last step's prose with `delivery.reply: final`. The first-party channels and their fields are in [Channels, schedules, and teams](../guides/channels-schedules-and-teams.md), and every field in the [manifest field reference](../reference/manifest-fields.md).

## Worked example: a webhook relay

The channel below accepts `{"id", "from", "name"?, "text"}` on the built-in webhook route, checks a shared secret in the `x-relay-secret` header, and delivers replies by POSTing `{to, text, key, part, of}` to a configured URL. It needs no SDK and shows every required member plus webhook verification and send-failure classification. It imports `ConfigError` from core as a value, so a packaged build bundles it; see [Packaging](writing-a-plugin.md#packaging).

```ts
// relay-channel.ts: a webhook channel. Inbound is a signed POST; replies are POSTed back.
import { timingSafeEqual } from "node:crypto"
import {
    type ChannelFactory,
    type ChannelHost,
    type ChannelLimits,
    type ChannelTransport,
    ConfigError,
    type OutboundMessage,
    type Plugin,
    type SendResult,
    type WebhookDelivery,
    type WebhookOutcome,
} from "@dispach/core"

/** What the upstream POSTs to the webhook. */
interface RelayMessage {
    readonly id: string
    readonly from: string
    readonly name?: string
    readonly text: string
}

interface RelayOptions {
    readonly id: string
    readonly agentId: string
    readonly replyUrl: string
    readonly secret: string
}

class RelayTransport implements ChannelTransport {
    readonly id: string
    readonly type = "relay" // must equal the name passed to defineChannel
    readonly limits: ChannelLimits = { maxMessageChars: 2000, idempotentSend: false }
    readonly #options: RelayOptions
    #host: ChannelHost | undefined

    constructor(options: RelayOptions) {
        this.id = options.id // must equal context.id
        this.#options = options
    }

    /** Returns once running. A webhook channel has nothing to connect, only a URL to publish. */
    async start(host: ChannelHost): Promise<void> {
        this.#host = host
        const { id, agentId } = this.#options
        host.status("connected", `webhook: POST /v1/channels/${id}/webhook/${agentId}`)
    }

    async stop(): Promise<void> {
        this.#host?.status("disconnected")
        this.#host = undefined
    }

    /** Verifying the delivery is the transport's job. Core only caps the body and routes by id. */
    async webhook(delivery: WebhookDelivery): Promise<WebhookOutcome> {
        const given = Buffer.from(delivery.headers["x-relay-secret"] ?? "")
        const expected = Buffer.from(this.#options.secret)
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
            return { status: 401, detail: "bad secret" }
        }
        const host = this.#host
        if (host === undefined) return { status: 503, detail: "channel not started" }

        const body = delivery.body as Partial<RelayMessage> | undefined
        if (typeof body?.from !== "string" || typeof body.text !== "string") {
            return { status: 400, detail: "expected {id, from, text}" }
        }
        // Fire and forget: receive() never awaits the turn, so the upstream gets its 200 at once.
        host.receive({
            ...(typeof body.id === "string" ? { providerMessageId: body.id } : {}),
            peerId: body.from,
            senderHandle: body.from,
            ...(typeof body.name === "string" ? { senderName: body.name } : {}),
            text: body.text,
            receivedAt: new Date().toISOString(),
        })
        return { status: 200 }
    }

    /** One chunk, already split by the outbox. Classify failures; never chunk or retry here. */
    async send(message: OutboundMessage, signal?: AbortSignal): Promise<SendResult> {
        let response: Response
        try {
            response = await fetch(this.#options.replyUrl, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-relay-secret": this.#options.secret,
                },
                body: JSON.stringify({
                    to: message.recipient,
                    text: message.text,
                    key: message.idempotencyKey,
                    part: message.chunkIndex + 1,
                    of: message.chunkTotal,
                }),
                ...(signal === undefined ? {} : { signal }),
            })
        } catch (cause) {
            return {
                ok: false,
                retryable: true,
                error: {
                    code: "relay_unreachable",
                    message: `Cannot reach ${this.#options.replyUrl}: ${String(cause)}`,
                    hint: "The outbox retries with backoff. Check the receiver is up and reachable from this host.",
                },
            }
        }
        if (response.ok) return { ok: true }
        const retryAfter = Number(response.headers.get("retry-after"))
        return {
            ok: false,
            retryable: response.status === 429 || response.status >= 500,
            ...(retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
            error: {
                code: "relay_refused",
                message: `The receiver refused the reply (${response.status}).`,
                hint:
                    response.status === 404
                        ? "The receiver does not know this recipient. allowFrom does not configure delivery; the receiver does."
                        : "429 and 5xx are retried; anything else is not.",
            },
        }
    }
}

export const relayChannel: ChannelFactory = (context) => {
    const field = (name: string) => `channels[${context.id}].${name}`
    const { replyUrl, secretEnv = "RELAY_SECRET" } = context.config
    if (typeof replyUrl !== "string" || !/^https?:\/\//.test(replyUrl)) {
        throw new ConfigError({
            code: "relay_reply_url_invalid",
            message: `Channel "${context.id}" needs replyUrl, an http(s) URL replies are POSTed to.`,
            hint: "Add replyUrl: https://example.com/replies to the channel entry. The agent still starts, with this channel reported broken.",
            field: field("replyUrl"),
        })
    }
    const secret = typeof secretEnv === "string" ? context.env[secretEnv] : undefined
    if (secret === undefined || secret === "") {
        throw new ConfigError({
            code: "relay_secret_missing",
            message: `Channel "${context.id}" needs ${String(secretEnv)}, which is not set.`,
            hint: `Put the shared secret in ${String(secretEnv)}, in the environment or the .env beside the manifest. The manifest names the variable, never the value.`,
            field: field("secretEnv"),
        })
    }
    return new RelayTransport({ id: context.id, agentId: context.agentId, replyUrl, secret })
}

export default {
    name: "relay",
    version: "0.1.0",
    dispachApi: "^0.4",
    permissions: [
        { kind: "network", hosts: ["<channels[].replyUrl>"] },
        { kind: "env", vars: ["RELAY_SECRET"] },
    ],
    setup(context) {
        context.defineChannel("relay", relayChannel)
    },
} satisfies Plugin
```

Exercised against this repository through a real `Runtime` with a scripted model, and through the CLI under `serve` with a local model endpoint:

```bash
curl -X POST http://127.0.0.1:47813/v1/channels/hook/webhook/helpdesk \
  -H 'content-type: application/json' -H 'x-relay-secret: s3cret' \
  -d '{"id":"m1","from":"ada","text":"hello"}'
```

- The `serve` banner reported `hook` as connected with its webhook path. A wrong secret answered `401 bad secret`, a correct one `200`, and a form-encoded body `400 body_not_json` before the transport saw it.
- The receiver got `{"to":"ada","text":"You said: hello","key":"hook%3Aada|hook|ada|t:…|0","part":1,"of":1}`, and `delivery.sent` carried session key `hook:ada`.
- Replaying message id `1` produced `agent.channel.rejected` with `reason: duplicate`; a sender `eve` produced `reason: denied` naming her. Neither ran a turn.
- A delivery to `grace`, absent from `allowFrom`, went out.
- With `RELAY_SECRET` unset the agent still started, and the channel reported `error` with the factory's `relay_secret_missing` message.

For channels in production, read [`channel-teams`](../../../packages/channel-teams/src/transport.ts) (webhook-only) and [`channel-telegram`](../../../packages/channel-telegram/src/index.ts) (long-poll or webhook). The binding contract is the [plugin API specification](../../../docs/03-SPEC-PLUGIN-API.md#channel).
