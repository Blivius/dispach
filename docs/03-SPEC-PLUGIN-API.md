# Plugin API specification

Plugins are how Dispach varies. Core ships the loop, the context manager, the SQLite
store, and the chat-completions transport; every channel, tool provider, model transport, media
provider, route and cross-cutting behaviour arrives as a plugin, including the first-party
ones. If a first-party package needs something the plugin API can't express, the API is
wrong and gets fixed. No private back doors.

**Writing a plugin in 0.2.0 needs a repository checkout.** The plugin types (`Plugin`,
`PluginContext`, `Middleware`, `conformance()`) live in `@dispach/core`, a private workspace package
that is not published. The one npm package, `dispach`, exports only the HTTP client
(`dispach/client`) and the event types (`dispach/wire`). A published plugin entry point is planned,
not shipped. Every `import … from "@dispach/core"` on this page is a **checkout import**: it resolves
inside this repository's workspace and nowhere else.

---

## The contract

```ts
// checkout import: @dispach/core is a workspace package, not on npm
import type { Plugin, PluginContext } from "@dispach/core"

export default {
  name: "telegram",
  version: "0.1.0",
  dispachApi: "^0.4",
  permissions: [
    { kind: "network", hosts: ["api.telegram.org"] },
    { kind: "env", vars: ["TELEGRAM_BOT_TOKEN"] },
  ],
  configSchema: TelegramConfig,          // zod schema, optional
  async setup(ctx) {
    // `(id, factory)`, not an object. The id is the `type` a manifest's `channels[]` entry names.
    ctx.defineChannel("telegram", (channel) => new TelegramTransport(channel))
  },
} satisfies Plugin
```

| Field | Required | Notes |
| --- | --- | --- |
| `name` | yes | Unique within one agent's `plugins:` list (the loader checks each agent's list on its own). A collision fails that plugin's load: it is skipped with a warning and the agent starts without it (see *Loading*). |
| `version` | yes | Semver. Reported in `plugin.loaded` events. |
| `dispachApi` | yes | Semver **range**. On mismatch the host refuses the plugin, naming both versions and the range; it is skipped with a warning and the agent starts. |
| `permissions` | no | Declarative. Advisory in v1: recorded, surfaced, unenforced. |
| `configSchema` | no | Zod schema. Manifest `config` is validated against it before `setup` runs. |
| `setup` | yes | Runs once for each agent that names the plugin, and again when that agent is reloaded or adopted into a running server. **Must not await network I/O.** |

### The setup contract

`setup()` registers capabilities. It does not do work.

- Budget: **200 ms**. The loader times each plugin and emits `plugin.slow` past the budget.
- No network calls. Connect in the channel's `start()`, which runs after readiness.
- No filesystem walks beyond your own package.
- Throwing fails *your plugin's* load, named: it is skipped with a warning on `agent.warnings` and
  the agent starts without it (see *Loading*). That is the correct behaviour for a genuine
  misconfiguration and the wrong behaviour for a transient failure. Do not throw on anything you
  could retry later, because a skipped plugin stays skipped until the next boot.

---

## PluginContext

The shipped surface, and the whole of it. There is no lifecycle-hook API: a plugin observes the
runtime through `use({ onEvent })` or `events.on`.

```ts
interface PluginContext {
  // registration
  defineChannel(id: string, factory: ChannelFactory): void
  defineToolProvider(id: string, factory: ToolProviderFactory): void
  defineModelTransport(api: string, transport: ModelTransport): void
  defineMediaProvider(name: string, factory: MediaProviderFactory): void
  defineScriptRunner(runner: ScriptRunner): void
  use(middleware: Middleware): void
  defineRoute(route: PluginRoute): void

  // ambient
  readonly config: unknown          // validated against configSchema
  readonly agentId: string
  readonly paths: { workspace: string; state: string; manifest: string }  // workspace is the manifest's directory; state is `.dispach` under the runtime's dir
  readonly env: EnvSource            // the agent's .env under the real environment (the real one wins)
  readonly logger: Logger            // warn and error become agent.warning (16.5); debug and info go nowhere
  readonly events: Pick<EventBus, "on">   // subscribe only; emit is core's
  readonly files?: AgentFiles        // open the agent's own files through this; always set by the runtime
}
```

**`files` is how a plugin opens anything in the agent's directory** (21.55). It is also on
`ToolContext`, `ToolProviderContext` and `ChannelFactoryContext`; optional in the type, set by the
runtime every time, so write `context.files ?? plainFiles`. Without `confine` it is `node:fs`. With
`tools.providers.system.confine` it refuses a link one of the agent's commands could have planted
that leads outside the places they can write, and opens the file it checked, so nothing swapped in
between is followed. A refusal is a `HarnessError` with code `link_leads_outside` (`isLinkRefusal`);
a loader that treats an unreadable file as missing must let it through or report it, never swallow
it. Opening the path `files.real()` returns with `node:fs` brings the race back. It differs from
`node:fs` in a few ways: `mkdirSync` always makes parents, `readdir` always returns typed entries,
`removeSync` ignores a missing path and removes a link rather than its target, `existsSync` throws a
refusal, and `replaceSync` writes beside the file and renames it over. An embedder's
`LoadedManifest` may leave `files` out; `Agent.create` derives it from the manifest.

**`logger` is how a plugin reports a failure that happens after `setup`.** `warn` and `error` are
emitted as `agent.warning` on the plugin's agent, with the message prefixed by the plugin's name;
`fields.code` and `fields.hint`, when they are strings, become the warning's `code` and `hint`, so a
plugin's failure has the shape a core one has. `debug` and `info` are discarded. Earlier releases
handed every plugin a logger that discarded everything, because no host passed one.

**Prefer `use({ onEvent })` to `events.on` for watching.** The runtime filters an `onEvent` watcher to
its own agent's events and drops it when the agent is disposed or replaced; nothing unsubscribes an
`events.on` handler, so after a reload the old one keeps observing.

