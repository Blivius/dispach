# Tools and phases

An agent's tools are decided when it loads, not discovered while it runs. The manifest names every tool the agent may use, providers resolve those names once, and the resulting catalogue is fixed for the life of the agent instance. Phases then narrow what the model sees at any moment, and skills add a few tools for the length of one turn. Every part of this is shaped by one observation: each extra decision in front of a small model is another place for it to go wrong.

## Pinned, not searched

A provider such as Composio exposes tens of thousands of tools. Letting the model search that catalogue and then call what it found is two-hop reasoning, and small models fail it far more often than they fail a single choice from a short list. So the manifest pins slugs in `tools.pinned` (provider tools) and `tools.local` (built-ins), the registry resolves them at load, and the model only ever chooses among tools that are already in its prompt. `tools.search.enabled: true` is reserved and refused at load with `not_implemented_yet`.

The catalogue is capped by `tools.budget.max` (default <!-- fact:default:tools.budget.max -->24<!-- /fact -->). The two ways to exceed it are treated differently:

- Pinning more slugs than the cap fails the load with `tool_budget_exceeded`. Only the author can decide what to give up.
- One pinned slug expanding into many tools at resolution is a runtime fact. The registry trims, holds `tools.budget.reserveWrite` (default <!-- fact:default:tools.budget.reserveWrite -->6<!-- /fact -->) slots for mutating tools so a large read surface cannot starve the writes, keeps manifest order as priority order, and reports what it dropped as `tool_budget_trimmed`.

Tool groups (`tools.groups`) do not change this. Every grouped slug is still pinned; a group only decides when its tools are in the request. The harness loads a group when the person's message mentions one of its keywords, keeps it for the rest of the session, and the model can load one itself with `tools_load`. `tools_load` lists each withheld group's tool names, and a call to one of them opens its group and runs in the same step, so reaching a held-back tool costs no extra step.

## Providers

`tools.providers` is a map from provider id to that provider's own configuration. The first-party ids are `system` (shell, files and the agent's own settings), `web` (fetch and search), `composio` and `mcp` (remote catalogues); a plugin can register more. Insertion order is priority order. Each provider validates its own block and refuses keys it does not read, because a setting that looks applied and is not is worse than a rejected manifest.

The older scalar form, `tools.provider` with `tools.providerConfig`, still loads with a `tools_provider_deprecated` warning. Setting both forms is refused rather than merged, because merging would give the alias a position in the map nobody wrote, and provider order decides which provider is named first when two claim one slug.

```yaml
tools:
  providers:
    system: {}
    web: {}
  pinned: [file_read, file_write, exec, web_fetch]
  local: [now, memory_write, artifact_read]
```

### How a slug resolves

The built-in provider is consulted first and for both lists, so a remote provider cannot shadow a built-in. `tools.local` is never sent to a remote provider. Every configured provider is then handed the whole `pinned` list and answers with the tools it recognises. Two providers resolving one slug fails the load with `tool_slug_collision`.

A pinned slug that no provider resolved is a warning and the tool is absent; the agent still starts. The commonest cause is a missing credential or a cold cache, not a typo, and refusing to boot made one optional capability an agent that could not start. Before the registry writes its generic "did you mean" message, it asks each provider's `explainUnresolved()`. A provider asked only once every provider has answered can tell an empty cache from a misspelling, so a cold Composio cache says so and names the command that fills it instead of blaming correct slugs. A provider's `resolve()` never throws for a slug it does not know: it is handed slugs that belong to other providers.

At call time the rule is stricter. The registry's `resolve()` throws `unknown_tool_at_runtime` for a slug it never resolved, because silently dropping a call is how a configuration error becomes a model retrying a tool that does nothing. A model that invents a slug gets a repair; reaching the throw means the harness asked for a tool it never loaded.

### Caches and readiness

Nothing may touch the network before `runtime.ready`, so a remote provider resolves from a cache on disk under the agent's directory. After readiness the runtime refreshes the pinned slugs each provider owns and emits `tools.refreshed` with what was fetched, changed and missing. When a refresh finds a pinned tool the agent loaded without, the runtime queues a reload of that agent, which waits for running turns, rather than leaving the tool missing until someone restarts it. `system` and `web` have nothing to fetch; their tools are module constants.

