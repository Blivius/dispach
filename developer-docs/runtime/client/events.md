# Events

Everything the runtime does is an event: a turn starting, a model call, a tool call, an approval waiting on a person, a delivery that failed. The client reads them two ways.

| Read | Method | Route | Use it for |
| --- | --- | --- | --- |
| One turn | `turn.stream()` | `GET /v1/agents/{id}/turns/{turnId}/stream` | Rendering a turn you started or hold the id of. Replays the turn's buffered events, then goes live |
| Everything | `client.events()` | `GET /v1/events` | A dashboard, an approval inbox, an alerting loop. Live only, across every agent the key reaches |

The turn stream is covered in [Sending and streaming](sending-and-streaming.md). This page is about the firehose, the event types the client exposes, and what happens when the connection drops. Both need the `read` capability.

## Opening the stream

```ts
import { createClient } from "dispach/client"

const client = createClient({
  baseUrl: "http://127.0.0.1:7420",
  token: process.env.DISPACH_API_TOKEN,
})
const controller = new AbortController()

try {
  for await (const item of client.events({
    agentId: "milo",
    types: ["turn.start", "turn.end", "error"],
    signal: controller.signal,
  })) {
    if (item.kind === "subscribed") {
      console.log("subscribed", item.report)
      continue
    }
    const event = item.event
    switch (event.type) {
      case "turn.start":
        console.log(event.turnId, "started from", event.data.source)
        break
      case "turn.end":
        console.log(event.turnId, "ended:", event.data.reason, `${event.data.steps} step(s)`)
        break
      case "error":
        console.log(event.turnId, event.data.code, event.data.hint)
        break
    }
  }
} finally {
  controller.abort()
}
```

With one message sent to `milo` while it ran, and the signal aborted afterwards:

```text
subscribed {
  agentId: 'milo',
  types: [ 'turn.start', 'turn.end', 'error' ],
  chunks: false,
  implied: undefined
}
t_mx3aay6x… started from api
t_mx3aay6x… ended: final 1 step(s)
```

