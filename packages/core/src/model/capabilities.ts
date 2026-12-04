/**
 * Per-model capability descriptors.
 *
 * A base URL and a key are not enough to drive a model correctly. Anthropic's compat endpoint
 * ignores `strict` on function calls; extended-thinking blocks must be replayed alongside tool
 * results or multi-step reasoning silently degrades; prompt-cache breakpoints are
 * provider-specific. Those are behavioural facts the loop has to know.
 *
 * **Capabilities never choose the tool dialect.** The dialect is config, so behaviour cannot
 * drift when someone swaps the model. Capabilities drive thinking-block replay and
 * cache-breakpoint placement, and nothing else.
 *
 * **This registry is conservative, not authoritative.** It is a shipped default that keeps a
 * misidentified model working badly rather than catastrophically — under-reporting a context
 * window wastes budget, while over-reporting it produces empty responses with
 * `finishReason: length`, which is the failure mode that costs a day to diagnose. Anything
 * wrong for your endpoint is one `model.<role>.capabilities` block away from fixed.
 */

import type { ModelCapabilitiesOverride } from "../manifest/schema.ts"
import { defaultPromptStyle, type PromptStyle } from "./prompt-style.ts"

export interface ModelCapabilities {
    /** Whether the endpoint implements the `tools` parameter and `tool_calls` responses. */
    readonly nativeTools: boolean
    /** Whether `strict` schema conformance is honoured. Anthropic's compat endpoint ignores it. */
    readonly strictSchema: boolean
    /**
     * Reasoning protocol. Not a "does it think" flag — it says what the loop must *do* with
     * reasoning, and the non-`none` cases disagree with each other:
     *
     * - `anthropic` — blocks arrive separately and **must be replayed** alongside tool results,
     *   or multi-step reasoning silently degrades.
     * - `openai` — reasoning is server-side and opaque. Nothing to replay.
     * - `deepseek` — arrives as `reasoning_content`, separately from `content`, and is **not**
     *   replayed. Measured against api.deepseek.com on 2026-08-12: sending it back is *accepted*
     *   rather than rejected, but it buys nothing, and DeepSeek's own guidance for earlier
     *   reasoning models was to omit it. So the loop drops it.
     *
     * The distinction earns a fourth case rather than a boolean: collapsing `deepseek` into
     * `none` would let the model's scratchpad be delivered to the user as the reply, and
     * collapsing it into `anthropic` would replay text the provider never asked for.
     *
     * A separate consequence, and the one that actually bites: on a `deepseek` model, reasoning
     * tokens are billed against the **output** budget. A `max_tokens` too small to cover
     * reasoning returns empty content with `finish_reason: "length"` — verified, not theoretical.
     * `context.reserveOutput` has to be generous enough for reasoning plus the reply.
     */
    readonly thinking: "none" | "anthropic" | "openai" | "deepseek"
    /**
     * Prompt-cache protocol. Assembly marks breakpoints A and B on every request regardless
     * (`ChatMessage.cacheBreakpoint`); this says whether the endpoint acts on them. `bedrock` is
     * Converse's explicit `cachePoint`, placed after each marked message by that transport.
     */
    readonly promptCache: "none" | "anthropic" | "openai" | "bedrock"
    readonly parallelToolCalls: boolean
    readonly contextWindow: number
    /** Max completion tokens. Never derive this from the window — see the note above. */
    readonly maxOutput: number
    /**
     * Whether the model reads images sent with a message. Optional, and absent means no: a turn with
     * an image is refused with `model_no_vision` rather than sent to a model that would drop it or
     * answer as if it saw nothing. Set only on families documented to take images.
     */
    readonly vision?: boolean
    /**
     * Put the turn's own tool trace after the input, as Claude-thinking and Bedrock-caching roles
     * already have it (pilot.15). Set by a transport, never by the registry: it is a fact about how
     * that transport lays out messages. Converse merges a tool result and the restated question into
     * one user message, and GPT-6 on Bedrock read that as a new request and called the tool again
     * until `no_progress`. The same shape was found a third time on every transport — GPT-6 Luna and
     * GLM 5.3 over chat-completions re-issued finished calls until the repeat guard stopped the turn
     * (`evals/harness/runs/baseline-aae8fe4`) — so since 0.2.0 absent means on, for every model.
     * `false` restores the old order (question last, after the observations); `thinking: anthropic`
     * and Bedrock caching ignore it, because both break without it.
     */
    readonly traceAfterInput?: boolean
    /**
     * How authored workspace files are rendered for this model.
     *
     * Derived from the model id rather than tabulated per row, and that is not a shortcut: the
     * registry's patterns cannot express it. `qwen3.5*` matches both `qwen3.5:9b` and
     * `qwen3.5:72b`, and those two want opposite `intensity` values — size is what predicts the
     * inversion, and size is in the id, not in the pattern. See `prompt-style.ts`.
     */
    readonly promptStyle: PromptStyle
}

