# Browsers, CORS, and webhooks

Three kinds of caller reach the API without being a backend holding a server credential: a browser page, a backend that wants to be told about events instead of streaming them, and a messaging provider posting inbound messages. Each gets a different control. A browser is checked by origin, because a page can be made to call a local server it was never given access to. An outbound webhook is signed, because the receiver must be able to tell Dispach's requests from anyone else's. An inbound channel webhook is open by path and verified by the channel plugin, because the provider cannot carry a Dispach credential.

## The origin guard

Every request except an `OPTIONS` preflight passes an origin check before authentication. The order matters: `POST /v1/channels/...` needs no credential and changes state, so a guard placed after authentication would leave it unprotected. The check reads two headers, which answer different questions.

`Host` says which name the request was addressed to. On a **loopback bind** (`127.0.0.1`, `::1`, `localhost`) the server answers only to a loopback name or address, any `127.x.x.x` included, plus the names listed in `server.allowedHosts`. Anything else is `403 host_not_allowed`. This is the check that stops DNS rebinding: a page on `evil.example` that re-resolves its own name to `127.0.0.1` can make the browser send requests to the local server, but the browser still sends `Host: evil.example`, because that is the name it resolved. A loopback server may run with no token at all, which is why it gets this check.

`Origin` says which page's script is making the call. **An absent `Origin` is allowed**: `curl`, a backend, a channel provider and a health check send none, and refusing them would break every non-browser caller. When `Origin` is present, it is accepted if its hostname is:

- a loopback name or address, on any port;
- the hostname of an entry in `server.allowedOrigins`;
- on a non-loopback bind, the same hostname the request's `Host` names (a page served by the deployment itself).

Anything else is `403 origin_not_allowed`. `Origin: null`, which a browser sends from a sandboxed iframe or a `file://` page, is always refused. There is no wildcard.

```mermaid
flowchart TD
    R[Request] --> B{"Loopback bind?"}
    B -- yes --> H{"Host loopback or allowedHosts?"}
    H -- no --> HX["403 host_not_allowed"]
    H -- yes --> O{"Origin header present?"}
    B -- no --> O
    O -- no --> AUTH[Authenticate]
    O -- yes --> L{"Origin host loopback?"}
    L -- yes --> AUTH
    L -- no --> AO{"Host in allowedOrigins?"}
    AO -- yes --> AUTH
    AO -- no --> S{"Public bind and same host?"}
    S -- yes --> AUTH
    S -- no --> OX["403 origin_not_allowed"]
    AUTH --> CORS["Route runs, CORS headers added"]
```

Ports are never compared. `docker run -p 8080:7420` makes a browser send `Origin: http://localhost:8080` to a server bound to port <!-- fact:default:server.port -->7420<!-- /fact -->, and a dev server proxying from another port does the same; both are legitimate, and a rebinding attacker's origin differs by hostname, not port. Entries in `server.allowedOrigins` are written in full (`https://app.example.com`) but matched on hostname alone, so the scheme and port in an entry do not narrow it. `server.allowedHosts` is ignored on a non-loopback bind, where the legitimate names are the operator's to know.

```yaml
server:
  enabled: true
  host: 0.0.0.0
  allowedOrigins:
    - https://app.example.com
```

The same guard runs on the WebSocket handshake. It matters more there: a browser applies no same-origin rule to `WebSocket` and sends no preflight, so nothing else refuses a cross-origin page.

## CORS headers and preflight

A request that passes the guard and carries an `Origin` gets `Access-Control-Allow-Origin` set to that exact origin, with `Vary: Origin` so a cache does not hand one origin's response to another. The server never sends `*`, and never reflects an origin it has not accepted.

`OPTIONS` on any route path is a preflight answer: `204` with `Allow`, `Access-Control-Allow-Methods` (the methods the path accepts, plus `HEAD` where `GET` is answered and `OPTIONS`), `Access-Control-Allow-Headers` echoing what the browser asked for (or `authorization, content-type` when it asked for nothing), and `Access-Control-Max-Age: 600`. A preflight from an origin the guard would refuse gets no `Access-Control-Allow-Origin`, so the browser stops there. An `OPTIONS` on a path with no route is `404`.

