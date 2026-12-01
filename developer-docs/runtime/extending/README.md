# Extending Dispach

Dispach varies through plugins. Core ships the loop, the context manager, the SQLite store and the `chat-completions` transport; every channel, tool provider, model transport beyond `chat-completions`, media provider beyond `openai`, and cross-cutting behaviour arrives through the same plugin API, including the first-party packages in this repository. If a first-party package needs something that API cannot express, the API is wrong and gets changed. There is no private back door to reach for instead.

**Writing a plugin needs a checkout of this repository.** The plugin types (`Plugin`, `PluginContext`, `Middleware`, `conformance()`) live in `@dispach/core`, a private workspace package that is not on npm. The published `dispach` package exports only the HTTP client (`dispach` and `dispach/client`) and the event types (`dispach/wire`). A plugin built from a checkout runs in any install; you just cannot write one against the npm package alone.

## Choose an extension point

Pick the narrowest point that owns the behaviour. The first seven are code, registered from a plugin's `setup`; the last two need no code at all.

| You want to | Extension point | Registered with | Selected in the manifest by |
| --- | --- | --- | --- |
| Receive and deliver messages on a platform | Channel | `ctx.defineChannel(type, factory)` | a `channels[]` entry's `type` |
| Give the model tools | Tool provider | `ctx.defineToolProvider(id, factory)` | a `tools.providers` key, then `tools.pinned` slugs |
| Speak a model wire protocol `chat-completions` does not | Model transport | `ctx.defineModelTransport(api, transport)` | `model.<role>.api` |
| Transcribe audio, generate images, or synthesise speech | Media provider | `ctx.defineMediaProvider(name, factory)` | `media.transcription.provider`, `media.image.provider`, `media.speech.provider` |
| Run skill scripts in processes | Script runner | `ctx.defineScriptRunner(runner)` | nothing: one runner per agent, last registered wins |
| Answer HTTP on the agent's API | Plugin route | `ctx.defineRoute(route)` | nothing: mounted under `/v1/agents/<id>/plugins/<name>/` |
| Retry, refuse, redact, meter or observe | Middleware | `ctx.use(middleware)` | nothing: runs for every turn of the agent that names the plugin |
| Teach the agent a procedure | Skill | a `SKILL.md` folder, no code | `skills:` (the harness ranks and injects one per turn) |
| Use tools somebody already serves over MCP | MCP server | no code: the bundled `mcp` provider | `tools.providers.mcp.servers`, then `tools.pinned` |

Some rules of thumb:

- **Adding tools is a tool provider.** There is no `defineTools`; a provider is the same capability with a name the manifest can select, and its tools sit in the same catalogue, budget and phase rules as the built-ins. [Tool providers](tool-providers.md) covers the contract.
- **A different vendor on the same protocol is a base URL, not a transport.** Write a model transport only for a genuinely different wire format, the way `@dispach/model-bedrock` adds Bedrock Converse.
- **Prefer a skill when the gap is knowledge rather than capability.** A skill is reviewed text plus optional scripts, loaded from disk, selected by the harness rather than by the model.
- **Prefer MCP when the tools already exist behind someone else's server.** The `mcp` provider resolves pinned tools from a local cache at boot and refreshes after readiness, so a server that is down cannot hold boot.
- **Middleware is for behaviour around every call, not for one tool.** A refusal for one slug belongs in `tools.policy` first; middleware is the second gate.

Naming a plugin makes its capabilities reachable; it grants nothing. `plugins: ["@dispach/tools-system"]` does not give an agent a shell: the manifest still has to name the `system` provider and pin `exec`. Availability and grant are separate on purpose.

## Plugins are trusted code

A plugin runs in the runtime's process with the runtime's privileges: the same environment, the same filesystem, the same network. Nothing sandboxes it. `vm2` has a long record of escapes, `node:vm` documents itself as not a security mechanism, and worker threads are not a boundary; real isolation means separate processes or V8 isolates, and both cost the startup time this runtime is built around.