/**
 * A registry row. Everything in `ModelCapabilities` except the parts that are derived from the
 * model id rather than looked up by it.
 */
export type RegistryCapabilities = Omit<ModelCapabilities, "promptStyle">

export interface CapabilityEntry {
    /** Glob over the model id. `*` matches any run of characters. */
    readonly pattern: string
    readonly capabilities: RegistryCapabilities
    readonly note?: string
    /**
     * Provenance. Set when the values were measured against a live endpoint, with the date —
     * otherwise they came from provider documentation and are a conservative guess. Worth stating
     * explicitly: an unverified row that looks authoritative is how a wrong number survives.
     */
    readonly verified?: string
    /**
     * This row exists to catch ids the registry has not seen, so matching it says nothing about
     * *your* model.
     *
     * The distinction is the whole reason it is here. `deepseek-v4-flash*` is a measured model line;
     * `deepseek-v4*` is a net under it, and a matched net is reported as a **different provenance**
     * (`family`) so a reader can tell "we know this model" from "we know this vendor". Without it the
     * two were indistinguishable: `deepseek-v4.1-flash` matched `deepseek-v4*` on specificity,
     * `validate` printed `registry deepseek-v4*` — which reads as a successful match — and the agent
     * ran on **393,216 against a measured 1,048,576**, 37.5% of the window, with nothing anywhere
     * reporting it. That is the failure this very block's comment at `deepseek-v4-flash*` records
     * having already happened once, arriving a second time through the id rather than the row.
     *
     * Set it on any pattern that another pattern extends, and on a lone vendor row that stands in for
     * a whole family. `registryShadows` asserts the first half, so a narrower row added later cannot
     * leave its net unmarked.
     */
    readonly family?: true
}

const CONSERVATIVE: RegistryCapabilities = {
    nativeTools: false,
    strictSchema: false,
    thinking: "none",
    promptCache: "none",
    parallelToolCalls: false,
    contextWindow: 8192,
    maxOutput: 4096,
}

/**
 * Ordered for readability only — resolution picks the most specific match, not the first.
 */
/**
 * What every Claude row shares, because every one of them describes the **OpenAI-compatible**
 * endpoint rather than the native Messages API.
 *
 * Two fields turn on that distinction. `strict` is accepted and not honoured, so the coercion layer
 * runs regardless of dialect. And **prompt caching is not supported at all** on that endpoint —
 * Anthropic's compatibility page says so outright and lists `usage.prompt_tokens_details` as
 * "Always empty" — so `promptCache` is `none` here. That is a statement about the transport, not
 * about Anthropic's caching, which is first-class on `/v1/messages`; sending `cache_control` through
 * this endpoint would not help. The consequence worth writing down: the cache-stable prefix ordering
 * this runtime is built around buys nothing on Claude models, measured at 89.4% on a DeepSeek
 * endpoint and structurally 0% here.
 *
 * The row this replaced declared `promptCache: "anthropic"` directly beneath a comment reading
 * "Anthropic, via its OpenAI-compatible endpoint" — and directly beneath `strictSchema: false`,
 * whose comment had already made this exact argument for the field above it.
 */
const NOVA_BASE = {
    nativeTools: true,
    strictSchema: false,
    thinking: "none",
    promptCache: "none",
    parallelToolCalls: false,
    maxOutput: 5000,
} as const

const CLAUDE_BASE = {
    vision: true,
    nativeTools: true,
    strictSchema: false,
    thinking: "anthropic",
    promptCache: "none",
    parallelToolCalls: true,
} as const

const CLAUDE_NOTE =
    "Thinking blocks must be replayed with tool results or multi-step reasoning degrades silently. Prompt caching is unavailable on Anthropic's OpenAI-compatible endpoint; through OpenRouter the chat-completions transport sends cache_control itself (`sendsCacheControl`)."

