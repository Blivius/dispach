# Writing a plugin

A plugin is an ES module whose default export is an object with some metadata, an optional config schema, and a `setup` function that registers capabilities. This page covers the whole contract and ends with a [complete worked plugin](#a-worked-plugin) that was loaded by a real agent.

**This needs a checkout of the repository.** The types below come from `@dispach/core`, a private workspace package that is not on npm; the published `dispach` package exports only the client and the wire types. Write the plugin inside the checkout (or point your editor's `paths` at `packages/core/src`), import types from `@dispach/core`, and build it to a single JavaScript file that any install can load.

## The `Plugin` shape

```ts
interface Plugin {
    readonly name: string
    readonly version: string
    readonly dispachApi: string
    readonly permissions?: readonly Permission[]
    readonly configSchema?: ConfigSchema
    setup(context: PluginContext): void | Promise<void>
}
```

| Field | Required | Notes |
| --- | --- | --- |
| `name` | yes | Unique within the agent's plugin list; a second plugin with the same name is refused (`plugin_name_collision`). Must be a lowercase slug (letters, digits, hyphens) if the plugin declares routes, because it becomes a path segment. |
| `version` | yes | A plain `major.minor.patch`. Reported in `plugin.loaded` and by `plugins list`. |
| `dispachApi` | yes | The semver **range** of host versions the plugin was written against. A host outside it refuses the plugin, naming both. See [Versions](#versions). |
| `permissions` | no | Advisory: `network` hosts, `env` vars, `fs` paths and mode, `exec` commands, `store` tables. Recorded and shown, never enforced. |
| `configSchema` | no | Validates the plugin's `config` before `setup` runs. |
| `setup` | yes | Runs once per agent that names the plugin. Registers; does no work. |

The loader reads the **default export only**. A named export is not searched for and an exported factory function is not called; either would be a guess, and a wrong guess loads a plugin that registers nothing and reports success. A default export missing one of the four required fields is refused as `plugin_malformed`, naming the field.

## `PluginContext`

`setup(ctx)` receives a context whose `define*` methods are the whole extension surface. Each registers under a key that a manifest then *selects*, so naming a plugin makes a capability reachable and the manifest still has to ask for it.

| Method | Registers | Selected by | When the registered thing runs |
| --- | --- | --- | --- |
| `defineChannel(type, factory)` | a `ChannelFactory` | a `channels[]` entry's `type` | The factory runs at load for each enabled entry of that type (never for `enabled: false`); `start()` after `runtime.ready`, under `serve`; `send()` per delivery. |
| `defineToolProvider(id, factory)` | a `ToolProviderFactory` | a `tools.providers` key | The factory and `resolve()` run at load; `refresh()` after readiness; a tool's `handler` per call. |
| `defineModelTransport(api, transport)` | a `ModelTransport` | `model.<role>.api` | `create()` at load, once per role that selects it; the first request at the first model call. |
| `defineMediaProvider(name, factory)` | a `MediaProviderFactory` | `media.transcription.provider`, `media.image.provider`, `media.speech.provider` | `create()` at load; `transcribe`, `generateImage` or `synthesize` per media request. |
| `defineScriptRunner(runner)` | the agent's `ScriptRunner` | nothing (unkeyed) | `has()` during the skills scan at load, filesystem only; `run()` when a skill script is called. Last registration wins. |
| `use(middleware)` | a `Middleware` | nothing (unkeyed) | Its hooks around every turn, context assembly, model step and tool call of the agent; `onEvent` per event. |
| `defineRoute(route)` | a `PluginRoute` | nothing | Mounted while the agent is served; the handler per request, after authentication. |

Keyed registrations merge in manifest order and a later one wins, both across plugins and over what the host registered directly. That is how a manifest can replace a host default: list a plugin that registers the same key. Nothing warns on an overwrite, so pick ids that describe your capability rather than generic ones.

The context also carries what `setup` needs to build its factories:

| Field | What it is |
| --- | --- |
| `config` | The plugin's `config` block from this agent's `plugins:` entry, as `configSchema` returned it; `{}` when the entry has none. |
| `agentId` | The agent being loaded. Two agents in one process each get their own `setup` call. |
| `paths.manifest` | Absolute path of the manifest that named the plugin. |
| `paths.workspace` | The manifest's directory. |
| `paths.state` | The runtime's state directory. It depends on how the host was started; a tool provider should cache under its factory context's `dir` instead. |
| `env` | The agent's environment: the `.env` beside its manifest under the real environment, which wins on a collision. |
| `logger` | `warn` and `error` become `agent.warning` on this agent, prefixed with the plugin's name; `fields.code` and `fields.hint`, when strings, become the warning's code and hint. `debug` and `info` are discarded. |
| `events` | `on` only. Emitting is the runtime's: an event is a claim about what the runtime did, and a plugin that could forge one would make every surface reading the bus unreliable. |

`logger` is how a plugin reports a failure that happens after `setup`, such as an exporter whose endpoint went away. Give every warning a `hint` that says what to do; a warning without one is a dead end. For watching events, prefer `use({ name, onEvent })` to `ctx.events.on`: the runtime filters an `onEvent` watcher to its own agent and drops it when the agent is replaced, while nothing unsubscribes an `events.on` handler on reload.

The contracts behind each factory type are large enough for their own pages: [Tool providers](tool-providers.md) and [Channels](channels.md). The [spec's extension points](../../../docs/03-SPEC-PLUGIN-API.md#extension-points) carry the full interfaces.

## Config and its validation

A plugin's settings arrive in its `plugins:` entry:

```yaml
plugins:
  - spec: ./plugins/dice/index.js
    config: { maxSides: 20 }
```

`configSchema` is anything with a Zod-shaped `safeParse`: `{ success: true, data }` or `{ success: false, error: { issues: [{ message }] } }`. It is typed structurally rather than as a Zod class because a separately built plugin carries its own copy of Zod, and two copies are two `instanceof` identities. A Zod schema satisfies it; so does ten lines of hand-written checking, which is what the worked plugin uses to stay dependency-free.

The loader validates before `setup` runs and hands `setup` the parsed `data`, so defaults your schema fills in are present in `ctx.config`. On failure the plugin does not load and the agent starts without it. The issue messages are joined into a `plugin_config_invalid` warning, and everything that selected the plugin's capabilities reports too. `validate` on the worked plugin below, given `maxSides: 1`:

```
  warning      Plugin "dice" refused its config: maxSides must be an integer of at least 2.
  warning      tools.providers names "dice", which this runtime has no factory for. Registered: composio, mcp, system, web.
  warning      No provider resolved the tool "roll_dice". Consulted: local.
```

The warning's hint is the runtime's own ("Fix the `config` block on this plugin's `plugins:` entry"), so write each issue message as the fix: it is the only plugin-specific text the reader gets. An empty issue list reports as `invalid`.

Two other config blocks reach a plugin's factories and are not covered by `configSchema`: a tool provider's factory receives its `tools.providers.<id>` block as `context.config`, and a channel factory receives its `channels[]` entry (minus `id`, `type`, `enabled` and `allowFrom`). Validate those in the factory and throw a typed error with a hint; a channel factory that throws degrades that channel to a broken one rather than refusing the agent.

Secrets are never config values. Take the *name* of an environment variable (`tokenEnv: TELEGRAM_BOT_TOKEN`) and read the value from `env` in the factory, where a missing one can be refused by name.

Every way a plugin can fail to load:

| Code | Cause |
| --- | --- |
| `plugin_not_found` | No lookup answered for the spec. Nothing is fetched. |
| `plugin_entry_missing` | An installed directory exists but its `main` is absent, points outside the directory, or its `package.json` is not JSON. |
| `plugin_malformed` | The module loaded but its default export is not a plugin. |
| `plugin_name_collision` | Two entries share a `name`. |
| `plugin_api_range_unreadable` | `dispachApi` is not a range the host can parse. |
| `plugin_api_mismatch` | The host version is outside `dispachApi`. |
| `plugin_config_invalid` | `configSchema` refused `config`. |
| `plugin_setup_failed` | `setup` threw. |
| `plugin_route_invalid` | A route's path or the plugin's name cannot be mounted, or a method and path were declared twice. |

Each lands on `agent.warnings` with its hint, `validate` prints it, and `plugins list` names it. Registrations are staged and merged only after `setup` returns, so a failure partway leaves nothing behind, and a failed plugin does not reserve its name.

## Middleware

Middleware wraps four seams and observes one stream. Wrapping rather than before-and-after events is what makes a retry, a substitution or a refusal expressible; observation alone could do none of them.

| Hook | Wraps | `next()` returns | Typical use |
| --- | --- | --- | --- |
| `wrapTurn(ctx, next)` | a whole turn | `{ text, reason, steps }` | per-tenant rate limits; `ctx.from` says who sent it |
| `wrapContext(ctx, next)` | context assembly, once per step | the context blocks | redaction before the prompt is sent |
| `wrapModelCall(ctx, next)` | one model step, including its role and the request | the step result | retry on 429, fall back to another model |
| `wrapToolCall(ctx, next)` | the policy decision and the execution | the `ToolResult` | approval, refusal, auditing |
| `onEvent(event)` | nothing: fire and forget | | tracing, metering |

**Order is the manifest's.** Middleware composes in manifest order across plugins and declaration order within one, outermost first: with plugins `[a, b]`, `a.wrapTurn(b.wrapTurn(core))`, so the first plugin listed sees the call first and the result last. A hook nobody implements costs nothing; the runtime skips composition for it entirely.

**`wrapToolCall` can refuse and cannot grant.** It wraps the policy engine as well as the execution, so granting means calling `next()`, and `next()` is the policy. A middleware can only narrow what runs, which makes approval middleware a second gate beside `tools.policy`.

**`wrapModelCall` wraps a step, not the token stream.** `next()` re-runs the request from the start, which is what a retry needs. The cost is that a middleware cannot transform individual deltas; redact in `wrapContext` instead. **`wrapContext`** returns blocks and the runtime recomputes every block's token count from its content.

The rules:

1. Call `next()` unless you mean to short-circuit, and then return a well-formed result. Returning `undefined` is a named failure (`MiddlewareError`), never an empty reply.
2. Never mutate the context argument. Return new values. This is documented, not enforced.
3. Respect `ctx.signal`. A middleware that ignores cancellation makes stop unreliable.
4. Let errors propagate. If you handle one, return a valid result and record why.
5. `onEvent` must not throw and must not block; put slow work on a queue you own. A throw is caught and reported as `agent.warning` (`middleware_observer_failed`), and every other watcher still gets the event. Watchers see only their own agent's events, and never `model.chunk`: subscribe with `ctx.events.on("model.chunk", handler)` if you genuinely want tokens.

A refusal returns a complete `ToolResult` with an error that carries a hint, so the model sees an honest observation and can adapt:

```ts
import type { Middleware, ToolResult } from "@dispach/core"

export const guard: Middleware = {
    name: "guard",
    async wrapToolCall(ctx, next) {
        if (ctx.tool.slug === "roll_dice" && ctx.tainted) {
            // Short-circuit with a well-formed result. Returning nothing is a named failure.
            const refused: ToolResult = {
                callId: ctx.intent.callId,
                slug: ctx.tool.slug,
                ok: false,
                output: "roll_dice is not available after untrusted content entered the turn.",
                error: {
                    code: "guard_refused",
                    message: "roll_dice refused: the turn is tainted.",
                    hint: "Ask again in a new message.",
                },
                latencyMs: 0,
                bytes: 0,
                truncated: false,
                trust: "trusted",
            }
            return refused
        }
        return next()
    },
}
```

And a plugin that registers one, reporting through `logger` with a code and hint:

```ts
import type { Plugin } from "@dispach/core"

export const timing: Plugin = {
    name: "timing",
    version: "0.1.0",
    dispachApi: "^0.3",
    setup(ctx) {
        ctx.use({
            name: "timing",
            async wrapModelCall(call, next) {
                const started = performance.now()
                const result = await next()
                const ms = performance.now() - started
                if (ms > 30_000) {
                    ctx.logger.warn(`${call.role} call took ${Math.round(ms)} ms`, {
                        code: "timing_slow_model_call",
                        hint: "Check the endpoint's latency, or route this role to a faster model.",
                    })
                }
                return result
            },
        })
    },
}
```

Core exports two working middleware, `retryMiddleware()` and `approvalMiddleware({ ask })`, in [`plugins/builtin.ts`](../../../packages/core/src/plugins/builtin.ts); read them before writing either. `@dispach/trace-otlp` is a plugin built only on `onEvent` and `logger`.

## Plugin routes

A plugin that must answer HTTP, an Agent Card or a provider's callback, declares a route instead of reaching for the server:

```ts
import type { Plugin } from "@dispach/core"

export const status: Plugin = {
    name: "status-page",
    version: "0.1.0",
    dispachApi: "^0.3",
    setup(ctx) {
        ctx.defineRoute({
            method: "GET",
            path: "/",
            capability: "read",
            async handler({ caller }) {
                return Response.json({ agent: ctx.agentId, caller: caller.kind })
            },
        })
    },
}
```

- **Mount.** `/v1/agents/<agentId>/plugins/<name><path>`, so `name` must be a lowercase slug. `path` starts with `/`, contains no `..` and no `//`, and `/` is the mount itself. `method` is `GET` or `POST`. A method and path declared twice fails the plugin's load.
- **Auth.** The server applies the gate every first-party route has, before the handler runs: it authenticates the caller, checks the declared `capability` (`read`, `chat`, `write`, `admin` or `peer`), and answers an agent the key does not reach exactly as it answers a path nothing is mounted at. The handler receives a `caller` (`operator`, `key` with its id and label, or `anonymous`), never the credential.
- **`open`** is a capability anybody may call. It is right for a public description and wrong for anything that acts.
- **`peer`** is the capability for another agent's key. No first-party route asks for it, so a key minted with only `peer` reaches the plugin routes that declare it and nothing else.
- **`root`** also answers at a root path such as `/.well-known/agent-card.json`, but only while exactly one hosted agent declares it.
- A handler that throws answers `500 plugin_route_failed`, naming the plugin. Routes come and go with the agent: a reload rebuilds them and a stopped agent answers none.

Served from a throwaway agent naming that plugin, the three outcomes were:

```
GET /v1/agents/dice-demo/plugins/status-page/         (no credential)  401 unauthorized
GET /v1/agents/dice-demo/plugins/status-page/         (operator key)   200 {"agent":"dice-demo","caller":"key"}
GET /v1/agents/dice-demo/plugins/status-page/nope     (no credential)  404 not_found
```

[Scopes and capabilities](../http-api/scopes-and-capabilities.md) explains what each capability admits.

## Model transports and media providers

Both follow one shape: a registration object with an optional `optionsSchema`, validated against the manifest's `options` at load, and a `create(context)` that builds the client **without touching the network**.

- A **model transport** (`defineModelTransport(api, transport)`) is for a wire protocol `chat-completions` cannot speak. `create` receives the role's config, its validated options and the environment, and returns a `ModelProvider`; optional `capabilities()` and `warnings()` let it say what it changes about the role. `@dispach/model-bedrock` registers `bedrock-converse` and is the reference.
- A **media provider** (`defineMediaProvider(name, factory)`) answers any of `transcribe`, `generateImage` and `synthesize`. A section that names a provider lacking the half it needs refuses the load. The runtime owns the deadline and the metering, so the provider only answers. `@dispach/media-aws` registers `aws`.

Both packages carry AWS SDKs and load them with `import()` on the first call, so boot never pays for them. Do the same with any heavy dependency.

## Naming a plugin in the manifest

`plugins:` is a list. Each entry is a spec string or `{ spec, config }`:

```yaml
plugins:
  - "@dispach/channel-a2a"                     # the binary's built-in registry
  - spec: "@dispach/trace-otlp"                # built in, with config
    config: { endpoint: http://localhost:6006/v1/traces }
  - dice                                       # ~/.dispach/plugins/dice/, from plugins add
  - ./plugins/timing/index.js                  # relative to this manifest's directory
```

Each plugin appears once per agent: two entries resolving to the same `name` are a collision, and the second is refused.

Entries resolve through the host's built-in registry, then the plugin root, then a module import, as [Extending Dispach](README.md#no-runtime-install) describes. Order matters twice: it decides which plugin wins a key two of them register, and it is the middleware order. [Manifest fields](../reference/manifest-fields.md#plugins) lists the schema.

### Versions

`dispachApi` is checked with a small, strict semver implementation. Supported forms: `*`, an exact version, `^1.2.3` and `^0.2` (caret; a `0.x` range is pinned to its minor), `~1.2` (tilde), space-separated comparators (`>=0.2 <0.4`), and alternatives with `||`. Pre-release identifiers, build metadata, hyphen ranges and `1.x` are not supported and are refused rather than approximated, because a gate that passes when it cannot decide is worse than no gate. A pre-release host is judged as the release it precedes, so a plugin declaring `^0.3` loads on a `0.3.0` release candidate.

Declare the narrowest range you have tested. `*` loads on hosts that do not exist yet; `conformance()` warns about it.

## Packaging

An installed plugin is one directory holding a runnable ES module and nothing left to resolve. Nothing installs its dependencies, ever.

- **Import only types from `@dispach/core`.** `import type` is erased at build, so the bundle carries no copy of core and declares no dependency on a package that is not on npm. Import only from the package's public entry points (`@dispach/core`, and `@dispach/core/testing` in tests), never from a path inside `src`.
- **If you need a value from core, bundle it and accept the cost.** Bundling `HarnessError` from `@dispach/core`'s entry point produced a 290 KB bundle. Errors stay recognisable across copies: the runtime identifies a `HarnessError` by a global symbol rather than `instanceof`, so a bundled error keeps its code and hint.
- **Bundle every other runtime dependency**, or commit a `node_modules` that satisfies them. `plugins add` refuses a tree that declares `dependencies` and ships none.
- **Target Node.** Every shipped install (npm, Homebrew, the container, the standalone archives) runs the runtime under Node; Bun runs it only from a checkout. Build with `bun build ./src/index.ts --outfile dist/index.js --target node --format esm`, keep `import()` for heavy SDKs so they load on first use, and add `--splitting` with `--outdir` if you want those in separate chunks.
- **Commit the built entry.** `main` (or `index.js`) must exist in the published tree; a `main` pointing at a gitignored `dist/` is the commonest failure, and `plugins add` names it.
- **Tag each release** so `plugins add --ref` can pin it.

A minimal `package.json` beside the built entry:

```json
{ "name": "dice", "version": "0.1.0", "type": "module", "main": "index.js" }
```

The rules this repository holds itself to apply to a plugin the same way: no network I/O before `runtime.ready`, no install at runtime, no `any`, every error carries a hint, nothing fails silently, and secrets are environment variable names in config, never values. A first-party plugin also keeps brand strings out of its identifiers and imports nothing from core that is not exported.

## Testing a plugin

**Conformance.** `conformance(plugin, { config })` from `@dispach/core/testing` checks the mechanical half of the contract: the shape, a parseable version and range, valid permission kinds, that `setup` survives an empty environment and a workspace that does not exist, that it finishes within the 200 ms budget, and that it registers something. It calls `setup` once into a context that records rather than constructs, so no factory runs and no credential is read. It returns findings and throws nothing, so any test runner works. `plugins add` runs the same suite and refuses on an error-level finding or a range that excludes the host.

Passing means *well-formed*, not safe. It does not check that `resolve()` omits slugs it does not own, that `send()` is idempotent, or that the plugin stays off the network before readiness. Test those yourself.

**The real loader.** `loadPlugins` from `@dispach/core` runs resolution, the range check, config validation and `setup` exactly as an agent load does, and returns the registered factories and any failures. Hand the plugin in as a built-in to skip the import.

**A real agent.** Point a throwaway manifest at the plugin and use the CLI: `validate` prints load failures, `plugins list` shows what loaded, how it was found and what it registered, and `tools` shows the resolved catalogue. Set `DISPACH_NO_BOOTSTRAP=1` and `DISPACH_HOME` to a scratch directory so the run neither installs a background service nor touches your real sandbox.

## A worked plugin

`dice` is a tool provider with one read-only tool, a validated config, and no runtime dependencies.

```ts
// A tool provider plugin: one tool, `roll_dice`, with a validated config.
// Type-only imports: they are erased at build, so the bundle carries no copy of core.
import type { ConfigSchema, Plugin, Tool, ToolProviderFactory } from "@dispach/core"

interface DiceConfig {
    readonly maxSides: number
}

// Structurally a Zod schema's `safeParse`. A Zod schema works here too.
const configSchema: ConfigSchema = {
    safeParse(value) {
        const raw = (value ?? {}) as { maxSides?: unknown }
        const maxSides = raw.maxSides ?? 100
        if (typeof maxSides !== "number" || !Number.isInteger(maxSides) || maxSides < 2) {
            return {
                success: false,
                error: { issues: [{ message: "maxSides must be an integer of at least 2" }] },
            }
        }
        return { success: true, data: { maxSides } satisfies DiceConfig }
    },
}

function rollDice(config: DiceConfig): Tool {
    return {
        spec: {
            slug: "roll_dice",
            provider: "dice",
            summary: "Roll one or more dice and report each face and the total.",
            whenToUse: "The person asks for a random roll, a die result, or a random number in a small range.",
            whenNotToUse: "Anything that needs a secure random value, such as a password or a token.",
            mutating: false,
            trust: "trusted",
            trustReason: "The output is numbers this tool computed; no third party wrote any of it.",
            tags: ["random"],
            parameters: {
                type: "object",
                properties: {
                    sides: { type: "integer", description: `Faces per die, 2 to ${config.maxSides}.` },
                    count: { type: "integer", description: "How many dice. Defaults to 1." },
                },
                required: ["sides"],
            },
        },
        handler(args) {
            const sides = Number(args.sides)
            const count = args.count === undefined ? 1 : Number(args.count)
            // A throw is a failed call: the model sees the message and can retry.
            if (sides < 2 || sides > config.maxSides) {
                throw new Error(`sides must be between 2 and ${config.maxSides}, got ${sides}.`)
            }
            if (count < 1 || count > 20) throw new Error(`count must be between 1 and 20, got ${count}.`)
            const faces = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * sides))
            const total = faces.reduce((sum, face) => sum + face, 0)
            return `Rolled ${count}d${sides}: ${faces.join(", ")} (total ${total}).`
        },
    }
}

const dice: Plugin = {
    name: "dice",
    version: "0.1.0",
    dispachApi: "^0.3",
    configSchema,
    setup(ctx) {
        // `ctx.config` is what `configSchema` returned, so the cast is to a checked shape.
        const config = ctx.config as DiceConfig
        const tool = rollDice(config)
        const factory: ToolProviderFactory = () => ({
            id: "dice",
            async resolve(slugs) {
                // Omit what this provider does not own. Never throw for it.
                return slugs.includes(tool.spec.slug) ? [tool] : []
            },
            async list() {
                return [tool.spec.slug]
            },
            async available() {
                return [{ slug: tool.spec.slug, summary: tool.spec.summary }]
            },
        })
        ctx.defineToolProvider("dice", factory)
    },
}

export default dice
```

What each part is doing:

- `setup` reads only `ctx.config`, builds a value, and registers a factory. No I/O, so it runs in hundredths of a millisecond.
- `resolve` returns the tool only when asked for its slug. The registry hands every provider the whole pinned list, so a provider that threw or returned extras would break agents whose other providers own those slugs.
- `available` lets the model be told the tool exists even where it is not pinned.
- `trust: "trusted"` is declared with a `trustReason`, because a provider tool defaults to `untrusted` and the reason is what silences the load warning. Declare `trusted` only for output nobody outside the runtime wrote.
- `mutating: false` lets the call run beside other reads and be retried; a tool that changes anything must say `true`.
- A handler that throws produces a failed call whose message the model sees. To carry your own code and hint, throw a `HarnessError`.

The manifest that names it, with the plugin's config, the provider selected, and the tool pinned:

```yaml
plugins:
  - spec: ../dice/index.ts      # relative to this manifest
    config: { maxSides: 20 }

tools:
  dialect: nlt
  providers:
    dice: {}                    # names the provider the plugin registered
  pinned: [roll_dice]
```

The tests, under `bun test`:

```ts
import { describe, expect, test } from "bun:test"
import { EventBus, loadPlugins, type ToolContext } from "@dispach/core"
import { conformance, formatFindings } from "@dispach/core/testing"
import dice from "./index.ts"

// The real loader, with the plugin handed in as a built-in so nothing is imported by name.
const load = (config: Record<string, unknown>) =>
    loadPlugins({
        refs: [{ spec: "dice", config }],
        builtIn: { dice },
        agentId: "test",
        paths: { workspace: "/tmp", state: "/tmp/.state", manifest: "/tmp/agent.yaml" },
        env: {},
        bus: new EventBus({ runtimeId: "test" }),
    })

describe("dice", () => {
    test("passes conformance", async () => {
        const result = await conformance(dice, { config: { maxSides: 20 } })
        expect(result.ok, formatFindings(result)).toBe(true)
        expect(result.registered).toEqual(["toolProvider:dice"])
    })

    test("a bad config fails the plugin, with a hint", async () => {
        const { failed, loaded } = await load({ maxSides: 1 })
        expect(loaded).toEqual([])
        expect(failed[0]?.code).toBe("plugin_config_invalid")
        expect(failed[0]?.message).toContain("maxSides must be an integer of at least 2")
    })

    test("resolves its own slug, omits others, and rolls", async () => {
        const { toolProviders } = await load({ maxSides: 6 })
        const provider = toolProviders.dice?.({ dir: "/tmp", env: {}, config: {}, agentId: "test" })
        const tools = (await provider?.resolve(["roll_dice", "exec"])) ?? []
        expect(tools.map((tool) => tool.spec.slug)).toEqual(["roll_dice"])
        expect(await provider?.resolve(["exec"])).toEqual([])

        const context = { signal: new AbortController().signal } as ToolContext
        expect(await tools[0]?.handler({ sides: 6, count: 2 }, context)).toMatch(
            /^Rolled 2d6: \d, \d \(total \d+\)\.$/,
        )
        expect(() => tools[0]?.handler({ sides: 7 }, context)).toThrow("between 2 and 6")
    })
})
```

Loaded by a real agent, from a checkout:

```
$ dispach plugins list ./agent/agent.yaml
  dice  0.1.0    0.04 ms  imported — toolProvider:dice

$ dispach tools ./agent/agent.yaml
1 tool · call format nlt · catalogue 414 tokens, on every turn
  roll_dice  read   trusted    Roll one or more dice and report each face and the total.
                               trusted: The output is numbers this tool computed; no third party wrote any of it.

$ dispach run ./agent/agent.yaml --plain --input "roll two six-sided dice"
The dice say: Rolled 2d6: 5, 2 (total 7).
```

That turn ran against a scripted endpoint that answers the first request with an `ACTION: roll_dice` block and the second with the observation it was sent, so it exercises resolution, the catalogue, the call and the observation without a paid model.

To install it the way `plugins add` would, build the entry and put it in the plugin root:

```
$ bun build dice/index.ts --outfile ~/.dispach/plugins/dice/index.js --target node --format esm
  index.js  2.50 KB  (entry point)
```

With a `package.json` beside it and the manifest naming `dice`, `plugins list` reports the plugin as `installed` rather than `imported`, under both Bun and the Node build of the binary.
