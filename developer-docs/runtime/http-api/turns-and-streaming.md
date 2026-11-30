# Turns and streaming

A turn is started by one request and observed by others. `POST /v1/agents/{id}/messages` accepts the input, answers `202` with a turn id, and returns while the turn runs on inside the runtime; the events are read from a separate stream addressed by that id, and the outcome from a stored record. The split exists because a turn can run for minutes and call tools that act on the world, so its lifetime cannot depend on a connection a browser tab, a proxy or a mobile network may drop at any moment.

This page covers the HTTP side of that split. What happens inside a turn, and every way it can end, is on [Turn lifecycle](../concepts/turn-lifecycle.md). The exhaustive request and response shapes are in the [generated HTTP API](../../reference/README.md).

## Starting a turn

`POST /v1/agents/{id}/messages` needs the `chat` capability ([Scopes and capabilities](scopes-and-capabilities.md)). The body has one required field:

| Field | Meaning |
| --- | --- |
| `text` | What to say to the agent. Trimmed; empty is refused with `message_text_required` |
| `sessionKey` | The conversation it belongs to. Defaults to `api:default`, which every caller naming no key shares ([Sessions over HTTP](sessions.md)) |
| `from` | `{ id, kind, name? }`, when someone other than the token-holder is speaking. `kind` is `user` or `agent` and decides the trust boundary, so it has no default |
| `stream` | `true` answers with an SSE body instead of a JSON handle |
| `chunks` | `true` records per-token `model.chunk` events from the first token |
| `children` | `true` includes the events of subagents this turn runs, on the inline stream |
| `deliver` | `{ "channel": "…", "to": "…" }` sends the reply to a channel as well; `"none"` or absent leaves it on the stream and in the store |
| `role` | Runs this turn on a named model role declared under `model:` instead of `main` |
| `runtimeNote` | Your application's note for this turn (at most 8,000 characters), shown to the model as not written by the person. Refused when `from.kind` is `agent` |
| `images` | Up to five images, by path inside the agent's directory or as inline base64 |

A bare channel id in `deliver` is refused with `deliver_invalid`: an API turn has no originating conversation, so there is no recipient to infer. The body as a whole is capped at 1,000,000 bytes (`body_too_large`), which bounds inline images too.

```bash
curl -sS -X POST http://localhost:7420/v1/agents/milo/messages \
  -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"text":"Summarise yesterday'\''s tickets","sessionKey":"api:acct-4411"}'
```

```json
{ "turnId": "t_mf3k2a9xq8r4w7zc", "sessionKey": "api:acct-4411" }
```

Keep the `turnId`: it is the handle for streaming, reading and stopping the turn. Use the `sessionKey` from the response rather than the one you sent. Under `sessions.scope: owner` or `peer` the runtime may run the turn in a person's conversation instead, and the response names the key it actually used ([Sessions over HTTP](sessions.md#where-a-message-lands)).

### What is refused before the 202

Once the handler answers, the turn is detached, and a refusal after that point would reach nobody. So everything that can be refused is decided first, in this order: the body; whether the credential may reach the named session (`404 session_not_found` when it may not, the same answer as for a session that does not exist); `deliver`; `from` (`403 sender_not_bound_participant` when a key bound to one participant names another); the session the turn will run in; the `Idempotency-Key` header's syntax; a `runtimeNote` from an agent (`message_note_untrusted`); the role (`model_role_unknown`); the images; and last, admission against the agent's concurrency cap and token budget, which answers `429`.

A refused admission records nothing, neither a turn row nor an idempotency claim, so a retry starts clean. A request carrying an `Idempotency-Key` whose key was already used answers `200` with the first turn's id and `replayed: true`, or `409 idempotency_key_reused` when the text or session differs. What a key matches, how long it is kept and how to retry each status are on [Reliability and errors](reliability-and-errors.md).

## The turn is not the connection

Nothing about a turn's lifetime depends on the request that started it or on any stream reading it. Closing a stream, dropping a WebSocket or exiting the client does not cancel the turn, and it does not change what the turn writes to the session. Only an explicit stop ends a turn early on request, and only a stop or a timeout persists partial content.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    participant T as Turn
    C->>S: POST /messages
    S->>S: open event buffer
    S->>T: start (detached)
    S-->>C: 202 turnId, sessionKey
    C->>S: GET /turns/{turnId}/stream
    S-->>C: stream.replay, then events
    Note over C,S: connection drops
    T->>T: keeps running, events buffered
    C->>S: GET /turns/{turnId}/stream
    S-->>C: stream.replay, buffered events
    T-->>S: turn.end
    S-->>C: turn.end, stream closes
    C->>S: GET /turns/{turnId}
    S-->>C: stored record
