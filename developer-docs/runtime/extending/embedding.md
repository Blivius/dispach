# Embedding the runtime in-process

Embedding means constructing the runtime inside your own Node process and calling agents as objects, with no HTTP hop. It is the same code `dispach serve` runs: the CLI and the server are consumers of what [`packages/core/src/index.ts`](../../../packages/core/src/index.ts) exports, and nothing they do is private to them.

> **Checkout-only, no compatibility promise.** `@dispach/core` and `@dispach/server` are private workspace packages and are not published to npm. The published `dispach` package exports only the HTTP client (`.` and `./client`) and the event types (`./wire`). Embedding therefore needs a clone of the repository, and the in-process API can change in any release without notice. The versioned contract is `/v1`, not the library.

## Embed, or call the HTTP API

For most applications, run `dispach serve` and talk to it with the [TypeScript client](../client/README.md) or plain [HTTP](../http-api/README.md). That route is the recommended one for three reasons:

- **Process isolation.** An agent with the `system` provider runs shell commands, and every plugin is trusted in-process code. In a separate process, a runaway tool, a leaked child process or a crash takes down the runtime, not your application, and a supervisor restarts it.
- **The shipped binary.** `serve` already wires every first-party tool provider, channel, model transport, plugin, the approval registry, the cancel registry, the sandbox layout, and graceful `SIGTERM` handling. Embedding means doing that wiring yourself.
- **A stable contract.** `/v1` is versioned and its event types are append-only within `v: 1`. The in-process API has no such promise.

Embed when the process boundary is the thing in the way: an integration test that wants a real turn without a socket, a single-process tool that hosts its agents beside its own code, or a host that mounts the agent routes inside its own HTTP server. One `Runtime` can host any number of agents, so this is a library decision and not a deployment one.

## Getting the packages

Clone the repository, then `bun install` and `bun run build`. The workspace packages resolve to their `dist` output, so **rebuild after every pull**: a stale `dist` is stale code, and the stack trace points into it. From your project, make `@dispach/core` (and `@dispach/server` if you mount HTTP) resolvable, for example by symlinking `node_modules/@dispach/core` to `packages/core` in the checkout. Core's only dependencies are `yaml` and `zod`.

Node 26 can also run the TypeScript sources directly, because the tree is written for type stripping: importing `packages/core/src/index.ts` by relative path works under both `node` and `bun` with no build step for core itself.

## The entry points

| Export | Package | What it is |
| --- | --- | --- |
| `Runtime.create(options)` | core | Loads manifests, opens the store, builds agents, fires `runtime.ready`, returns the runtime |
| `runtime.agent(id)`, `runtime.list()` | core | An `Agent` by manifest id (throws naming the hosted ids), or every served agent |
| `agent.send(input, options)` | core | Runs one turn to completion and resolves with a `TurnResult` |
| `agent.history(key)`, `agent.turns(key)`, `agent.sessions()` | core | Reads back what the store holds |
| `EventBus` | core | The event bus; pass your own to `Runtime.create` to see boot events |
| `runtime.streams` | core | Per-turn event buffers, for replaying a turn already in flight |
| `runtime.drain(ms)`, `runtime.stop()` | core | Wait for running turns, then release everything |
| `serve(options)`, `createHandler(options)` | server | Bind the `/v1` surface to a port, or get it as a Fetch-API handler |

The options are documented where they are declared: `RuntimeOptions` in [`runtime.ts`](../../../packages/core/src/runtime/runtime.ts), `AgentSendOptions` in [`agent.ts`](../../../packages/core/src/runtime/agent.ts), and the server exports in [`packages/server/src/index.ts`](../../../packages/server/src/index.ts).

## A worked example

One agent, one turn, streamed to stdout. The manifest takes its endpoint from the environment:

```yaml
# my-agent/agent.yaml
apiVersion: dispach/v1
id: hello
model:
  main:
    id: gpt-4o-mini
    baseUrl: ${MODEL_BASE_URL}
    apiKeyEnv: MODEL_API_KEY
context:
  workspace: .
  static:
    - SOUL.md
```

`my-agent/SOUL.md` holds one line: `You are a terse assistant embedded in a host application.`

