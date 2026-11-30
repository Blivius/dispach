# Architecture

Dispach is an agent harness: it turns a stateless OpenAI-compatible `/chat/completions` endpoint into an agent with tools, memory, schedules and channels. One long-running process hosts many agents over one SQLite store, and every surface (HTTP, a messaging channel, the terminal, a schedule) reaches an agent through the same turn path. The shape follows from one rule: nothing touches the network until the runtime has declared itself ready.

## What Dispach is and is not

Dispach is a harness in the same category as other agent harnesses that run on a machine: it runs shell commands, reads and writes files, calls tools and remembers what it did. Channels are one way to reach it, alongside the `/v1` HTTP API and the CLI. Dispach is not a workflow engine, an orchestration graph, a vector database or a model gateway.

The runtime separates two questions that are easy to conflate. A **policy** decides *whether* a tool call runs: `tools.policy` rules, the untrusted-input write gate, and a floor of refusals no rule can override. A **sandbox** decides *where* it runs, and that is a deployment concern (a container, a VM, a restricted user). Dispach ships the policy and does not pretend it is a boundary; [Security and trust](security-and-trust.md) covers both halves.

`packages/core` imports nothing from any sibling package and depends only on `yaml` and `zod`. `scripts/check-deps.ts` enforces it in CI. Core is what an embedder runs other people's agents on, so anything with a heavy dependency or a dangerous capability (a shell, a channel SDK, the AWS SDK) lives in a package that depends on core and is supplied to it, never the reverse.

## Processes, agents and the store

A **runtime** is one process hosting any number of agents. An **agent** is a manifest (`agent.yaml`) plus its workspace files, resolved tools, plugins and channels. Hosting many agents per process is a library decision: a platform that wants one agent per container can still do that, but forcing one-to-one would make embedding impossible. [Agents and sessions](runtime-agents-and-sessions.md) covers the agent and session model in depth.

### `serve` owns, `run` views

`dispach serve` is the long-running host. It is the only command that binds a socket, the only one that starts channels and the scheduler (`startChannels` and `startSchedules` on `Runtime.create`), and with no manifest named it hosts every enabled agent in the sandbox. A misconfigured discovered agent is skipped and reported rather than taking the host down; a manifest named explicitly still refuses to start if it cannot load.

`dispach run` is a view. When a live host holds the agent's lease, `run` attaches to it over `/v1` (`remoteSource` in `packages/cli/src/lib/source.ts`) and opens no database of its own. Only when nothing is hosting the agent, or with `--ephemeral` (an in-memory store), does it build an embedded runtime, and that runtime starts no channels and arms no schedules. It never falls back from attached to embedded: a host that holds the lease but cannot be reached is reported as a fault, because a second runtime on the same store would be a second writer to the same conversation.

### Leases

A messaging channel allows one listener per bot token. A second Telegram poller produces conflicts that look exactly like a provider outage, and a second webhook registration silently moves the hook. The transport cannot detect this, so the runtime does: before anything is recovered or started, a runtime claims a **lease** row per agent, recording its pid, a heartbeat and how it was started. A runtime about to open channels refuses an agent another live process holds and hosts the rest.

Liveness is decided by the operating system, not by the row. A holder whose pid is dead loses the lease at once, however fresh its heartbeat. A holder whose pid is alive keeps it even with a stale heartbeat (an asleep laptop, a process stopped in a debugger), because taking it over is how two pollers get created; only after 45 minutes without a heartbeat is the pid assumed to have been reused by another program. The heartbeat is written every 30 seconds. After binding, `serve` publishes its actual address on the lease, which is how `stop`, `web url` and an attached `run` find the host even when the port was chosen by the OS.

### One store per sandbox root

The CLI keeps one SQLite file per sandbox root, `~/.dispach/store.db` by default (`DISPACH_HOME` moves the root; `serve --store` names another file). Every agent in that root shares it, and every per-agent table is keyed by `agent_id`. Isolation between agents is therefore a property of the queries, and removing one agent is a `DELETE … WHERE agent_id = ?` inside one transaction. Operator keys, outbound webhooks and conversations are server-wide. An embedder calling `Runtime.create` without a `store` gets `:memory:`: persistence is opt-in, and `store.ready` reports the location either way.