export const CAPABILITY_REGISTRY: readonly CapabilityEntry[] = [
    // ── OpenAI ─────────────────────────────────────────────────────────────────────────────
    {
        pattern: "gpt-4o*",
        capabilities: {
            vision: true,
            nativeTools: true,
            strictSchema: true,
            thinking: "none",
            promptCache: "openai",
            parallelToolCalls: true,
            contextWindow: 128_000,
            maxOutput: 16_384,
        },
    },
    {
        pattern: "gpt-4.1*",
        capabilities: {
            vision: true,
            nativeTools: true,
            strictSchema: true,
            thinking: "none",
            promptCache: "openai",
            parallelToolCalls: true,
            contextWindow: 1_000_000,
            maxOutput: 32_768,
        },
    },
    {
        pattern: "gpt-4-turbo*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: true,
            contextWindow: 128_000,
            maxOutput: 4096,
        },
    },
    {
        pattern: "gpt-3.5*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: true,
            contextWindow: 16_385,
            maxOutput: 4096,
        },
    },
    {
        pattern: "gpt-6*",
        capabilities: {
            vision: true,
            nativeTools: true,
            strictSchema: true,
            thinking: "openai",
            promptCache: "openai",
            parallelToolCalls: true,
            contextWindow: 1_050_000,
            maxOutput: 128_000,
        },
        // Window, output, native tools and vision are a deployment's reported figures (pilot.6), not
        // read off OpenAI's own documentation here. `model probe` can settle the window.
        note: "Window and output are reported figures, unverified here. Run `model probe` or override if your endpoint says otherwise.",
    },
    {
        pattern: "gpt-5*",
        capabilities: {
            vision: true,
            nativeTools: true,
            strictSchema: true,
            thinking: "openai",
            promptCache: "openai",
            parallelToolCalls: true,
            contextWindow: 200_000,
            maxOutput: 32_768,
        },
        note: "Deliberately conservative on window and output. Override if your endpoint serves more.",
    },
    {
        pattern: "o1*",
        capabilities: {
            nativeTools: true,
            strictSchema: true,
            thinking: "openai",
            promptCache: "openai",
            parallelToolCalls: false,
            contextWindow: 200_000,
            maxOutput: 100_000,
        },
    },
    {
        pattern: "o3*",
        capabilities: {
            nativeTools: true,
            strictSchema: true,
            thinking: "openai",
            promptCache: "openai",
            parallelToolCalls: false,
            contextWindow: 200_000,
            maxOutput: 100_000,
        },
    },
    {
        pattern: "o4*",
        capabilities: {
            nativeTools: true,
            strictSchema: true,
            thinking: "openai",
            promptCache: "openai",
            parallelToolCalls: false,
            contextWindow: 200_000,
            maxOutput: 100_000,
        },
    },

    // ── Anthropic, via its OpenAI-compatible endpoint ──────────────────────────────────────
    //
    // Every row here describes that endpoint, not the native Messages API, and the difference is
    // load-bearing for two fields. `strict` is accepted and not honoured; **prompt caching is not
    // supported at all** — Anthropic's own compatibility page says so, and lists
    // `usage.prompt_tokens_details` as "Always empty". So `promptCache` is `none` on every Claude
    // row: not a statement about Anthropic's caching, which is excellent, but about this transport,
    // which cannot reach it. Sending `cache_control` would not help. The cache-stable prefix
    // ordering therefore buys nothing here — measured at 89.4% on a DeepSeek endpoint and
    // structurally 0% on this one — and the only route to it is a native `/v1/messages` transport
    // this runtime does not have.
    //
    // The window rows split deliberately. `claude-*` is a catch-all that also matches Sonnet 4.5,
    // Opus 4.5 and the 3.x line, all of which are 200K — so it keeps the conservative number and
    // the 1M models are named. Under-reporting a window over-compacts and wastes tokens; over-
    // reporting one overflows the endpoint, and only the second is unrecoverable.
    // The 1M-window generation, one row each. `globToRegExp` escapes braces, so `{a,b}` would be a
    // literal and match nothing — a brace group here is a silent no-match, not a shorthand.
    ...(
        [
            "claude-fable-5*",
            "claude-opus-5*",
            "claude-opus-4-8*",
            "claude-opus-4-7*",
            "claude-opus-4-6*",
            "claude-sonnet-5*",
            "claude-sonnet-4-6*",
            // Haiku joined the 1M generation at 5.5 (read 2026-10-12); earlier Haikus keep the row below.
            "claude-haiku-5*",
        ] as const
    ).map((pattern) => ({
        // 1M context, 128K output — Anthropic's model comparison table, read 2026-08-29.
        pattern,
        capabilities: { ...CLAUDE_BASE, contextWindow: 1_000_000, maxOutput: 128_000 },
        note: CLAUDE_NOTE,
    })),
    {
        // 200K context, 64K output — same table, same date. A net now that Haiku 5.5 has its own
        // row above: it stands in for the 4.x Haikus, so a 4.x id reports `family`, not `registry`.
        pattern: "claude-haiku-*",
        family: true,
        capabilities: { ...CLAUDE_BASE, contextWindow: 200_000, maxOutput: 64_000 },
        note: CLAUDE_NOTE,
    },
    {
        // The catch-all, deliberately conservative: it matches every Claude model not named above,
        // including the 200K-window generations, and 8192 is a floor every one of them clears.
        pattern: "claude-*",
        family: true,
        capabilities: { ...CLAUDE_BASE, contextWindow: 200_000, maxOutput: 8192 },
        note: CLAUDE_NOTE,
    },

    // ── Amazon Nova, on Bedrock only ───────────────────────────────────────────────────────
    //
    // From the Bedrock model cards (read 2026-10-02): Micro is text-only with a 128K window, Lite and
    // Pro take images with 300K, and all three cap output at 5K and support client-side tool calling.
    // `promptCache: none` for the same reason as the Claude rows: the bedrock-converse transport
    // upgrades it to `bedrock` for an `amazon.nova` id. `parallelToolCalls: false` because nothing
    // here has measured it. `eu.amazon.nova-lite-v1:0` reaches these patterns through `bedrockName`.
    {
        pattern: "nova-micro*",
        capabilities: { ...NOVA_BASE, contextWindow: 128_000 },
    },
    {
        pattern: "nova-lite*",
        capabilities: { ...NOVA_BASE, contextWindow: 300_000, vision: true },
    },
    {
        pattern: "nova-pro*",
        capabilities: { ...NOVA_BASE, contextWindow: 300_000, vision: true },
    },

    // ── Amazon Ergo, on Bedrock only (global and US cross-region profiles) ──────────────────
    //
    // Probed on Converse, eu-west-2, 2026-12-04 (decision 19.2): reasoning is always on and arrives
    // only as `reasoningContent.redactedContent`, which must go back with the tool result — so
    // `thinking: anthropic`, the replay protocol, though the request side is OpenAI's
    // `reasoning.effort` (`thinkingStyle`). `none` and `temperature` are each a 400. A cache point
    // in the system prompt caches (1,292 written, then read on step 2); one in a message holding a
    // tool result is refused, as Nova's is. Text in only. Window and output from the model card.
    {
        pattern: "ergo*",
        capabilities: {
            vision: false,
            nativeTools: true,
            strictSchema: false,
            thinking: "anthropic",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 1_000_000,
            maxOutput: 131_072,
        },
        note: "Reasoning cannot be turned off, and temperature is refused. Text input only: give it a model.vision role to read images.",
    },

    // ── Google, via its OpenAI-compatible endpoint ─────────────────────────────────────────
    {
        pattern: "gemini*",
        family: true,
        capabilities: {
            vision: true,
            nativeTools: true,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: true,
            contextWindow: 1_000_000,
            maxOutput: 8192,
        },
    },

    // ── Open weights, typically local via Ollama or vLLM ───────────────────────────────────
    //
    // More specific patterns first: `patternSpecificity` decides, but reading order should match.
    {
        // Without a row the window fell back to 8,192, which init's own reserveOutput does not fit, so
        // a fresh agent on one of the most-used open models could not start, and native was refused
        // (evals/harness/runs/baseline-aae8fe4). Measured through OpenRouter pinned to z-ai/fp8.
        pattern: "glm-5.3*",
        capabilities: {
            // 125 native benchmark runs on the pinned endpoint made real tool calls.
            nativeTools: true,
            strictSchema: false,
            // Reasoning streams in a separate `reasoning` field and is not replayed.
            thinking: "deepseek",
            // The provider caches on its own (`model probe`: 1,024 of 1,044 prompt tokens cached on a
            // repeat), so the runtime sends no markers — `none` is about our job, as on the deepseek rows.
            promptCache: "none",
            parallelToolCalls: false,
            // A ceiling: `model probe` saw an over-range request refused naming 1,048,576.
            contextWindow: 1_048_576,
            // Published by the endpoint (max_completion_tokens), not measured.
            maxOutput: 131_072,
        },
        note: "Reasoning is billed to the output budget, like the deepseek rows.",
        verified: "2026-10-21 via OpenRouter, provider z-ai/fp8",
    },
    {
        // Hosted ids only: a vendor-prefixed id is never local, so the window is the endpoint's (the `qwen/qwen3.5*` lesson).
        pattern: "nvidia/nemotron-3.5-lightning*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 262_144,
            maxOutput: 32_768,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified: "2026-11-28 published by OpenRouter, provider deepinfra/bf16",
    },
    {
        // NVIDIA's 120B-A12B; the VL build is the one served.
        pattern: "nvidia/nemotron-3.5-super*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 1_048_576,
            maxOutput: 262_144,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified: "2026-11-28 published by OpenRouter, provider crusoe/bf16",
    },
    {
        // NVIDIA's 550B-A55B.
        pattern: "nvidia/nemotron-3-ultra*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 262_144,
            maxOutput: 235_929,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified: "2026-11-28 published by OpenRouter, provider coreweave/bf16",
    },
    {
        // Before this row both gpt-oss sizes fell to the 8,192-token default, which init's own reserveOutput does not fit.
        pattern: "openai/gpt-oss*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 131_072,
            maxOutput: 117_964,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified:
            "2026-11-28 published by OpenRouter, provider deepinfra/bf16 (20b and 120b publish the same limits)",
    },
    {
        // Kimi K3 and K3.1. Output capped below the published 943,718: a reply that long is a runaway, not an answer.
        pattern: "moonshotai/kimi-k3*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 1_048_576,
            maxOutput: 131_072,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified: "2026-11-28 published by OpenRouter, provider moonshotai",
    },
    {
        // Hosted through OpenRouter; see `verified`.
        pattern: "qwen/qwen3.8*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 1_000_000,
            maxOutput: 131_072,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified: "2026-11-28 published by OpenRouter, provider alibaba",
    },
    {
        // Hosted through OpenRouter; see `verified`.
        pattern: "ibm-granite/granite-4*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 131_072,
            maxOutput: 32_768,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified: "2026-11-28 published by OpenRouter, provider deepinfra/bf16",
    },
    {
        // Overrides the `mistral*` family row's 32,768, which predates this model.
        pattern: "mistralai/mistral-large-4*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 1_048_576,
            maxOutput: 131_072,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified: "2026-11-28 published by OpenRouter, provider mistral/zdr",
    },
    {
        // Hosted through OpenRouter; see `verified`.
        pattern: "deepseek/deepseek-v4.1-flash*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 1_048_576,
            maxOutput: 393_216,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified: "2026-11-28 published by OpenRouter, provider deepseek",
    },
    {
        // Hosted through OpenRouter; see `verified`.
        pattern: "minimax/minimax-m3*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 1_048_576,
            maxOutput: 131_072,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified: "2026-11-28 published by OpenRouter, provider parasail/fp8",
    },
    {
        // Overrides the `llama*` family row's 128,000. The endpoint offers no reasoning parameter.
        pattern: "meta-llama/llama-4*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 524_288,
            maxOutput: 32_768,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs.",
        verified: "2026-11-28 published by OpenRouter, provider parasail/fp8",
    },
    {
        // Overrides the `gemma*` family row, which says no native tools and 8,192: hosted Gemma 4 26B-A4B scored 112/125 native in the 2026-10-23 sweep.
        pattern: "google/gemma-4*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 259_871,
            maxOutput: 32_768,
        },
        note: "Window, output and tool support are the endpoint's published figures, not probed. Run `model probe` or override if yours differs. Reasoning is billed to the output budget.",
        verified:
            "2026-11-28 published by OpenRouter, provider crusoe/bf16 (31b); google-vertex/global (26b-a4b) publishes 262,144",
    },
    {
        // The same model through a gateway (`qwen/qwen3.5-9b`), where the window is the endpoint's, not
        // Ollama's. The row below was measured on local Ollama, which serves qwen3.5 at 32,768; applied
        // to DeepInfra's 262,144 it capped every tool observation at 2,000 tokens, cut an 11k-token file
        // to 8,000 characters, and was the cause of 13 of qwen's 49 failures in the 2026-10-23 sweep
        // (long files 2/15 against Hermes's 11/15). A vendor-prefixed id is never local, so it gets its own
        // row; the longer pattern wins over `qwen3.5*`. `init` also writes the measured window into the
        // manifest when it can reach the endpoint (decision 14.124), which overrides either.
        pattern: "qwen/qwen3.5*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 262_144,
            maxOutput: 8192,
        },
        note: "Reasoning is billed to the output budget, so context.reserveOutput must cover reasoning plus the reply.",
        verified:
            "2026-10-23 via OpenRouter, provider deepinfra/bf16 (published context_length 262,144)",
    },
    {
        // qwen3.5 reasons, and the generic `qwen*` row below says it does not. Measured through
        // Ollama's OpenAI-compatible endpoint: reasoning arrives in a `reasoning` delta field,
        // separately from `content`, which is the `deepseek` protocol — separate field, nothing to
        // replay. Left as `none` it would be the "model's scratchpad delivered as the reply" case
        // the fourth enum value exists to prevent, and the empty-reply-at-`length` diagnosis would
        // name the wrong cause.
        pattern: "qwen3.5*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 32_768,
            maxOutput: 8192,
        },
        note: "Served locally by Ollama, which reports token usage on a stream only when the request asks for it. model.<role>.streamUsage asks by default; set to false, token figures come from the estimator. Reasoning is billed to the output budget, so context.reserveOutput must cover reasoning plus the reply.",
        verified: "2026-08-13 against qwen3.5:9b on localhost:11434/v1",
    },
    {
        pattern: "qwen*",
        family: true,
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 32_768,
            maxOutput: 8192,
        },
    },
    {
        pattern: "llama*",
        family: true,
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 128_000,
            maxOutput: 4096,
        },
    },
    {
        pattern: "mistral*",
        family: true,
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 32_768,
            maxOutput: 8192,
        },
    },
    {
        pattern: "mixtral*",
        family: true,
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 32_768,
            maxOutput: 8192,
        },
    },
    // ── DeepSeek ───────────────────────────────────────────────────────────────────────────
    // `promptCache: "none"` is not "no caching" anywhere below. DeepSeek caches context
    // automatically server-side — its responses carry `prompt_cache_hit_tokens` — with no
    // breakpoints for a client to place. `none` is a statement about the runtime's job, not the
    // provider's behaviour.
    //
    // The v4 rows were measured; the older rows came from documentation. See `verified`.
    {
        pattern: "deepseek-v4-pro*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            // One `tool_calls` entry came back for a single-tool prompt, which demonstrates tool
            // calling but not parallelism. Left conservative until something proves otherwise.
            parallelToolCalls: false,
            // The endpoint's own `/models` listing (2026-11-29). Before, 393,216: a floor from an
            // accepted `max_tokens: 393216` beside an 85-token prompt, published as if it were the window.
            contextWindow: 1_048_576,
            // Authoritative — the endpoint's own rejection message names the range:
            // "the valid range of max_tokens is [1, 393216]".
            maxOutput: 393_216,
        },
        note: "Reasoning tokens are billed to the output budget. With max_tokens=16 this model returned empty content and finish_reason=length; context.reserveOutput must cover reasoning plus the reply.",
        verified:
            "2026-08-12 against api.deepseek.com/v1; window from api.deepseek.com/models (context_window 1048576) on 2026-11-29, published rather than probed",
    },
    {
        // The name api.deepseek.com serves V4.1-Flash under (`deepseek-v4-flash` is a retired alias
        // billed as it). Without this row it fell to `deepseek*`: a 65,536 window and no reasoning,
        // on a reasoning model with a 1M window.
        pattern: "deepseek-flash*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 1_048_576,
            maxOutput: 393_216,
        },
        note: "Window and output are the endpoint's published figures, not probed. Reasoning is billed to the output budget.",
        verified: "2026-11-29 published by api.deepseek.com/models (DeepSeek-V4.1-Flash-1017)",
    },
    {
        pattern: "deepseek-v4-flash*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            // Verified: flash streams reasoning_content too. It is a reasoning model, not a
            // cheap non-reasoning sibling, which is the assumption a "flash" name invites.
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            // A **ceiling**, not a floor: the endpoint refused a 1,048,576-token prompt and named
            // 1,048,576 in the refusal. That is the distinction decision 3.10 exists for — this row
            // previously carried 393,216, inherited from the pro row, where it had been established
            // by an *acceptance* (`max_tokens=393216` beside an 85-token prompt) and was therefore
            // only ever a floor. The registry was publishing 37.5% of the real window.
            contextWindow: 1_048_576,
            // Unchanged and separately confirmed: the output cap really is 393,216, from the
            // endpoint's own stated range. A window and an output limit are different numbers, and
            // this model is the reason to say so — they were equal before and are not now.
            maxOutput: 393_216,
        },
        verified:
            "2026-08-12 against api.deepseek.com/v1 (reasoning confirmed). Measured 2026-08-25 by `model probe --window`: contextWindow 1048576 as a ceiling — the endpoint refused a 1048576-token prompt and named that number; maxOutput 393216 from a refusal naming the range [1, 393216]; automatic prompt caching confirmed at 1024 of 1115 prompt tokens with no breakpoints sent, which is why promptCache stays `none` (it describes the runtime's job, not the provider's behaviour).",
    },
    {
        pattern: "deepseek-v4*",
        family: true,
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 393_216,
            maxOutput: 393_216,
        },
        note: "Family fallback for v4 ids this registry has not seen. Assumes reasoning, because both measured v4 models emit it.",
    },
    {
        pattern: "deepseek-reasoner*",
        capabilities: {
            nativeTools: false,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 65_536,
            maxOutput: 8192,
        },
        note: "Not served by the account this registry was tested against. Numbers are from provider documentation and are deliberately low — override them if your endpoint serves this id.",
    },
    {
        pattern: "deepseek-chat*",
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: true,
            contextWindow: 65_536,
            maxOutput: 8192,
        },
        note: "Unverified, from provider documentation.",
    },
    {
        pattern: "deepseek-r1*",
        capabilities: {
            nativeTools: false,
            strictSchema: false,
            thinking: "deepseek",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 65_536,
            maxOutput: 8192,
        },
        note: "The open-weight name for the reasoner, used by self-hosted and Ollama deployments.",
    },
    {
        pattern: "deepseek*",
        family: true,
        capabilities: {
            nativeTools: true,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 65_536,
            maxOutput: 8192,
        },
    },
    {
        pattern: "gemma*",
        family: true,
        capabilities: {
            nativeTools: false,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 8192,
            maxOutput: 4096,
        },
    },
    {
        pattern: "phi*",
        family: true,
        capabilities: {
            nativeTools: false,
            strictSchema: false,
            thinking: "none",
            promptCache: "none",
            parallelToolCalls: false,
            contextWindow: 16_384,
            maxOutput: 4096,
        },
    },

    { pattern: "*", capabilities: CONSERVATIVE },
]