```ts
// embed.ts
import { join } from "node:path"
import { EventBus, Runtime } from "@dispach/core"

const dir = process.argv[2] ?? "./my-agent"

// Your own bus, so you are subscribed before boot emits anything.
const bus = new EventBus({ runtimeId: "my-host" })
bus.on("*", (event) => {
    if (event.type === "runtime.ready") console.log(`ready in ${event.data.bootMs} ms`)
    if (event.type === "tool.call") console.log(`\n[tool] ${event.data.slug}`)
    if (event.type === "turn.end") console.log(`\n[turn.end] ${event.data.reason}`)
})
// An exact subscription to model.chunk is what turns token events on.
bus.on("model.chunk", (event) => {
    if (event.type === "model.chunk" && event.data.kind === "text") {
        process.stdout.write(event.data.delta)
    }
})

const runtime = await Runtime.create({
    agents: [join(dir, "agent.yaml")],
    store: join(dir, ".state", "store.db"),
    bus,
})

try {
    const agent = runtime.agent("hello")
    const result = await agent.send("Say hello in five words.", { sessionKey: "app:demo" })
    console.log(`${result.reason} in ${result.steps} step(s), turn ${result.turnId}`)
    console.log(`history: ${(await agent.history("app:demo")).length} message(s)`)
} finally {
    await runtime.stop()
}
```

With no key to spend, the checkout carries a keyless OpenAI-compatible endpoint, [`scripts/mock-endpoint.ts`](../../../scripts/mock-endpoint.ts), which echoes the input back. Run it with `bun run mock` (it listens on port 8787), then:

```sh
MODEL_BASE_URL=http://localhost:8787/v1 MODEL_API_KEY=unused node embed.ts ./my-agent
```

```text
ready in 23.23 ms
You said: Say hello in five words.
[turn.end] final
final in 1 step(s), turn t_mx3berhx1u13q1dw
history: 2 message(s)
```

The process exits on its own once `runtime.stop()` returns. Point `MODEL_BASE_URL` at any `/chat/completions` endpoint to use a real model.

## Loading a manifest

`agents` takes manifest paths, already-parsed manifest objects, or a mix. A relative path inside an object-form manifest resolves against `dir` (default `process.cwd()`). Loading reads the `.env` beside the manifest and layers the real environment over it, so an exported variable wins; pass `env` to replace `process.env` with an object of your own, which keeps a test from depending on the machine it runs on. `${VAR}` references expand at load. Secrets stay variable *names*: `apiKeyEnv` names the variable, and a literal key fails validation.

A manifest the runtime cannot use makes `Runtime.create` reject with a `HarnessError` carrying a `code`, a `hint` and usually a `field`. Use `isHarnessError(error)` rather than `instanceof` to recognise one, since a bundle can hold two copies of the class. Problems that are not fatal (a channel that cannot be built, a deprecated field) are collected on `agent.warnings` and `agent.tools.warnings`. Read them there: they are emitted as `agent.warning` during boot, which is over before anyone who did not pass their own bus can subscribe.

Core supplies the loop, the built-in `chat-completions` transport, memory and the store. It does **not** supply shell or file tools, web tools, Composio, MCP, any channel, Bedrock or the AWS media providers: those are sibling packages, and core may not import them. The CLI registers them through `RuntimeOptions` (`toolProviders`, `channels`, `modelTransports`, `mediaProviders`, `scriptRunner`, `builtInPlugins`) from one table in [`packages/cli/src/lib/providers.ts`](../../../packages/cli/src/lib/providers.ts). An embedded runtime gets only what you pass, and a manifest naming an unregistered provider or channel type fails at load rather than resolving nothing. [Tool providers](tool-providers.md), [Channels](channels.md) and [Writing a plugin](writing-a-plugin.md) cover the factories themselves.

## The store

`store` decides where sessions, turns, the outbox, leases and memory live:

| Value | Result |
| --- | --- |
| omitted, or `":memory:"` | An anonymous database, gone at exit. The default, so constructing a runtime never creates a directory uninvited |
| a path | A SQLite file, created with its parent directory and migrated on open (relative to `dir`) |
| a `Store` object | An already-open store you own. `stop()` leaves it open for you to close |

`dispach serve` passes the sandbox's `store.db`; an embedder chooses for itself. Give an embedded runtime its own file rather than pointing it at a store a running `serve` uses: every process that boots claims a lease per agent, and only a runtime started with `startChannels: true` treats another live holder as a conflict, so two processes can open one file and then disagree about who recovers what.

