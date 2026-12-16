# Tool providers

A tool provider supplies a catalogue of tools that an agent's manifest pins by slug. The runtime asks it for those slugs once, at load, and the model only ever chooses among the tools that came back. A provider is never searched at runtime: if a catalogue is too large to pin from, the provider offers a search *tool* (Composio's `composio_search`), and the loop never calls a search method of its own.

Writing a provider needs a checkout of this repository. The types on this page come from `@dispach/core`, a private workspace package that is not on npm; the published `dispach` package exports only the HTTP client and `./wire`. Packaging the provider as a plugin (`name`, `dispachApi`, `setup`, permissions, how a manifest loads it) is covered in [Writing a plugin](writing-a-plugin.md), and how plugins fit together in [Extending Dispach](README.md).

## The life of a catalogue

Nothing may touch the network before `runtime.ready`. A provider whose catalogue lives somewhere remote therefore resolves from a cache on disk during boot and catches up after readiness.

```mermaid
flowchart LR
  A["factory(context)"] --> B["resolve(pinned)<br/>from disk"]
  B --> C["runtime.ready"]
  C --> D["refresh(pinned)<br/>network"]
  D --> E["reload if a pinned<br/>slug became available"]
```

| Method | When it runs | Network |
| --- | --- | --- |
| factory | Each time the agent loads, including every reload | No |
| `resolve(slugs)` | At load, and for slugs pinned mid-turn by `config_set` | No |
| `available()` | At load, to tell the model what exists unpinned | No |
| `explainUnresolved(slugs)` | At load, only if a pinned slug is still missing after every provider answered | No |
| `refused()` | At load, right after `resolve` | No |
| `refresh(slugs, signal?)` | After `runtime.ready`, detached; and on `POST /v1/agents/:id/tools/refresh` | Yes |
| `list()` | For a "did you mean" suggestion, and after a refresh to decide whether to reload | No |
| `stop()` | Once, from `Runtime.stop` | Up to you |

Only `id` and `resolve` are required. A provider with nothing remote (the first-party `system` and `web` providers build their tools from module constants) omits `refresh`, and the runtime skips it.

## Registering a provider

A plugin registers a factory under an id. The id is what a manifest's `tools.providers` map selects.

```ts
setup(context) {
    context.defineToolProvider("catalog", (provider) => new CatalogProvider(provider))
}
```

The factory receives a `ToolProviderContext` and returns a `ToolProvider` (both in [`tools/types.ts`](../../../packages/core/src/tools/types.ts)):

| Field | What it holds |
| --- | --- |
| `dir` | The agent's own directory. Put a cache here, never under `process.cwd()`. |
| `env` | The agent's environment: its `.env` layered under the real one, which wins. Values, so read the variable a config field names. |
| `config` | The provider's block from `tools.providers.<id>`, verbatim. |
| `agentId` | The agent being built. |
| `providers`, `mediaProviders` | Every registered factory, for a provider whose tools edit the manifest and need to validate an edit. Most providers ignore them. |

Three rules hold for the factory.

1. **No network.** It runs inside boot, and `validate` builds providers too.
2. **Validate the config and refuse what you do not read.** Throw a `ConfigError` with a `hint` and a `field` such as `tools.providers.catalog.url`. A setting that looks applied and is not is worse than a refused one. A secret is always an environment variable *name* in the config, never a value.
3. **A refusal does not stop the agent.** A factory that throws is reported on the agent's warnings (your error's own detail when it is a `HarnessError`, otherwise `tool_provider_failed`), the agent starts without the provider, and the slugs it would have served are reported as unresolved. An id nobody registered is `tool_provider_unknown`, handled the same way.

## Resolving slugs

The registry consults the built-in tools first, then each configured provider in manifest order, and hands **every provider the whole `tools.pinned` list**. So `resolve` sees slugs that belong to other providers, and it must:

- Return one `Tool` per slug it owns and **omit** everything else. Never throw for an unknown slug and never substitute a near match.
- Answer from what it already holds. `resolve` runs at boot.
- Expect a slug it shares with another provider to fail the load with `tool_slug_collision`. Namespacing slugs (MCP uses `<server>__<tool>`) avoids that.

A pinned slug that nothing resolved is a warning, not a load failure: the tool is absent and the agent starts. Before the registry writes its generic nearest-match message, it asks each provider's `explainUnresolved()`. Return a `ConfigError` only while you know something the registry does not, typically that your cache is empty. Once the cache holds anything, return `undefined`, because a missing slug is then a typo and the nearest match is the better message.

