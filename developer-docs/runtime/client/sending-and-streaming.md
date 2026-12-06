# Sending and streaming

A turn takes two calls in the client, as it does on the wire. `agent.send()` posts the message and resolves with a `TurnHandle` as soon as the server has accepted it; the handle then reads the turn's events, its text or its stored record, each by a separate request addressed by the turn id. The HTTP side of this split, and why a turn cannot depend on the connection that started it, is on [Turns and streaming](../http-api/turns-and-streaming.md).

## `send()`

```ts
const turn = await agent.send("Where is order 4411?", {
  sessionKey: "api:acct-4411",
  chunks: true,
  idempotencyKey: crypto.randomUUID(),
})
```

`send()` is one `POST /v1/agents/{id}/messages`. It resolves when the server answers `202` with a new turn, or `200` with an earlier turn when the idempotency key was already used, and the handle it returns carries three fields:

| Field | Value |
| --- | --- |
| `turnId` | The turn's id. The one value worth persisting |
| `sessionKey` | The conversation the turn actually runs in. Under `sessions.scope: owner` or `peer` this can differ from the key you sent, so use this one when following the turn or reading its session |
| `replayed` | `true` when this send matched an earlier one by idempotency key and nothing new ran. `false` otherwise, never absent |

By the time `send()` resolves, the turn may still be queued behind an earlier turn in the same session, running, or already finished. The handle does not know which, and nothing about it changes when the turn moves on.

### What rejects `send()`

Everything the server can refuse, it refuses before it answers, because once the turn is detached a refusal would reach nobody. So a `send()` that rejects started nothing, and a `send()` that resolves will not be refused later; a turn that then fails does so on its own record (`status: "error"`), not as a rejected promise. These were observed against a local server:

| Call | Rejects with |
| --- | --- |
| `send("   ")` | `400 message_text_required`, field `text` |
| `send(text, { deliver: "tg" })` | `400 deliver_invalid`: a bare channel id has no recipient to infer |
| `send(text, { role: "fast" })` with no such role | `400 model_role_unknown`, field `role` |
| `send(text, { from: { kind: "agent", … }, runtimeNote })` | `400 message_note_untrusted` |
| `send(text, { images })` to a model without vision | `400 model_no_vision`, field `images` |
| A scoped key naming a session outside its prefix, or none | `404 session_not_found` |
| Over the agent's concurrent-turn cap | `429 agent_at_capacity`, field `limits.maxConcurrentTurns` |
| A used idempotency key with different text or session | `409 idempotency_key_reused`, field `Idempotency-Key` |

The full refusal order is on [Turns and streaming](../http-api/turns-and-streaming.md), and which of these are worth retrying is on [Errors and retries](errors-and-retries.md).

## `SendOptions`

Every option is optional. Absent options are left out of the request body rather than sent as `null` or `false`, so the server's defaults apply.