The SQLite module is chosen when the store opens: `bun:sqlite` under Bun, `node:sqlite` under Node. [`driver.ts`](../../../packages/core/src/store/sqlite/driver.ts) normalises the differences that matter (missing rows, null prototypes, booleans, `undefined`, and `PRAGMA foreign_keys`, which defaults to off under Bun and on under Node). One difference is deliberately left: `node:sqlite` truncates a bound string at a NUL byte. Anything you use as a key must be printable. The `store.ready` event reports the location, the driver and the migrations applied.

## Boot and `runtime.ready`

`Runtime.create` reads files and the environment and touches no network. It loads plugins and manifests, opens the store, claims leases, reaps turns a dead process left `running`, resolves tool catalogues from disk, constructs (but does not connect) channels, builds the agents, and emits `runtime.ready` with the boot timings. Only after that event does anything reach the network:

- channels connect, but only with `startChannels: true`;
- schedules fire, but only with `startSchedules: true` (they are reconciled either way);
- outbound webhooks start, and a remote tool provider refreshes its catalogue, detached, reporting through `tools.refreshed`.

The promise resolves after `runtime.ready` has fired, so a listener attached to `runtime.bus` afterwards has missed it. Pass your own `bus` to watch boot, or read `runtime.boot` (`bootMs`, `processMs`, per-phase timings) afterwards. The `runtime.ready` *getter* is a different thing: it is true until `drain()` or `stop()` is called, and is what `/v1/ready` answers from.

`serve` passes `startChannels` and `startSchedules`; `run` passes neither, which is why a REPL never answers Telegram. The defaults are off so that a test or a one-shot script does not open a long-poll or arm a timer it never asked for.

## Sending a turn and reading events

`agent.send(input, options)` resolves with the finished turn: `turnId`, `sessionKey`, `text`, `finalText`, `reason` (`final`, `stopped`, `timeout`, `max_steps`, `error` and the rest), `steps` and `tokens`. The useful options:

| Option | Effect |
| --- | --- |
| `sessionKey` | The conversation. Defaults to `local:default`; `sessions.scope` can move a person's turns into one conversation ([Agents and sessions](../concepts/runtime-agents-and-sessions.md)) |
| `turnId` | Supply the id yourself, to know it before the first event (`newTurnId()` makes one) |
| `signal` | An `AbortSignal` that stops the turn |
| `from` | Who sent it, when it was not the operator. `kind: "agent"` starts the turn tainted, so the write gate applies from step one |
| `role` | Run this turn on another declared model role |
| `source` | A label recorded on the turn (`api`, a channel id, `schedule:…`) |

Turns in one session run one at a time, in the order sent. When admission refuses a turn (`limits.maxConcurrentTurns`, the token budget), `send` throws the refusal before anything is recorded.

Every event carries `agentId`, `sessionKey` and `turnId` on its envelope, so one bus subscription can serve every turn: filter on `event.turnId`. Subscribing to `"*"` does not deliver `model.chunk`; an exact `"model.chunk"` subscription, or `bus.on("*", handler, { chunks: true })`, is the opt-in, and with nobody listening no per-token envelope is built at all. `bus.next("turn.end", signal)` resolves on the next matching event. The full list of types and payloads is in [Events and streaming](../reference/events-and-streaming.md).

To show a turn to a viewer who arrives late, use the buffers the server uses: `runtime.streams.open(turnId, { chunks: true })` before `send` (with the same `turnId`), then `runtime.streams.attach(turnId, onEvent)` returns `{ replay, unsubscribe }`, everything so far followed by the live tail with no gap. `attach` never creates a buffer, so an unknown id returns `undefined` rather than an empty stream.

## Stopping a turn versus walking away

A turn is detached from whoever started it. The promise `send` returns is a way to learn the outcome, not a handle on the work: dropping it, a closed socket, or a caller that goes away does not cancel anything. Only the `signal` does.

```ts
const controller = new AbortController()
const pending = agent.send("long question", { sessionKey: "app:1", signal: controller.signal })
controller.abort()
const result = await pending // result.reason === "stopped"
```