`refused()` is for a slug you found and could not load, most often a schema the runtime cannot represent. Leave the tool out of `resolve`, list it here with its error detail, and the registry warns `tool_schema_unsupported` by name and tells the model the tool is unavailable. One bad upstream schema then costs one tool.

`available()` returns one line (`slug`, `summary`) per tool you offer, pinned or not. The model is told about the unpinned ones, so it can say "I can't do that yet, and pinning this would let me" instead of "I can't do that". Omit it if your catalogue is too large for that to be useful. It only runs for a provider the manifest names, which is why naming a provider with nothing pinned is still worth doing.

## What a tool declares

A `Tool` is a `spec`, a `handler`, and optionally `trustOf`. The spec fields:

| Field | Notes |
| --- | --- |
| `slug` | Unique across the catalogue. Matched tolerantly: `Send_Email`, `send email` and `send-email` are one slug. |
| `provider` | Your provider's id. Named in resolution failures. |
| `summary`, `whenToUse` | One line each. Both dialects render both. |
| `whenNotToUse` | Optional in the type and expected in practice. A tool without it gets a visible placeholder and a `tool_missing_negative_guidance` warning. If there is nothing to say, name the adjacent tool. |
| `parameters` | A JSON Schema object at the top level. `parametersFromJsonSchema` converts an upstream schema into the subset the runtime can express. |
| `mutating` | Mutating calls run alone and in order, hold the budget's write reservation, and are never retried. If you cannot tell, say `true`: a write mislabelled as a read runs in parallel with others. |
| `tags` | What a phase's `tag:<name>` entry matches. |
| `trust`, `trustReason` | See below. |
| `policyArg`, `policyArgIsPath` | Which argument a `tools.policy` pattern matches, and whether it is a path to normalise first. |
| `mayBeEmpty` | Text arguments for which an empty value is a value, such as a file's contents. For every other argument a blank value counts as not given. It is never sent to the model's endpoint, and `minLength: 0` in the schema does not have this effect. |
| `alone` | The call must be the only one in its step. For a tool that reports on other calls' results. |
| `personal` | The tool acts as the agent's owner (their mail, their accounts). A turn that does not act for the owner is not offered it. |

### Trust and the write gate

`trust` says whether a tool's output may contain text a stranger wrote. Leave it out: the registry sets `"untrusted"` on every provider-resolved tool that declares nothing, because a provider cannot know what its upstream returns. The verified example below declares nothing and both its tools load as `untrusted`.

Untrusted output is fenced as data before the model reads it, and it taints the turn. The fence is advisory; the **write gate** is what holds. Once any untrusted result has landed in a turn (a failed call counts, since its error message can carry upstream bytes), a call to a `mutating` tool needs explicit authorisation. What happens without it is `tools.untrusted.onMutate`:

| `onMutate` | A tainted mutating call |
| --- | --- |
| `refuse` (default) | Refused with `tool_gated_untrusted` and a `tool.gated` event, unless a `tools.policy` allow rule names the call |
| `confirm` | Asked of an approver when one is reachable, refused otherwise |
| `allow` | Runs |

A blanket `policy.mode: allow` is the absence of a rule and does not authorise anything here. A tool that is both mutating and untrusted taints the turn with its own first call, so its second call in the same turn is gated unless an allow rule names it; the runtime warns `tool_gated_after_first_use` at load.