```

The server opens the turn's event buffer before it answers `202`. A client that posts without `stream` and then opens the stream with the id it was handed therefore finds the buffer even though the turn has not emitted anything yet, rather than racing the turn's first event.

## Streaming inline: `stream: true`

With `stream: true` the same `202` carries an SSE body instead of JSON. The first frame is `turn.accepted`, carrying the same `{ turnId, sessionKey }` the JSON response would; the turn's events follow; the stream closes after the turn's own `turn.end`.

```text
event: turn.accepted
data: {"turnId":"t_mf3k2a9xq8r4w7zc","sessionKey":"api:acct-4411"}

event: stream.replay
data: {"turnId":"t_mf3k2a9xq8r4w7zc","state":"running","events":0,"truncated":false,"dropped":0,"chunks":"none"}

event: turn.start
data: {"v":1,"ts":"2026-11-30T09:15:02.114Z","runtimeId":"…","agentId":"milo","sessionKey":"api:acct-4411","turnId":"t_mf3k2a9xq8r4w7zc","type":"turn.start","data":{"source":"api","inputTokens":7,"trust":"trusted"}}

: ping

event: turn.end
data: {"v":1,…,"type":"turn.end","data":{"reason":"final","steps":2,"tokens":{"prompt":3120,"output":214},"durationMs":18412,"finalText":"…"}}
```

Inline streaming saves a request and is the simplest client. It does not change detachment: if this response is cut off, the turn carries on, and the client reattaches with `GET` as below. Never re-send the `POST` to get the stream back, because without an `Idempotency-Key` that starts a second turn.

## Attaching to a turn

`GET /v1/agents/{id}/turns/{turnId}/stream` needs `read`. It replays what the turn's buffer holds and then tails it. The snapshot and the live subscription are taken in one synchronous step, so the handover has no gap and no duplicate. Two query parameters, both off by default:

- `chunks=true` asks for per-token `model.chunk` events on this connection.
- `children=true` adds the events of subagents the turn runs. They carry `parentTurnId`, and the stream still closes only on the parent's own `turn.end`.

A turn id you hold is in one of four states, and each gets its own answer:

| State | Answer |
| --- | --- |
| Buffered in this process | `200`, `stream.replay`, the replayed events, then live events until `turn.end` |
| No buffer, turn finished | `200`, one `stream.ended` frame with the stored `status` and `steps`, then close |
| No buffer, turn still `running` | `200`, one `stream.unavailable` frame, then close |
| No such turn | `404 turn_not_found` |

`stream.ended` means the buffer was evicted after the turn ended; its data carries `status`, `steps`, `errorCode` when there was one, and a hint pointing at the stored record. `stream.unavailable` means the turn row says `running` but this process has no buffer for it, which happens when several processes share one store and another one is executing the turn. Poll the stored record in that case. A turn outside the credential's session scope answers `404 turn_not_found`, the same as one that does not exist.

`stream.replay` arrives before any replayed event, so a client learns of a hole before it starts concatenating text:

| Field | Meaning |
| --- | --- |
| `state` | `running` or `ended` |
| `events` | How many events follow as replay |
| `truncated`, `dropped` | Whether the buffer cap discarded the oldest events, and how many |
| `chunks` | `start`: token history is complete. `partial`: tokens were recorded only from mid-turn. `none`: nobody asked for tokens |

The buffer cap, the eviction policy for ended turns and the full list of control frames are on [Turn lifecycle](../concepts/turn-lifecycle.md#streams) and [Events and streaming](../reference/events-and-streaming.md#sse-control-frames).

### Tokens are opt-in

A token event is one envelope per token, and most clients watching a turn want progress and the final text, not every token. So per-token events are recorded only while somebody has asked for them, and delivered only to the connection that asked. Ask early: `chunks: true` in the message body records tokens from the first one, so a stream opened later with `?chunks=true` replays the reply from its start (`chunks: "start"`). Asking only on a later `GET` gets the tokens from that moment on, and the replay reports `partial`.

### A scoped key can arrive before the row

A turn id belongs to a session, and a key narrowed by scope may follow a turn only once the server knows whose it is. The turn row is written when the turn begins executing, after any earlier turn in the same session has finished, so for a scoped key `GET …/stream` can answer `404 turn_not_found` for a turn that was accepted a moment ago and has not started yet. An unscoped credential does not see this, because the buffer already exists. A scoped client that wants events from the first one should use `stream: true` on the `POST`, or retry the `GET` briefly on that `404` when it holds an id it was just given.

## SSE framing

Every stream uses the same framing. The SSE event name is the event's `type`, so a client can dispatch on it without parsing the payload, and `data` is one line of JSON: the full event envelope for a catalogue event, or a plain object for a control frame (`turn.accepted`, `stream.replay`, `stream.ended`, `stream.unavailable`).

```text
event: tool.call
data: {"v":1,"ts":"…","agentId":"milo","sessionKey":"api:acct-4411","turnId":"t_…","stepId":"s_…","type":"tool.call","data":{…}}
```

- **Heartbeat.** A comment line, `: ping`, every 15 seconds. Nginx and most load balancers close a connection that is idle for about a minute, and a turn that thinks for longer would otherwise be cut off and read as finished. SSE parsers ignore comments; a hand-written parser must skip lines starting with `:`.
- **Headers.** `content-type: text/event-stream; charset=utf-8`, `cache-control: no-cache, no-transform`, and `x-accel-buffering: no`. The last stops nginx buffering the response, which would otherwise deliver a token stream all at once at the end. A proxy that buffers or compresses responses needs the same treatment for these routes.
- **No event ids.** Frames carry no `id:` line, so `Last-Event-ID` resumes nothing. Reattaching is a new `GET` that replays from the start of the buffer.

The envelope and the event catalogue are in [Events and streaming](../reference/events-and-streaming.md), and the authoritative rules in the [Wire protocol specification](https://github.com/blivius/dispach/blob/main/docs/04-SPEC-WIRE.md).

## Reconnecting

A stream that closes without the turn's `turn.end` was cut off, not finished. The recovery is the same whatever cut it:

1. `GET …/turns/{turnId}/stream` again, with the same `chunks` and `children` you used before.
2. On `stream.replay`, discard what you rendered for this turn and rebuild from the replay. The replay starts at the beginning of the buffer, not where you left off.
3. If `truncated` is true, the replay starts mid-turn; take the final text from the stored record once the turn ends.
4. On `stream.ended`, or `stream.unavailable`, stop streaming and read `GET /v1/agents/{id}/turns/{turnId}`.

A browser `EventSource` reconnects by itself, but it cannot send an `Authorization` header. Which credential a browser should hold, and how it presents it, is on [Browsers, CORS, and webhooks](browsers-cors-and-webhooks.md). The [TypeScript client](../guides/typescript-client.md) implements this procedure and exposes the four stream states as a discriminated union.

## Reading turns

The stream is a live view; the stored turn is the record. `GET /v1/agents/{id}/turns/{turnId}` (capability `read`) answers the turn row: `status`, `input`, `text`, `reasoning`, `steps`, `promptTokens`, `outputTokens`, the sender fields when `from` was given, `note` when a `runtimeNote` was sent, `errorCode`, `errorMessage` and `errorHint` on a failure, and `startedAt`, `endedAt` and `durationMs`. `status` is `running` until the turn ends, then one of `final`, `max_steps`, `no_progress`, `truncated`, `stopped`, `timeout` or `error`. Only `final` means the work is done; what produces each is on [Turn lifecycle](../concepts/turn-lifecycle.md#completion).

`GET /v1/agents/{id}/turns` lists the agent's turns across sessions, newest first. It pages by `limit` (default 50, at most 200) and `before`, the store's row key: pass the previous page's `nextBefore` back as `before`, and stop when a page has no `nextBefore`. A value that is not a positive whole number answers `400 turns_page_invalid`. A key narrowed to a session prefix sees only turns in sessions under that prefix.

## Stopping a turn

`POST /v1/agents/{id}/turns/{turnId}/stop` needs `chat` and answers `202 { "turnId": "…", "stopping": true }`. The turn ends with reason `stopped` and keeps what it had produced. The stop is a request to the process holding the turn's cancel handle, and that process holds handles only for turns its API started: a turn begun by a channel, a schedule or another process, or one that has already ended, answers `409 turn_not_running`. The WebSocket `stop` frame uses the same registry, so a turn started over HTTP can be stopped over the socket and the other way round ([The WebSocket](websocket.md)).

Closing a stream or aborting a client-side request is not a stop: the turn keeps running.