export function globToRegExp(pattern: string): RegExp {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, (char) =>
        char === "*" ? ".*" : `\\${char}`,
    )
    return new RegExp(`^${escaped}$`, "i")
}

/** Literal characters in the pattern. More literal characters means more specific. */
/**
 * Rows that another row extends — every net the registry contains, derived rather than listed.
 *
 * Exists so `family` cannot rot. The flag has to be hand-set, because "a lone vendor row standing in
 * for a family" is a judgement no derivation makes; but "a pattern some longer pattern extends" is
 * mechanical, and that is the half that goes wrong when somebody adds a narrower row. Adding
 * `deepseek-v4-flash*` is exactly what turned `deepseek-v4*` into a net, and nothing would have said
 * so.
 *
 * A pattern shadows another when, with its trailing `*` removed, the other's prefix starts with it —
 * so `deepseek-v4*` is shadowed by `deepseek-v4-flash*` and `deepseek-v4-pro*`. Compared on the
 * literal prefix rather than by running the glob, because a glob cannot answer "is this pattern
 * narrower than that one" and this only ever needs the trailing-star case the registry actually uses.
 */
export function registryShadows(
    registry: readonly CapabilityEntry[] = CAPABILITY_REGISTRY,
): readonly string[] {
    const prefixes = registry.map((entry) => entry.pattern.replace(/\*+$/, ""))
    return registry
        .map((entry) => entry.pattern)
        .filter((_pattern, index) => {
            const prefix = prefixes[index] ?? ""
            // `*` is the fallback, not a net: it is already its own provenance.
            if (prefix === "") return false
            return prefixes.some(
                (other, at) => at !== index && other !== prefix && other.startsWith(prefix),
            )
        })
}