Two departures from the shape this document first described, both deliberate.

**`define*` takes an id and a factory rather than a spec object.** The id is what a manifest
*selects* (a `tools.providers` key names a provider id, the scalar `tools.provider` being a deprecated alias, and a `channels[]` entry names a `type`), so
registration and selection are the same namespace, and naming a plugin stays separate from granting
what it offers. The factory is what already existed: `ChannelFactory` and `ToolProviderFactory` are
the seams `Runtime.create` took before plugins existed, and a plugin registering one means core's wiring
did not change at all. A spec object would have been a second description of the same thing.

**`defineScriptRunner` is unkeyed**, because there is nothing for a manifest to choose between: a
process can be started or cannot. Last registration wins.

`brand` is not exposed. Nothing needed it, and hard rule 3 makes a brand string in a plugin a
liability rather than a convenience.

### Not built yet

| Point | Status |
| --- | --- |
| `defineStore` | Deferred with the Postgres driver (open item O.5). The `Store` interface exists; nothing has needed to register one. |
| `defineSkillSource` | Deferred. Skill sources resolve through `lib/sources.ts` in the CLI, which is a fetch a person triggers rather than something an agent boots with. |
| `defineTools` | Deferred. `tools.local` covers the built-ins and a plugin wanting to add tools registers a provider, which is the same capability with a name a manifest can select. |

Each is absent rather than stubbed. A `define*` that records something nothing reads is the shape
this repo keeps finding (declared vocabulary with no consumer), and it reads to an author as a
capability that exists.

---

## Resolution

A `plugins:` entry resolves in one of three ways, and never by installing anything (hard rule 5).

1. **A built-in registry, keyed by the specifier a manifest writes.** `@dispach/channel-telegram`
   resolves to the copy the host already bundles, with no import at all.
2. **The host's plugin root**, `~/.dispach/plugins/<name>/`, where `plugins add` puts one. A bare
   name (no separator) resolves to that directory and the entry its `package.json` names in `main`,
   defaulting to `index.js`.
3. **A module import** for anything else: a relative path, resolved against the *manifest's*
   directory rather than the working directory, or a package name resolved from beside the agent.

The order is not arbitrary and neither end can move. The registry is first because a host's own
bundled copy must always win: a vendored directory shadowing `@dispach/channel-telegram` would load
a second copy of a package already inside the binary, which is `instanceof`'s failure one layer up.
The import is last because it is the only lookup that can reach a `node_modules` an operator
installed themselves.

`LoadedPlugin.lookup` records which one answered (`registry`, `installed` or `import`), and
`plugins list` prints it beside the commit an installed plugin was fetched at. With one lookup
"which code is loaded" was derivable from the manifest; with three it is not, and a plugin shadowed
by a same-named bundled one would otherwise be invisible.

A directory that exists and cannot be entered is a **refusal** (`plugin_entry_missing`), never a
fall-through to the import. The import would report `cannot find module <name>`, which sends a
reader to a package registry when the problem is a half-fetched directory two paths away. A `main`
pointing outside its own directory is refused for the same reason `root.ts` resolves before
comparing.

The plugin root is supplied by the **host** (`RuntimeOptions.pluginRoot`) and never derived in core.
One module owns every sandbox path (`cli/src/lib/sandbox.ts`), precisely so a test can redirect it;
a caller that computed its own once wrote three agents into the author's real home directory. Ten
object literals have to pass it, which is the shape this project has lost a field to six times, so
`packages/cli/test/boundaries.test.ts` asserts that every `Runtime.create` and `agentPluginSupply`
call site names it. Absent, the lookup simply does not happen and behaviour is what it was before.

The registry is not an optimisation. A module imported both statically and dynamically makes
`bun build --splitting` emit its exports twice and the bundle stops parsing with `SyntaxError:
Duplicate export`, which `bun test` walks straight past because tests import source and the failure
is in the bundle. The CLI statically imports the first-party packages to register them, so a loader
that also `import()`ed them by name would produce a binary that fails to start. The registry keeps
each module imported exactly one way.

**A plugin-supplied channel type or provider id is checked where it is constructed, not when the
manifest loads.** `loadManifest` does not know which channel types and provider ids exist, because
the plugins that define them have not run yet. `buildChannels` and `buildProviders` check each one
after the plugins have registered, and degrade what they cannot build to a warning rather than
refusing the agent. Every surface (`serve`, `validate`, `run`) therefore makes one pass over a
manifest, and no surface can refuse a plugin-supplied type before the plugin that supplies it is
imported (`packages/cli/src/serve.ts`).

`packages/cli/test/serve.test.ts` holds that end to end: a two-field plugin defining one channel,
loaded by the real binary. First-party channels reach the runtime from the CLI's own table rather
than through the plugin path, so without that test `defineChannel` would have no in-tree consumer,
and a public API with no caller is a public API that is wrong for as long as it has none.

### One self-contained bundle

**An installed plugin is one directory with a runnable entry and nothing to resolve.** That is the
rule the whole install mechanism is built on, and it is what makes it small enough to be worth
having: nothing installs dependencies, ever, so the npm install and the container (where `dispach`
declares no `dependencies` at all, only `ink` and `react` as optional ones for the terminal UI) load a
plugin exactly as a checkout does.

`plugins add` is what keeps it true. A fetched tree that declares runtime `dependencies` and ships no
`node_modules` is refused by name (`plugin_not_self_contained`) before anything is renamed into place
or written to a manifest. A committed `node_modules` clears the check: vendoring the dependencies is
a perfectly good way of being self-contained, and refusing a tree that already has what it declares
would be refusing the thing being asked for.

The corollary for an author: **publish the built entry file.** A source checkout whose `main` points
at a `dist/` that is not committed is the commonest failure, and `plugins add` names it as itself
rather than as a missing module.

### `plugins add | list | remove`