| Option | Sent as | Meaning |
| --- | --- | --- |
| `sessionKey` | body `sessionKey` | The conversation. Defaults to `api:default`, which every caller naming no key shares |
| `chunks` | body `chunks: true` | Record per-token events from the first token, so a stream opened later can replay the whole reply. Sent only when `true` |
| `idempotencyKey` | `Idempotency-Key` header | Makes the send safe to retry. See [below](#idempotency-keys) |
| `from` | body `from` | `{ id, kind, name? }`: who is speaking when it is not the credential's holder. `kind` is `"user"` or `"agent"` |
| `deliver` | body `deliver` | `"none"`, or `{ channel, to }` to send the reply out on one of the agent's channels as well |
| `role` | body `role` | Run this turn on a model role declared under `model:` instead of `main` |
| `runtimeNote` | body `runtimeNote` | Your application's note for this turn, up to 8,000 characters |
| `images` | body `images` | Up to five, as `{ path }` or `{ data, mediaType? }` |
| `signal` | `fetch` signal | Aborts the `POST` only. See [Ending a reader is not stopping a turn](#ending-a-reader-is-not-stopping-a-turn) |

The client never sends `stream: true`, so there is no inline-stream option here. Reading the stream is always a second request from the handle. That is deliberate: one code path for a fresh stream and a reattached one, and the server opens the turn's event buffer before it answers the `POST`, so attaching straight after `send()` misses no event. It can miss tokens, which is what `chunks` is for.

### Sessions

A turn belongs to a session, and the session is what carries history from one turn to the next. Name one per conversation (`app:user_8812:main`, `api:acct-4411`) rather than relying on `api:default`, which every caller that names nothing shares. A key scoped to a session prefix must name a session under it; without one, the send is `404 session_not_found`.

Read `turn.sessionKey` after the send rather than reusing the key you passed. When the agent's `sessions.scope` is `owner` or `peer`, the server may run the turn in a person's own conversation, and the handle carries the key it actually used. `agent.resolveSessionKey(key)` asks the same question without sending anything. How the server picks the session is on [Sessions over HTTP](../http-api/sessions.md).

### Senders

`from` attributes the message to someone other than the credential's holder, and its `kind` changes how the turn runs:

| `from.kind` | Effect |
| --- | --- |
| omitted, or `"user"` | The text reaches the prompt as it would without `from`. The sender is recorded on the turn |
| `"agent"` | The server fences the text as data and blocks mutating tools for the whole turn. A `runtimeNote` is refused |

```ts
const turn = await agent.send("the nightly build failed on arm64", {
  sessionKey: "api:ci",
  from: { id: "agent:ci-bot", name: "CI", kind: "agent" },
})
await turn.text()
const row = await turn.get()
console.log(row.sender, row.senderName, row.senderKind, row.status)
```

```text
agent:ci-bot CI agent final
```

There is no `trust` option beside `kind`, here or on the wire: a pair that could disagree is a pair where the dangerous half wins quietly. A key bound to a participant can only send as that participant; [Scopes and capabilities](../http-api/scopes-and-capabilities.md) covers that refusal.

### Notes, roles, delivery and images

`runtimeNote` is context your application supplies for one turn: the active project, today's date in the person's zone. The model sees it in its own block, labelled as not written by the person, and it is kept on the turn record as `note` but never in the session's history.

```ts
const turn = await agent.send("what's due?", {
  sessionKey: "api:acct-4411",
  runtimeNote: "Today is 2026-11-30 in Europe/London.",
})
await turn.text()
console.log((await turn.get() as { note?: string }).note)
```

```text
Today is 2026-11-30 in Europe/London.
```

`note` is on the wire but not declared on `TurnRecordLike`, hence the cast.

`role` runs this turn on a different declared model role, such as a cheaper one for a classification step; the next turn is back on `main`. `deliver: { channel, to }` sends the reply on one of the agent's channels through its outbox as well as recording it; `"none"` or absent leaves it on the stream and in the store.

`images` attaches up to five PNG, JPEG, GIF or WebP images, each at most 3.75 MB. A `{ path }` is resolved inside the agent's directory and is the better choice for anything large; `{ data, mediaType }` is inline base64 and counts against the 1 MB request body limit. A model whose capabilities do not include vision refuses the send with `model_no_vision` before a turn exists.

## The turn handle

| Member | Request | Resolves or yields |
| --- | --- | --- |
| `turnId`, `sessionKey`, `replayed` | none | Set when the handle is made |
| `stream(options?)` | `GET …/turns/{turnId}/stream` | Every frame, as a `TurnStreamItem` union. Ends when the turn ends, or at once if it already has |
| `tokens(options?)` | the same, with `chunks=true` | The reply's text deltas as strings. Throws rather than yield a reply with a missing front |
| `text()` | the stream, then `GET …/turns/{turnId}` | The stored text, once the stream reports the turn finished |
| `get()` | `GET …/turns/{turnId}` | The stored turn row, whatever state it is in |
| `stop()` | `POST …/turns/{turnId}/stop` | Once the server has accepted the stop |

`stream()` and `tokens()` take `StreamOptions`:

| Option | Meaning |
| --- | --- |
| `chunks` | Ask for per-token `model.chunk` events on this connection. `tokens()` sets it for you |
| `children` | Also deliver the events of subagents this turn runs, marked by `parentTurnId`. The stream still ends on this turn's own `turn.end`. `tokens()` always turns it off, because a child's tokens are a different turn's text |
| `signal` | Aborts this HTTP request. It does not cancel the turn |
| `allowTruncated` | `tokens()` only: accept a replay whose oldest events were discarded, knowingly |

Each call to `stream()`, `tokens()` or `text()` opens a new stream request, and every new stream replays the turn's buffer from its start, so two readers of one turn each see it from the beginning.

### Three ways to read a turn

| Use | When |
| --- | --- |
| `tokens()` | Animating the reply as it is written. Reasoning deltas are excluded, so a model that thinks out loud does not put its scratchpad in the answer |
| `text()` | You want the answer and nothing in between. It waits on the stream, so it returns as soon as the turn ends rather than on a poll interval, then reads the stored row, which is the canonical text |
| `stream()` | Anything else: tool calls, approvals, progress, how the turn ended, or text assembled with full control over gaps |

Since 0.3.1, `text()` throws when the turn ended with an error code: a `DispachError` carrying the turn's own `code` (`turn_timeout`, `turn_max_steps`, `turn_stopped`, a model error, …) and `hint`, so a failure never reads as an empty answer. Before 0.3.1 it returned the row's `text` whatever the status, `""` for a failed turn. A stopped turn throws `turn_stopped` too; what it had written before the stop is still on `get()`. Only `final` means the work finished; the other statuses are explained in [Turn lifecycle](../concepts/turn-lifecycle.md#completion).

```ts
try {
  console.log(await turn.text())
} catch (error) {
  if (!(error instanceof DispachError) || error.code !== "turn_stopped") throw error
  console.log("stopped early:", (await turn.get()).text)
}
```

## Token recording: `chunks`

Per-token events cost an envelope and a timestamp per token, so the server records them only while somebody has asked. There are two places to ask, and they are not equivalent:

- **`send(text, { chunks: true })`** asks at acceptance. Tokens are recorded from the first one, so a stream opened at any later point can replay the whole reply. The replay reports `chunks: "start"`.
- **`stream({ chunks: true })`** asks when the stream opens. Tokens are recorded from that moment on. If the turn was already writing, the replay reports `chunks: "partial"` and its tokens are not the whole reply.

Observed against a model writing one word every 300 ms, attaching 1.2 seconds after a send that did not ask:

```text
replay {"state":"running","events":8,"truncated":false,"dropped":0,"chunks":"partial"}
```

`tokens()` cannot detect tokens that were never recorded: it throws on a truncated replay, which it can see, but a `"partial"` replay looks like a complete one from inside. So any send whose reply will be read with `tokens()` should pass `chunks: true`. `text()` is not affected, because it reads the stored text rather than assembling tokens.

A replay can also carry `model.chunk` events on a stream that did not ask for them. The buffer keeps the chunks some other reader asked for, and the replay hands over the buffer unfiltered; only live events are filtered per connection. Ignore event types you do not handle rather than assuming their absence.

## The stream item union

`stream()` yields a discriminated union rather than bare events, because a turn stream is not a flat sequence: it announces what its replay contains, carries events, and can end in more than one way. Branch on `kind`.

| `kind` | Arrives | Carries | What to do |
| --- | --- | --- | --- |
| `replay` | First, on every attach that finds the turn's buffer | `report: { state, events, truncated, dropped, chunks }` | Reset anything you rendered for this turn: the events that follow start at the beginning of the buffer, not where you left off. If `truncated`, or `chunks` is not `"start"`, do not trust text you assemble from this stream; take the final text from `get()` when the turn ends |
| `event` | After `replay`, then live | `event`: a full envelope (`type`, `ts`, `turnId`, `data`, …) | Dispatch on `event.type` with `isEvent()` to keep `data` typed. The stream closes after this turn's `turn.end` |
| `ended` | Alone, when the turn finished and its buffer has been evicted | `turnId`, `status`, `steps`, `errorCode` | Not an error. The turn happened; read `get()` for its text |
| `unavailable` | Alone, when the turn is recorded as `running` but this process holds no buffer for it | `turnId`, `reason` | Another process sharing the store is running it. Poll `get()` until `status` is not `running` |
| `accepted` | Never from `stream()` | `turnId`, `sessionKey` | Part of the union because it is the first frame of an inline `stream: true` response, which the client does not request |

A complete reader:

```ts
let text = ""
for await (const item of turn.stream({ chunks: true })) {
  switch (item.kind) {
    case "replay":
      text = ""
      if (item.report.truncated || item.report.chunks !== "start")
        console.warn("token history incomplete:", item.report)
      break
    case "event":
      if (isEvent(item.event, "model.chunk") && item.event.data.kind !== "reasoning")
        text += item.event.data.delta
      if (isEvent(item.event, "turn.end"))
        console.log("turn.end", JSON.stringify(item.event.data))
      break
    case "ended":
      console.log("ended before attach:", item.status, item.errorCode)
      break
    case "unavailable":
      console.log("running elsewhere:", item.reason)
      break
  }
}
```

```text
turn.end {"reason":"final","steps":1,"tokens":{"prompt":11,"output":6},"durationMs":8,"finalText":"You said: Where is order 4411?"}
```

For that turn the events arrived in this order: `turn.start`, `context.pressure`, `context.assembled`, `model.call`, six `model.chunk` events with data such as `{"delta":" said:","kind":"text"}`, `model.result`, `turn.end`. A turn that calls tools has more steps between `turn.start` and `turn.end`; [Events](events.md) covers the catalogue.

A frame whose name is neither a catalogue event nor a control frame this client knows is skipped, so a newer server adding a control frame does not break an older client, and a data line that is not JSON (a proxy's keep-alive, say) is skipped rather than ending the stream.

How long a finished turn stays attachable is a property of the server process, not of the turn. A turn's buffer holds up to 10,000 events by default; after `turn.end` it is kept for at least 60 seconds and among the 32 most recent ended turns, and eviction happens on the next recorded event rather than on a timer. So an idle server keeps its last turns attachable indefinitely, and a busy one evicts them sooner. Code that reattaches must handle `ended` whatever the timing looked like in testing. After a restart every buffer is gone:

```text
{"kind":"ended","turnId":"t_mx3a18pj3nft80in","status":"stopped","steps":1,"errorCode":"turn_stopped"}
```

## Reattaching by turn id

`agent.turn(turnId)` builds a handle for a turn you did not start in this process: after a page reload, from a job queue, or on another machine. It makes no request.

```ts
const again = agent.turn(savedTurnId)
console.log(JSON.stringify({ turnId: again.turnId, sessionKey: again.sessionKey, replayed: again.replayed }))
console.log(await again.text())
```

```text
{"turnId":"t_mx3a0g0x75e3b1g9","sessionKey":"","replayed":false}
You said: Where is order 4411?
```

A reattached handle knows only the id. Its `sessionKey` is the empty string and `replayed` is `false`, so persist the session key alongside the turn id if you need it; `get()` also returns it.

For a page that streams a reply and must survive a reload, persist the ids at the moment the send resolves and reattach on load:

```ts
// After send():
sessionStorage.setItem("pendingTurn", JSON.stringify({ turnId: turn.turnId, sessionKey: turn.sessionKey }))

// On load:
const saved = sessionStorage.getItem("pendingTurn")
if (saved) {
  const { turnId } = JSON.parse(saved) as { turnId: string }
  const turn = agent.turn(turnId)
  for await (const item of turn.stream({ chunks: true })) render(item)
  sessionStorage.removeItem("pendingTurn")
}
```

Observed reattaching mid-turn to a turn sent with `chunks: true`, while it was still writing:

```text
replay {"state":"running","events":8,"truncated":false,"dropped":0,"chunks":"start"}
```

The replay starts at the beginning of the buffer and then tails the live turn, with no gap and no duplicate at the handover. `render` should therefore rebuild the turn's display from scratch on `replay`, as the reader above does.

When the turn has produced more events than the buffer holds, the replay starts mid-turn. `tokens()` refuses it rather than yield a reply with its front missing:

```text
replay_truncated | This turn's replay is missing its oldest 6 event(s), so the text reconstructed from it would be incomplete.
```

`tokens({ allowTruncated: true })` yields the fragment instead, which here was `" Summarise the quarter for the board"` against a stored text of `"You said: Summarise the quarter for the board"`. Note that the report on that replay said `chunks: "start"`: the tokens were recorded from the start and then discarded by the cap, so check `truncated` as well as `chunks`. Streaming from the moment of the send is never truncated this way, because the live events are not subject to the replay's cap.

A key scoped to a session prefix can see `404 turn_not_found` for a turn it was handed a moment ago, because the server learns which session a turn belongs to only when the turn starts executing, and a turn can queue behind an earlier one in its session first. An unscoped key does not see this. A scoped client that attaches immediately after sending should retry that `404` briefly.

## Ending a reader is not stopping a turn

Aborting a stream's `signal` closes the request, and surfaces in the loop as an exception. Leaving a `for await` loop with `break` or `return` releases the client's lock on the response body but does not cancel it, so the connection stays open until the turn ends; pass a `signal` and abort it when you stop reading early ([Events](events.md#closing-the-stream) measured the same code path). Neither touches the turn:

```ts
const turn = await agent.send("write a long answer", { chunks: true })
const controller = new AbortController()
setTimeout(() => controller.abort(), 1000)
let got = ""
try {
  for await (const t of turn.tokens({ signal: controller.signal })) got += t
} catch (error) {
  console.log("reader ended:", (error as Error).name)
}
console.log("read so far:", JSON.stringify(got))
console.log("status:", (await turn.get()).status)
```

```text
reader ended: AbortError
read so far: "w0 w1 w2 w3 "
status: running
```

The `AbortError` is the platform's own, not a `DispachError`: the abort landed while the body was being read, after the request had succeeded. An abort before the response arrives is wrapped as `DispachError` with `code: "transport_failed"` instead; [Errors and retries](errors-and-retries.md) covers both.

`stop()` is the only way to end a turn early:

```ts
await turn.stop()
const ended = await turn.get()
console.log(ended.status, JSON.stringify(ended.text))
await turn.stop()
```

```text
stopped "w0 w1 w2 w3 w4 w5 "
409 turn_not_running
```

A stopped turn keeps what it had produced, in the store and in its session's history; the turn ends with reason `stopped` and its record carries `errorCode: "turn_stopped"`. The stop is honoured only by the process whose API started the turn. A turn begun by a channel, a schedule or another process, or one that has already ended, answers `409 turn_not_running`, which for a caller trying to stop it means there is nothing left to stop: read `get()` for the outcome.

## Idempotency keys

A send whose response is lost leaves the caller unable to tell whether the turn started. With an `idempotencyKey`, sending again is safe:

```ts
const key = crypto.randomUUID()
const a = await agent.send("Refund order 4411", { sessionKey: "api:acct-4411", idempotencyKey: key })
const b = await agent.send("Refund order 4411", { sessionKey: "api:acct-4411", idempotencyKey: key })
console.log(a.turnId, a.replayed, b.turnId, b.replayed)
```

```text
t_mx3a0g1ganv85vzo false t_mx3a0g1ganv85vzo true
```

The second send ran nothing and returned the first turn's handle with `replayed: true`. Branch on `replayed` wherever the send triggers something else, such as enqueueing a notification, because a retry that looks like a fresh turn is exactly the double effect the key exists to prevent.

The server compares the session the turn runs in, the text and any images; `role`, `runtimeNote` and `from` are not part of the comparison. The same key with different text or a different session is refused rather than replayed:

```text
409 idempotency_key_reused Idempotency-Key | It belongs to turn t_mx3a0g1ganv85vzo, whose text or session differed from this request's. Nothing was run. Use a fresh key for a new message, or resend the original text byte for byte to get that turn back. A key is remembered for 24 hours.
```

A key is 1 to 255 printable ASCII characters; an empty one is `400 idempotency_key_invalid` rather than ignored. Keys are remembered per agent for 24 hours. A refused send (`400`, `429`) does not spend its key, and a claimed key stays claimed whatever the turn does, so a replay of a turn that failed returns the failed turn. [Errors and retries](errors-and-retries.md) builds a retry helper on this, and [Reliability and errors](../http-api/reliability-and-errors.md) has the server's full rules.