export function patternSpecificity(pattern: string): number {
    return pattern.replace(/\*/g, "").length
}

/**
 * Candidate ids to match against, most qualified first. Gateways prefix ids with a vendor
 * (`openai/gpt-4o`, `anthropic/claude-3-5-sonnet`), so the bare model name is tried too.
 */
function candidateIds(modelId: string): string[] {
    const slash = modelId.lastIndexOf("/")
    const bare = slash === -1 ? undefined : modelId.slice(slash + 1)
    const colon = modelId.indexOf(":")
    // Ollama tags: `qwen3.5:9b`.
    const untagged = colon === -1 ? undefined : modelId.slice(0, colon)
    const candidates = [modelId, bare, untagged]
    if (bare !== undefined) {
        const bareColon = bare.indexOf(":")
        if (bareColon !== -1) candidates.push(bare.slice(0, bareColon))
    }
    candidates.push(bedrockName(bare ?? modelId))
    return candidates.filter((id): id is string => id !== undefined && id !== "")
}

/**
 * A Bedrock id as the model name the registry knows: `eu.anthropic.claude-sonnet-4-6` and
 * `eu.anthropic.claude-haiku-4-5-20251001-v1:0` are `claude-sonnet-4-6` and `claude-haiku-4-5-20251001`. Strips a cross-region geography prefix, the vendor prefix and the version
 * suffix; an inference-profile ARN arrives here already cut at its last `/`. Without this every
 * Bedrock Claude id matched nothing and resolved to the conservative 8,192-token row with native
 * tools off — found by writing the first Bedrock template, which had to state its capabilities by
 * hand to boot at all.
 */
