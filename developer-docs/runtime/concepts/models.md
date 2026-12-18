# Models

Dispach drives a model through a role: a named model configuration that a transport turns into a provider the step loop can call. The default transport speaks OpenAI-compatible `/chat/completions`, so any endpoint that implements it works with no provider-specific code. What a base URL and a key cannot tell the runtime (how large the window is, whether reasoning must be replayed, how prompts should be rendered) comes from a capability registry keyed by model id, which a manifest can override field by field.

```mermaid
flowchart LR
    R["model.main (role)"] --> C["Capabilities: registry + overrides"]
    R --> T["Transport (api)"]
    T --> F["Fallback chain"]
    F --> E1["Primary endpoint"]
    F -.-> E2["fallbacks, in order"]
    C --> L["Step loop: budget, replay, rendering"]
```

## Roles

`model.main` is required. Two other names are reserved: `compactor` and `selector`. Both fall back to `main` when absent, and a role that falls back reuses main's provider instance, so an unconfigured role costs nothing.

- **`compactor`** writes the digests that compaction's `collapse` and `reset` stages need. Unlike every other use of the fallback, compaction does not borrow `main` when `compactor` is unset: it writes a mechanical digest instead, because asking the busy main model, mid-turn, on a prompt that is already too large is how a compaction overflows the window ([Compaction and checkpoints](compaction-and-checkpoints.md#digests-and-the-compactor)).
- **`selector`** is reserved and resolved like the others. No runtime path calls it at present; skill and knowledge selection are lexical rankings, not model calls.

Any other key under `model:` is a custom role. Nothing selects one automatically: a schedule, a channel or a sub-agent names it with `role:`, and an HTTP message can name one for a single turn. A typo in a reserved name (`compacter`) is therefore a valid custom role rather than an error, so `validate` warns about any declared role nothing references, and resolving an undeclared role by name throws rather than falling back. `$ref: model.selector` reuses another role's definition.

A cheap `compactor` beside a large `main` is the recommended production shape and usually the largest available cost saving: digests are summarisation, which a small model does well, and they are written exactly when the session is longest. The compactor is sized against its own window, not main's. The span it summarises is fitted to 60% of the compactor's `contextWindow`, so a 32k compactor beside a 1M main model works rather than failing on its first real digest.

## Transports

`model.<role>.api` names the transport. Omitted, it is `chat-completions`.

| `api` | Where it lives | Notes |
| --- | --- | --- |
| `chat-completions` | core | `baseUrl` required, ending at the version segment; the runtime appends `/chat/completions` |
| `anthropic-messages` | core | Anthropic's native Messages API, for prompt caching the compatible endpoint does not offer. `baseUrl` defaults to `https://api.anthropic.com/v1`, `apiKeyEnv` to `ANTHROPIC_API_KEY` |
| `openai-responses` | core | OpenAI's Responses API, with a key (`OPENAI_API_KEY` by default) or a signed-in ChatGPT plan ([guide](../guides/configure-an-agent.md#your-chatgpt-plan-instead-of-a-key)) |
| `bedrock-converse` | `packages/model-bedrock` | AWS Bedrock. `options: { region, profile }`; credentials from the AWS default chain, never the manifest |

A transport is a factory from a role's configuration to a provider, registered with `defineModelTransport` from the plugin API. `chat-completions` is registered the same way rather than special-cased, so there is one path from a role to its provider. Bedrock lives in its own package because core may not depend on the AWS SDK; the CLI and the container image include it, so a manifest needs no `plugins:` entry to use it. Its SDK is imported on the first model call, not at load, which keeps boot free of a large dependency the agent may never touch. Building a provider must not touch the network, since it runs before `runtime.ready`.