A stopped turn is recorded as `stopped` and keeps its partial prose in the history, because someone decided to stop it; [Turn lifecycle](../concepts/turn-lifecycle.md#stopping-a-turn) has the table of what each ending persists. A turn that exceeds `limits.turnTimeoutMs` (default <!-- fact:default:limits.turnTimeoutMs -->1800000<!-- /fact --> ms) ends the same way with `timeout`. If your application exposes a stop button, keep a map of turn id to `AbortController`, which is exactly what the server's cancel registry is.

`runtime.stop()` does not cancel turns in flight either. Their rows stay `running`, and the next boot of a process holding that agent's lease marks them failed with `turn_abandoned`. That has a consequence for a script: an abandoned turn still waiting on its model keeps its own timeout timer, so Node will not exit by itself until the turn ends. Measured with a model stream that never finishes, `drain(500)` reported one turn still running, `stop()` returned, and the process stayed up until it called `process.exit`. Abort the turns you own, or exit explicitly after `stop()`.

## Shutdown

```ts
process.once("SIGTERM", async () => {
    const left = await runtime.drain(10_000) // turns still running at the deadline
    await runtime.stop()
    process.exit(left === 0 ? 0 : 1)
})
```

`drain(ms)` flips the runtime to draining (`/v1/ready` answers 503 so a load balancer moves traffic away) and waits up to `ms` for running turns; it refuses nothing new. `stop()` then emits `runtime.stopping`, closes the turn buffers, stops the scheduler, webhooks and channels, asks each tool provider to release what it holds outside the process (for the `system` provider, the child processes `exec` backgrounded), releases the leases, and closes the store if the runtime opened it. It is idempotent. Install one `SIGTERM` handler: two handlers for one signal is how a hard exit wins and the provider cleanup never runs.

## Mounting the HTTP surface

`@dispach/server` gives the same `/v1` surface `dispach serve` exposes, over a runtime you built:

```ts
import { createHandler, serve } from "@dispach/server"

// Bind a port with the same adapter the binary uses.
const server = await serve({ runtime, host: "127.0.0.1", port: 0 })
await runtime.publishAddress(server.url)

// Or no socket at all: a (Request) => Promise<Response> for your own router.
const handle = createHandler({ runtime, token: process.env.API_TOKEN })
```

`serve` refuses a non-loopback host without a `token`. `createHandler` refuses to be built with neither a `token` nor `allowUnauthenticated: true`, so mounting it behind your own router cannot expose it by accident. Call `publishAddress` after the bind, as `serve` in the CLI does, so the lease records where the agents can be reached. Stop the server before the runtime: `await server.stop()`, then `await runtime.stop()`.

What you mount is the route table and its auth, not everything the binary wires. The routes that create, delete or re-credential agents, connect channels, or start a stopped agent depend on callbacks the CLI injects (`provision`, `remover`, `channels`, `resolveAgent` and others in `HandlerOptions`), and answer `501` when none is supplied. Approvals need a registry from `createApprovalRegistry()` passed both to `Runtime.create({ approve: registry.approver })` and to the server as `approvals`; without one, an agent with `onMutate: confirm` keeps its `confirm_without_approver` warning. [`packages/cli/src/serve.ts`](../../../packages/cli/src/serve.ts) is the complete wiring to copy from, and the wire contract is in the [spec](../../../docs/04-SPEC-WIRE.md#turns).

Checked against a booted runtime under Node: `/v1/health` answered 200 on the bound port, `POST /v1/agents/hello/messages` answered 202 with a turn id and the turn ran to `final` on the runtime's bus, and the in-process handler answered 401 without the bearer token and 200 with it.

## Node and Bun

Everything shipped runs on Node (<!-- fact:node -->26.13.0<!-- /fact --> or later): the npm binary, the Homebrew formula and the container image. Bun is the repository's toolchain for installing, building and testing, and nothing more, because the WhatsApp transport cannot complete its handshake under Bun. Run your embedding host under Node too. The store opens through `node:sqlite` there, which is the adapter every install uses; under Bun the same code opens `bun:sqlite`, and a behaviour seen only under one of them is a driver difference until shown otherwise. `serve` picks its HTTP adapter the same way and takes `engine: "node"` to force the Node one under Bun.

`bun test` exercises the Bun side only. `bun run test:node` runs core's suite under Node's test runner, and is the check that the SQLite adapter your install ships actually behaves.