A cold agent is warmed once with `tools <manifest> --warm`, which loads the manifest, builds the providers directly and fetches the pinned slugs without booting. It only refreshes slugs already pinned, so it cannot discover one. Discovery on Composio is `composio_search`, which caches a tool's schema; `config_set` then writes the slug into `tools.pinned`. The current turn can call it straight away, and the reload the edit queues makes it an ordinary pinned tool. There is deliberately no `composio_execute(slug, args)`: it would make every Composio task two hops forever.

## What a tool declares

A tool is a `ToolSpec`: one JSON Schema for its parameters, rendered by the dialect as prose (`nlt`) or passed to the request's `tools` parameter (`native`). A few fields decide how the runtime treats it.

| Field | What it decides |
| --- | --- |
| `mutating` | Mutating calls run alone, in the order the model wrote them; reads in between batch up to `limits.maxParallelTools` (default <!-- fact:default:limits.maxParallelTools -->4<!-- /fact -->). Mutating tools hold the budget's write reservation. |
| `trust` | Whether the output may hold text a stranger wrote. Untrusted output is fenced and taints the turn for the write gate. |
| `policyArg` | Which argument a `tools.policy` pattern matches: `command` for `exec`, `path` for the file tools. Path arguments are normalised first. |
| `whenToUse`, `whenNotToUse` | Routing guidance, rendered in both dialects. |
| `tags` | What a phase's `tag:<name>` entry matches. |
| `alone` | The call must be the only one in its step (`submit_artifact`). |

Two defaults are set in the direction that fails safe. A provider tool with no annotation is `mutating`, because a write mislabelled as a read would run in parallel with others; Composio marks a tool read-only only when it carries `readOnlyHint` and not `destructiveHint`, and the MCP provider applies the same rule. And the registry sets `trust: "untrusted"` on any provider-resolved tool that declares none, since a provider cannot know what its upstream returns. A provider that declares `trusted` without a `trustReason` gets `tool_trust_overridden` at load.

`whenNotToUse` is rendered in `native` too, inside `function.description` beside `whenToUse`. Trimming native to the summary would make a comparison of the two dialects measure the guidance and report it as a property of the dialect. A tool with no `whenNotToUse` gets a visible placeholder and a `tool_missing_negative_guidance` warning rather than invented text.

## The model is told what it was not given

A provider may implement `available()`, listing what it offers. The registry subtracts what was pinned and renders the rest as tools that exist and are not enabled, with an instruction to name the tool and to say it is not permitted rather than that it cannot be done. Under `nlt` this is appended to the catalogue; under `native` it is the only slot-1 block, because the `tools` parameter has nowhere to say what was left out. A catalogue of tens of thousands omits `available()`, which keeps the list a few lines.

Without it, a pinned-down agent is silently less capable than its runtime: asked whether it can search the web, an agent with the web provider unnamed answered that its only route was `curl`. That is why `init` names the `system` and `web` providers even when it pins nothing from them. See [context assembly](context-assembly.md) for where slot 1 sits in the prompt.

## Phases

```yaml
phases:
  triage: { allow: ["tag:read"], entry: true }
  act:    { allow: ["tag:read", "tag:write"] }
```

A phase lists what is visible: slugs, `tag:<name>`, or `*`, and nothing else, so it cannot disagree with `tools.policy` about what a pattern means. A session starts in the phase marked `entry: true`, or else the first declared. Declaring more than one phase registers `phase_set` in every phase, because a phase that omitted it would trap the session there. An `allow` entry matching no resolved tool fails the load, since a phase quietly exposing less than its author wrote shows up turns later as an agent declining work.

The phase is per session and stored with it. `phase_set` takes effect on the next step of the same turn, so `triage`, then `phase_set("act")`, then a write all happen in one turn; deferring the change to the next turn would recreate the two-hop shape phases exist to remove. The catalogue is slot 1 of the cache-stable prefix, so a change invalidates the cached prefix from slot 1 onward for that request. The per-phase catalogue is memoised.

The current phase is named in `phase_set`'s own description, which is rebuilt with each phase's catalogue. It is not in slot 2, the agent's configuration block: slot 2 is memoised per agent and frozen at first use, so two sessions in one process would render each other's phase. `phase_set` also says what each other phase would add, as a count, not as slugs, because listing the hidden write tools would put them back in front of the model. A move emits `phase.changed`.