```
dispach plugins add <agent> <owner/repo | url | local path> [--ref <tag>] [--name <name>]
dispach plugins list <agent>
dispach plugins remove <agent> <name>
```

`add` fetches with git into `<pluginRoot>/<name>.partial`, verifies it there, renames it into place,
and only then writes the `plugins:` entry through `manifest/edit.ts`, the one manifest writer. That
order is the point: a manifest naming a plugin that will not load **does not load**, so an `add`
that wrote the entry first would brick the agent and report success, with the command that undoes it
reachable only by hand-editing YAML. This is the recorded `skills install` failure exactly.

The verification is `conformance()` from `@dispach/core/testing`: the same suite the plugin's own
author runs, rather than a second definition of "well-formed" living in the CLI. It calls `setup`
once into a void, so nothing is constructed and no credential is read. Two things it warns about are
**refusals** at install time, because the loader refuses them at boot: a `dispachApi` range that does
not admit this host, and anything the suite reports as an error.

Reading the declarations runs the plugin's module scope, and `add` says so out loud. There is no way
around it (what a plugin declares *is* its default export), and a second place to declare it would
be a second thing to keep in step. The disclosure names the plugin, its version, the resolved commit,
the host range, everything `setup` registered, and every permission declared, with the sentence that
`permissions` is advisory in v1. A plugin declaring nothing gets that said too, because "declares no
access" read as a boundary is worse than no list at all.

**What git costs, stated rather than discovered.** No version resolution and no integrity check: a
bare spec is whatever that branch points at today. `--ref` pins a tag or a commit and the resolved
commit is recorded in `.origin.json` beside the code, so `plugins list` can answer "which code is
loaded". The `dispachApi` gate is a **compatibility** check and not an authenticity one: nothing
here verifies who published what. npm specs are what would buy real integrity, and they are out of
scope: a registry fetch plus a tar extractor, and a change to decision 11.237's one npm name that is
worth its own decision rather than a side effect.

`.git` is dropped from an installed plugin. A skills source is a working copy that `sources update`
re-clones; a plugin directory is a vendored artefact that `.origin.json` describes, and leaving a
checkout there invites a `git pull` that moves the code out from under the recorded commit with
nothing reporting it.

**There is no plugin registry file**, and that is deliberate. `sources` needs `sources.json` because
a source is machine-level and nothing else records it; a plugin is selected by each agent's own
`plugins:` block, so the manifest *is* the registry and a second list would be the drift this
project keeps paying for. What lives beside the code is provenance, not selection.

`remove` drops the manifest entry always, and deletes the directory only when no other sandbox agent
names it. The directory is machine-level: deleting it while another agent named it would break that
agent at its next start, with the damage done by a command somebody ran about a *different* agent.
So it is named rather than deleted, the same call `remove` makes about two directories sharing one
manifest id.

### Loading

**A plugin that will not load is a warning, and the agent starts without it** (0.1.3). Whatever it
would have supplied is, by definition, something the agent did not have a minute earlier either, so
refusing to start turned one deleted directory or one version skew into a dead agent. The detail
lands on `agent.warnings`, `validate` prints it, and `plugins list` names it. Whatever
*selected* the capability reports separately: a `channels[].type` it would have registered degrades
to a broken channel, a `tools.providers` entry is named as unregistered, and the pinned slugs that
provider would have answered for are named as unresolved. Cause and cost, rather than one or the
other.

Registrations are **staged and merged only once `setup` returns**. A plugin that registered a
channel and then threw would otherwise leave that channel behind: a partially loaded plugin, which
is a worse state than an absent one because nothing outside can tell the difference. A failed
plugin also does not reserve its `name`, so a working plugin is never refused for colliding with one
that is not there.

Loading happens **once per agent**, before that agent's manifest is validated. That ordering is
forced: `loadManifest` checks the `tools.providers` keys and a channel `type` against the ids the host can
supply, and once plugins exist half of those ids come from the manifest itself. The refs are read
from a shallow header parse, which needs no credentials and expands no environment: a plugin spec
is a package name, never a secret.

---

## Extension points

### Channel

**This section described an interface that does not exist** for as long as it has been here: a
`ChannelSpec`/`Channel` pair with `capabilities.maxMessageLength` and `ctx.inbound(event)`, none of
which is in `packages/core/src/channels/channel.ts`. Rewritten against the real one in 0.1.3,
because it is what the second channel gets written from. `channels/channel.ts` is the authority for
the transport shapes below; `ChannelFactory` and `ChannelFactoryContext` are in
`runtime/channels.ts`.

```ts
type ChannelFactory = (context: ChannelFactoryContext) => ChannelTransport

interface ChannelFactoryContext {
  readonly agentId: string
  readonly dir: string                              // the agent's directory
  readonly env: EnvSource                           // the agent's .env under the real one (real wins)
  readonly config: Readonly<Record<string, unknown>> // the entry minus id/type/enabled/allowFrom
  readonly id: string                               // the entry's id; report it back verbatim
  readonly files?: AgentFiles                       // the agent's files, see PluginContext.files
}

interface ChannelTransport {
  readonly id: string        // === context.id
  readonly type: string      // === the name passed to defineChannel
  readonly limits: ChannelLimits
  start(host: ChannelHost): Promise<void>
  stop(): Promise<void>
  send(message: OutboundMessage, signal?: AbortSignal): Promise<SendResult>
  typing?(recipient: string, thread?: string): Promise<void>
  webhook?(delivery: WebhookDelivery): Promise<WebhookOutcome>
  reset?(): Promise<void>                // forget the session; the next start pairs again
  readonly alwaysAllow?: readonly string[]   // senders admitted whatever allowFrom says (the paired account owner)
}

interface ChannelLimits {
  readonly maxMessageChars: number
  readonly idempotentSend: boolean
  readonly minSendIntervalMs?: number
  readonly attachments?: boolean    // send() can carry OutboundMessage.attachment
  readonly voiceNotes?: boolean     // an audio/* attachment is sent as a voice note
}

interface ChannelHost {
  receive(message: RawInbound): void
  status(status: "starting" | "connected" | "disconnected" | "error", detail?: string): void
  status(status: "needs_input", detail: string | undefined, input: ChannelInput): void
  error(detail: ErrorDetail): void
}

type SendResult =
  | { readonly ok: true; readonly providerMessageId?: string }
  | {
      readonly ok: false
      readonly retryable: boolean
      readonly error: ErrorDetail
      readonly retryAfterMs?: number
    }
```