function bedrockName(id: string): string | undefined {
    const match =
        /^(?:(?:us|eu|apac|global|us-gov|ca|jp|au)\.)?(?:anthropic|amazon|meta|mistral|cohere|ai21|deepseek|openai|qwen|writer)\.(.+?)(?:-v\d+(?::\d+)?)?$/.exec(
            id,
        )
    return match?.[1]
}

/**
 * The most specific matching entry. Ties break toward the longer pattern, then toward
 * declaration order — resolution has to be deterministic or two identical deployments
 * behave differently.
 */
export function matchCapabilities(modelId: string): CapabilityEntry {
    const candidates = candidateIds(modelId)
    let best:
        | { entry: CapabilityEntry; specificity: number; length: number; index: number }
        | undefined

    for (const [index, entry] of CAPABILITY_REGISTRY.entries()) {
        const regex = globToRegExp(entry.pattern)
        if (!candidates.some((candidate) => regex.test(candidate))) continue

        const specificity = patternSpecificity(entry.pattern)
        const length = entry.pattern.length
        if (
            best === undefined ||
            specificity > best.specificity ||
            (specificity === best.specificity && length > best.length) ||
            (specificity === best.specificity && length === best.length && index < best.index)
        ) {
            best = { entry, specificity, length, index }
        }
    }

    // The registry ends in `*`, so this is unreachable in practice. Keeping the fallback means a
    // future edit that removes it degrades instead of throwing.
    return best?.entry ?? { pattern: "*", capabilities: CONSERVATIVE }
}