An unknown `api` refuses the load (`model_transport_unknown`) rather than falling back to chat-completions, which would send a Bedrock model id to an OpenAI-shaped endpoint and report whatever came back. Each transport validates its own `options` at load. A transport may also adjust capabilities for what it makes true: Claude caches prompts through Bedrock's Converse and through `anthropic-messages`, but not through Anthropic's compatible endpoint, so those two transports set `promptCache` when the manifest has not.

## The capability registry

The registry is a list of glob patterns over model ids (`claude-*`, `deepseek-v4-flash*`), each with a capability row. Resolution picks the most specific match, then the longer pattern, then declaration order, so two identical deployments always resolve the same way. A row records:

| Field | Meaning |
| --- | --- |
| `contextWindow` | The window the prompt budget divides by; also the default for `context.window` |
| `maxOutput` | The most the model may generate; bounds `maxTokens` |
| `nativeTools` | Whether the endpoint implements the `tools` parameter |
| `strictSchema` | Whether `strict` schema conformance is honoured |
| `thinking` | `none`, `anthropic`, `openai` or `deepseek`: what the loop must do with reasoning |
| `promptCache` | `none`, `anthropic`, `openai` or `bedrock`: whether the endpoint acts on the cache breakpoints assembly places |
| `parallelToolCalls`, `vision` | Parallel calls; whether images may be sent (a turn with an image on a model without it is refused with `model_no_vision`) |

The registry is conservative rather than authoritative. Under-reporting a window wastes budget; over-reporting it produces empty replies at `finish_reason: length`, which is far harder to diagnose. An id that matches no row gets an 8,192-token window and a 4,096-token output cap. Anything wrong for your endpoint is one `model.<role>.capabilities` block away from fixed, and only the fields you set are overridden.

Capabilities never choose the tool dialect. They drive reasoning replay, cache-breakpoint placement, the budget and prompt rendering. The dialect is configuration, so behaviour cannot change when someone swaps the model.

`thinking` has four values because the non-`none` cases want opposite things. Anthropic's signed thinking blocks must be replayed with tool results within a turn, or multi-step reasoning degrades with no error. OpenAI-style reasoning is server-side and has nothing to replay. DeepSeek-style `reasoning_content` arrives beside the content and is dropped rather than replayed; collapsing it into `none` would deliver the model's scratchpad as the reply.

### Where a window came from

`validate`, `/status` and `/context` print where each role's window came from, because a guess and a measurement print the same number otherwise:

- `manifest`: `capabilities.contextWindow` was set.
- `registry <pattern>`: a row for this model matched. `registry claude-*` tells you one row is answering for a whole vendor.
- `family <pattern>`: a net under a narrower row matched, so the registry knows the vendor and not this exact model.
- `fallback`: nothing matched. The 8,192 is a floor, not a measurement.

### A local server's loaded size

A local server loads a model with a context of its own choosing, often far below what the model was trained for, and that is the window that binds. `init` reads the loaded size (Ollama's `/api/ps`, llama.cpp's `/props`, LM Studio's `/api/v0/models`, vLLM's `/models`) and writes it to `context.window`. It never writes the model's maximum. A custom endpoint is read the same way.

Ollama reports a size only while the model is loaded. The wizard's check of the model you pick loads it, and so does the console's. With flags nothing is checked, so load it first (`ollama run <model>`) and pass `--measure-window`, or no size is written and there is no warning.

`init` warns when the loaded size is under 16,384 tokens, because a new agent's instructions alone take about 4,300. Ollama defaults to 4,096 on a machine with under 24 GiB of VRAM and cuts a longer prompt with no error: a 6,037-token prompt was read as 2,050 tokens and answered wrongly. llama.cpp and vLLM refuse it with an error; what LM Studio does depends on its context overflow setting. Load the model with more:

| Server | Setting |
| --- | --- |
| Ollama | `OLLAMA_CONTEXT_LENGTH=32768` for the server, then restart it, or the context length in the app's settings |
| llama.cpp | `llama-server -c 32768`, multiplied by `--parallel` if you set it: the slots share `-c`, and one conversation gets one slot |
| LM Studio | `lms load --context-length 32768`, or the context length when loading in the app |
| vLLM | `--max-model-len 32768` |