Inbound arrives by calling `host.receive(raw)` with a `RawInbound`: `peerId`, `text`,
`receivedAt`, and optionally `providerMessageId`, `senderHandle`, `senderName`, `senderId`,
`senderKind`, `thread`, `group`, `audio` and `images`. Core adds
the `channelId`, `channelType` and `sessionKey`.

**Rules for channel authors:**

- **`id` and `type` must be the ones you were given.** `id` is `context.id` and `type` is the name
  passed to `defineChannel`; a transport that disagrees is refused at load
  (`channel_transport_mismatch`). Both are read elsewhere as facts: `id` becomes the channel segment
  of every session key this channel produces, and `type` is what `GET /v1/agents/:id` and the
  `serve` banner report. TypeScript cannot make this check for a plugin (by the time a factory runs
  it is plain JavaScript), and the first third-party channel to run put the literal text
  `echo (undefined)` on the banner and left the documented `type` absent from the wire.
- **`start(host)` returns once *running*, not once connected.** Awaiting a first successful poll or
  a completed pairing makes a provider outage an unbootable runtime, and an orchestrator watching
  `/v1/ready` would restart the process into the same outage. Report progress through
  `host.status()`; `/ready` deliberately flips before channels connect.
- **A polling or reconnecting loop must never exit on its own.** Catch everything, back off, report
  on the first failure and periodically after that, and let only `stop()` end it. A loop that throws
  and returns leaves a process that is running, reports nothing and receives nothing forever.
- **`limits.idempotentSend` is `false` unless the provider deduplicates on a key you supply.**
  `false` is the honest default: the outbox reports a recovered in-flight delivery as `uncertain`
  rather than claiming exactly-once it cannot deliver. `true` without provider support converts a
  visible ambiguity into a silent duplicate, which is strictly worse.
- **`send` classifies its own failures.** Only the transport knows the provider's taxonomy: a 429
  and a 503 are `retryable`, "chat not found" and "blocked by the user" are not. Wrong in the safe
  direction costs a few attempts; wrong the other way abandons a message that would have gone
  through. Return `retryAfterMs` when the provider names a wait.
- **Do not chunk in `send`.** The outbox chunks at *enqueue* against `maxMessageChars`, because a
  delivery's identity is derived from its content and re-splitting later would produce different
  keys for the same reply and stop the deduplication working.
- **Never throw from an inbound handler.** Report through `host.error` and drop.
- **`allowFrom` is applied by core before your handler is invoked, and is inbound-only.** It confers
  nothing on outbound delivery; conflating the two produces a confusing "chat not found" class of
  failure. Validate the identifier against the system that issues it: a handle that cannot exist
  matches nobody, and everything downstream is then correct behaviour applied to a wrong fact.
- **`needs_input` carries its payload or it is refused.** `status("needs_input", detail, input)` is
  a separate overload for that reason, and the hub refuses a payload-free one from a JavaScript
  plugin too, keeping the previous state, because recording it would turn a channel that is waiting
  into one that looks broken. `issuedAt` is the runtime's and is always present, since a rotating QR
  nobody can tell is expired reads as a broken scanner rather than an old picture.
- **`enabled: false` means your factory is never called.** Reading a token in the factory is
  therefore fine; doing work there is not. A factory that refused for a missing token would make
  switching a broken channel off impossible, which is the one thing `enabled: false` is for.

### Tool provider

Registered with `defineToolProvider(id, factory)` and selected by a `tools.providers` key.
`tools/types.ts` is the authority; the shapes below are copied from it, trimmed of docstrings.

```ts
type ToolProviderFactory = (context: ToolProviderContext) => ToolProvider
// context: { dir, env, config, agentId, providers?, mediaProviders?, files? }; see "Local tools" below

interface ToolProvider {
  readonly id: string
  resolve(slugs: readonly string[]): Promise<readonly Tool[]>   // omits what it does not own; never throws for that
  list?(): Promise<readonly string[]>                           // only for a nearest-match suggestion
  refresh?(slugs: readonly string[], signal?: AbortSignal): Promise<ToolProviderRefresh> // after ready, never before
  available?(): Promise<readonly ToolAvailability[]>            // what exists unpinned, one line each
  explainUnresolved?(slugs: readonly string[]): ConfigError | undefined
  refused?(): readonly RefusedTool[]                            // found by the last resolve, not loadable
  stop?(): Promise<readonly string[]>                           // from Runtime.stop; reaps what it owns
}

interface Tool {
  readonly spec: ToolSpec
  readonly handler: (args, context: ToolContext) => Promise<string> | string  // the observation; throw = failed call
  readonly trustOf?: (args) => Trust                           // per-call trust; can only lower it
  readonly workdirOf?: (args, context: ToolContext) => string | undefined  // where this call would act, for an approval
}

interface ToolSpec {
  slug: string
  provider: string              // which provider resolved it; named in a resolution failure
  summary: string               // one line: what it does
  whenToUse: string
  whenNotToUse?: string         // optional in the type, required by the catalogue: absent warns, naming the slug
  parameters: ToolParameters    // a JSON Schema object at the top level
  tags: readonly string[]       // matched by phases.*.allow as tag:<name>
  mutating: boolean             // serialises, holds reserved write slots, never retried
  trust?: Trust                 // the registry defaults a provider tool to "untrusted"
  trustReason?: string          // why "trusted" was declared; silences the warning
  escalates?: true              // widens what the agent may do: once tainted, a rule does not authorise it (21.36)
  policyArg?: string            // which argument a tools.policy pattern matches; `url` and `pattern` are matched whole
  policyArgIsPath?: true        // ...matched normalised, so ../ cannot walk past a path rule
  mayBeEmpty?: readonly string[] // text arguments where "" is a value; elsewhere blank is "not given"
  alone?: true                  // must be the only call in its step (since 0.2.0)
  personal?: boolean            // acts as the agent's owner (since 0.2.0)
}
```