**What is measured.** The design rationale cites a large gain for small local models, but that figure has no recorded source and this repository has never reproduced it. What `evals/phases/` does record is the cost on a frontier model: on deepseek-v4-pro over 24 tasks, a read-only `triage` catalogue scored 75.0% against 87.5% and then 83.3% for the full catalogue, a drop of 8.3 to 12.5 points, and every extra failure was a task whose right answer was to call nothing. Run-to-run noise on the same arm was 4.2 points, and the small-model arm has not been run. Phases are not free; do not tune them against a frontier endpoint.

## Skills choose themselves

A skill is a folder with a `SKILL.md` and optional scripts. The harness ranks skills against each turn's input with a normalised BM25 score over each skill's name and description, and injects the bodies of the best at most `skills.maxActive` (default <!-- fact:default:skills.maxActive -->1<!-- /fact -->) skills scoring above `skills.threshold` (default <!-- fact:default:skills.threshold -->0.35<!-- /fact -->). Progressive disclosure assumes the model chooses to open a file, and small models do not reliably do that. `whenNotToUse` is not scored: a lexical match on "not for scanned images" would count as evidence for the skill.

A selected skill's scripts become tools for that turn only, named `skill.<skill>.<script>`. They are described inside the skill's own block, after the cached prefix, and layered onto the registry for the turn; they never reach the slot-1 catalogue, which must stay byte-stable. Each takes one optional `args` list of strings and no `env` map, for the same reason `exec` has none. Each is `mutating` and `untrusted`, because nothing can know what a downloaded script writes or prints. When `skills.trusted` is set, a skill outside it is still selected and its body read, but its scripts are documentation only.

## Built-in and runtime tools

| Tool | Where it comes from |
| --- | --- |
| `now`, `memory_write`, `memory_forget`, `artifact_read` | `tools.local`, opt-in. A tool nobody asked for still costs catalogue tokens. |
| `phase_set` | Registered when more than one phase is declared. |
| `tools_load` | Registered when a turn withholds a tool group. |
| `exec`, `file_read`, `file_write`, `file_edit`, `glob`, `grep`, `config_read`, `config_set` | The `system` provider, pinned. |
| `web_fetch`, `web_search`, `web_map`, `web_crawl` | The `web` provider, pinned. |
| `composio_search`, `composio_connect`, `composio_workbench` | The `composio` provider's meta tools. |
| `<server>__<tool>` | The `mcp` provider, namespaced per server. |
| `delegate`, `ask_agent`, `handoff`, `submit_artifact` | Teams and delegation; see [multi-agent work](multi-agent.md). |
| `image_generate` | The `media` block. |

`memory_write` has no file argument: the runtime picks the target from the workspace, because choosing a file would be a second decision on every save. See [workspace and memory](workspace-and-memory.md).

How a call is parsed, batched and repaired is in [the step loop](step-loop.md). Whether it may run at all is in [security and trust](security-and-trust.md).

## From manifest to catalogue

```mermaid
flowchart TB
  subgraph load["At load"]
    direction LR
    M["agent.yaml"] --> R["Resolve pinned slugs"] --> C["Catalogue in slot 1"]
  end
  subgraph step["Each step"]
    direction LR
    PH["Phase filter"] --> G["Hold back unloaded groups"] --> SK["Add skill scripts"]
  end
  load --> step
```

| When | Stage | What happens |
| --- | --- | --- |
| At load | Resolve | The built-in provider resolves first, then each provider resolves its pinned slugs from disk. An unresolved slug is a warning, and the tool is left out. |
| At load | Catalogue | Default trust is applied and the catalogue is trimmed to its budget. Tools a provider offers but nobody pinned are listed as not enabled. Slot 1 is then fixed. |
| Each step | Phase filter | The session's phase narrows the catalogue, and `phase_set` and `tools_load` are added. |
| Each step | Groups | Tool groups the conversation has not loaded are held back. |
| Each step | Skill scripts | The active skill's scripts are added for this turn. |

The exhaustive field rules are in the [manifest specification](../../../docs/02-SPEC-MANIFEST.md), and the provider contract (`resolve`, `refresh`, `available`, `explainUnresolved`) is in the [plugin API specification](../../../docs/03-SPEC-PLUGIN-API.md). Configuration is in [tools, skills, and plugins](../guides/tools-skills-and-plugins.md).
