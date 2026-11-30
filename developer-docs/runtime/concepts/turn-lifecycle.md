# Turn lifecycle

A turn is one accepted input carried to one recorded outcome. It is deliberately not bound to whoever asked for it: nothing in the loop holds a connection, so a turn ends because it finished, was stopped, timed out or failed, and each of those is recorded as what it is. Every inbound message follows the same path whether it came from HTTP, a channel or a schedule:

```text
resolve agent and session
  -> assemble budgeted context
  -> call the model
  -> parse and validate tool calls
  -> execute allowed tools
  -> append observations and repeat
  -> persist the result
  -> deliver through the idempotent outbox
```

The steps inside the loop are covered in [The step loop](step-loop.md), and what goes into each prompt in [Context assembly](context-assembly.md). This page covers the turn from the outside: how it is accepted, observed, stopped, ended and delivered.

## Acceptance and execution

`POST /v1/agents/:id/messages` decides everything it can refuse before it answers, because once the turn detaches a refusal would reach nobody. In order: the body and the session key the caller may use, the sender, the session key the turn will actually run in ([Agents and sessions](runtime-agents-and-sessions.md#how-a-turns-key-is-chosen)), the role and any images, and finally admission against `limits.maxConcurrentTurns` and the token budget. A refused admission answers `429` and records nothing, neither a turn row nor an idempotency claim, so a retry starts clean.

An accepted message answers `202` with the turn id and the key the turn runs in:

```json
{ "turnId": "…", "sessionKey": "api:support-4411" }
```

With `stream: true` the same object arrives as the first SSE frame (`turn.accepted`) and the response carries the turn's events after it. A request that sends an `Idempotency-Key` header claims the key before the turn starts; a retry with the same key and the same text and session answers `200` with the first turn's id and `replayed: true`, and a retry with different content answers `409 idempotency_key_reused`. The rules are in [Errors](../reference/errors.md).

Inside `Agent.send`, the turn first waits for any earlier turn in the same session to finish, since turns are serialised per session key. Then its row is written with status `running`, before the model is called, so a turn is durable from the moment it starts rather than the moment it finishes. A key narrowed by scope that attaches while the turn is still queued gets `404 turn_not_found`, because the server cannot yet tell whose turn it is; [Turns and streaming](../http-api/turns-and-streaming.md) covers the workaround.

Limits in the manifest bound steps, time, output and context. When a prompt approaches the window, the harness runs progressive compaction stages instead of one emergency summary, and keeps pinned instructions and the person's own requests through all of them. The stages, their thresholds and the checkpoint a reset leaves behind are on [Compaction and checkpoints](compaction-and-checkpoints.md).

### Detached execution

The HTTP handler starts the turn and returns; nothing about the turn's lifetime depends on the connection that started it. Closing an SSE stream, dropping a WebSocket, or exiting the client process does not cancel the turn. A client that loses its stream reattaches by turn id, or reads the stored turn once it has ended.

What reaches the session's history depends on how the turn ended:

| End | Messages appended to the session |
| --- | --- |
| `final`, `max_steps`, `no_progress`, `truncated` | The turn's full trace |
| `stopped`, `timeout` | The trace so far, including partial prose |
| `error` | Nothing, unless a mutating tool succeeded; then the trace |

Partial content is kept on a stop and a timeout because each is a decision someone made. A disconnect never reaches the loop at all, so it cannot cause anything to be persisted or dropped. A failed turn appends nothing by default because a half-answer in the history would condition the next turn as though it had been said; the exception is a turn that already acted, since discarding the record of a sent email would let the next turn send it again. The turn row records every outcome either way, with its error code and hint.

A runtime that shuts down does not cancel turns in flight. Their rows stay `running`, and the next boot of a process holding that agent's lease marks them `error` with the code `turn_abandoned`. A turn cannot be resumed by another process, because the model stream it was reading is gone; the input has to be sent again.

## Stopping a turn

Stopping is a request to the process that holds the turn's cancel handle, and the turn ends with `reason: "stopped"`.

| Surface | Request | Answer |
| --- | --- | --- |
| HTTP | `POST /v1/agents/:id/turns/:turnId/stop` | `202 { turnId, stopping: true }` |
| WebSocket | `{ "type": "stop", "turnId": "…" }` | `ws.stopping { turnId, found }` |

The cancel registry is one per server process and shared by both surfaces, so a turn started over HTTP can be stopped over the WebSocket and the other way round. It only holds turns that surface started. A turn begun by a channel or a schedule has no handle there, and the HTTP route answers `409 turn_not_running`, which is also the answer for a turn that has already ended. Both need the `chat` capability.

Stopping and aborting are different operations. The TypeScript client's `signal` option aborts the HTTP request for a stream and leaves the turn running; only `stop()` cancels it. A timeout uses the same abort mechanism as a stop and is recorded separately as `timeout`, after `limits.turnTimeoutMs` (default <!-- fact:default:limits.turnTimeoutMs -->1800000<!-- /fact --> ms).

## Streams

Each turn has an in-memory event buffer in the process running it. `GET /v1/agents/:id/turns/:turnId/stream` replays what the buffer holds and then tails it. The handover is gapless and duplicate-free: the replay snapshot and the live subscription are taken in one synchronous step, so no event can arrive between them.

The message route opens the buffer before it returns the turn id. A client that posts without `stream` and immediately opens the stream therefore always finds the buffer, even though the turn has not emitted anything yet. A GET never creates a buffer itself: a turn id with a typo gets `404 turn_not_found` instead of an empty stream that never ends.

A stream may start late, or with less than the whole turn, for reasons the replay reports rather than hides:

- **The buffer is capped.** A turn keeps at most 10,000 events; past that the oldest are dropped so a live tail keeps updating. The `stream.replay` frame says how many were dropped.
- **Token events are opt-in.** `model.chunk` events are buffered only while somebody asked for them. A reader that asks with `chunks=true` after tokens started gets the ones from then on, and the replay says token history is partial.
- **Ended buffers are evicted.** When a turn ends, the process drops ended buffers that are 60 seconds old or not among the 32 most recently ended. A buffer with a reader attached is kept, and in a quiet process an old buffer lingers until the next turn ends. Once it is gone, the stream answers one `stream.ended` frame carrying the final status.
- **Another process holds the turn.** Several processes can share one store, so a turn row can exist for a turn running elsewhere. The stream then answers `stream.unavailable`; read the turn resource instead.

The stored turn, `GET /v1/agents/:id/turns/:turnId`, is the final record. A stream is a live view of it. Frame types, query parameters and the event catalogue are in [Events and streaming](../reference/events-and-streaming.md).

## Completion

A turn's status is `running` until it ends, then one of seven end reasons. The store's `CHECK` constraint holds exactly these eight values, and nothing moves a turn out of an end state.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> running : row written
    running --> final : model answered
    running --> max_steps : step budget spent
    running --> no_progress : repeated calls
    running --> truncated : reply cut at output limit
    running --> stopped : stop request
    running --> timeout : turnTimeoutMs elapsed
    running --> error : failure, or reaped at boot
```

A caller should handle every reason:

| Reason | Produced by |
| --- | --- |
| `final` | A step with no tool calls: the model chose to stop. The only ending that means the work is done |
| `max_steps` | The loop reached `limits.maxSteps` (default <!-- fact:default:limits.maxSteps -->40<!-- /fact -->) without that answering step |
| `no_progress` | The same calls with the same arguments `limits.noProgress.identicalCalls` times in a row (default <!-- fact:default:limits.noProgress.identicalCalls -->3<!-- /fact -->), or one tool called more than `limits.noProgress.sameTool` times whatever its arguments (off unless set) |
| `truncated` | The model stopped at its output limit with text and no tool call. Code `reply_truncated`, naming `model.<role>.maxTokens` |
| `stopped` | A stop request. Code `turn_stopped` |
| `timeout` | `limits.turnTimeoutMs` elapsed. Code `turn_timeout` |
| `error` | Anything else, with a code and hint: an exception inside the turn (`turn_failed` when it carries no code of its own), a model or guardrail refusal (`model_refused`), an empty reply at the output limit (`empty_reply_output_exhausted`), a tool call still invalid after its one repair (`tool_repair_failed`), or a row left `running` by a process that died (`turn_abandoned`) |

`max_steps` is decided by whether the loop recorded an answering step, not by counting: an answer that arrives on the last permitted step is `final`, and a turn that spent its last step calling a tool is `max_steps`. Every reason other than `final` and `stopped` counts as a turn that did not finish its work; `dispach/wire` exports `endedBadly` and `endNote` so a client describes endings the way the CLI does.

`turn.end` carries the reason, steps, tokens and duration. A failed turn also emits `error` with its code, message and hint, and the turn row stores the same three fields.

## Delivery

A reply reaches a messaging channel through the outbox, and only after the turn has been persisted.

**Channel turns reply automatically.** The reply goes to the channel, peer and thread the message arrived on, whatever session the turn ran in. `delivery.reply` chooses what is sent. The default, <!-- fact:default:delivery.reply -->all<!-- /fact -->, joins every step's prose; `final` sends the last step's prose alone. A turn that ended early with no prose sends its end note instead ("stopped after N steps without finishing…"), so a person waiting on a channel sees why rather than silence. A `final` or `error` turn with no prose sends nothing. A turn refused by the concurrency cap or token budget sends a short refusal message instead.

**API turns reply only when asked.** The reply goes to a channel only when the request names `deliver: { "channel": "…", "to": "…" }`, and is skipped when it has no text and no attachments. Otherwise the reply lives in the turn record and the event stream.

The outbox makes a crash mid-delivery safe to recover from:

- **Keys are derived, never generated.** A delivery's group key is built from the session key, channel, recipient and turn id, and each chunk's key appends its index. A turn whose enqueue runs twice recomputes identical keys, collides with the existing rows, and sends nothing new. A random id would only deduplicate the outbox against itself.
- **Chunking happens at enqueue.** The reply is split against the channel's `maxMessageChars` before it is stored, so a channel whose limit changes later cannot produce different keys for the same reply.
- **Chunks go in order.** A chunk is sent only after its predecessor was sent. When one fails permanently or exhausts its retries, the rest of that message is abandoned and reported in one `delivery.failed` event with an `abandoned` count, rather than leaving half a message that reads as whole.

Exactly-once still depends on the provider. Between the bytes leaving and the acknowledgement arriving, a crash leaves a row that cannot be classified. On recovery it is re-sent and marked `uncertain`; `delivery.uncertain` fires at recovery, and the flag rides on the later `delivery.sent`. A provider that deduplicates on a supplied key absorbs the retry. Telegram's `sendMessage` takes no such key, so that one window can produce a duplicate rather than silently losing the reply: in a conversation, a lost reply reads as the agent ignoring you and leaves no signal anywhere.