Only a response from a route that ran carries these headers. A request refused before any route runs gets none: the origin refusal itself, `401 unauthorized`, `403 capability_required`, and the `404` or `405` for a path or method with no route. A cross-origin page therefore sees those as a failed `fetch` with no status to read. When a page reports a network error on a call that should work, repeat the call with `curl` and the same key to see the real answer.

The server sends no `Access-Control-Allow-Credentials`. The credential is a bearer header the page holds, never a cookie, so there is no ambient authority for a browser to attach and nothing for a cross-site request to borrow. A `fetch` made with `credentials: "include"` is blocked by the browser for that reason; use the default and set `Authorization` yourself.

## Calling from a page

Give a browser a key minted for it, never the server token. A page's storage is readable by every script the page runs, so the key should reach only what the page needs: one agent, one tenant's session prefix, and usually `read` and `chat` alone. [Scopes and capabilities](scopes-and-capabilities.md) shows the request that mints one; [Authentication](authentication.md) covers presenting and revoking it.

Three transport details follow from the bearer header:

- **HTTP**: send `Authorization: Bearer <key>` on every request.
- **SSE**: read the stream with `fetch` and a stream reader, not `EventSource`. `EventSource` cannot set headers, and the SSE routes accept the credential only in `Authorization`. The frame format is in [Turns and streaming](turns-and-streaming.md).
- **WebSocket**: pass the key in the subprotocol list, `new WebSocket(url, ["dispach.bearer", key])`, and expect the server to echo `dispach.bearer`. The `?token=` query parameter still works and is deprecated, because a URL lands in access logs and `Referer` headers. See [The WebSocket](websocket.md).

The built-in web UI is served by the server itself, so its requests are same-origin and need no configuration.

## Outbound webhooks

A webhook subscription POSTs events to a URL, for a backend that should hear about a finished turn or a pending approval without holding an SSE stream open per agent. The three routes, `POST /v1/webhooks`, `GET /v1/webhooks` and `DELETE /v1/webhooks/{webhookId}`, all need `admin`.

```http
POST /v1/webhooks
Authorization: Bearer <key>
Content-Type: application/json

{
  "url": "https://api.example.com/hooks/dispach",
  "types": ["turn.end", "approval.requested"],
  "agents": ["support"]
}
```

```http
HTTP/1.1 201 Created

{
  "subscriptionId": "wh_4f1c0a9e2b7d4c6e8a10",
  "url": "https://api.example.com/hooks/dispach",
  "types": ["turn.end", "approval.requested"],
  "scope": { "agents": ["support"] },
  "createdAt": "2026-11-30T10:00:00.000Z",
  "consecutiveFailures": 0,
  "pending": 0,
  "failing": false,
  "secret": "whsec_…"
}
```

**The secret is returned once**, in this response, and never by the listing. Store it with the receiver. A lost secret means deleting the subscription and creating another.

### Who hears what

`types` is any catalogue event type except `model.chunk`, which would be one request per token; an unknown or undeliverable type is `400 webhook_type_invalid`. Only events that carry an `agentId` are delivered, so runtime-wide events never are.

A subscription hears at most what the key that created it reaches. `agents` narrows it further and must name agents the key reaches and the server holds (`400 webhook_scope_invalid` otherwise); omitted, the subscription takes the key's agent scope. A key narrowed to a session prefix gives its subscriptions that prefix. The listing and `DELETE` follow the same rule: a scoped key sees only subscriptions inside its reach, an unscoped subscription is visible only to an unscoped caller, and anything else answers `404 webhook_not_found` as if it did not exist.

### Where a delivery may go

Every address the URL's host resolves to is checked, when the subscription is created and again before every send. Public addresses are allowed. Private, loopback and CGNAT addresses are refused (`400 webhook_target_refused`) unless the operator lists the hostname or range in the server's `DISPACH_WEBHOOK_ALLOW` environment variable, for example `internal-api, 172.16.0.0/12`. The list lives in the environment rather than the API because an admin key decides *which URL* and the operator decides *which networks*. Link-local addresses, where cloud metadata endpoints live, are refused whatever the list says. A URL with credentials in it is refused; a name that does not resolve is `400 webhook_target_unresolved`. Redirects are never followed. DNS rebinding is not covered: the check and the connection resolve the name separately.