/**
 * Where a role's context window came from.
 *
 * `CONSERVATIVE`'s 8,192 for an unmatched model id has been indistinguishable from a measured 8,192
 * since the registry existed, and the registry's own comment is honest about why the number is low —
 * *"A floor, not a ceiling… Claiming only what was shown"*. That honesty is exactly how it stays
 * wrong: nothing downstream can tell a floor from a fact, so nobody corrects one.
 *
 * The conservative *value* stays. Over-reporting a window produces empty replies at
 * `finishReason: length`, which is a worse failure than budgeting small. What changes is that nothing
 * pretends to know.
 *
 * There is deliberately no `measured` case. `model probe --write` puts its number in the manifest like
 * any other, and once written the honest answer to "where did this come from" *is* the manifest — the
 * probe leaves a dated comment beside it for the person, which nothing parses. A schema field whose
 * only job is to label another field would also be settable by hand, which turns a fact into a claim.
 */
export type WindowSource = "manifest" | "registry" | "family" | "fallback"

export interface WindowProvenance {
    readonly source: WindowSource
    /**
     * The registry pattern that matched, or `undefined` when the manifest decided.
     *
     * Carried because it is the more useful half of the diagnostic: `registry` says a row was found,
     * and `claude-*` says the row found is **one row for every Claude model ever released**, which is
     * the thing worth acting on. Required-but-undefined rather than optional — under
     * `exactOptionalPropertyTypes` an optional field cannot be cleared by assignment, and a
     * conditionally-spread field is the shape that has cost this repo six debugging rounds.
     */
    readonly pattern: string | undefined
    readonly contextWindow: number
}