Files and the store hold different things. The manifest, workspace markdown, skills and memory notes are files a person edits. Sessions, messages (tool calls included), turns, artifacts, schedules, the outbox and the memory index are rows.

### The on/off switch

A lease answers "who is serving this agent now" and disappears when the process exits. Whether anybody *should* be serving it is a separate, durable fact: the `agent_state` table. `dispach stop <agent>` is an HTTP request to the host (`POST /v1/agents/:id/stop`), because one process hosts several agents and a signal cannot name one; the host writes `enabled = 0` and disposes that agent alone. Every host reads the table at every start and does not load a disabled agent. An absent row means enabled, so provisioning never has to remember to write one. Because a durable switch is only safe when the thing it switches off says so, the `serve` banner names stopped agents with the command that restarts them, and `GET /v1/agents` lists them as stopped rows rather than omitting them.

## Package map

| Package area | Owns |
| --- | --- |
| `packages/core` | Loop, context, tools, memory, store, schedules, channels hub and outbox, and the public plugin contracts |
| `packages/server` | HTTP, SSE, WebSocket, auth, and OpenAPI |
| `packages/client` | Typed API client and stream handling |
| `packages/cli` | Commands and terminal interface; the one published npm package |
| `packages/web` | Browser UI served on the same origin as the API |
| `packages/channel-*` | First-party channel transports: Telegram, WhatsApp, Slack, Teams, and A2A |
| `packages/tools-*` | Optional tool providers: system (shell and files), web, Composio, and MCP |
| `packages/model-*` | Model transports beyond chat completions, such as Bedrock Converse |
| `packages/media-*` | Media providers beyond the built-in OpenAI one: Amazon Transcribe and Nova Canvas |
| `packages/trace-otlp` | Every turn as an OpenTelemetry trace, sent over OTLP/HTTP |
| `packages/control` | Separate container lifecycle control plane, licensed FSL-1.1-ALv2 rather than Apache-2.0, and not part of the npm package or image |

Every package except `control` is bundled into the single published package. `control` imports nothing from the runtime and nothing in the runtime imports it; it calls `/v1` like any other client, and `check:deps` holds that line in both directions.

## Boot and readiness

The runtime Dispach replaced blocked for roughly four minutes on network calls made during hook initialisation. The rule that prevents this here has no exceptions: **no network I/O before `runtime.ready`**. Boot reads files and the environment. Everything that needs a socket happens afterwards and reports through events, so readiness is a statement about the runtime itself, not about the speed of every service it talks to.

```mermaid
sequenceDiagram
    participant Host as serve
    participant RT as Runtime.create
    participant Disk as Files and store.db
    participant Bus as Event bus
    participant Net as Network
    Host->>RT: create(agents, startChannels)
    RT->>Disk: plugins: resolve modules, run setup()
    RT->>Disk: manifests: read, expand env, validate
    RT->>Disk: open store, migrate, claim leases
    RT->>Disk: reap turns a dead process left running
    RT->>Bus: store.ready
    RT->>Disk: tool catalogue from local and cache
    RT->>RT: construct channels and agents
    RT->>Bus: runtime.ready
    RT->>Net: start channels (connect async)
    RT->>RT: reconcile schedules, arm timer
    RT->>Net: outbound webhooks start
    RT-->>Net: provider refresh (detached)
    Net-->>Bus: tools.refreshed, channel status
    RT->>Host: runtime
    Host->>Net: bind HTTP, publish address on lease
```

Plugins load first because a manifest is validated against the channel types and tool providers this host can supply, and plugins add to both. A plugin's `setup()` registers factories and does no work; the loader times each one and emits `plugin.slow` past 200 ms. A remote tool provider such as Composio resolves its catalogue from its on-disk cache during boot and refreshes it after readiness, detached; a failed refresh leaves the agent on the catalogue it already had. A cold agent is warmed once with `dispach tools --warm`.

Channel transports are constructed before readiness and started after it. `start()` returns once a transport is running, not once it is connected, so a bad bot token or an unreachable provider cannot make the runtime unbootable. `/v1/ready` answers ready at that point, before any channel has connected. That is deliberate: an orchestrator that saw a Telegram outage as a dead process would restart it into the same outage. Channel state lives on the agent resource and in `agent.channel.status` events instead. Schedules are reconciled from the manifest on every boot so they can be listed, but only a runtime started with `startSchedules` fires them.

