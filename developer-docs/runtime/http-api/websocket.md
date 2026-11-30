# The WebSocket

`GET /v1/ws` is one bidirectional socket for an interactive client that wants token streaming and the ability to stop the turn it is watching without opening a second connection. It is deliberately secondary: everything it does is also possible over HTTP and SSE, and it carries the same events, the same credentials and the same scope rules. Use it when a person is watching a conversation live; use HTTP and SSE for everything else.

## Opening the socket

The credential travels in the subprotocol list, because a browser's `WebSocket` constructor cannot set an `Authorization` header but does send `Sec-WebSocket-Protocol` on the caller's behalf. Offer two entries, the marker `dispach.bearer` followed by the key:

```js
const ws = new WebSocket(
  "ws://127.0.0.1:7420/v1/ws?agentId=support&chunks=true",
  ["dispach.bearer", key],
)
```

The server reads the entry after the marker as the bearer and **echoes** `dispach.bearer` back as the chosen subprotocol. A browser that offered a subprotocol and gets none back closes the socket immediately and gives script no reason, so a client written against another server's handshake should check this first. Outside a browser, send the same header yourself: `Sec-WebSocket-Protocol: dispach.bearer, <key>`.

The older `?token=<key>` query parameter is still accepted and is deprecated. A credential in a URL reaches proxy access logs, `Referer` headers and anything in between; the subprotocol keeps it out of all three. When both are present, the subprotocol wins.

Two query parameters shape the socket:

| Parameter | Effect |
| --- | --- |
| `agentId` | Receive only this agent's events, and send `message` frames to it. Absent, the socket receives every agent the key reaches and cannot send a message until a `subscribe` frame names one. |
| `chunks=true` | Receive `model.chunk` (per-token text). Off by default, the same as the SSE routes. |

The handshake is checked in this order, and each refusal is an ordinary HTTP response rather than a socket:

1. The origin guard: `403 origin_not_allowed` or `403 host_not_allowed`. A browser applies no same-origin rule to WebSocket, so this check is the only thing that refuses a cross-origin page. See [Browsers, CORS and webhooks](browsers-cors-and-webhooks.md).
2. Authentication, through the same function every HTTP route uses: `401 unauthorized` for a missing, wrong, revoked or expired key. On a loopback server that has no token configured and no operator key minted yet, no credential is needed, as on every other route ([Authentication](authentication.md)).
3. The capability: opening a socket needs `read`. A key without it gets `403 capability_required`.
4. The agent: a named `agentId` outside the key's scope is `404 agent_not_found`, byte-identical to an agent that does not exist.

The handshake checks the agent against the key's scope, not against the agents the server hosts. An unscoped key can open a socket on a name that matches nothing; it learns so from `agent_not_found` on its first `message` frame. A browser does not expose a refused handshake's status or body to script, so when a socket fails to open, repeat the request with `curl` to read the error.

## A session on the wire

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    participant A as Agent
    C->>S: GET /v1/ws (dispach.bearer, key)
    Note over S: origin, auth, read, agent scope
    S-->>C: 101, protocol dispach.bearer
    S-->>C: ws.open
    C->>S: message (text, sessionKey)
    Note over S: chat, session scope, admission
    S-->>C: ws.accepted (turnId, sessionKey)
    S->>A: run turn (detached)
    A-->>C: turn.start, model.chunk ...
    C->>S: stop (turnId)
    S-->>C: ws.stopping (found: true)
    A-->>C: turn.end (reason: stopped)
