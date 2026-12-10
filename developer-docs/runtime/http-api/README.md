# HTTP API overview

The HTTP API is how a product drives Dispach: create and configure agents, send them messages, follow the turns those messages start, and read what happened afterwards. It is plain HTTP and JSON for control, Server-Sent Events for streams, and one WebSocket for the cases that are genuinely bidirectional. `curl` is enough to drive all of it, and the TypeScript client in [the client guide](../client/README.md) is a convenience over the same routes rather than a separate protocol.

This section explains how the parts fit together. The [generated HTTP reference](../../reference/README.md) lists every operation, <!-- fact:endpoints -->102<!-- /fact --> of them, with its request body, parameters, response body and every status it returns.

## Base URL and versioning

`dispach serve` listens on <!-- fact:default:server.host -->127.0.0.1<!-- /fact -->, port <!-- fact:default:server.port -->7420<!-- /fact --> unless the manifest's `server.host` and `server.port` say otherwise. Every API path starts with `/v1`:

```bash
curl -s http://127.0.0.1:7420/v1/health
```

```json
{ "status": "ok", "version": "…", "uptimeMs": 81234, "agents": 2 }
```

The `/v1` prefix changes only on a breaking change. Inside it the surface grows, and a client should be written to tolerate growth:

- **Event types are append-only within `v: 1`.** Every event carries `v: 1` in its envelope; new types are added, and existing ones are not removed or repurposed. Ignore types you do not handle.
- **Fields are added.** New response and event fields arrive inside `v: 1` (`finalText` on `turn.end` and `firstTokenMs` on `model.result` were both added this way). Ignore fields you do not read.
- **A string enum may gain a member.** A channel's `status`, for example, is one of five values today and a consumer must tolerate a sixth. A field's type does not change inside `v: 1`.
- **Experimental routes may change within a minor series.** Participants, conversations, presence, actions, team memory and projects, export and import, the assignee routes and plugin-mounted routes are marked experimental in the [Wire protocol specification](../../../docs/04-SPEC-WIRE.md#endpoints). Everything else is stable.

## Requests and responses

Bodies are JSON in and JSON out, and timestamps are RFC 3339 in UTC. A request body is capped at 1 MB, or 25 MB for an agent import (`400 body_too_large`), and an empty body reads as `{}`. Path parameters are percent-decoded, so a session key such as `tg:-100123` is sent as `tg%3A-100123`.

Every failure has the same envelope:

```json
{ "error": { "code": "…", "message": "…", "hint": "…", "field": "…" } }
```

Branch on `code`; `hint` says what to change. [Reliability and errors](reliability-and-errors.md) covers the envelope, retries and idempotency.

An unknown path is `404 not_found`, never an HTML page: the server has no catch-all route, so a typo in a path fails as a JSON error at the typo. A path that exists under another method is `405 method_not_allowed` with an `Allow` header. `OPTIONS` on any real path answers `204` with `Allow`, and `HEAD` runs the matching `GET` and returns its status and headers without a body. The two stream routes refuse `HEAD` with `405`, because answering it would open a subscription that nothing ever closes.

A request is checked in this order, and the first failure answers:

1. **Route.** No such path is `404 not_found`; a path that exists under another method is `405 method_not_allowed`.
2. **Origin and Host.** A browser origin or a `Host` this server does not accept is `403` ([Browsers, CORS, and webhooks](browsers-cors-and-webhooks.md)).
3. **Credential.** A missing or unaccepted one is `401 unauthorized`.
4. **Capability.** A scoped key without the route's capability is `403 capability_required`.
5. **The route.** Its own refusals are `4xx`; anything unexpected is `500 internal_error`.

The origin and Host checks run before authentication because one state-changing route, the inbound channel webhook, needs no credential. Open paths skip the credential and capability checks.

## Open routes

Most routes need a bearer credential (see [Authentication](authentication.md)). These answer without one:

| Path | Why it is open |
| --- | --- |
| `GET /v1/health` | A load balancer or probe cannot hold the token |
| `GET /v1/ready` | An orchestrator's readiness probe, for the same reason |
| `GET /v1/openapi.json`, `GET /docs` | The route table is not a secret, and a reference is most useful before you have a credential |
| `POST /v1/channels/{channelId}/webhook/{agentId}` | A channel provider calls it; the channel plugin verifies the provider's signature |
| `/`, `/assets/app.js`, `/assets/app.css` | The browser console's shell, which holds no data; everything it shows comes from `/v1` with a key |

A server with no token configured and no operator keys yet, bound to loopback, answers every route without a credential until the first key exists. [Authentication](authentication.md) covers that bootstrap.

## The OpenAPI document

`GET /v1/openapi.json` is an OpenAPI 3.1 document generated from the server's route table, so it cannot list a route the server does not have. Its `servers` entry is the URL the request arrived on. `GET /docs` renders it as an interactive reference. That page loads its script from a CDN, so offline it does not render while `/v1/openapi.json` still does. The same document drives the generated HTTP reference on this site.

## Health and readiness

| Route | Answers | Use it for |
| --- | --- | --- |
| `GET /v1/health` | Always `200 { status: "ok", version, uptimeMs, agents }` | Liveness: the process is up and serving HTTP |
| `GET /v1/ready` | `200 { status: "ready", agents }` once the runtime is ready; `503 { status: "starting" }` before that; `503 { status: "draining" }` once a shutdown drain has begun | Readiness: whether to send traffic |

Readiness flips when the runtime is ready, which is before channels connect. A channel that cannot connect must not make the process look dead to an orchestrator, which would restart it into the same outage; channel state is reported on the agent resource (`GET /v1/agents/{id}`) instead. `GET /v1/activity` (unscoped `admin` credentials only) says whether the process is idle and when it next needs to wake, for whatever suspends it. Operating these probes is covered in [Deploy and operate](../guides/deploy-and-operate.md#health-checks).

## Resource map

| Area | Routes | Guide page |
| --- | --- | --- |
| Server | `/v1/health`, `/v1/ready`, `/v1/activity`, `/v1/openapi.json`, `/v1/backup` | This page, [Deploy and operate](../guides/deploy-and-operate.md) |
| Agents | `/v1/agents`, `/v1/agents/{id}` and its `start`, `stop`, `reload`, `config`, `vars`, `secrets`, `workspace`, `tools`, `skills`, `context`, `export`, `import`; `/v1/templates`, `/v1/provision` | Reference |
| Turns | `POST /v1/agents/{id}/messages`; `/v1/agents/{id}/turns`, `.../turns/{turnId}`, `.../stream`, `.../stop` | [Turns and streaming](turns-and-streaming.md) |
| Sessions | `/v1/agents/{id}/sessions`, `.../sessions/resolve`, `.../sessions/rotate`, `.../sessions/{key}` and its `messages`, `phase`, `recall`, `compact` | [Sessions](sessions.md) |
| Conversations (experimental) | `/v1/conversations`, `/v1/participants`, `.../presence` | [Sessions](sessions.md) |
| Schedules | `/v1/agents/{id}/schedules`, `.../preview`, `.../{sid}`, `.../{sid}/run` | Reference |
| Approvals and actions | `/v1/agents/{id}/approvals`, `/v1/actions` (experimental) | [Security and trust](../concepts/security-and-trust.md#approvals) |
| Delivery and channels | `POST /v1/agents/{id}/deliveries`; `/v1/agents/{id}/channels/{channelId}`; `/v1/channels/{channelId}/webhook/{agentId}` | [Reliability and errors](reliability-and-errors.md), [Browsers, CORS, and webhooks](browsers-cors-and-webhooks.md) |
| Keys | `/v1/keys` | [Authentication](authentication.md), [Scopes and capabilities](scopes-and-capabilities.md) |
| Outbound webhooks | `/v1/webhooks` | [Browsers, CORS, and webhooks](browsers-cors-and-webhooks.md) |
| Events | `GET /v1/events` (SSE), `GET /v1/ws` (WebSocket) | [Events and streaming](../reference/events-and-streaming.md), [The WebSocket](websocket.md) |
| MCP | `POST /v1/agents/{id}/mcp`: this API as MCP tools, for coding agents | [Coding agents: plugin and MCP](../guides/coding-agents.md) |
| Usage | `/v1/usage`, `/v1/agents/{id}/usage` | Reference |
| Memory and projects (experimental) | `/v1/memory/notes`, `/v1/memory/space/writer`, `/v1/projects`, `/v1/agents/{id}/assignee` | Reference |

## Paging

Most listings return everything in one response. Three can grow without bound and are paged with a cursor the previous page hands back:

| Route | Query | Order | Next page |
| --- | --- | --- | --- |
| `GET /v1/agents/{id}/turns` | `limit` (default 50, at most 200), `before` | Newest first | `nextBefore`, absent on the last page |
| `GET /v1/agents/{id}/sessions/{key}/messages` | `limit` (default 50), `before` | Newest first | `nextBefore`, absent on the last page |
| `GET /v1/conversations/{id}/messages` | `limit` (default 200, at most 500), `after` | Oldest first | `nextAfter` on every non-empty page; an empty page is the end |

Pass the cursor back exactly as it arrived. A session's message page is newest first so that the first page, with no cursor, is the most recent messages: a client displaying a conversation reverses it. An invalid `limit` or `before` on the turn listing is `400 turns_page_invalid`.

## The rest of this section

- [Authentication](authentication.md): the server token and operator keys, minting a key, the first-key bootstrap, and how a credential is presented on HTTP, SSE and the WebSocket.
- [Scopes and capabilities](scopes-and-capabilities.md): narrowing a key to agents, sessions and capabilities, and why out of scope is `404` while a missing capability is `403`.
- [Turns and streaming](turns-and-streaming.md): sending a message, the detached turn, attaching to and reattaching to its stream, and stopping it.
- [The WebSocket](websocket.md): `GET /v1/ws`, its frames in both directions and what it adds over SSE.
- [Sessions](sessions.md): which conversation a message lands in, and reading, rotating, compacting and clearing sessions.
- [Reliability and errors](reliability-and-errors.md): the error envelope, idempotent retries, governor refusals and the delivery outbox.
- [Browsers, CORS, and webhooks](browsers-cors-and-webhooks.md): calling from a browser, outbound webhooks and inbound channel webhooks.

To send a first message end to end, start with [Send and stream a turn](../quickstart/send-and-stream-a-turn.md).