The written number does not follow the server. After changing the size, set `context.window` to the new one, and raise `context.reserveOutput` with it, up to 8,192. Left at 4,096, the tool definitions take most of it and the agent drops the earlier conversation on every turn, with a `prompt_over_window` warning each time; left above the loaded size, Ollama cuts the prompt again and nothing reports it.

### Floors, ceilings and `model probe`

A request that succeeds at 100,000 tokens proves the window is at least that: a floor. A request refused with an error naming a number proves the window is that number: a ceiling. The two are different claims, and a registry that records floors as facts stays wrong. One shipped row sat at 393,216 tokens, a recorded floor, until a probe saw a larger prompt refused naming 1,048,576, the real window; the agent had been budgeting against 37.5% of it.

`dispach model probe <agent>` asks each configured role's endpoint directly, skipping roles that fall back to main. It reads the endpoint's `/models` listing, sends a `max_tokens` no endpoint can honour so the refusal states the output cap (refused before any token is generated, so billed for nothing), and checks prompt caching with two small calls. `--window` searches for the window by growing a prompt until it is refused; it spends real tokens, so it prints an estimate first. Every finding is labelled floor or ceiling, a ceiling is preferred over any floor, and `--write` records a ceiling in the manifest and refuses a floor.

## Prompt style

`capabilities.promptStyle` decides how authored workspace files are rendered: `delimiters` (`xml`, `markdown`, `plain`), `intensity` (`emphatic`, `neutral`, `soft`), and whether examples and the active skill go in the system or a user message. It is derived from the model id rather than stored on a registry row, because size predicts it and patterns cannot express size: `qwen3.5*` matches a 9B and a 72B model, which want opposite `intensity`.

The derivation reads the parameter count from the id (a mixture such as `8x7b` reads as 7). Below 14B the default is `plain` delimiters and `emphatic` intensity; `claude-*` gets `xml` and `neutral`; `gpt-*` and `o<n>` get `markdown`, `neutral`, and examples and skills in a user message, following each vendor's own advice. Published prompting guidance is written for frontier models and part of it inverts at small sizes. One emphatic framing line ("Follow these rules exactly. They are not suggestions.") moved qwen3.5:9b from 60% to 80% on following all six rules over twenty tasks, while deepseek-chat scored 100% either way (`evals/prompt-style/`). The renderer changes delimiters and structure only, never a sentence. Each field can be overridden on its own; the rendering rules are in the [Workspace specification](../../../docs/07-SPEC-WORKSPACE.md).

## Output limits and reasoning

Two settings sound alike and answer different questions. `context.reserveOutput` (default <!-- fact:default:context.reserveOutput -->4096<!-- /fact -->) is how much of the window the prompt must leave free; it budgets the prompt. `init` writes 8192, or a quarter of the window when that is smaller. `model.<role>.maxTokens` is the cap on what the endpoint may generate. `max_tokens` is absent from the request unless `maxTokens` is set, and when set it is bounded by `maxOutput` and by the window. Unset, the endpoint applies its own default.

They were once wired together, and that is the failure to avoid. A reasoning model bills its thinking to the output budget, and it thinks harder the more it is constrained: on qwen3.5:9b, reasoning grew from 151 tokens unconstrained to 1,778 under six rules, at which point it consumed a 2,000-token ceiling and returned empty content. A budgeting figure used as an output cap becomes a hard truncation that lands on the thinking.

`reasoningEffort` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) is the other lever; it is sent as `reasoning_effort` over chat-completions and omitted when unset. On the same model, `none` answered that six-rule prompt correctly in 2.1 seconds. An endpoint that ignores the parameter says nothing, so verify it by measuring the effect, never by the absence of an error.

