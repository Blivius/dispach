# TypeScript client

The TypeScript client is a typed layer over the [HTTP API](../http-api/README.md). Every method is one request to a documented route, streams are read as Server-Sent Events over `fetch`, and failures arrive as one error class carrying the server's own `code` and `hint`. It adds no protocol of its own: anything the client does, `curl` can do against the same routes, and everything the HTTP pages say about turns, scopes and retries holds for the client unchanged.

What it does add is the part that is tedious to write by hand: a turn handle that can be reattached by id, a stream parser that turns SSE frames into a discriminated union, typed event payloads, and the text-assembly rules that keep a reattached reader from silently building a shorter reply.

It does not speak the WebSocket. A client that needs one connection to carry several turns and approvals in both directions uses [`/v1/ws`](../http-api/websocket.md) directly.

## Install

The client ships inside the one published package, `dispach`, as the `dispach/client` subpath. There is no separate client package.

```bash
npm install dispach
```

```ts
import { createClient, DispachError, isEvent } from "dispach/client"
```

Those three are the runtime values the entry exports. Everything else it exports is a type: `DispachClient`, `AgentClient`, `TurnHandle`, `SendOptions`, `StreamOptions`, `TurnStreamItem`, `ReplayReport`, `TurnRecordLike`, `WireError`, the event types (`AnyEvent`, `EventType`, `EventDataMap`), and one `…Like` interface per response shape.

The entry is built separately from the CLI, so importing it pulls in neither Ink nor React, and its only dependency is the runtime's own wire module (the SSE parser and the event catalogue). The package's `engines` field asks for Node <!-- fact:node -->26.13.0<!-- /fact --> or later, because the same package carries the CLI. The client code itself needs only the web platform: `fetch`, `ReadableStream`, `AbortController` and `URLSearchParams`.

## Create a client

```ts
const client = createClient({
  baseUrl: "http://127.0.0.1:7420",
  token: process.env.DISPACH_API_TOKEN,
})
```

`createClient` makes no request. It returns a `DispachClient` that holds the base URL, the credential and a `fetch` function.

| Option | Required | Meaning |
| --- | --- | --- |
| `baseUrl` | Yes | The server's origin, such as `http://127.0.0.1:7420`. Trailing slashes are stripped. Do not include `/v1`: every method's path already starts with it, so `http://host:7420/v1` produces `/v1/v1/…` and a `404 not_found` |
| `token` | No | The bearer credential, sent as `Authorization: Bearer <token>` on every request including streams. Omit it only against a loopback server running without one |
| `fetch` | No | The `fetch` implementation to call. Defaults to the global `fetch` as it is when `createClient` runs. Inject one to add tracing, route through a proxy agent, or drive the server's handler in-process in a test |

Omitting `token` against a server that wants one is not guessed around: the first call throws `DispachError` with `status: 401` and `code: "unauthorized"`. `ready()` and `health()` need no credential, so they succeed either way.

```ts
console.log(await client.ready())
console.log(await client.health())
```

```text
true
{ status: 'ok', version: '0.2.14', uptimeMs: 11096, agents: 2 }
```

`ready()` is the one method that reads a non-2xx answer instead of throwing it: `503` from `GET /v1/ready` means "still starting or draining" and comes back as `false`. Anything else, including a server that cannot be reached, still throws. [Errors and retries](errors-and-retries.md) has a wait-for-ready loop.

## Which credential to give it

A client holds one credential for its lifetime. Which one depends on where the code runs, and the rules are the server's, not the client's: [Authentication](../http-api/authentication.md) covers the two kinds and [Scopes and capabilities](../http-api/scopes-and-capabilities.md) covers narrowing.

| Where the client runs | Credential |
| --- | --- |
| Your backend, talking to its own Dispach server | The server token, or an unscoped operator key you can revoke on its own |
| A tenant's backend | An operator key scoped to that tenant's agents |
| A browser page | An operator key minted for that page: one agent, one session prefix, `can: ["chat", "read"]`, a short `expiresIn` |

Never hand a browser the server token. It reaches every route, cannot be revoked without a restart, and anything a page stores is readable by every script the page runs. A scoped `admin` key is also wrong for a page, because `admin` opens configuration, secrets and workspace files for every agent in scope.

A backend mints the browser's key with the client it already holds:

```ts
const minted = await client.createKey({
  label: "web user_8812",
  scope: {
    agents: ["milo"],
    sessions: "app:user_8812:",
    can: ["chat", "read"],
    expiresIn: 3600,
  },
})
// Hand minted.secret to the page. It is returned once and never again.
```

```text
k_mx3a03xijjz1snp6 dispach_ar1q… 2026-11-30T14:00:26.982Z { agents: [ 'milo' ], sessions: 'app:user_8812:', can: [ 'chat', 'read' ] }
```

The page then builds its own client with that key. What the scope does to each call is visible in the errors it gets back:

```ts
const browser = createClient({ baseUrl: "https://agents.example.com", token: minted.secret })
const milo = browser.agent("milo")

await milo.send("hello", { sessionKey: "app:user_8812:main" }) // accepted
await milo.send("hello")                                       // 404 session_not_found
await milo.config()                                            // 403 capability_required, field scope.can
await browser.agent("billing").describe()                      // 404 agent_not_found
```

