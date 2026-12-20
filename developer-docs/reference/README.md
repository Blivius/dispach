# API reference

Every HTTP endpoint the runtime serves, <!-- fact:endpoints -->105<!-- /fact --> operations, is listed in this section's sidebar under **HTTP API**, grouped by resource. Each page gives the request body, parameters, the success response body, every status the route returns, and the error shape.

[site:reference-hub]: #

The pages are generated from the server's registered routes and the same Zod schemas the server validates requests with. The server's test suite checks every response it produces against the declared schema, so a page cannot describe a body the server does not send.

Start with these:

- `POST /v1/agents/{id}/messages` starts a turn. The `202` body is `{turnId, sessionKey}`; keep the turn ID.
- `GET /v1/agents/{id}/turns/{turnId}/stream` streams that turn's events over SSE.
- `GET /v1/agents/{id}/turns/{turnId}` reads the finished turn.
- `POST /v1/keys` mints an API key.

Every route takes `Authorization: Bearer <key>` except these, which never need one: `GET /v1/ready`, `GET /v1/health`, `GET /v1/openapi.json`, `GET /docs`, the web console's page and assets, channel webhooks under `/v1/channels/`, and the return from Sign in with ChatGPT. A server on loopback with no `server.tokenEnv` is open until its first API key is minted. A running server also serves the raw document at `/v1/openapi.json` and a browser for it at `/docs`, which loads its viewer from a CDN.

The binding contracts behind these pages are in this section's sidebar under **Specifications**. When a guide and a specification disagree, the specification is the contract and the guide has a bug:

- [Manifest](../../docs/02-SPEC-MANIFEST.md): every `agent.yaml` field and what it does.
- [Plugin API](../../docs/03-SPEC-PLUGIN-API.md): the extension contract.
- [Wire protocol](../../docs/04-SPEC-WIRE.md): routes, events, error codes and the WebSocket.
- [Workspace](../../docs/07-SPEC-WORKSPACE.md): workspace file tiers, budgets and authoring rules.
- [Memory](../../docs/08-MEMORY.md): what is indexed and how recall ranks it.
- [Sessions](../../docs/23-SPEC-SESSIONS.md), [Peer ask](../../docs/24-SPEC-PEER-ASK.md), [Fan-out and compaction](../../docs/25-SPEC-FAN-OUT.md) and [Traces](../../docs/26-SPEC-TRACES.md): shared sessions, asking another agent, subagents and on-demand compaction, and the OTLP exporter.

The guides cover [events and streaming](../runtime/reference/events-and-streaming.md), [configuration](../runtime/reference/configuration.md), and [errors](../runtime/reference/errors.md).

The generated document's `info.version` is the release the source tree was last cut as; `bun run release` regenerates it. To match a contract to a running server, use `GET /v1/health` on the deployed image.