`bun run bench:boot` measures process start to `runtime.ready` for `examples/minimal` against a 1,000 ms budget, and CI fails above 1,200 ms; the committed median is 65 ms (`evals/boot/results.json`).

## Life of a turn

A **turn** is one inbound input and the reply it produces; a **step** is one model call and the tool calls it triggers. Over HTTP a turn is detached from the request that started it: the route answers `202` with a turn id and the turn runs on, whatever happens to the connection.

```http
POST /v1/agents/milo/messages
Authorization: Bearer <key>
Content-Type: application/json

{ "text": "Summarise today's alerts", "sessionKey": "api:alice", "deliver": { "channel": "tg", "to": "12345" } }
```

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    participant A as Agent
    participant L as Step loop
    participant B as Bus and streams
    participant St as Store
    participant O as Outbox
    C->>S: POST /v1/agents/:id/messages
    S->>A: admit (concurrency, token budget)
    S->>B: open turn stream buffer
    S-->>C: 202 {turnId, sessionKey}
    S->>A: send (detached)
    A->>A: queue behind this session's turn
    A->>St: turn row written as running
    A->>L: run turn
    loop each step
        L->>B: model.call, model.result
        L->>B: tool.call, tool.result
    end
    L->>B: turn.end
    A->>St: finish turn row, append messages
    A->>O: enqueue reply if deliver given
    O->>B: delivery.sent
    C->>S: GET .../turns/:turnId/stream
    S-->>C: SSE replay, then live events