The second call fails because a send with no `sessionKey` lands in `api:default`, which is outside the key's prefix, so a scoped client always names its session. The last one is `404` rather than `403` on purpose: a scope must not confirm that an agent it cannot reach exists.

A page on a different origin from the server also needs that origin in `server.allowedOrigins`; [Browsers, CORS, and webhooks](../http-api/browsers-cors-and-webhooks.md) covers the origin guard and preflight.

## The three objects

The surface is three objects, each scoped to what it addresses.

| Object | Get one from | Addresses |
| --- | --- | --- |
| `DispachClient` | `createClient()` | The server: health and readiness, the agent list, the event firehose (`events()`), keys, webhooks, provisioning and templates, usage, participants, conversations, shared memory, backup |
| `AgentClient` | `client.agent(id)` | One agent: `send()`, `turn(turnId)`, its sessions and messages, turns, approvals, schedules, configuration, secrets, channels, workspace files, lifecycle |
| `TurnHandle` | `agent.send()` or `agent.turn(turnId)` | One turn: `stream()`, `tokens()`, `text()`, `get()`, `stop()` |

`client.agent(id)` and `agent.turn(turnId)` make no request and cannot fail. They build an object that remembers an id, and the first call on it is the first request. That is what makes a turn handle cheap to rebuild from a stored id after a reload, and it also means an agent id that does not exist is reported by the first method you call, as `404 agent_not_found`.

```ts
const agent = client.agent("milo")
const turn = await agent.send("Summarise today's incidents", {
  sessionKey: "api:docs-1",
  chunks: true,
})

for await (const token of turn.tokens()) process.stdout.write(token)
```

```text
You said: Summarise today's incidents
```

`chunks: true` on the send is what makes the token stream complete; [Sending and streaming](sending-and-streaming.md) explains why. The output here and on the other client pages comes from a local server pointed at a mock model that echoes its input.

The [method reference](reference.md) lists every method on all three objects with the route it calls.

## Runtime support

The client is plain `fetch` and web streams, so it runs wherever those exist.

| Runtime | Status |
| --- | --- |
| Node | Every example in this guide was run under Node 26.13.1, against a live server, importing the published `dispach/client` entry |
| Browsers | The package's bundle test builds the client for a browser target on every run and fails if it exceeds 120 KB or contains a schema validator or YAML parser (it measured 14.7 KB when the ceiling was set). Streams are read with `getReader()` rather than async iteration, which not every browser supports on `ReadableStream`, and with `fetch` rather than `EventSource`, which cannot send an `Authorization` header |
| Bun | The client's own test suite runs under `bun test`, against the real server handler rather than a mocked transport |

Two things are not covered by a test and are worth knowing. The bundle test proves size and content, not behaviour in a particular browser engine. And the `engines` floor belongs to the CLI in the same package: a browser bundler ignores it, and a Node release older than it is outside what anything here has run on.

### Testing against it

`createClient` takes a `fetch`, and the server's `createHandler` is a `(Request) => Promise<Response>`, so the two compose with no port. `createHandler` lives in `@dispach/server`, a workspace package that is not published, so this works from a checkout of the repository; against an installed `dispach`, point the client at a running `dispach serve`.

```ts
const handler = createHandler({ runtime, allowUnauthenticated: true })
const client = createClient({
  baseUrl: "http://127.0.0.1:7420",
  fetch: ((url, init) =>
    handler(new Request(url as string, {
      ...init,
      headers: { host: "127.0.0.1:7420", ...init?.headers },
    }))) as typeof fetch,
})
```

`new Request(url)` sets no `Host` header, which a real client always sends. The minimal handler above accepts the request either way; a handler created with a bind address in its origin options refuses one without it as `host_not_allowed`, which is why the client's own tests add it. Those tests are built this way deliberately, so the client agrees with the runtime rather than with a fixture.

## Turns are detached from the client

One property of the protocol shapes every page in this guide. `send()` resolves when the server has accepted the turn, not when the turn finishes, and nothing the client does afterwards cancels it: dropping an iterator, aborting a stream's signal, losing the network or exiting the process all leave the turn running. Only `stop()` ends it early. The client could not change this if it wanted to, because the server owns the turn; [Turn lifecycle](../concepts/turn-lifecycle.md) explains why it is built that way.

The practical consequence is that the turn id is the thing to keep. A handle rebuilt from it in another process, or in a page that has just reloaded, reaches the same turn.

## The rest of this guide

| Page | Covers |
| --- | --- |
| [Sending and streaming](sending-and-streaming.md) | `send()` and every option, the turn handle, the stream item union, token recording, reattaching after a reload, idempotency keys, sessions and senders, stopping, images |
| [Events](events.md) | The event catalogue as the client types it, `isEvent`, the firehose (`client.events()`), approvals on the stream |
| [Errors and retries](errors-and-retries.md) | `DispachError` and its fields, transport failures, what is safe to retry and a retry helper, mapping into an application's errors |
| [Administration](administration.md) | Keys, configuration, provisioning, sessions, schedules, approvals, memory and the other admin calls |
| [Method reference](reference.md) | Every client method with the HTTP route it calls |

The [generated HTTP API reference](../../reference/README.md) has the exhaustive request and response shapes behind every method.