There is no `execute` on the provider and no `search`: a resolved `Tool` carries its own `handler`,
and the executor calls that. Discovery inside a catalogue is a tool the provider offers
(`composio_search`), never a provider method the loop calls.

**`workdirOf` is for a tool whose call can act somewhere other than its usual directory.** It returns the
absolute path, or `undefined` when the call acts at home (for `exec`, the agent's workspace root). The
runtime asks it only when a person is about to be asked, before the call runs, and shows the answer beside
the matched argument as `workdir` ([wire spec](04-SPEC-WIRE.md#approvals)). It must be quick, change nothing
and not throw. It is a function where `policyArg` is an argument's name, because the answer is often not an
argument: `exec` starts where the conversation's last command ended. No rule matches it, so a
`tools.policy` pattern means the same thing in every directory.

**`personal` is for a tool that acts as the person the agent belongs to**: their mailbox, their
connected accounts. A turn that does not act for the agent's assigned owner is not offered one, and a
call naming one anyway is refused with `tool_personal` and a `tool.gated` event (`reason: personal`).
That covers another member asking, a delegation from their agent, a stand-in, and a channel sender
who is not in the assignment's `channelIds`. An unassigned agent, and a turn with no person (the
operator, a schedule), are unaffected. Composio sets it on every tool. MCP sets it for a server
declared `personal: true`.

**`alone` is for a tool that reports on what other calls return.** Several calls may share a step
and run in order, so a model can write a call and its report in one message and submit an answer
invented before the result existed: a subagent did exactly that in `eval:subagents`. Asked for beside
other calls, an `alone` call is refused (`tool_not_alone`, a `tool.gated` event) and the others run;
the observation says to call it again on its own. `submit_artifact` sets it.

**An unknown slug is reported at load, naming it, but `resolve()` is not where that happens.**
Silently dropping dead slugs is the exact failure that starves write tools and produces "tool not
found" at runtime instead of at load, so the registry diffs what came back against what was asked
for and names every missing slug at once with the nearest match, as an `agent.warning`. The agent
still starts without those tools: a cold remote cache is the common cause, and the refresh after
readiness heals it (`packages/core/src/tools/registry.ts`). A phase whose `allow` names a tool
that did not resolve is the exception: `phase_allow_unmatched` refuses the agent, cold cache or not.

`resolve()` therefore **omits** a slug it does not own rather than throwing. It has to: the registry
hands every provider the whole pinned list, so a remote provider is routinely asked about slugs a
local one owns. Throwing there refuses a manifest in which nothing is actually wrong.

`explainUnresolved()` is the seam for a provider that knows something the registry cannot: that its
cache is cold, say, rather than that the slug is a typo. It is consulted **only** once a slug is
still missing after every provider has answered, and returning `undefined` falls through to the
generic nearest-match failure. Return a reason only while it is the better explanation: a provider
that blames its cache forever turns every future typo into a misleading message.

`refused()` (since 0.2.0) is for a slug the provider **found** and could not load, most often a
schema `parametersFromJsonSchema` cannot represent. `resolve()` leaves the tool out and lists it here
with the error's detail; the registry warns `tool_schema_unsupported` by name and field, does not also
report it as missing, and tells the model it is unavailable rather than asking for it to be pinned.
One upstream schema change then costs one tool, not every reload of every agent that pins it.

A field's `type` may be a list of scalar types (`["string", "number", "boolean"]`), JSON Schema's own
spelling for a union of plain values, mapped from `anyOf`/`oneOf` of scalars or a `type` list.
The native dialect sends it unchanged; NLT names every type; coercion keeps a value already of a listed
type as written and otherwise tries the non-text types in order. A union with a list or an object in
it, `allOf`, `not`, `$ref`, or a variant carrying its own constraint is still refused.

Treat `whenNotToUse` as required even though the type does not: a spec without one renders a visible
placeholder and the registry warns. If you have nothing to say, say what the adjacent tool is for
instead.

### Model transport

Registered with `defineModelTransport(api, transport)` and selected by
`model.<role>.api`:

```ts
interface ModelTransport {
  optionsSchema?: ConfigSchema            // validates model.<role>.options at load
  capabilities?(resolved, config): ModelCapabilities      // what this transport makes true
  warnings?(config, field): ErrorDetail[]                 // what it adjusts, shown at load
  create(context: ModelTransportContext): ModelProvider   // no network: runs before ready
}

interface ModelTransportContext {
  id: string                              // "<api>:<role>"
  field: string                           // "model.main", for errors that name a field
  config: ModelRoleConfig                 // the whole role, id and sampling included
  options: unknown                        // options after optionsSchema
  env?: EnvSource
  fetch?: FetchLike
  retry?: RetryPolicy
  onRetry?(info): void                    // emit model.retry through this
  onUsageUnsupported?(info): void
  planCredentials?: PlanCredentials       // the signed-in ChatGPT plan; only a local host offers it (decision 18.3)
}
```

Core ships `chat-completions`, registered the same way. A host may also supply transports
directly (`RuntimeOptions.modelTransports`), which is how the CLI hands every agent
`bedrock-converse` without a `plugins:` entry. An unknown `api` refuses the load; so do `options`
the transport's schema rejects.

Two harness-only fields reach a transport on `ChatMessage` and are its to act on or ignore:
`cacheBreakpoint: true` marks where the cache-stable prefix ends (after the static slots, and at the
active skill), and `thinking` carries signed thinking blocks on an assistant call when
`capabilities.thinking` is `anthropic`. A transport that produces signed thinking emits a
`{type: "thinking_block", block}` chunk when a block completes, beside the `reasoning` deltas it
streams; the loop replays them for the rest of the turn. `chat-completions` never sends `thinking`,
and sends `cacheBreakpoint` only as Anthropic's `cache_control` markers, only for an OpenRouter base
URL serving an `anthropic/claude*` model (`sendsCacheControl`, decision 14.119); every other endpoint
gets neither field.

Implement one only for a genuinely different wire protocol (Bedrock's Converse; later a native
Messages-API adapter). Not for a different vendor on the same protocol: that's a base URL. A
transport may carry a heavy dependency, since it lives outside core, but it `import()`s it on the
first call, so boot never pays for it.

### Media provider

Registered with `defineMediaProvider(name, factory)` and selected by
`media.transcription.provider`, `media.image.provider` or `media.speech.provider`:

```ts
interface MediaProviderFactory {
  optionsSchema?: ConfigSchema                  // validates media.<section>.options at load
  create(context: MediaProviderContext): MediaProvider   // no network: runs before ready
}

interface MediaProvider {
  transcribe?(audio: AudioInput, signal: AbortSignal): Promise<Transcript>          // {text, durationS?}
  generateImage?(request: ImageRequest, signal: AbortSignal): Promise<GeneratedImage> // {bytes, mimeType}
  synthesize?(request: SpeechRequest, signal: AbortSignal): Promise<SpokenAudio>       // media.speech
}
```

One contract with optional halves, because real backends come in sets. Core ships `openai`
(any endpoint with `/audio/transcriptions` and `/images/generations`); `media-aws` registers `aws`
(Amazon Transcribe streaming, Nova Canvas). An unknown name, a provider lacking the half its
section needs, or options its schema rejects refuses the load. The runtime owns the deadline and
the metering, so a provider only answers.

**On a channel.** A transport puts a voice note on `RawInbound.audio` as `{mimeType, durationS?,
sizeBytes?, fetch(signal)}`: the bytes are fetched only if the note is transcribed, which happens
after `allowFrom`, so a stranger's audio is never downloaded. Photos go on `RawInbound.images` as
`[{sizeBytes?, fetch(signal)}]`, fetched on the same terms: the runtime asks first whether the model
reads images, then reads at most five, each capped and typed by its bytes as `POST /messages`
`images` are, and sends them with the turn. A refusal is a reply to the sender and an
`agent.channel.error`, never silence. A transport that can send a file
declares `limits.attachments` and reads `OutboundMessage.attachment` (`{path, mimeType}`, with `text`
as its caption); for one that does not, the outbox names the file in the reply instead. A tool
produces such a file by calling `ToolContext.attach({path, mimeType})`.

### HTTP route

A plugin that needs to answer HTTP (an A2A endpoint, a provider's callback)
declares a route rather than reaching for the server:

```ts
interface PluginRoute {
  method: "GET" | "POST"
  path: string                       // below the mount; "/" is the mount itself
  capability: Capability | "open"    // read | chat | write | admin | peer, or open
  root?: string                      // also answer here while exactly one hosted agent declares it
  handler(request: { request: Request; url: URL; path: string; caller: PluginCaller }): Promise<Response>
}
type PluginCaller =
  | { kind: "operator" } | { kind: "key"; keyId: string; label: string } | { kind: "anonymous" }
```

It is mounted at `/v1/agents/<agentId>/plugins/<plugin name>/<path>`, so the plugin's `name` must be a
lowercase slug; an invalid path or a route declared twice fails the plugin's `setup`, which is a
warning like any failed plugin rather than an agent that will not start. **The gate is the one every
first-party route has**: the server authenticates the caller, checks the declared capability (403), and
answers an agent the key does not reach exactly as a missing one (404), all before the handler runs.
The handler receives a *caller*, never the credential. Routes are rebuilt with the agent, so a reload
changes them and a stopped agent answers none.

`peer` is the capability for a remote agent's key: no first-party route asks for it, so a key minted
with `can: ["peer"]` reaches a plugin route that declares it and nothing else: it cannot start a
trusted turn through `POST /messages`. A route that throws answers `500 plugin_route_failed`, naming the
plugin. `root` exists for `/.well-known/agent-card.json`, which a peer looks for at the host root; a root
path that two agents claim is answered by neither, because it cannot say which one it means.

A channel whose inbound text comes from another agent sets `RawInbound.senderKind: "agent"`: the text
is fenced as untrusted and the turn acts for nobody, the treatment an agent sender gets everywhere.

### Local tools

There is no separate local-tool shape. A built-in tool is the same `Tool` a provider resolves
(`{spec, handler, trustOf?}` from `tools/types.ts`), selected by `tools.local`. Same catalogue, same
budget, same phase rules as provider tools. A plugin that wants to add tools registers a provider
(`defineTools` is in *Not built yet*, as are `defineStore` and `defineSkillSource`).

A **tool provider factory** receives `{ dir, env, config, agentId, providers?, mediaProviders? }`. `providers` is every
factory the runtime builds agents with, handed over so a provider whose tools edit the manifest
(`config_set`) can have a `tools.providers` edit checked by the providers themselves before it is
written: the same check the TUI, the web app and `PATCH /config` make (decision 14.24). A factory must
construct without network I/O, which is what makes building one to validate its config safe.

**`ctx.pinTools?.(slugs)`** (since 0.2.0) is for a tool that has just added slugs to `tools.pinned`
(`config_set` does). Slugs a provider resolves from what it already holds, with no network call, become
callable on the next step of this turn and are re-rendered into the catalogue. It returns those slugs,
and the agent queues a reload for when the turn ends, so the rest work from the next message. It is
absent where no turn can take them.

**`ctx.meter?.({provider, operation?, unit, units})`** (since 0.2.0) reports what one call spent at a
third party, in that party's own unit (`credits`, `requests`). The runtime emits it as a `tool.usage`
event with the acting participant, so an embedder bills a user's web spend the way it bills
`model.result`. The executor supplies it on every call; the web provider meters each search, scrape,
crawl and map.

**`ctx.actingParticipant`** is who the turn acts for: `{ id, name?, via: "api" | "channel", onBehalfOf? }`, or
`null` for a schedule, a peer agent, an in-process team handoff or the operator. A cross-member
delegation carries the person who asked the coordinator, who stays accountable; a
stand-in's turn carries the real sender as `id` and the absent owner as `onBehalfOf`. Every tool receives it, local and
provider alike. The runtime stamps it from the surface the turn arrived through; nothing the model
writes reaches it. A tool that calls an embedder's API forwards it (a header, say) so the embedder
can authorise the person as well as the agent. Optional in the type so a plugin's own test fixture
keeps compiling, and absent reads as `null`. `04-SPEC-WIRE.md` has the table of which turn gets
what, and how a key is bound to a participant.

---

## Middleware

**One first-party plugin uses it, and only for `onEvent`:** `trace-otlp` registers a watcher and no
wrap point. Recorded rather than left to be discovered: this runtime's own name for a declaration
with no consumer is the `includeHistory` shape, and the cost of one is that its types assert a
contract nothing has ever exercised. The four wrap points are covered by tests in `packages/core`;
what has no in-tree caller is a *plugin* that registers one, which is the same gap `defineChannel`
had until 0.1.1 and which was worth exactly one sentence then too.

The wrapping shape, not before/after events. Wrapping permits retry, substitution, and
short-circuit; events permit only observation. Events are derived from the wrap points, so
nothing is lost by choosing wrapping.

```ts
interface Middleware {
  name: string
  wrapTurn?(ctx, next: () => Promise<TurnMiddlewareResult>): Promise<TurnMiddlewareResult>
  wrapContext?(ctx, next: () => Promise<readonly ContextBlock[]>): Promise<readonly ContextBlock[]>
  wrapModelCall?(ctx, next: () => Promise<StepResult>): Promise<StepResult>
  wrapToolCall?(ctx, next: () => Promise<ToolResult>): Promise<ToolResult>
  onEvent?(event: AnyEvent): void
}
```

Three departures from the shape first sketched here, each found by building it.

**`wrapModelCall` wraps a step, not an `AsyncIterable<ChatChunk>`.** A stream that has already been
partially consumed cannot be replayed, so a middleware over the chunk stream could observe a 429 and
do nothing about it, and the canonical use would have been unimplementable. `next()` re-runs the whole
request. The cost, stated: a middleware here cannot transform individual deltas, so a redaction
belongs in `wrapContext`, before the prompt is sent, which is the only place one is reliable anyway.

**`wrapTurn` returns `{text, reason, steps}`, not a whole `TurnResult`.** A short-circuited turn ran
nothing, so it appended nothing and spent nothing; letting a plugin fabricate the rest would put
invented token counts and message lists in the store.

**`wrapContext` returns blocks and core re-derives the rest**, and recomputes every block's token
count from its content rather than trusting what came back. A middleware that rewrites content and
leaves the count alone is the obvious mistake, and its consequence is invisible: the budget, the
pressure gauge and every compaction decision downstream would be arithmetic on a number that stopped
being true.

### Where the seams sit, and the safety property

`wrapToolCall` wraps the **policy decision as well as the execution**. So a middleware that
short-circuits *refuses* a call and can never grant one, because granting means calling `next()` and
`next()` is the policy engine. An approval middleware can only narrow what runs. That is a fact
about where the seam sits rather than about a plugin author being careful, and it makes middleware
approval a *second* gate rather than a replacement for `tools.policy`, with the answer being the
intersection.

Composition is manifest order, outermost first. Given plugins `[a, b]`:

```
a.wrapTurn( b.wrapTurn( core.turn ) )
```

### What middleware is for

| Use | Hook |
| --- | --- |
| Redact PII before it reaches the model | `wrapContext` |
| Retry on 429 with backoff | `wrapModelCall` |
| Swap to a fallback model on failure | `wrapModelCall` |
| Require approval for mutating tools | `wrapToolCall` |
| Per-tenant rate limiting | `wrapTurn` |
| Cost accounting | `wrapModelCall` + `onEvent` |
| Export traces to OTel | `onEvent` |

### Rules

1. **Always call `next()`** unless deliberately short-circuiting, and when short-circuiting
   return a well-formed result, never `undefined`.
2. **Never mutate the context argument.** Return a new array from `wrapContext`.
3. Respect `ctx.signal`. A middleware that ignores cancellation makes stop unreliable.
4. Errors propagate. Do not swallow. If you handle an error, return a valid result and
   record why.
5. `onEvent` is fire-and-forget, must not throw, and must not block. Anything slow goes on
   a queue you own. A throw is caught, reported as an `agent.warning`, and the event still reaches
   every other watcher: one plugin's broken observer must not stop the runtime reporting to
   everybody else's. Watchers see only their own agent's events.
6. **`onEvent` never receives `model.chunk`.** Per-token frames are opt-in per subscriber, and a
   watcher that gets them by default would put an envelope, a timestamp and a call through every
   installed middleware on every token of every reply. A plugin that genuinely wants tokens
   subscribes for itself: `context.events.on("model.chunk", handler)`, where an exact subscription
   *is* the opt-in, or `context.events.on("*", handler, { chunks: true })` for everything. That is
   why this is an absence rather than a `wantsChunks` field: the capability is already reachable
   through the API a plugin has, and declaring a second way to ask for it would be vocabulary with
   nothing behind it.

**What is enforced.** A middleware returning `undefined` is a named failure rather than a silently
empty result: short-circuiting is legitimate and returning a fabricated result is how it is spelled,
but returning nothing at all is a forgotten `return`, and without the check it surfaces as an empty
reply or a prompt with no blocks, confusing symptoms that name nothing. "Never mutate the context
argument" is **documentation**: freezing would cost real time on the hot path and the argument
objects hold references a deep freeze would break.

### Shipped examples

`retryMiddleware` and `approvalMiddleware` are exported from `@dispach/core` rather than printed
here, because an example nobody runs is an example that rots. For a plugin built only on `onEvent`
and `logger`, read `packages/trace-otlp` (`docs/26-SPEC-TRACES.md`). The two middlewares are constructed by a caller (an
embedder, or a plugin that wants them), never switched on by a manifest: middleware that appeared
without anybody naming it would be the opposite of what the plugin list is for.

### Short-circuit example

```ts
const approvals: Middleware = {
  name: "approvals",
  async wrapToolCall(ctx, next) {
    if (!ctx.tool.mutating) return next()
    const ok = await requestApproval(ctx.tool.slug, ctx.args)
    if (ok) return next()
    return {
      callId: ctx.intent.callId,
      slug: ctx.tool.slug,
      ok: false,
      output: `${ctx.tool.slug} was not approved, so nothing ran.`,
      error: {
        code: "denied_by_approval",
        message: `${ctx.tool.slug} was not approved.`,
        hint: "A person was asked and declined. Do not retry the same call.",
      },
      latencyMs: 0,
      bytes: 0,
      truncated: false,
      trust: "trusted",          // the refusal is the runtime's own text
    }
  },
}
```

The denial returns a well-formed `ToolResult` (every required field, and an `error` with a `hint`),
so the agent sees an honest observation and can adapt, rather than an exception that kills the turn.
It is `approvalMiddleware` in `plugins/builtin.ts`, cut down; that one also races the turn's signal.

---

## Permissions vocabulary

Declarative in v1. Recorded at load, surfaced by `dispach plugins` and in the
`plugin.loaded` event. Not enforced.

```ts
type Permission =
  | { kind: "network"; hosts: string[] }
  | { kind: "env"; vars: string[] }
  | { kind: "fs"; paths: string[]; mode: "read" | "write" }
  | { kind: "exec"; commands: string[] }
  | { kind: "store"; tables: string[] }
```

Shipping the vocabulary now means enforcement later is not a breaking change. Plugin
authors who declare accurately today get grandfathered; those who don't will have to
scramble. That trade is stated in the README.

**The honest position, printed in the README verbatim:**

> Dispach plugins run in-process with full privileges. The `permissions` block is
> documentation, not a sandbox. Install plugins you trust, the same way you treat any npm
> dependency. Real isolation requires separate processes or V8 isolates, both of which cost
> the startup time and simplicity this project exists to preserve. If you need to run
> untrusted plugin code, run the whole agent in a container and treat that as the boundary.

---

## Authoring checklist

- [ ] `dispachApi` range is accurate and narrow
- [ ] `setup()` does no network I/O and returns under 200 ms
- [ ] `configSchema` covers every field, secrets referenced by env var name
- [ ] Every tool declares `whenNotToUse`
- [ ] `resolve()` omits slugs it does not own, and explains a cold cache through `explainUnresolved()`
- [ ] A channel transport reports the `id` and `type` it was given
- [ ] `send()` sends one message once: no chunking and no retry, because the outbox owns both
- [ ] Middleware calls `next()` and respects `ctx.signal`
- [ ] `onEvent` never throws and never blocks
- [ ] Permissions declared honestly
- [ ] `bun test` passes against `@dispach/core`'s plugin conformance suite

**For distribution.** These are what `plugins add` checks, so checking them yourself is cheaper:

- [ ] The published tree has a runnable entry: `main` (or `index.js`) is **committed**, not built
      from a `dist/` that is gitignored
- [ ] No runtime `dependencies`, or a committed `node_modules` that satisfies them
- [ ] One ES module: no bare `require`, no unresolved import, nothing to install
- [ ] A tag per release, so `--ref` can pin it

Core ships `@dispach/core/testing` with `conformance(plugin)`. It returns findings and throws
nothing, because a plugin author's test runner is theirs: a suite that assumed one would be
unusable by most of them.

**It checks the mechanical half only, and says so in its own docstring**: the shape, the version
range, the setup budget, that `setup` registers something and survives an empty environment with a
workspace that does not exist. It does **not** check that `send()` leaves chunking and retries to the outbox, that `resolve()`
omits a slug it does not own, or that the plugin avoids the network. Those are properties of code the
suite calls once, under conditions a conformance run does not create. Passing means *well-formed*,
not safe. A suite advertised as proving more than it does is worse than none, because it invites the
belief that passing means the plugin is bounded by what it declared.

Every first-party plugin runs it: `packages/cli/test/plugin-conformance.test.ts`, which walks
`BUILT_IN_PLUGINS` in `packages/cli/src/lib/providers.ts`: the five channels (`channel-a2a`, `-slack`,
`-teams`, `-telegram`, `-whatsapp`), `media-aws`, `model-bedrock`, the four tool packages
(`tools-composio`, `-mcp`, `-system`, `-web`) and `trace-otlp`. It lives there because the CLI is the
package that imports them all. `packages/core` may not (hard rule 2), and a
package asserting against itself would only ever check itself.

**`plugins add` runs it too**, which is the useful half of it being assertions rather than a test
file: an install verifies with exactly the suite the author ran, and there is no second definition
of "well-formed" in the CLI to drift from this one. Two of its *warnings* become refusals there, and
only there (a `dispachApi` range that does not admit this host, and any error-level finding),
because installing is not the same as testing. Running the suite against a newer host than you
support is a normal thing for an author to do; writing a `plugins:` entry the loader will refuse at
boot is an agent that will not start, reported as a success.