The `finally` is not decoration; [Closing the stream](#closing-the-stream) explains why.

### `EventStreamOptions`

| Field | Sent as | Meaning |
| --- | --- | --- |
| `agentId` | `?agentId=` | Only events from this agent. Omitted: every agent the credential reaches |
| `types` | `?types=a,b` | Only these event types. Omitted or empty: every type |
| `chunks` | `?chunks=true` | Include per-token `model.chunk` events. Off by default |
| `signal` | the request's `AbortSignal` | Ends the stream. Never stops a turn |

`types` is typed as the runtime's `EventType` union, so a misspelling fails to compile:

```text
error TS2820: Type '"turn.ended"' is not assignable to type 'EventType'. Did you mean '"turn.end"'?
```

A string that gets past the compiler (cast, or read from configuration) is refused by the server rather than opening a stream that would match nothing forever. The error arrives on the first iteration, because that is when the request is made:

```text
400 unknown_event_type types | Did you mean "turn.end"? The full catalogue is the event table in docs/04-SPEC-WIRE.md.
```

`model.chunk` is off unless asked for, because it is one envelope per token. Naming it in `types` is asking for it, so it turns chunks on by itself, and the first item says so:

```ts
{ kind: "subscribed", report: { agentId: null, types: ["model.chunk"], chunks: true, implied: "types names model.chunk" } }
```

## What the iterator yields

`client.events()` returns an `AsyncGenerator<EventStreamItem>`:

```ts
type EventStreamItem =
  | { kind: "subscribed"; report: SubscribedReport }
  | { kind: "event"; event: AnyEvent }
```

The first item is always `subscribed`, carrying the filter the server resolved: `agentId` (or `null`), `types` (or `null`), whether `chunks` is on, and `implied` when chunks are on because `types` named `model.chunk`. It arrives before any event, so it is also the signal that the subscription is live: an event emitted after you see it will reach you.

Every other item is `{ kind: "event", event }`, where `event` is the envelope described in [Events and streaming](../reference/events-and-streaming.md): `v`, `ts`, `runtimeId`, `type`, `data`, and `agentId`, `sessionKey`, `turnId`, `stepId`, `parentTurnId` and `parentSessionKey` where they apply.

Internally the client turns SSE frames into items with a function called `eventStreamItems`. It decides what is an event by checking the frame name against the runtime's own `EVENT_TYPES` list, so an event type added to the server later still arrives as an event, and a control frame this client version does not know is dropped rather than mistaken for one. The `: ping` comments the server sends every 15 seconds are skipped. `eventStreamItems` is not exported: `dispach/client` exports `createClient`, `DispachError` and `isEvent` at runtime, plus the types. A caller reading the SSE body itself can use `parseSSE` and `EVENT_TYPES` from `dispach/wire`.

## Narrowing by event type

`AnyEvent` is a discriminated union over every event type, so a `switch` on `event.type` narrows `event.data` in each branch with no cast, as the first example does. `event.data.reason` in the `turn.end` branch is typed as the turn-end reason union; in the `error` branch `event.data` has `code`, `message` and `hint`.

For a single check outside a `switch`, `isEvent` does the same narrowing:

```ts
import { isEvent } from "dispach/client"

for await (const item of client.events({ agentId: "milo", signal: controller.signal })) {
  if (item.kind !== "event") continue
  if (isEvent(item.event, "model.result")) {
    console.log(item.event.data)
  }
}
```

```text
{
  outputTokens: 3,
  promptTokens: 11,
  promptTokensReported: true,
  finishReason: 'stop',
  latencyMs: 7,
  firstTokenMs: 1,
  callId: 'mc_mx3aayqd…',
  model: 'mock-model',
  role: 'main'
}
```

The data types come from `@dispach/core`'s `EventDataMap`, imported rather than restated, so they match the runtime that built the package. Two rules from the wire's versioning apply to any consumer: the catalogue is append-only within `v: 1`, so keep a `default` branch and ignore types you do not handle, and fields are added, so do not reject an event for carrying one you did not expect.

The catalogue by family is in [Events and streaming](../reference/events-and-streaming.md). The ones most consumers start with:

| Type | Tells you |
| --- | --- |
| `turn.start`, `turn.end` | A turn began, and how it ended (`data.reason`: `final`, `max_steps`, `no_progress`, `truncated`, `stopped`, `timeout`, `error`) |
| `error` | A failed turn's `code`, `message` and `hint` |
| `tool.call`, `tool.result` | What the agent ran, and whether it worked |
| `approval.requested`, `approval.resolved` | A call waiting on a person, and how it was settled |
| `delivery.failed` | A reply that did not reach its channel |
| `schedule.fired`, `schedule.error` | Scheduled work running, or failing |
| `agent.reloaded`, `agent.warning` | An agent replaced after a configuration change, or warning about itself |

## Filtering

There are three filters, and they compose:

1. **`agentId`**, which you choose.
2. **`types`**, which you choose.
3. **The credential's scope**, which you do not.

The server applies the scope to every event, whatever you asked for. A key narrowed to some agents sees only their events; a key narrowed to a session prefix sees only events from sessions under it, plus a subagent's events when the session that started the subagent is in scope. An event with no `agentId` is runtime-wide and reaches every subscriber. So a key scoped to `milo` that opens the firehose with no `agentId` still sees only `milo`:

```ts
// `client` holds the server token; it mints a read-only key for one agent.
const key = await client.createKey({
  label: "milo dashboard",
  scope: { agents: ["milo"], can: ["read"] },
})
const dashboard = createClient({ baseUrl: "http://127.0.0.1:7420", token: key.secret })

const seen: string[] = []
try {
  // Turns ran on both milo and support while this was reading.
  for await (const item of dashboard.events({ types: ["turn.end"], signal: controller.signal })) {
    if (item.kind === "event") seen.push(item.event.agentId ?? "runtime")
  }
} catch {
  // aborted
}
console.log("turn.end seen from:", seen)
```

```text
turn.end seen from: [ 'milo' ]
```

Naming an agent outside the key's scope fails on the first iteration with `404 agent_not_found`, the same answer as an agent that does not exist, so a narrow key cannot discover other tenants' agents. [Scopes and capabilities](../http-api/scopes-and-capabilities.md) has the rules in full.

**An unscoped credential naming an agent that does not exist gets no error.** The server checks `agentId` against the scope only, so with the server token `?agentId=ghost` opens a stream, sends `stream.subscribed` with `agentId: "ghost"`, and then nothing. Check the id against `client.agents()` before subscribing if it comes from user input.

There is no filter by session or turn. A client rendering one conversation from the firehose filters on `event.sessionKey` or `event.turnId` itself; a client rendering one turn should use `turn.stream()` instead, which also replays.

## Closing the stream

Pass a `signal` and abort it when you are done. Breaking out of the loop is not enough.

When a `for await` over `client.events()` ends with `break` or `return`, the client releases its lock on the response body but does not cancel it. Measured under Node: after a `break`, the process still held one established connection to the server and did not exit on its own; with the same loop followed by `controller.abort()`, the connection was gone and the process exited. The server keeps its subscription for as long as the connection lives, so a page or worker that breaks out of event loops without aborting accumulates both. The `try { … } finally { controller.abort() }` shape in the first example covers `break`, `return` and a thrown error alike.

Aborting surfaces in the loop as the platform's `AbortError`, not a `DispachError`, because it interrupts a body read rather than a request. It never stops a turn. [Errors and retries](errors-and-retries.md) covers the error shapes a stream can end with.

## Reconnecting, and what is lost

**The firehose does not replay.** It delivers what happens while the connection is open, and nothing else. Frames carry no `id:` line, so there is nothing to resume from, and the server keeps no backlog for a subscriber. Measured: a turn that started and finished while no stream was open produced no events on a stream opened afterwards.

How a stream ends tells you little, so treat every ending the same way:

| What happened | What the loop sees |
| --- | --- |
| You aborted the signal | `AbortError` |
| The server stopped mid-stream (observed under Node) | `TypeError: terminated` |
| The server is down when you reconnect | `DispachError`, `code: "transport_failed"` |
| A proxy closed the connection cleanly | The loop ends with no error |

What survives a disconnect is the store, and the client reads it:

| Missed while away | Read it back with |
| --- | --- |
| An approval request | `agent.approvals()`, everything still waiting, oldest first |
| A turn's outcome | `agent.turns({ limit })`, newest first, across sessions; `agent.turn(id).get()` for one |
| A turn's live events | `agent.turn(id).stream()`, which replays from the turn's buffer |
| A conversation's messages | `agent.messages(sessionKey)` |
| A webhook's backlog | `client.webhooks()`, whose `pending` and `failing` say what the server still owes |

The turn buffer is the only replay there is, and it is bounded: it holds up to 10,000 events per turn (oldest dropped first, reported as `truncated`), keeps a running turn's buffer for as long as it runs, and keeps an ended turn's for at least 60 seconds and while it is among the 32 most recently ended. Past that, `turn.stream()` answers `ended` and the stored record is the source of truth. [Sending and streaming](sending-and-streaming.md#reattaching-by-turn-id) covers reattaching.

So a consumer that must not miss anything reconnects and then reconciles from the store. The `subscribed` item is the moment to do it: anything emitted after it reaches the stream, and anything before it is in the store.

## A consumer loop

This loop watches every agent the key reaches for finished turns, approval requests, failed deliveries and errors. It reconnects with backoff, and on every (re)subscription reads back the approvals that may have been requested while it was away.

```ts
import { createClient, DispachError } from "dispach/client"

const client = createClient({
  baseUrl: "http://127.0.0.1:7420",
  token: process.env.DISPACH_API_TOKEN,
})

const stop = new AbortController()
process.once("SIGINT", () => stop.abort())

// What the stream cannot replay, read back from the store.
async function reconcile(): Promise<void> {
  for (const agent of await client.agents()) {
    if (agent.status !== "loaded") continue
    for (const question of await client.agent(agent.id).approvals()) {
      console.log(`waiting: ${agent.id} ${question.slug} (${question.reason})`)
    }
  }
}

let delay = 1_000
while (!stop.signal.aborted) {
  try {
    for await (const item of client.events({
      types: ["turn.end", "approval.requested", "delivery.failed", "error"],
      signal: stop.signal,
    })) {
      if (item.kind === "subscribed") {
        console.log("subscribed:", item.report.types?.join(", "))
        await reconcile()
        delay = 1_000
        continue
      }
      const event = item.event
      switch (event.type) {
        case "turn.end":
          console.log(`${event.agentId} ${event.turnId}: ${event.data.reason}`)
          break
        case "approval.requested":
          console.log(`ask: ${event.agentId} ${event.data.slug} ${event.data.match ?? ""}`)
          break
        case "delivery.failed":
          console.log(`delivery failed on ${event.data.channelId}: ${event.data.error.code}`)
          break
        case "error":
          console.log(`${event.agentId ?? "runtime"} ${event.data.code}: ${event.data.hint}`)
          break
      }
    }
  } catch (error) {
    if (stop.signal.aborted) break
    const why = error instanceof DispachError ? error.code : String(error)
    console.log(`stream lost (${why}), retrying in ${delay} ms`)
  }
  await new Promise((resolve) => setTimeout(resolve, delay))
  delay = Math.min(delay * 2, 30_000)
}
```

Run against a local server that was stopped after the first turn and started again about ten seconds later:

```text
subscribed: turn.end, approval.requested, delivery.failed, error
milo t_mx3a5hxe…: final
stream lost (TypeError: terminated), retrying in 1000 ms
stream lost (transport_failed), retrying in 2000 ms
stream lost (transport_failed), retrying in 4000 ms
stream lost (transport_failed), retrying in 8000 ms
subscribed: turn.end, approval.requested, delivery.failed, error
```

A second turn sent to `milo` while the loop was still waiting out its last delay finished before the stream reopened, and never appeared. That is the gap `reconcile()` exists for; a loop that needs finished turns as well as approvals would page `agent.turns()` there back to the last turn id it recorded.

A few things the loop does deliberately:

- **It resets the delay on `subscribed`, not on the first event.** A quiet server sends no events for a long time, and a successful subscription is the evidence that the connection works.
- **It catches everything, not only `DispachError`.** A broken body read is a platform error ([Errors and retries](errors-and-retries.md#a-stream-that-breaks-is-not-a-failed-turn)).
- **It aborts through one signal.** The same signal ends the stream and the loop, so a stream is never left open behind a `break`.
- **It filters by type on the server.** The firehose without `types` carries every context, model and tool event of every turn, which is a lot of envelopes to parse and discard.

### Answering approvals from the stream

`approval.requested` carries everything a prompt needs (`approvalId`, `slug`, `match`, `workdir`, `mutating`, `reason`), and the answer is one call on the agent:

```ts
for await (const item of client.events({ types: ["approval.requested"], signal })) {
  if (item.kind !== "event" || item.event.type !== "approval.requested") continue
  const { approvalId, slug, match, reason } = item.event.data
  const granted = await askThePerson({ slug, match, reason })
  await client.agent(item.event.agentId ?? "").approve(approvalId, granted)
}
```

Because the stream does not replay, a UI that only listens loses a question to a page reload: the turn sits suspended and nothing on screen says why. Read `agent.approvals()` on mount as well, as `reconcile()` does above. An approval answered twice, or one whose turn has ended, answers `404 approval_not_found`. [Administration](administration.md#approvals-and-deferred-actions) has the listing and its fields.

## When to use webhooks instead

An open stream suits a process that is running anyway and wants events within milliseconds. A backend that should hear about a finished turn or a pending approval without holding a connection open per server is better served by an outbound webhook: the server POSTs each matching event to a URL, signs it, and retries for hours.

| | `client.events()` | Webhook subscription |
| --- | --- | --- |
| Connection | Yours, held open | The server's, one POST per event |
| While you are down | Events are lost | Queued and retried (30 s up to 6 h, then failed) |
| `model.chunk` | Available | Refused (`400 webhook_type_invalid`) |
| Runtime-wide events (no `agentId`) | Delivered | Never delivered |
| Order | Emission order on one connection | Not guaranteed; order by `ts` |
| Capability | `read` | `admin` to create, list or delete |
| Receiver | Any process that can reach the server | A public HTTPS URL, unless the operator allows a private one |

The client wraps the subscription routes, not the receiving end:

```ts
const hook = await client.createWebhook({
  url: "https://example.com/hook",
  types: ["turn.end", "approval.requested"],
  agents: ["milo"],
})
// hook.secret is returned now and never again: store it with the receiver.
console.log(hook.subscriptionId, hook.secret.startsWith("whsec_"))

for (const each of await client.webhooks()) {
  console.log(each.subscriptionId, each.failing, each.consecutiveFailures, each.pending, "secret" in each)
}
await client.deleteWebhook(hook.subscriptionId)
```

```text
wh_ff64cff9… true
wh_ff64cff9… false 0 0 false
```

The creation response is the subscription plus `secret`; the listing returns the same object without it. A loopback or private URL is refused at creation with `400 webhook_target_refused`, and the operator allows one through the server's `DISPACH_WEBHOOK_ALLOW` variable rather than through the API. The client has no helper for verifying a delivery: each one is signed per [Standard Webhooks](https://www.standardwebhooks.com/), so the receiver uses a library for that, or the Node check on [Browsers, CORS, and webhooks](../http-api/browsers-cors-and-webhooks.md#verifying-a-delivery), which also covers who hears what and the retry schedule.

The WebSocket (`/v1/ws`) carries the same events as the firehose plus frames that start and stop turns. The client does not wrap it; [The WebSocket](../http-api/websocket.md) documents the protocol for a caller that needs one connection for both.

Every method on this page, with its route, is in the [method reference](reference.md).