Declare `trust: "trusted"` only for output your code composed (a sentence like "Saved note 3"), and give a `trustReason`. Without a reason the registry warns `tool_trust_overridden` on every boot. `trustOf(args)` can lower trust for one call and never raise it. The full model is in [Security and trust](../concepts/security-and-trust.md#the-write-gate).

## How input arrives

The model's arguments are coerced against your schema before your handler runs, under both dialects ([`tools/coerce.ts`](../../../packages/core/src/tools/coerce.ts)). Keys match ignoring case and separators, `"3"` becomes `3` for an integer field, `yes` becomes `true`, a comma list becomes an array, an enum value matches case-insensitively, and a field the schema gives a `default` is filled in. An empty string counts as omitted. What coercion will not do is guess: a missing required field, an unknown key or an unconvertible value is a field error.

Field errors never reach your handler. If any call in a step fails coercion, nothing in that step runs, and the model gets exactly one repair attempt that names each field and how to fix it. In the worked example the model sent `{"Query": "printer", "limit": "3"}` and the upstream received `{"query":"printer","limit":3}`.

So the handler can rely on types and required fields. It still owns meaning: an id that does not exist, a date in the past. Report those by throwing, below.

## Running a call

A handler returns the observation text, or throws.

```ts
handler: async (args, context) => { ... return "Closed T-17." }
```

`context` is a `ToolContext`. The fields a provider uses most:

| Field | Use |
| --- | --- |
| `signal` | Aborts on the turn's cancellation **or** this call's timeout. Pass it to every request you make. |
| `deadlineMs` | How long the harness waits for this call (`limits.toolTimeoutMs`, default <!-- fact:default:limits.toolTimeoutMs -->120000<!-- /fact --> ms). |
| `actingParticipant` | Who the turn acts for, or `null` for a schedule, a peer agent or the operator. Forward it to an upstream that authorises people. |
| `callId`, `turnId`, `sessionKey`, `agentId` | For tracing a write back to the turn that made it. |
| `meter` | Report third-party spend (`{provider, unit, units}`), emitted as `tool.usage`. |
| `attach` | Send a file the tool produced with the reply. |

The executor races your handler against `signal`. Nothing can kill a handler, so one that ignores the signal is abandoned: the call is reported as `tool_timeout` (or `tool_cancelled` when the turn was stopped) and your promise keeps running with nobody waiting for it. If a handler owns an operating-system resource, a child process above all, finish its cleanup inside `deadlineMs` and release anything left over in `stop()`. A cancelled call's side effects still happened, and the `tool_cancelled` hint says so.

Reads in one step run concurrently up to `limits.maxParallelTools`; a mutating call runs alone. An observation longer than the manifest's `context.observationMaxTokens` (unset, a quarter of the window, between 2,000 and 32,000 tokens) is cut to its head and tail with a visible marker, so size reference output against that budget rather than returning everything.

### Failing with a hint

Throwing is a failed call, not a crashed turn: the error becomes the observation and the turn continues. Throw a `ToolError` (or any `HarnessError`) with a `code` and a `hint`. The executor keeps both, matching by a marker rather than `instanceof`, so it works even when your package carries its own copy of core. A plain `Error` becomes `tool_failed` with a generic hint.

The model reads the message and the hint, so write the hint for it: say whether retrying can help. "The service refused these arguments; the same call will fail again" stops a retry loop that "request failed" would start.

## Phases and policy

Your tools take part in phases and policy like any other.

- **Phases** filter the catalogue per conversation phase. A `phases.<name>.allow` entry is a slug, `tag:<name>` matching your `tags`, or `*`. An entry that matches nothing in the resolved catalogue fails the load with `phase_allow_unmatched`, which has a sharp edge for a cached provider: while the cache is cold your tools are not in the catalogue, so a phase naming them (by slug or tag) refuses the agent. Fill the cache before adding such a phase.
- **Policy** rules are `slug` or `slug(pattern)`. The pattern matches the value of the argument your spec names in `policyArg`, with `*` as a wildcard, and evaluation is deny, then allow, first match wins. Name a `policyArg` for any tool whose calls are worth narrowing; set `policyArgIsPath` when it is a filesystem path, so `../` cannot walk past a rule. A rule cannot address a content field by name (`x(command:...)`, `x(path:...)`): that form is refused at load.

In the worked example, `allow: ["ticket_close(T-*)"]` is what let a `ticket_close` run after an untrusted `ticket_search` result had tainted the turn. Without it the call was gated. Phases are described in [Tools and phases](../concepts/tools-and-phases.md).

## The cache, refresh and warming

A remote provider keeps a cache under `context.dir` and reads it in the constructor or in `resolve`. Key it on the upstream's identity (the URL, at least), so pointing the provider somewhere else makes the old schemas unknown rather than silently served. Write it to a temporary file and rename it into place, so a crash leaves the previous cache.

After `runtime.ready` the runtime calls `refresh(slugs)` with the pinned slugs your provider resolved plus any nobody resolved. It is detached: a failure, or a throw, leaves the agent serving what it resolved from disk and emits `tools.refreshed` with `ok: false` and the error. Return:

| Field | Meaning |
| --- | --- |
| `fetched` | How many of the requested slugs you now have |
| `missing` | Requested slugs you do not have. With several providers, a slug another provider serves is fine to report here |
| `changed` | Slugs whose schema differs from what the cache held |

After a successful refresh the runtime calls `list()`. A pinned slug that `list()` now returns and the agent loaded without queues a reload of that agent, which waits for running turns. That is how a cold agent heals on its first `serve` with no manual step: in the verified run the boot warned `catalog_cache_cold`, the refresh fetched both tools, and the agent reloaded with them. Without `list()` nothing heals until a restart.

On demand, `POST /v1/agents/:id/tools/refresh` (admin) runs the same refresh with a 60-second signal and reloads only if what the agent serves changed.

`tools <manifest> --warm` fills a cache without booting, but it builds only the providers bundled with the binary. Pointed at a manifest whose provider comes from a plugin, it cannot warm it today; use the refresh after readiness or the endpoint above.

## Configuring it in a manifest

```yaml
plugins:
  - ./plugins/catalog/index.js    # the built entry, relative to this manifest's directory
tools:
  dialect: native
  providers:
    catalog:                      # the id passed to defineToolProvider
      url: https://tools.example.com
      tokenEnv: CATALOG_TOKEN     # a variable name; the value lives in .env
  pinned: [ticket_search, ticket_close]
  policy:
    allow: ["ticket_close(T-*)"]
  untrusted:
    onMutate: refuse
```

`tools.providers` is a map, and its order is the order providers are consulted. The older scalar pair `tools.provider` plus `tools.providerConfig` still loads as an alias with a `tools_provider_deprecated` warning; setting both forms is refused. `tools.budget.max` caps the catalogue (default <!-- fact:default:tools.budget.max -->24<!-- /fact -->), so a provider whose slug expands into many tools is trimmed, with slots held for mutating tools. Every field is in the [manifest field reference](../reference/manifest-fields.md).

## Worked example: a remote catalogue

The provider below serves whatever tools an HTTP service lists. The service answers `GET /tools` with `{"tools": [{name, summary, whenToUse, whenNotToUse?, mutating, inputSchema?, policyArg?}]}` and runs a tool on `POST /tools/<name>` with the arguments as a JSON body, answering with the observation as text. Everything the earlier sections describe is in it: config validation, a URL-keyed cache read at boot, cache-only `resolve`, `refused`, `available`, a cold-cache explanation, `refresh` with an atomic write, untrusted-by-default specs, a `policyArg`, and a handler that passes the signal and fails with hints. It imports values from core (`ConfigError`, `ToolError`, `parametersFromJsonSchema`, `BRAND`), so a packaged build bundles them; see [Packaging](writing-a-plugin.md#packaging).

```ts
// catalog-provider.ts: a remote tool catalogue, cached on disk.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
    BRAND,
    ConfigError,
    isHarnessError,
    type Plugin,
    parametersFromJsonSchema,
    type RefusedTool,
    type Tool,
    type ToolAvailability,
    type ToolProvider,
    type ToolProviderContext,
    type ToolProviderRefresh,
    ToolError,
} from "@dispach/core"

/** One entry of the upstream's `GET /tools`. */
interface RemoteTool {
    readonly name: string
    readonly summary: string
    readonly whenToUse: string
    readonly whenNotToUse?: string
    readonly mutating: boolean
    readonly inputSchema?: Record<string, unknown>
    /** The argument a tools.policy pattern should match, if any. */
    readonly policyArg?: string
}

interface Cache {
    readonly url: string
    readonly fetchedAt: string
    readonly tools: readonly RemoteTool[]
}

const FIELD = "tools.providers.catalog"

function readConfig(config: Readonly<Record<string, unknown>>): {
    url: string
    tokenEnv?: string
} {
    const unknown = Object.keys(config).filter((key) => key !== "url" && key !== "tokenEnv")
    if (unknown.length > 0) {
        throw new ConfigError({
            code: "catalog_config_unknown",
            message: `${FIELD} has keys this provider does not read: ${unknown.join(", ")}.`,
            hint: "Accepted keys are url and tokenEnv. Refused rather than ignored, so a setting never looks applied when it is not.",
            field: FIELD,
        })
    }
    const { url, tokenEnv } = config
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) {
        throw new ConfigError({
            code: "catalog_url_invalid",
            message: `${FIELD}.url must be an http(s) URL.`,
            hint: "Point it at the service that answers GET /tools, e.g. url: https://tools.example.com.",
            field: `${FIELD}.url`,
        })
    }
    if (
        tokenEnv !== undefined &&
        (typeof tokenEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(tokenEnv))
    ) {
        throw new ConfigError({
            code: "catalog_token_env_invalid",
            message: `${FIELD}.tokenEnv must name an environment variable.`,
            hint: "Write the variable's name, e.g. tokenEnv: CATALOG_TOKEN, and put the value in .env beside the manifest. A value never goes in the manifest.",
            field: `${FIELD}.tokenEnv`,
        })
    }
    return tokenEnv === undefined ? { url } : { url, tokenEnv }
}

export class CatalogProvider implements ToolProvider {
    readonly id = "catalog"
    readonly #url: string
    readonly #token: string | undefined
    readonly #cachePath: string
    #cache: Cache | undefined
    #refused: RefusedTool[] = []

    /** Construction reads config and disk. It must not touch the network. */
    constructor(context: ToolProviderContext) {
        const config = readConfig(context.config)
        this.#url = config.url.replace(/\/$/, "")
        this.#token = config.tokenEnv === undefined ? undefined : context.env[config.tokenEnv]
        this.#cachePath = join(context.dir, BRAND.stateDir, "catalog.cache.json")
        this.#cache = this.#readCache()
    }

    /** Boot path: answers from the cache only, and omits every slug it does not have. */
    async resolve(slugs: readonly string[]): Promise<readonly Tool[]> {
        const out: Tool[] = []
        this.#refused = []
        for (const remote of this.#cache?.tools ?? []) {
            if (!slugs.includes(remote.name)) continue
            try {
                out.push(this.#toTool(remote))
            } catch (error) {
                // A schema this runtime cannot represent costs that one tool, not the agent.
                if (!isHarnessError(error)) throw error
                this.#refused.push({ slug: remote.name, detail: error.toDetail() })
            }
        }
        return out
    }

    refused(): readonly RefusedTool[] {
        return this.#refused
    }

    async list(): Promise<readonly string[]> {
        return (this.#cache?.tools ?? []).map((tool) => tool.name)
    }

    /** One line per tool, so the model can say what it could have if it were pinned. */
    async available(): Promise<readonly ToolAvailability[]> {
        return (this.#cache?.tools ?? []).map((tool) => ({
            slug: tool.name,
            summary: tool.summary,
        }))
    }

    /** Asked only once every provider has answered and a slug is still missing. */
    explainUnresolved(slugs: readonly string[]): ConfigError | undefined {
        if (this.#cache !== undefined) return undefined // warm: a miss is a typo, let the registry say so
        return new ConfigError({
            code: "catalog_cache_cold",
            message: `Nothing is cached from ${this.#url} yet, so ${slugs.join(", ")} could not be resolved.`,
            hint: `Boot reads ${this.#cachePath} and contacts no server. The refresh after readiness fills it and reloads the agent; to fill it before the first boot, POST /v1/agents/<id>/tools/refresh on a running server.`,
            field: "tools.pinned",
        })
    }

    /** After readiness only. Fetches the catalogue and rewrites the cache. */
    async refresh(slugs: readonly string[], signal?: AbortSignal): Promise<ToolProviderRefresh> {
        const response = await fetch(`${this.#url}/tools`, {
            headers: this.#headers(),
            ...(signal === undefined ? {} : { signal }),
        })
        if (!response.ok) {
            throw new ToolError({
                code: "catalog_unreachable",
                message: `${this.#url}/tools answered ${response.status}.`,
                hint: "The agent keeps the tools it resolved at boot; only the refresh failed. Check the URL and the token variable.",
            })
        }
        const { tools } = (await response.json()) as { tools: RemoteTool[] }
        const before = new Map((this.#cache?.tools ?? []).map((t) => [t.name, JSON.stringify(t)]))
        const names = new Set(tools.map((tool) => tool.name))

        this.#cache = { url: this.#url, fetchedAt: new Date().toISOString(), tools }
        mkdirSync(dirname(this.#cachePath), { recursive: true })
        writeFileSync(`${this.#cachePath}.partial`, JSON.stringify(this.#cache))
        renameSync(`${this.#cachePath}.partial`, this.#cachePath) // a crash leaves the old cache

        return {
            fetched: slugs.filter((slug) => names.has(slug)).length,
            missing: slugs.filter((slug) => !names.has(slug)),
            changed: tools
                .filter((t) => slugs.includes(t.name) && before.has(t.name))
                .filter((t) => before.get(t.name) !== JSON.stringify(t))
                .map((t) => t.name),
        }
    }

    #toTool(remote: RemoteTool): Tool {
        return {
            spec: {
                slug: remote.name,
                provider: this.id,
                summary: remote.summary,
                whenToUse: remote.whenToUse,
                ...(remote.whenNotToUse === undefined ? {} : { whenNotToUse: remote.whenNotToUse }),
                mutating: remote.mutating,
                tags: ["catalog", remote.mutating ? "write" : "read"],
                // No `trust`: the registry defaults a provider tool to "untrusted".
                ...(remote.policyArg === undefined ? {} : { policyArg: remote.policyArg }),
                parameters: parametersFromJsonSchema(remote.inputSchema, {
                    unsupported: (path, keyword) =>
                        new ConfigError({
                            code: "catalog_schema_unsupported",
                            message: `${remote.name}: "${keyword}" at ${path} cannot be expressed.`,
                            hint: "Ask the upstream for a flatter schema, or leave this tool unpinned.",
                        }),
                }),
            },
            handler: async (args, context) => {
                let response: Response
                try {
                    response = await fetch(
                        `${this.#url}/tools/${encodeURIComponent(remote.name)}`,
                        {
                            method: "POST",
                            headers: { ...this.#headers(), "content-type": "application/json" },
                            body: JSON.stringify(args),
                            signal: context.signal, // the turn's cancellation and this call's deadline
                        },
                    )
                } catch (cause) {
                    if (context.signal.aborted) throw cause // a cancelled turn, not a failed tool
                    throw new ToolError({
                        code: "catalog_unreachable",
                        message: `${this.#url} did not answer: ${String(cause)}`,
                        hint: "The service is down or unreachable from this host. Say so rather than retrying in a loop.",
                    })
                }
                const text = await response.text()
                if (!response.ok) {
                    throw new ToolError({
                        code: "catalog_call_failed",
                        message: `${remote.name} failed (${response.status}): ${text.slice(0, 300)}`,
                        hint:
                            response.status >= 500
                                ? "The service failed. Retrying once is reasonable."
                                : "The service refused these arguments. Read its message and change them; the same call will fail again.",
                    })
                }
                return text
            },
        }
    }

    #headers(): Record<string, string> {
        return this.#token === undefined ? {} : { authorization: `Bearer ${this.#token}` }
    }

    #readCache(): Cache | undefined {
        try {
            const cache = JSON.parse(readFileSync(this.#cachePath, "utf8")) as Cache
            // Keyed by URL: pointing the provider elsewhere makes the old schemas unknown.
            return cache.url === this.#url && Array.isArray(cache.tools) ? cache : undefined
        } catch {
            return undefined
        }
    }
}

export default {
    name: "catalog",
    version: "0.1.0",
    dispachApi: "^0.4",
    permissions: [
        { kind: "network", hosts: ["<tools.providers.catalog.url>"] },
        { kind: "fs", paths: ["<state>/catalog.cache.json"], mode: "write" },
    ],
    setup(context) {
        context.defineToolProvider("catalog", (provider) => new CatalogProvider(provider))
    },
} satisfies Plugin
```

Verified against this repository by typechecking the file with the repo's TypeScript configuration and by driving it through a real `Runtime` with a scripted model and a local upstream:

- Cold boot warned `catalog_cache_cold`; the refresh after readiness emitted `tools.refreshed` with `fetched: 2`, and the agent reloaded serving `ticket_search` (read, untrusted) and `ticket_close` (write, untrusted).
- `{"Query": "printer", "limit": "3"}` reached the upstream as `{"query":"printer","limit":3}`.
- With the default `onMutate: refuse`, `ticket_close` after a `ticket_search` result was gated (`tool.gated`, nothing closed). With `allow: ["ticket_close(T-*)"]` it ran.
- `catalog: {url: "ftp://x", retries: 3}` was refused by the factory with `catalog_config_unknown`, and the agent still started.
- Under the CLI, `serve` filled the cache after readiness and `tools` then listed both tools as `untrusted`.

For providers in production, read [`tools-mcp`](../../../packages/tools-mcp/src/provider.ts), which has the same shape with several servers and headers from the environment, and [`tools-web`](../../../packages/tools-web/src/index.ts), which has no cache at all. The binding contract is the [plugin API specification](../../../docs/03-SPEC-PLUGIN-API.md#tool-provider).
