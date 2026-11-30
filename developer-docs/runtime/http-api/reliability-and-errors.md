# Reliability and errors

Every failure the API returns says what went wrong and what to change, in one envelope with a stable code. Because a turn runs detached from the request that started it, a message can fail in two places: as an HTTP refusal before a turn id exists, or on the turn's own record after the `202`. Retries are made safe by keys the client supplies: an `Idempotency-Key` header on messages and a required `key` on direct deliveries, so a retry after a lost response does not run a turn or send a message twice.

## The error envelope

Every error response, whatever the route or status, has this shape:

```json
{
  "error": {
    "code": "agent_at_capacity",
    "message": "Agent \"support\" is already running 4 turn(s), its limits.maxConcurrentTurns.",
    "hint": "Nothing was run. Retry when a turn finishes, or raise limits.maxConcurrentTurns in the manifest. Turns in the same session already queue behind each other; this limit is across sessions.",
    "field": "limits.maxConcurrentTurns"
  }
}
```

| Field | Present | Use |
| --- | --- | --- |
| `code` | Always | The value to branch on. It is the part of the contract that does not move |
| `message` | Always | What happened, written to be shown to a person |
| `hint` | Always | The likely fix. Every error the server defines carries one |
| `field` | When one input is at fault | The request field, header (`Idempotency-Key`) or manifest path (`limits.tokens`) to change |
| `detail` | Sometimes | A provider's own words, verbatim, for an operator. Kept out of `message` because a cloud provider's refusal can name an account or a role ARN, and `message` is what an embedder shows its users |
| `details` | Sometimes | One entry per failure, each with its own `code`, `message`, `hint` and `field`, when one error stands for several (a manifest with more than one invalid field) |