/**
 * Which of the three decided this role's window, and what the number is.
 *
 * Answers for `contextWindow` alone rather than for the whole capability set. Every field in a
 * registry row has the same problem, but the window is the one a budget divides by, so it is the one
 * whose being a guess changes what the runtime does.
 */
export function windowProvenance(
    modelId: string,
    override?: ModelCapabilitiesOverride,
): WindowProvenance {
    if (override?.contextWindow !== undefined) {
        return { source: "manifest", pattern: undefined, contextWindow: override.contextWindow }
    }
    const entry = matchCapabilities(modelId)
    return {
        // Three registry answers, not two, and the middle one is the whole point. `*` is "nothing
        // matched" wearing the only pattern that could have caught it. A row marked `family` is a net
        // under a narrower row — matching it means the registry knows the *vendor* and not this
        // model, which read as an ordinary `registry` hit for as long as there were only two cases.
        source: entry.pattern === "*" ? "fallback" : entry.family === true ? "family" : "registry",
        pattern: entry.pattern,
        contextWindow: entry.capabilities.contextWindow,
    }
}

/**
 * The provenance as one short tag, for a line that already carries the number.
 *
 * In core because three surfaces print it — `validate`, `/status` and `/context` — and a second
 * wording is how two of them come to describe the same number differently. Same reasoning as the
 * turn-end note: one formatter, several callers.
 *
 * The registry case names the **pattern**, which is the half worth reading: `registry claude-*` tells
 * you at a glance that one row is answering for every Claude model ever released. The fallback case
 * spends more words than the others because it is the one that means "nobody knows".
 */
export function describeWindowSource(provenance: WindowProvenance | undefined): string {
    if (provenance === undefined) return ""
    switch (provenance.source) {
        case "manifest":
            return "manifest"
        case "registry":
            return `registry ${provenance.pattern ?? "?"}`
        case "family":
            // Names the pattern *and* says what matching it means, because the pattern alone was the
            // old output and it read as success.
            return `family ${provenance.pattern ?? "?"} — not this exact model`
        case "fallback":
            return "fallback (no row matched — a floor, not a measurement)"
    }
}

/** Registry match merged with a manifest override. Only defined override keys are applied. */
export function resolveCapabilities(
    modelId: string,
    override?: ModelCapabilitiesOverride,
): ModelCapabilities {
    const base: ModelCapabilities = {
        ...matchCapabilities(modelId).capabilities,
        promptStyle: defaultPromptStyle(modelId),
    }
    if (override === undefined) return base

    const defined: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(override)) {
        if (key === "promptStyle") continue
        if (value !== undefined) defined[key] = value
    }

    // `promptStyle` merges field by field rather than replacing wholesale. An author setting
    // `intensity: emphatic` for a small model is not thereby asking for the default `delimiters`,
    // and making them restate all four to change one is how a config grows stale copies of a
    // default that has since moved.
    const style = override.promptStyle
    return {
        ...base,
        ...defined,
        promptStyle:
            style === undefined
                ? base.promptStyle
                : {
                      delimiters: style.delimiters ?? base.promptStyle.delimiters,
                      intensity: style.intensity ?? base.promptStyle.intensity,
                      examplesIn: style.examplesIn ?? base.promptStyle.examplesIn,
                      skillsIn: style.skillsIn ?? base.promptStyle.skillsIn,
                  },
    } as ModelCapabilities
}