```

The same exchange as frames, with event bodies shortened:

```text
<- {"type":"ws.open","agentId":"support","chunks":true}
-> {"type":"message","text":"Where is order 4411?","sessionKey":"api:support-4411"}
<- {"type":"ws.accepted","turnId":"t_m3k9x2a1b4c5d6e7","sessionKey":"api:support-4411"}
<- {"v":1,"type":"turn.start","agentId":"support","sessionKey":"api:support-4411","turnId":"t_m3k9x2a1b4c5d6e7","data":{"source":"ws",…},…}
<- {"v":1,"type":"model.chunk",…,"data":{"delta":"Order 4411 ","kind":"text"}}
-> {"type":"stop","turnId":"t_m3k9x2a1b4c5d6e7"}
<- {"type":"ws.stopping","turnId":"t_m3k9x2a1b4c5d6e7","found":true}
<- {"v":1,"type":"turn.end",…,"data":{"reason":"stopped",…}}
```

`ws.accepted` is sent before the turn starts, so it always precedes the turn's first event. Events are the same envelopes `GET /v1/events` serves, one JSON object per frame; the catalogue is in [Events and streaming](../reference/events-and-streaming.md).

## Client frames

Every frame is a JSON object with a `type`.

| Frame | Fields | Needs | Answer |
| --- | --- | --- | --- |
| `message` | `text`, `sessionKey?` | `chat` | `ws.accepted {turnId, sessionKey}` |
| `stop` | `turnId` | `chat` | `ws.stopping {turnId, found}` |
| `subscribe` | `agentId?`, `chunks?` | (the socket's `read`) | `ws.subscribed {agentId, chunks}` |
| `ping` | none | none | `pong` |

**`message`** starts a turn on the socket's current agent. `sessionKey` defaults to `api:default`. The frame is checked like the body of `POST /v1/agents/{id}/messages`: the key needs `chat`, the requested session key must be inside the key's session scope (out of scope answers `session_not_found`, as a missing session would), and the agent must admit the turn under `limits.maxConcurrentTurns` and its token budget. When the agent's `sessions.scope` is not `channel-peer`, the server may move the turn into the person's conversation, and `ws.accepted.sessionKey` is the key the turn actually runs in; adopt it for the next message. [Sessions](sessions.md) covers how the key is resolved.

The frame is narrower than the HTTP body. It carries no `from` (a key bound to a participant supplies one, as over HTTP), no images, no model role and no `Idempotency-Key`. Without an idempotency key, resending a `message` frame after a dropped connection starts a second turn; a client that needs a safe retry sends the message over HTTP. See [Turns and streaming](turns-and-streaming.md) and [Reliability and errors](reliability-and-errors.md).

**`stop`** aborts a running turn. The registry of running turns is shared with the HTTP handler, so a `stop` frame stops a turn started by `POST /messages` and `POST .../turns/{turnId}/stop` stops one started over the socket. It reaches only turns this process started from a `message` frame or `POST /messages`; a turn a channel or a schedule began has no handle here. `found: false` means nothing was aborted: no such turn, a turn already finished, or a turn outside the key's reach, which answers exactly as a missing one does. A key minted with a scope (agents, a session prefix or capabilities) is checked against the turn's stored session key, looked up in the socket's current agent, so such a key stops turns only on a socket pointed at that agent.

**`subscribe`** re-points the socket at an agent, changes `chunks`, or both, without reconnecting. The new agent is re-checked against the key's scope, because a socket opened without `agentId` could otherwise name any agent later. Omitting `chunks` leaves it as it was, so re-pointing the agent never switches streaming off by accident. Omitting `agentId` keeps the current agent; there is no way to widen a socket back to every agent, so reconnect for that. A frame that names only `sessionKey` is refused with `subscribe_needs_agent_id`: the socket filters on the agent an event carries, and a session key can never match one.

**`ping`** is answered with `pong`. Use it as an application-level keep-alive through a proxy that closes idle connections.

## What the socket delivers

A socket receives live events only. There is no replay: an event emitted while the socket was closed is not sent when it reopens. Each event passes four filters before it is written:

1. The socket's agent, when it has one.
2. The key's agent scope. An event with no `agentId` is runtime-wide and reaches every socket.
3. The key's session scope. A subagent's event passes when either its own session or its parent's is in scope.
4. `chunks`. A socket that did not ask for `model.chunk` never receives it, whatever other sockets asked for.

The socket does not filter by session or by turn. A socket on `support` receives every turn on that agent the key can reach, including channel conversations, so a client rendering one conversation filters on `sessionKey` or `turnId` itself.

## Errors on an open socket

A refused frame does not close the socket. It answers with a `ws.error` frame, in one of two shapes:

```json
{ "type": "ws.error", "code": "message_text_required" }
```

```json
{
  "type": "ws.error",
  "error": {
    "code": "capability_required",
    "message": "This credential cannot send a message.",
    "hint": "The key is scoped, and \"chat\" is not among its capabilities. …",
    "field": "scope.can"
  }
}
```

| Shape | Codes |
| --- | --- |
| Nested under `error` | `capability_required` (`message`, `stop`), `session_not_found` (`message`), `agent_not_found` (a `subscribe` naming an agent outside the scope) |
| Top level | `frame_not_json`, `unknown_frame_type`, `subscribe_needs_agent_id`, `message_text_required`, `agent_not_found` (a `message` on a socket with no agent, or one the server does not host), `internal_error`, and an admission refusal such as `agent_at_capacity` or `agent_token_budget_exhausted` with its `message` and `hint` |

Read the code as `frame.error?.code ?? frame.code`. The meaning of each code is in [Errors](../reference/errors.md).

## Closing and reconnecting

Closing the socket does not cancel anything. Turns are detached from every connection, so a turn keeps running after its socket goes away and only a `stop` frame or `POST .../turns/{turnId}/stop` ends it early. The server closes sockets itself only when it stops, with code `1001` and reason `server stopping`.

After a reconnect, the socket shows only what happens next. To recover a turn that was running while the client was away, attach to `GET /v1/agents/{id}/turns/{turnId}/stream`, which replays the turn's buffered events before going live, or read the finished turn; both are in [Turns and streaming](turns-and-streaming.md).

## When to use it

| Need | Use |
| --- | --- |
| Start a turn and render its tokens | SSE: `POST .../messages` with `stream: true` |
| Recover a turn after a disconnect | SSE turn stream, which replays |
| Watch every agent from a dashboard | SSE: `GET /v1/events` |
| Retry a send safely | HTTP with `Idempotency-Key` |
| One connection that streams and stops turns as a person watches | WebSocket |
| A backend that should hear about turns without holding a stream open | [Webhooks](browsers-cors-and-webhooks.md) |

The TypeScript client speaks HTTP and SSE and has no WebSocket support ([TypeScript client](../guides/typescript-client.md)). Every route and its capability are in the [HTTP API reference](../../reference/README.md); the frame rules are in the [Wire protocol specification](https://github.com/blivius/dispach/blob/main/docs/04-SPEC-WIRE.md).