### Verifying a delivery

Each delivery is a `POST` whose body is the event envelope exactly as `GET /v1/events` serves it ([Events and streaming](../reference/events-and-streaming.md)). Signing follows [Standard Webhooks](https://www.standardwebhooks.com/), so a receiver can use an existing library in its language:

| Header | Value |
| --- | --- |
| `webhook-id` | `msg_…`, derived from the subscription and the event, so identical across retries |
| `webhook-timestamp` | Unix seconds of this attempt |
| `webhook-signature` | `v1,<base64 HMAC-SHA256>` of `{id}.{timestamp}.{body}`, keyed by the base64-decoded part of the secret after `whsec_` |

Verify against the raw body bytes, before parsing, compare in constant time, and reject a timestamp far from now. The runtime's own reference check allows 300 seconds. In Node:

```js
import { createHmac, timingSafeEqual } from "node:crypto"

function verify(secret, headers, rawBody) {
  const id = headers["webhook-id"]
  const ts = headers["webhook-timestamp"]
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64")
  const expected = createHmac("sha256", key).update(`${id}.${ts}.${rawBody}`).digest()
  return headers["webhook-signature"].split(" ").some((part) => {
    if (!part.startsWith("v1,")) return false
    const given = Buffer.from(part.slice(3), "base64")
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}
```

Deduplicate on `webhook-id`: a retry, and a resend after the sending process crashed mid-delivery, carry the same id. Deliveries are sent concurrently and retried independently, so arrival order is not emission order; order by the envelope's `ts` where it matters.

### Retries

```mermaid
stateDiagram-v2
    [*] --> pending: event matches
    pending --> inflight: send loop claims it
    inflight --> sent: 2xx
    inflight --> pending: other non-2xx, timeout
    inflight --> failed: 410, 3xx, refused target
    inflight --> failed: retries exhausted
    sent --> [*]
    failed --> [*]
```

Events are queued as rows the moment they happen; sending starts after the runtime is ready and runs on a one-second loop. Each attempt has 15 seconds. A non-2xx answer, a timeout, a network error or a name that briefly stops resolving is retried after 30 s, 2 min, 10 min, 1 h and 6 h, and then the delivery is marked failed. `410 Gone` is the receiver saying stop and fails at once, as does any redirect. A target that now resolves to a refused address fails at once and is not retried, so a retry loop cannot become a scanner. A delivery left in flight by a process that died is resent by the next one.

The subscription reports its own health: `failing` is true while `consecutiveFailures` is above zero, `lastError`, `lastSuccessAt` and `lastFailureAt` say what happened, and `pending` counts deliveries not yet sent or given up on. Poll `GET /v1/webhooks` to alert on a receiver nobody is answering.

## Inbound channel webhooks

```text
POST /v1/channels/{channelId}/webhook/{agentId}
```

Some providers push inbound messages instead of being polled: Microsoft Teams only works this way, and Telegram can. `channelId` is the channel's `id` in the agent's manifest. Every path under `/v1/channels/` is open, because the provider does not carry a Dispach credential; verification belongs to the channel plugin, since only it knows what its provider signs. Telegram's transport checks the secret token Telegram echoes in `X-Telegram-Bot-Api-Secret-Token` when one is configured; Teams verifies the Bot Framework token in `Authorization`.

Before the plugin sees anything, the server parses the body as JSON (`400` otherwise) and refuses a body over 1,000,000 bytes with `400 body_too_large`. An unknown agent, an unknown channel and a channel that takes no webhooks all answer `404 no such webhook` in plain text, so probing the path cannot enumerate agents. The plugin chooses every other answer.

The origin guard still applies. A provider sends no `Origin`, so that half passes, but on a loopback-bound server a tunnel or reverse proxy that forwards the public hostname in `Host` is refused with `403 host_not_allowed`. Add that hostname to `server.allowedHosts`, or bind the server publicly with a token. Configuring each channel is in [Channels, schedules, and teams](../guides/channels-schedules-and-teams.md).

Every route is in the [HTTP API reference](../../reference/README.md), and the webhook rules in full are in the [Wire protocol specification](https://github.com/blivius/dispach/blob/main/docs/04-SPEC-WIRE.md).