```

The pieces that matter:

- **Admission happens before the `202`.** The concurrency slot (`limits.maxConcurrentTurns`) and the optional token budget (`limits.tokens`) are checked while there is still a response to refuse in, as a `429`. After the turn detaches, a refusal would reach nobody. An `Idempotency-Key` header is claimed at the same point, so a retried request returns the original turn instead of starting a second one.
- **The stream buffer opens before the turn starts**, so a client that receives the turn id and immediately attaches never arrives before the first event. `stream: true` on the request returns the `202` with the SSE body inline instead.
- **Turns are serialised per session key** inside `Agent.send`. Two messages for one conversation run one after the other against its history; different sessions run concurrently. Channels and rooms queue the same way, so a person whose web and Telegram turns share one session cannot race themselves.
- **The turn row is written `running` before the first model call.** A crash therefore leaves evidence: the next boot marks those rows `error` with `turn_abandoned` and reports them on `store.ready`. Nothing resumes them, because the model stream they were reading is gone.
- **The turn row records every outcome; the message history records only what was said.** A failed turn appends nothing to history unless a mutating tool already acted, so the next turn is not conditioned on a half-answer.

Inside the loop, context is assembled in a fixed slot order, the model is called, its output is parsed by the configured dialect, tool calls are validated and executed, and compaction runs when the prompt crosses a threshold. Those mechanisms have their own pages: [The step loop](step-loop.md), [Context assembly](context-assembly.md), [Compaction and checkpoints](compaction-and-checkpoints.md) and [Tools and phases](tools-and-phases.md). How a turn ends and which end reasons a caller must handle is in [Turn lifecycle](turn-lifecycle.md).

A channel message takes the same path from `Agent.send` onwards. The channel hub deduplicates it, applies `allowFrom`, resolves its session and queues it; the transport's receive callback never waits for the turn, so a long turn does not make a bot deaf. A schedule firing enters the same way with its own session key.

## Delivery and the outbox

Replies to channels go through an outbox in the store rather than straight to the transport, because a crash mid-delivery must not send a message twice.

- **The idempotency key is derived, never generated.** It is built from the session, channel, recipient and turn (or a schedule's own key) plus the chunk index. The duplicate that actually happens is the enqueuer running twice, and only a key both runs can recompute collides. Chunking happens at enqueue time for the same reason.
- **Recovery is scoped to the agents this process holds a lease for**, and runs when a channel starts. Rows another live process left in flight are not touched; re-sending them would make that process send a message it had already sent.
- **The one window that cannot be closed is between the bytes leaving and the acknowledgement arriving.** A recovered row is re-sent and flagged `uncertain` (`delivery.uncertain`, and the flag rides on `delivery.sent`) unless the channel declares `idempotentSend`. Telegram cannot deduplicate, so that window can produce a visible, explained duplicate rather than a silently lost reply.

Delivery failures are retried with backoff and end in `delivery.failed`; a failed chunk abandons the rest of its message rather than sending half of it. [Turn lifecycle](turn-lifecycle.md) has the detail.

## Observability

Every observable thing the runtime does is an event on one bus, with a type from a fixed catalogue (`EVENT_TYPES` in `packages/core/src/events/types.ts`). Event types are append-only within wire version 1, and the server's test suite fails when an event is emitted but undocumented or documented but never emitted. Consumers attach to the same bus:

| Consumer | What it reads |
| --- | --- |
| Turn streams (`GET /v1/agents/:id/turns/:turnId/stream`) | One turn's events, buffered per turn so a client can attach late or reconnect and replay |
| `GET /v1/events` | The runtime-wide stream, narrowed by `?agentId=` and `?types=`; an unknown type is refused rather than silently matching nothing |
| `/v1/ws` | One socket for a client that streams tokens and interrupts turns without a second connection |
| Plugin `onEvent` | Filtered to the plugin's own agent; a throwing observer is reported, never allowed to stop the emit |
| `@dispach/trace-otlp` | Each turn as an OpenTelemetry trace over OTLP/HTTP, built on `onEvent`; spans carry metadata only, never prompts, replies or tool output |

Per-token `model.chunk` frames are opt-in per reader, because most consumers want progress rather than tokens. A stream is a live view; the stored turn (`GET /v1/agents/:id/turns/:turnId`) is the final record. The frame formats are in [Events and streaming](../reference/events-and-streaming.md), and the trace plugin's configuration is in [Deploy and operate](../guides/deploy-and-operate.md#traces).

`GET /v1/agents/:id/context?sessionKey=…&input=…` shows the prompt a turn would send. It calls `Agent.previewContext`, which calls the same assembly function with the same arguments `send` uses, so the preview cannot describe a prompt nothing sends.

## Extension points

Plugins are how the runtime varies, and the first-party channels, tool providers, transports and the trace exporter are built on the same public contract as a third-party plugin. If a first-party package needs something the contract cannot express, the contract is changed; there is no private escape hatch. A plugin's `setup(ctx)` runs once per agent at load, because two agents in one process can configure one plugin differently, and it registers through seven calls:

| Registration | Supplies |
| --- | --- |
| `defineChannel(id, factory)` | A channel transport, under the `type` a `channels[]` entry names |
| `defineToolProvider(id, factory)` | A tool provider, under the id `tools.providers` names |
| `defineModelTransport(api, transport)` | A wire protocol for `model.<role>.api` |
| `defineMediaProvider(name, factory)` | Transcription or image generation for `media.*.provider` |
| `defineScriptRunner(runner)` | How skill scripts run; core starts no processes itself |
| `defineRoute(route)` | HTTP under `/v1/agents/<id>/plugins/<name>/`, authenticated and capability-checked by the server |
| `use(middleware)` | Wrappers around turns, context, model calls and tool calls, plus `onEvent` |

Middleware has four wrap points, composed outermost-first in manifest order: `wrapTurn`, `wrapContext`, `wrapModelCall` (a whole model step, so a retry re-runs the request from the start) and `wrapToolCall`. `wrapToolCall` wraps the policy decision as well as the execution, so a middleware that short-circuits can refuse a call but never grant one: granting means calling `next()`, and `next()` is the policy engine. Wrapping was chosen over before-and-after events because a retry on a 429 or an approval gate in front of a write cannot be expressed as a notification.

Plugins resolve at boot from the manifest's `plugins:` list (the binary's bundled plugins, the sandbox plugin directory, then beside the agent) and are never installed at runtime. They run in-process with full privileges. `permissions` is advisory vocabulary in this version: recorded and surfaced, not enforced, because real isolation means separate processes or V8 isolates and both cost the startup time the runtime is built around.

Using plugins is covered in [Tools, skills, and plugins](../guides/tools-skills-and-plugins.md); writing one is in [Extending Dispach](../../contributing/extending.md). The binding contract is the [Plugin API specification](https://github.com/blivius/dispach/blob/main/docs/03-SPEC-PLUGIN-API.md), and the full design is in the [Architecture specification](https://github.com/blivius/dispach/blob/main/docs/01-ARCHITECTURE.md).