So `permissions` is **advisory** vocabulary. A plugin declares what it needs (`network` hosts, `env` variables, `fs` paths and mode, `exec` commands, `store` tables) and the declaration is recorded, reported by `plugins list` and the `plugin.loaded` event, and disclosed by `plugins add` before anything is written. It is not enforced. Declare accurately anyway: the vocabulary ships now so that enforcing it later is not a breaking change.

Review a plugin the way you review any dependency, and install only what you trust. If you need to run code you do not trust, run the whole agent in a container and treat the container as the boundary. The same split runs through the rest of the runtime: a policy decides *whether* something runs, a deployment decides *where*. [Security and trust](../concepts/security-and-trust.md#secrets-and-code) says the same from the operator's side.

## Load order

Plugins load **per agent**, during that agent's load and before its manifest is fully validated, because a manifest's `channels[].type` and `tools.providers` keys may name ids only a plugin supplies. `setup` therefore runs once for every agent that names the plugin, with that agent's `config`, paths and environment.

```mermaid
flowchart TD
    A["Read the manifest header<br/>plugins: entries, no env expansion"] --> B["Resolve each spec<br/>registry, plugin root, import"]
    B --> C["Check dispachApi range<br/>validate config"]
    C --> D["setup(ctx)<br/>registrations staged"]
    D --> E{"Did it load?"}
    E -- no --> W["agent.warning<br/>agent starts without it"]
    E -- yes --> F["Merge registrations<br/>emit plugin.loaded"]
    F --> G["Load manifest, open store,<br/>resolve tools, build channels"]
    W --> G
    G --> H["runtime.ready"]
    H --> I["Channels start(), providers refresh,<br/>schedules arm"]
```

| Stage | What happens | Network |
| --- | --- | --- |
| Header read | The `plugins:` list is read with a shallow parse that needs no credentials. A plugin spec is a package name or a path, never a secret. | No |
| Resolve | Each entry is found by one of three lookups (below). Nothing is installed. | No |
| Range and config | `dispachApi` is checked against the host version; `config` is validated against the plugin's `configSchema`. | No |
| `setup(ctx)` | The plugin registers factories, middleware and routes. Registrations are held aside until `setup` returns, so a plugin that throws halfway leaves nothing behind. Over 200 ms emits `plugin.slow`. | **No** |
| Did it load? | Any failure above (not found, malformed, range mismatch, bad config, a throw, a name collision, an invalid route) becomes a warning on `agent.warnings`. The agent starts without the plugin, and whatever selected a capability it would have supplied reports separately. | |
| Merge | Registrations join the host's own, in manifest order; a later registration of the same key wins. `plugin.loaded` carries the name, version, setup time and permission kinds. | |
| Build | The manifest loads, tool providers are constructed and resolve pinned slugs from what they hold locally, channel factories construct transports. | **No** |
| `runtime.ready` | The runtime is ready to serve. | |
| After readiness | Channels `start()`, tool providers `refresh()`, schedules arm, outbound webhooks start. This is where network work happens. | Yes |

A broken plugin is a warning rather than a dead agent because the capability it would have supplied is one the agent did not have a minute ago either. It is not silent: `validate` prints it, `plugins list` names it, and it stays on `agent.warnings`.

## No network I/O before readiness

This is the rule the runtime exists for. The runtime it replaces blocked for minutes on network calls made during initialisation; Dispach boots in tens of milliseconds because nothing on the boot path waits on a socket. A plugin keeps that true by doing two different things at two different times:

- **`setup` registers and does no work.** It hands over factories. It does not read a token it may not need, open a connection, or walk the filesystem beyond its own package. Every factory it registers is called later, with the agent's own directory and environment.
- **Factories construct; they do not connect.** A channel factory may read its token and refuse a missing one (a configuration mistake knowable without a packet), but connects in `start()`, which runs after `runtime.ready`. A tool provider resolves pinned slugs from what it already holds, a module constant or a cache on disk, and fetches in `refresh()`. A model transport or media provider builds its client in `create()` and makes its first request on the first call; a heavy SDK is `import()`ed then, never at module scope.

Progress and failure after readiness are reported through events, never by blocking:

| From | Report with | Arrives as |
| --- | --- | --- |
| A channel | `host.status("starting" \| "connected" \| "disconnected" \| "error")`, `host.error(detail)` | `agent.channel.status`, `agent.channel.error` |
| A tool provider's refresh | the `ToolProviderRefresh` it returns | `tools.refreshed` |
| Anything else | `ctx.logger.warn(message, { code, hint })` | `agent.warning` on the plugin's agent |

A channel's `start()` returns once it is *running*, not once it is connected. Awaiting a first successful poll would turn a provider outage into a runtime that never becomes ready, and an orchestrator watching `/v1/ready` would restart it into the same outage. `/v1/ready` deliberately flips before channels connect.

Do not throw from `setup` for anything transient. A throw fails the plugin's load until the next boot; that is right for a missing required option and wrong for an API that is briefly unreachable.

## No runtime install

Nothing installs a package while the runtime runs: not at boot, not on first use, not ever. A plugin either resolves from what is already on disk or is refused with `plugin_not_found`. Every entry resolves by the first of these that answers:

1. **The host's built-in registry**, keyed by the specifier a manifest writes. `@dispach/channel-telegram` resolves to the copy the binary already bundles, with no import. The binary's registry holds the first-party channels (`channel-a2a`, `-slack`, `-teams`, `-telegram`, `-whatsapp`), tool providers (`tools-composio`, `-mcp`, `-system`, `-web`), `model-bedrock`, `media-aws` and `trace-otlp`.
2. **The host's plugin root**, `~/.dispach/plugins/<name>/`, which is where `dispach plugins add` puts one. A bare name with no `/` enters that directory through the `main` its `package.json` names, defaulting to `index.js`. A directory that exists and cannot be entered is refused (`plugin_entry_missing`), never passed on to the next lookup.
3. **A module import.** A path starting with `.` resolves against the manifest's directory, never the working directory. Anything else is a package name, resolved from a `node_modules` the operator put beside the agent themselves.

The registry is first so a host's own bundled copy always wins over a vendored directory of the same name. The import is last because it is the only lookup that can reach a `node_modules` an operator installed by hand. `plugins list` prints which lookup answered for each entry.

The CLI and the container also hand every agent the first-party channels, tool providers, `bedrock-converse` and the `aws` media provider as host defaults, so a manifest uses those without a `plugins:` entry. `@dispach/channel-a2a` and `@dispach/trace-otlp` are opt-in by name: each mounts routes or observes every turn, so neither appears without a manifest asking for it.

An installed plugin is **one self-contained bundle**: a runnable entry file and nothing left to resolve. `plugins add` fetches a repository with git into a partial directory, refuses a tree that declares runtime `dependencies` and ships no `node_modules` (`plugin_not_self_contained`), runs the same conformance suite the author runs, discloses the declarations, and only then renames the directory into place and writes the `plugins:` entry. [Writing a plugin](writing-a-plugin.md#packaging) covers building one.

```
dispach plugins add <agent> <owner/repo | url | local path> [--ref <tag>] [--name <name>]
dispach plugins list <agent>
dispach plugins remove <agent> <name>
```

`--ref` pins a tag or commit, and the resolved commit is recorded beside the code so `plugins list` can say which code is loaded. The `dispachApi` check is a compatibility check, not an authenticity one: nothing verifies who published a repository.

## In this group

- [Writing a plugin](writing-a-plugin.md): the `Plugin` shape, every `PluginContext` method, config validation, middleware, routes, packaging and testing, with a complete worked plugin.
- [Tool providers](tool-providers.md): resolving, refreshing and describing tools.
- [Channels](channels.md): transports, the channel host, delivery and limits.
- [Embedding](embedding.md): running the runtime from your own process and supplying capabilities directly.

The binding contract is the [Plugin API specification](../../../docs/03-SPEC-PLUGIN-API.md), and the types are in [`packages/core/src/plugins/plugin.ts`](../../../packages/core/src/plugins/plugin.ts).