Do not parse `message` or `hint`; their wording is free to improve. The [error reference](../reference/errors.md) maps each status to the usual action, and the full code table is in the [Wire protocol specification](https://github.com/blivius/dispach/blob/main/docs/04-SPEC-WIRE.md#error-codes). The [generated HTTP reference](../../reference/README.md) names the code each invalid request field produces.

## Refused before the turn, or failed after it

`POST /v1/agents/{id}/messages` checks everything it can refuse before it answers, because once the turn detaches a refusal would reach nobody. The body, the session the caller may use, the sender, the `Idempotency-Key` header, the role, any images and finally admission against the agent's limits are all decided first. A refusal at any of those steps is an ordinary `4xx` with the envelope above, and it records nothing: no turn row and no idempotency claim.

Once the server answers `202 { turnId, sessionKey }`, a failure belongs to the turn. It arrives as a `turn.end` event with `reason: "error"` and an `error` event carrying `code`, `message` and `hint`, and the stored turn (`GET /v1/agents/{id}/turns/{turnId}`) records it as `status: "error"` with `errorCode`, `errorMessage`, `errorHint` and, when a provider said something, `errorDetail`. A turn that was running when its process stopped is marked `error` with the code `turn_abandoned` at the next boot of a process that holds the agent; it cannot be resumed, so its input has to be sent again. The other ways a turn ends (`stopped`, `timeout`, `max_steps` and the rest) are outcomes rather than errors, and [Turn lifecycle](../concepts/turn-lifecycle.md) explains what each one keeps.

A closed stream is neither. Turns are detached from the connection, so a dropped SSE stream or WebSocket does not cancel or fail the turn. Reattach by turn id before deciding anything, as described in [Turns and streaming](turns-and-streaming.md).

## Idempotent messages

Without a key, a message whose response was lost leaves the client unable to tell whether a turn started, and retrying may run it twice: two turns, two bills, and possibly two replies on a channel. Send an `Idempotency-Key` header on every `POST /v1/agents/{id}/messages` that might be retried:

```http
POST /v1/agents/support/messages HTTP/1.1
Authorization: Bearer <key>
Content-Type: application/json
Idempotency-Key: 6f1c2b9e-4f7a-4c55-9d0e-2a51e3c8b7a4

{ "text": "Where is order 4411?", "sessionKey": "api:customer-4411" }
```

The key is 1 to 255 printable ASCII characters, unique per logical request; a UUID is the usual choice. A header that is present but empty, too long or not printable ASCII is `400 idempotency_key_invalid` rather than ignored, because a client that sent one believes its retries are safe.

Keys are remembered per agent for 24 hours. A second request with a key the agent has seen is compared against the first by a hash of the session the turn runs in, the text and any images. Other fields (`role`, `runtimeNote`, `from`) are not part of the comparison.

| Second request | Answer |
| --- | --- |
| Same key, same text, images and session | `200 { turnId, sessionKey, replayed: true }` with the first turn's id. Nothing runs |
| Same key, different text, images or session | `409 idempotency_key_reused`. The hint names the turn that holds the key. Nothing runs |
| No key | `202` and a new turn |

The session compared is the one the turn actually runs in, after the server applies the agent's `sessions.scope` (see [Sessions](sessions.md)). A replay is `200` rather than `202` because nothing was accepted for processing. A mismatch is `409` rather than a replay because answering with the first turn's id would tell a client that recycled a key by accident that its different message had succeeded.

`POST .../messages` decides in this order:

1. **Body, scope and sender.** A refusal is `400`, `403` or `404`, and nothing is recorded.
2. **The key's syntax.** A malformed `Idempotency-Key` is `400 idempotency_key_invalid`.
3. **Admission.** Over the agent's limits is `429`, and nothing is recorded.
4. **The key itself**, when one was sent:

| The key is | Answer |
| --- | --- |
| new | `202`, and the turn starts |
| held by a turn with the same input | `200` with that turn and `replayed: true`; nothing runs |
| held by a turn with different input | `409 idempotency_key_reused` |

Without a key, the turn starts with `202` after step 3.

Two consequences of this order matter to a retry loop:

- **A refusal does not spend the key.** The claim is made after validation and after admission, so the same key can be retried after a `400` that you fixed or a `429` that cleared, and the retry starts clean.
- **A claimed key stays claimed whatever the turn does.** The claim is made before the turn starts, so two retries a millisecond apart resolve to one turn. If that turn later fails, a replay returns the failed turn's id. Read the turn to learn its outcome, and send a new key to run the message again.

`Idempotency-Key` is accepted on `POST /v1/agents/{id}/messages` only. The TypeScript client sends it from the `idempotencyKey` option and reports a replay as `replayed: true` on the handle.

## Conflicts and limits: 409 and 429

A `409` means the request conflicts with the current state, and the server did nothing. Retrying the same request unchanged will usually get the same answer; the code says what state is in the way.

| Code | Means | What to do |
| --- | --- | --- |
| `idempotency_key_reused` | The key belongs to a different message | Use a new key, or resend the original text to get that turn back |
| `turn_not_running` | No cancel handle for that turn here: it ended, or a channel or schedule started it | Read the turn's final state |
| `agent_turn_in_flight` | The agent has a turn running, so a lifecycle change such as `POST /v1/agents/{id}/stop` cannot happen yet | Retry when the turn ends |
| `action_already_decided` | The action was already approved or declined | Treat it as done; nothing ran twice |
| `session_not_rotatable`, `session_too_short` | The session cannot be rotated or compacted in its current state | See [Sessions](sessions.md) |
| `schedule_manifest_owned` | The schedule is declared in the manifest, so a write would be undone at the next boot | Change the manifest entry instead |

A `429` is a governor refusal, and only two codes produce it. Both are decided before a turn id is issued, so nothing was recorded and a retry is clean.

| Code | Limit | When capacity returns |
| --- | --- | --- |
| `agent_at_capacity` | `limits.maxConcurrentTurns`, counted across the agent's sessions | When one of the agent's running turns ends. Turns in the same session queue behind each other rather than being refused |
| `agent_token_budget_exhausted` | `limits.tokens`, a rolling window | As older model calls leave the window. `GET /v1/agents/{id}/usage` shows what was spent |

They come from `POST /v1/agents/{id}/messages` and `POST /v1/agents/{id}/schedules/{sid}/run`, and the WebSocket reports the same codes in a `ws.error` frame (see [The WebSocket](websocket.md)). The response carries no `Retry-After` header: back off with jitter, or wait for a `turn.end` on the event stream before retrying an `agent_at_capacity`. The limits themselves are configured in [Configuration](../reference/configuration.md).

## Retrying by status

| Status | Retry? | Notes |
| --- | --- | --- |
| `400` | No | Fix the request. `field` names the input. A runtime refusal a route does not map to another status also arrives as `400` with its own code |
| `401` | No | The credential is missing, wrong, revoked or expired, and all four answer the same way on purpose. See [Authentication](authentication.md) |
| `403` | No | `capability_required` (the key cannot do this), `origin_not_allowed` or `host_not_allowed`. See [Scopes and capabilities](scopes-and-capabilities.md) and [Browsers, CORS, and webhooks](browsers-cors-and-webhooks.md) |
| `404` | No | The thing does not exist, or the key's scope does not reach it, and the two are indistinguishable by design |
| `405` | No | Use a method from the `Allow` header |
| `409` | Not unchanged | Resolve the conflict the code names (table above) |
| `429` | Yes, after backing off | Nothing was recorded |
| `500` | Once, safely | Retry a message only with its `Idempotency-Key`, so a turn that did start is not started twice |
| `501` | No | The server was composed without what the route needs, such as a provisioner or templates |
| `503` | Yes | Only `GET /v1/ready` answers it, while the runtime starts or drains |

A network error with no response is the case idempotency exists for. Retry a message with the same key; for anything else, read the resource before repeating a write.

## Unexpected failures

An exception the route did not anticipate becomes `500 internal_error`. Its `message` is deliberately generic ("An unexpected failure; the server's log has the cause."), and the cause, with its stack, is written to the server's standard error rather than into the response. The `hint` says the request did not cause it and points at the server log and the event stream. A plugin-mounted route that throws is `500 plugin_route_failed`, naming the plugin; the runtime's own routes are unaffected.

When you report one, keep the `code`, the time, and the agent, turn and session ids involved. The runtime's event stream (`GET /v1/events`) carries what happened around it.

## Direct deliveries and the outbox

`POST /v1/agents/{id}/deliveries` sends exact text on one of the agent's channels with no model turn: a reminder, or an outreach message. It needs the `admin` capability because it speaks as the agent to any recipient.

```json
{ "channel": "tg", "to": "123456789", "text": "Your standup is in 10 minutes.", "key": "standup-2026-11-30" }
```

```json
{ "sessionKey": "tg:123456789", "key": "standup-2026-11-30", "duplicate": false }
```

The answer is `202`: the text is queued, not yet sent. `key` is required and is the delivery's idempotency key. A repeat with the same key to the same channel and recipient answers `202` with `duplicate: true` and is neither sent nor written to the conversation again. A channel id the agent is not running is `404 delivery_channel_unknown`. The text joins the history of the session an inbound message from `to` would resolve to, so a reply reads as a reply to something the agent said.

A turn's reply sent with `deliver` goes through the same outbox, keyed on the turn id, so the guarantees below apply to both. The outbox splits long text into chunks, writes each chunk as a row and sends a message's chunks in order.

```mermaid
stateDiagram-v2
    [*] --> pending: enqueued
    pending --> inflight: claimed for sending
    inflight --> sent: provider accepted
    inflight --> pending: retryable failure, backoff
    inflight --> failed: permanent, or attempts spent
    inflight --> pending: crash, recovered at boot as uncertain
    sent --> [*]
    failed --> [*]
```

- **Retries.** A failure the channel calls retryable is tried again after 1 s, 5 s, 25 s, 2 min and 10 min, six attempts in all, or after the delay the provider asked for when the channel reports one. Each retry emits `delivery.retry`. A failure the channel calls permanent (a chat that does not exist, a bot the user blocked) fails at once.
- **Failure.** A chunk that fails emits `delivery.failed` with `exhausted` and the error. The rest of that message is not sent: the later chunks are marked failed with `delivery_chunk_abandoned` and counted in the same event's `abandoned`, so one cause produces one report.
- **Crash recovery.** A chunk in flight when the process died is re-sent at the next boot and flagged `uncertain`, with a `delivery.uncertain` event naming whether the channel's provider deduplicates sends (`idempotentSend`). If it does not, the person may see that chunk twice. The runtime re-sends rather than holding the chunk because a lost reply reads as the agent ignoring someone and leaves no trace, while a duplicate leaves both a message and an event that explains it.

So the `202` from a delivery says the message is durably queued, and the `delivery.*` events on `GET /v1/events` or an outbound webhook say what became of it. Outbound webhooks have their own retry schedule and signature, covered in [Browsers, CORS, and webhooks](browsers-cors-and-webhooks.md).