A step that ends at `finish_reason: length` with no text ends the turn as an error (`empty_reply_output_exhausted`) rather than an empty success, and its message says whether usage was reported. A reply cut off part-way ends the turn as `truncated`. See [Troubleshooting](../guides/troubleshooting.md#a-reasoning-model-returns-empty-text).

## Token usage and the pressure gauge

Compaction runs on a token estimate, and the estimator is character-based. Measured over a tool-heavy session against a real endpoint, it ran 16 to 20% low: 14,057 estimated against 16,835 charged (`evals/budget/`). The error points toward overflow exactly when the window is tight, because a session under compaction pressure is mostly tool output.

The runtime corrects the estimate from the endpoint's own `prompt_tokens`, as an exponential moving average of the ratio between what it predicted and what it was charged. On the committed run that took the mean error from 14.21% to 2.88%. The correction can only learn from a figure the endpoint actually reported, so `model.<role>.streamUsage` asks for usage in streamed responses; it is on unless set to `false`. Until a figure arrives, `context.pressure` reports `source: "estimated"`, and `corrected` after.

`stream_options` is an OpenAI extension, and some compatible endpoints reject it. A 400 whose body names `stream_options` is retried once without the field, remembered for the life of the provider, and reported as an `agent.warning` with code `model_usage_unsupported`. The match is on the field name, not the status, because a 400 is also what a malformed prompt returns. The downgrade does not consume a retry attempt.

## Dialect

`tools.dialect` decides how the model calls tools: `native` uses the endpoint's function calling, `nlt` writes calls as text the harness parses. The schema default is <!-- fact:default:tools.dialect -->nlt<!-- /fact -->, so a manifest that omits the field behaves as it always has. `init` writes `native` when the registry says the model calls tools natively and `nlt` otherwise, as a literal, so an existing agent keeps its dialect when its model changes. A manifest that asks for `native` on a model the registry does not know to support it is refused at load (`native_tools_unsupported`); set `capabilities.nativeTools: true` if the registry is out of date.

The choice is measured. On the multi-turn harness benchmark (25 tasks, five runs each, fourteen models, `evals/harness/`), native scored at or above NLT on every model. NLT matched it on the Claude models, GPT-6.1 Sol, DeepSeek V4 Pro and Gemini 4 Argon, and fell to 50% on Grok 4.7, 57% on Kimi K3, 60% on Gemma 4 26B-A4B and 68% on GPT-6 Luna. The failure behind the `init` default is a model announcing a call in prose and not making it. Because NLT's protocol is prose the model imitates, read what the model wrote before believing a dialect difference: a defect in the instructions shows up as one.

## Retries, fallbacks and refusals

The `chat-completions` transport makes three attempts by default, retrying network failures and statuses 408, 409, 425, 429, 500, 502, 503 and 504 with capped exponential backoff and jitter, and honouring `Retry-After`. Each retry emits `model.retry`. Retries happen only before the response starts streaming: a retry after output has reached the screen would duplicate it. A missing key is reported as a configuration error, not as an unreachable endpoint.

`model.<role>.fallbacks` lists whole roles (any transport, any provider) tried in order once the primary's retries are spent, when the failure is the endpoint's (unreachable, a 5xx, or 408 and 429) or the account cannot pay. It never moves on for another 4xx the request caused, and never on a 403, which an embedder may use as a budget stop. The primary's capabilities, dialect and window still govern the turn, and `model.fallback` names the model that answered. Field details are in [Configuration](../reference/configuration.md) and the [Agent manifest specification](../../../docs/02-SPEC-MANIFEST.md).

A model, or a guardrail in front of it, that declines ends the turn as an error with code `model_refused` (finish reason `content_filter`, or `refusal` from a transport that reports one). It is not recorded as an answer, because a refusal often has no text and an empty `final` turn is the silent failure. Fallbacks do not apply: a refusal is an answer, not an endpoint failure. How a turn's end reasons reach a caller is in [Turn lifecycle](turn-lifecycle.md).
