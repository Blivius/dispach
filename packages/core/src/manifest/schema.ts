/**
 * The `agent.yaml` schema, in full, per docs/02-SPEC-MANIFEST.md.
 *
 * Two deliberate choices:
 *
 * **Shape here, semantics in validate.ts.** Zod checks structure and applies defaults; every
 * cross-field rule and every semantic constraint lives in `validate.ts`, where a failure can
 * carry a field path *and* a hint naming the fix. Zod's "Invalid url" satisfies neither.
 *
 * **Unknown keys are rejected, not stripped.** A typo'd key that silently does nothing is the
 * exact class of failure rule 8 exists to prevent: the config looks applied and isn't. The one
 * exception is `channels[]`, whose type-specific fields belong to the channel plugin's own
 * schema and must survive to reach it.
 *
 * Sections beyond Phase 1 (tools, phases, skills, memory, channels, schedules, plugins) are
 * fully specified here so a forward-looking manifest validates, and are refused at load by
 * `validate.ts` rather than silently ignored.
 */

import { z } from "zod"
import { BRAND } from "../brand.ts"
import { DEFAULT_WORKSPACE_BUDGETS } from "../workspace/load.ts"

const slug = z.string().min(1)

/**
 * How authored workspace files are rendered for this model.
 *
 * Every field optional: this is an override of a derived default, not a declaration. Published
 * prompting guidance is written for frontier models and a good fraction of it inverts at 3–8B,
 * so it is encoded as a capability rather than a constant.
 */
export const PromptStyleSchema = z
    .object({
        delimiters: z.enum(["xml", "markdown", "plain"]).optional().meta({
            description:
                "How structure markers in workspace files (`<example>`, `<rules>`, headings) are rendered for this model. Only the markers change; the prose is sent as written.",
        }),
        intensity: z.enum(["emphatic", "neutral", "soft"]).optional().meta({
            description:
                "The tone of the one line the runtime writes in front of an authored `<rules>` block. Small models follow emphatic framing better; frontier models overtrigger on it.",
        }),
        examplesIn: z.enum(["system", "user"]).optional().meta({
            description:
                "Which message role carries the `<example>` blocks extracted from workspace files: kept in the system prompt, or moved to a user message.",
        }),
        skillsIn: z.enum(["system", "user"]).optional().meta({
            description: "Which message role the active skill block is sent as.",
        }),
    })
    .strict()

export const ModelCapabilitiesSchema = z
    .object({
        nativeTools: z.boolean().optional().meta({
            description:
                "Whether the endpoint supports native tool calling. `tools.dialect: native` is refused at load when this is false.",
        }),
        strictSchema: z.boolean().optional().meta({
            description:
                "Whether the endpoint honours strict JSON Schema for tool parameters. Reported by `validate`; the runtime does not act on it in this release.",
        }),
        thinking: z.enum(["none", "anthropic", "openai", "deepseek"]).optional().meta({
            description:
                "How the model exposes its reasoning, which decides whether reasoning blocks are replayed with tool results.",
        }),
        promptCache: z.enum(["none", "anthropic", "openai", "bedrock"]).optional().meta({
            description:
                "Which kind of prompt-cache directive the endpoint takes. Reported by `validate`; `none` means the runtime sends no cache directives, not that the provider caches nothing.",
        }), // deepseek has no prompt cache, server-side -> refer packages/core/src/model/capabilities.ts
        parallelToolCalls: z.boolean().optional().meta({
            description:
                "Whether the model can return several tool calls in one step. Reported over the API; the runtime does not act on it in this release.",
        }),
        contextWindow: z.number().int().positive().optional().meta({
            description:
                "The model's context window, in tokens. Used as `context.window` when that is unset.",
        }),
        maxOutput: z.number().int().positive().optional().meta({
            description:
                "The most tokens the model can generate in one reply. A configured `maxTokens` is capped to it.",
        }),
        vision: z.boolean().optional().meta({
            description:
                "Whether the model reads images sent with a message. An image sent to a model without it is refused.",
        }),
        /** Merged field by field over the shipped default — set one without restating the rest. */
        promptStyle: PromptStyleSchema.optional().meta({
            description:
                "How workspace files are rendered for this model. Each field is merged over the style derived from the model id, so setting one leaves the others derived.",
        }),
    })
    .strict()

/** A stored credential's name: a provider id, optionally `@label`. Also its file name (`auth add`). */
export const CREDENTIAL_NAME = /^[a-z0-9][a-z0-9._-]*(@[a-z0-9][a-z0-9._-]*)?$/

/** The transport every manifest used before `api` existed, and the default when it is omitted. */
export const DEFAULT_MODEL_API = "chat-completions"

const ModelRoleFields = z
    .object({
        /** Sent verbatim as the `model` parameter. */
        id: z.string().min(1).meta({
            description: "The model id, sent verbatim as the request's `model` parameter.",
        }),
        /**
         * Which transport speaks to this model. Omitted, it is `chat-completions` — every manifest
         * written before this field existed, unchanged. Another value names a transport a plugin
         * registered with `defineModelTransport` (`bedrock-converse` from the Bedrock package); an
         * unknown one refuses the load rather than falling back, the same rule as an unknown tool.
         */
        api: z.string().min(1).optional().meta({
            description:
                "Which transport speaks to this model. Omitted, it is `chat-completions`; other values name a registered transport such as `anthropic-messages`, `openai-responses` or `bedrock-converse`, and an unknown one refuses the load.",
        }),
        /**
         * Transport-specific settings, validated by that transport's own schema at load (for
         * Bedrock: `region`, `profile`). Never a credential: a transport reads those from its
         * environment, the way `apiKeyEnv` names a variable rather than holding a key.
         */
        options: z.record(z.string(), z.unknown()).optional().meta({
            description:
                "Transport-specific settings, checked by that transport at load (for `bedrock-converse`: `region` and `profile`). Never a credential.",
        }),
        /**
         * Must end at the version segment; the runtime appends `/chat/completions`. Required for
         * `chat-completions`; a transport that addresses its endpoint another way (a region) may
         * omit it.
         */
        baseUrl: z.string().min(1).optional().meta({
            description:
                "The endpoint's base URL, ending at the version segment (`https://api.example.com/v1`); the runtime appends the path. Required for `chat-completions`.",
        }),
        /** The *name* of an env var. A literal key here fails validation. */
        apiKeyEnv: z.string().min(1).optional().meta({
            description:
                "The NAME of the environment variable holding the API key, never the key itself. Omit it for an endpoint that needs no key; a named variable that is unset fails the load.",
        }),
        /**
         * A key saved on this machine with `auth add` (decision 21.5), named `<provider>` or
         * `<provider>@<label>`. The name of a stored credential, never its value: hard rule 10 holds.
         * Read from disk at load, so a missing one refuses the boot the way an unset `apiKeyEnv` does.
         */
        credential: z
            .string()
            .regex(
                CREDENTIAL_NAME,
                "a provider id, optionally @label: openrouter or openrouter@work",
            )
            .optional()
            .meta({
                description:
                    "The name of a key saved on this machine with `auth add <provider>` (`openrouter`, or `openrouter@work` for a labelled one). Read from disk at load; never the key itself. Not with `apiKeyEnv`.",
            }),
        temperature: z.number().min(0).max(2).optional().meta({
            description: "Sampling temperature, passed through to the endpoint.",
        }),
        topP: z.number().min(0).max(1).optional().meta({
            description: "Nucleus sampling probability mass, passed through to the endpoint.",
        }),
        maxTokens: z.number().int().positive().optional().meta({
            description:
                "The most tokens the endpoint may generate in one reply, sent as `max_tokens`. Unset, nothing is sent and the endpoint decides; it is never derived from `context.reserveOutput`.",
        }),
        /**
         * How much the model may deliberate. Sent as OpenAI's `reasoning_effort`; omitted when unset.
         *
         * Worth setting on any reasoning model doing short, well-specified work. Measured on
         * `qwen3.5:9b`: six simultaneous rules with reasoning on burned 2,000 output tokens in 104 s
         * and returned **empty content**; `none` answered correctly in 2.1 s. The failure mode is
         * the one `reserveOutput` already warns about — reasoning is billed to the output budget —
         * so this is the other half of that lever.
         *
         * Not universally honoured, and an endpoint that ignores it says nothing. Verify per
         * endpoint rather than assuming.
         */
        reasoningEffort: z
            .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
            .optional()
            .meta({
                description:
                    "How hard a reasoning model deliberates, sent as `reasoning_effort` (mapped per model on Bedrock). Unset, nothing is sent; an endpoint that ignores it does so silently.",
            }),
        headers: z.record(z.string(), z.string()).optional().meta({
            description:
                "Extra HTTP headers sent with every request to this model, as header name to value.",
        }),
        /**
         * Ask the endpoint to report token usage in a streamed response.
         *
         * On by default (since Phase 7A); `false` stops asking. `stream_options` is an OpenAI
         * extension, so an endpoint that does not know it may reject the request: a 400 naming
         * `stream_options` is retried once without it and remembered (`model/chat-completions.ts`).
         * Measured: Ollama honours it and reports nothing without it, so without usage a local
         * model's token counts come from the estimator alone.
         */
        streamUsage: z.boolean().optional().meta({
            description:
                "Ask the endpoint to report token usage in streamed responses (`stream_options`). On unless set to `false`; an endpoint that rejects the field is retried once without it.",
        }),
        capabilities: ModelCapabilitiesSchema.optional().meta({
            description:
                "Overrides for the shipped capability registry, merged field by field. Set only what the registry gets wrong for this endpoint.",
        }),
    })
    .strict()

/** `baseUrl` is optional in the shape and required for the transport that cannot work without one. */
function requireBaseUrl(
    role: {
        readonly api?: string | undefined
        readonly baseUrl?: string | undefined
        readonly apiKeyEnv?: string | undefined
        readonly credential?: string | undefined
    },
    ctx: z.RefinementCtx,
): void {
    // Two sources for one key would leave a reader guessing which one a call sent.
    if (role.credential !== undefined && role.apiKeyEnv !== undefined) {
        ctx.addIssue({
            code: "custom",
            path: ["credential"],
            message: "credential and apiKeyEnv both name the key; keep one",
        })
    }
    if ((role.api ?? DEFAULT_MODEL_API) === DEFAULT_MODEL_API && role.baseUrl === undefined) {
        ctx.addIssue({
            code: "custom",
            path: ["baseUrl"],
            message: "baseUrl is required for the chat-completions transport",
        })
    }
}

/** One `fallbacks` entry: a complete role of its own, minus a chain of its own. */
const ModelFallbackSchema = ModelRoleFields.superRefine(requireBaseUrl)

export const ModelRoleSchema = ModelRoleFields.extend({
    /**
     * Tried in order when this role's model fails in a way that is the endpoint's rather than the
     * request's — unreachable, a 5xx, or 408/429 once its retries are spent — or when the account
     * cannot pay (a 402, or Anthropic's empty-balance 400 and spend-cap 429, decision 17.2), and only
     * before the first chunk. Never on another 4xx the caller caused and never on a 403, which an
     * embedder may use as its budget stop. Each entry is a whole role (id, api, baseUrl or options, key), so a fallback
     * can be another provider entirely. The primary's capabilities, dialect and window still apply:
     * a fallback is a stand-in for the same job, and `validate` warns when one is smaller.
     */
    fallbacks: z.array(ModelFallbackSchema).min(1).optional().meta({
        description:
            "Complete roles tried in order when this role's endpoint fails (unreachable, a 5xx, 408 or 429 after retries, or an account that cannot pay), and only before the first chunk. The primary's capabilities, dialect and window still apply.",
    }),
}).superRefine(requireBaseUrl)

export const ModelSchema = z
    .object({
        main: ModelRoleSchema.meta({
            description:
                "The model every turn runs on unless a schedule, channel, subagent or message names another role.",
        }),
        /** Cheap model for tool selection. Falls back to `main`. */
        selector: ModelRoleSchema.optional().meta({
            description:
                "A reserved role for a cheap tool-selection model. Falls back to `main`; nothing in this release calls it unless a schedule, channel or subagent names it with `role`.",
        }),
        /** Cheap model for summarisation. Falls back to `main`. */
        compactor: ModelRoleSchema.optional().meta({
            description:
                "The model that writes compaction digests, usually a cheaper one. Falls back to `main`.",
        }),
    })
    /**
     * Any other key is a **custom role**, which a schedule may name with `role:`.
     *
     * This is what makes "a cheap model for the heartbeat, an expensive one for the weekly report"
     * expressible without duplicating an endpoint per schedule, and it is the general form the three
     * reserved names were always a special case of.
     *
     * **The cost is that a typo in a reserved name becomes a custom role rather than an error.**
     * `model.compacter:` parses cleanly, `compactor` silently falls back to `main`, and a configured
     * cheap compactor stops being used with nothing reporting it — the silent-degradation shape rule
     * 8 exists to prevent. Two things catch it, and both are required: `validate` warns about a
     * declared role that nothing references (a misspelled `compacter` is referenced by nothing), and
     * `resolveRoles(...).byName` throws on an unknown name rather than falling back, the same rule as
     * `ToolRegistry.resolve` throwing on an unknown slug and for the same reason.
     */
    .catchall(
        ModelRoleSchema.meta({
            description:
                "A custom role, which a schedule, channel, subagent or API message names with `role`. A role named `subagent` is the default model for subagents.",
        }),
    )

/**
 * Compaction ladder trigger fractions of the *prompt budget* — `window` minus `reserveOutput` — not
 * of the whole window. Must be strictly ascending in stage order; validated.
 *
 * The order is `snip → micro → collapse → reset → trim`, which is not the order the field names were
 * first written in. It is ordered by information *destroyed*: `snip` and `micro` leave an
 * `artifact_read` pointer, `collapse` and `reset` leave the meaning as a digest, and `trim` leaves
 * nothing — so `trim` is the last rung despite freeing the most bytes. Two measurements forced it and
 * `context/compaction/stages.ts` carries both; the second is not a preference — with `trim` third the
 * digest stages could never fire, because a digest plus the preserved requests is never smaller than
 * the requests alone.
 *
 * `collapse` at 0.80 is where the first model call happens, down from 0.88. That is the price of making
 * the digest stages reachable at all, and it is stated rather than buried: below 0.80 the ladder is
 * entirely mechanical, offline and testable.
 *
 * Declared in stage order so the table reads the way the ladder runs.
 */
export const ThresholdsSchema = z
    .object({
        snip: z.number().default(0.6).meta({
            description:
                "Prompt-budget fraction at which oversized tool observations are cut to head and tail, leaving an `artifact_read` pointer to the rest.",
        }),
        micro: z.number().default(0.7).meta({
            description:
                "Prompt-budget fraction at which observation bodies are replaced by a pointer `artifact_read` can follow.",
        }),
        collapse: z.number().default(0.8).meta({
            description:
                "Prompt-budget fraction at which everything but the newest turns becomes a digest. The first stage that may call the compactor model.",
        }),
        reset: z.number().default(0.88).meta({
            description:
                "Prompt-budget fraction at which the whole history becomes a digest, keeping only the protected tail and the person's own requests.",
        }),
        trim: z.number().default(0.95).meta({
            description:
                "Prompt-budget fraction at which working detail is dropped oldest first, keeping what the person said. The last rung.",
        }),
    })
    .strict()

/**
 * Hard caps per tier and overall. Over budget fails the load naming the file — never truncation.
 *
 * The defaults come from `DEFAULT_WORKSPACE_BUDGETS` rather than being repeated here, so the figure
 * a manifest gets by omitting the section and the figure the loader applies without one cannot
 * drift apart. They are still a ceiling rather than a target: what a window *fits* and what a model
 * still *follows* are different numbers, and only the second one matters. Every token added here is
 * paid on every turn of every session.
 */
export const WorkspaceBudgetsSchema = z
    .object({
        static: z.number().int().positive().default(DEFAULT_WORKSPACE_BUDGETS.static).meta({
            description:
                "Token cap for the static tier. Over it the load fails naming the file; nothing is truncated.",
        }),
        volatile: z.number().int().positive().default(DEFAULT_WORKSPACE_BUDGETS.volatile).meta({
            description:
                "Token cap for the volatile tier. Over it the load fails naming the file; nothing is truncated.",
        }),
        reminder: z.number().int().positive().default(DEFAULT_WORKSPACE_BUDGETS.reminder).meta({
            description:
                "Token cap for the reminder file. Over it the load fails naming the file; nothing is truncated.",
        }),
        total: z.number().int().positive().default(DEFAULT_WORKSPACE_BUDGETS.total).meta({
            description: "Token cap across every workspace tier together.",
        }),
    })
    .strict()

export const RulesSchema = z
    .object({
        /**
         * Probability the model follows any one rule. Measure it with `eval rules` rather than
         * guessing — small models run well below 0.90, and a guessed figure produces a guard that
         * validates nothing.
         */
        perRuleSuccess: z.number().gt(0).lte(1).default(0.9).meta({
            description:
                "The probability, from 0 to 1, that the model follows any one rule. Measure it rather than guess: small models follow single rules far less reliably than frontier ones.",
        }),
        /** Probability that *all* stated rules are followed together. */
        reliabilityTarget: z.number().gt(0).lt(1).default(0.8).meta({
            description:
                "The probability, from 0 to 1, that every counted rule is followed together. With `perRuleSuccess` it sets how many imperative rules the static and reminder tiers may hold.",
        }),
        /**
         * `warn` exists because the imperative count is a heuristic and a wrong count must not be a
         * wall. It is deliberately not "raise reliabilityTarget", which changes the number without
         * changing the behaviour it is supposed to describe.
         */
        onExceed: z.enum(["fail", "warn"]).default("fail").meta({
            description:
                "Whether more counted rules than the target allows refuses the load or only warns.",
        }),
    })
    .strict()

/**
 * A long-form identity document, shipped only to models that can carry one.
 *
 * The premise of a document this size is that a model given enough understanding of the goals will
 * derive rules the author never wrote. Derivation is precisely what small models cannot do, and the
 * document consumes a prohibitive share of their window while they fail to do it — so it is gated
 * rather than recommended or banned.
 */
export const SoulSchema = z
    .object({
        file: z.string().min(1).meta({
            description:
                "The long-form identity document, relative to the workspace directory. Ships first in the static tier when the model meets `requires`.",
        }),
        requires: z
            .object({
                /** A comparison such as `">=200000"`, against the resolved window. */
                contextWindow: z.string().min(1).optional().meta({
                    description:
                        "A comparison against the resolved context window in tokens, such as `>=200000`.",
                }),
                /** Derived from the model id by size — `frontier` is 14B and up, or unsized. */
                class: z.enum(["frontier", "small"]).optional().meta({
                    description:
                        "The model class required, derived from the parameter count in the model id: `frontier` is 14B and up, or an id with no size.",
                }),
            })
            .strict()
            .optional()
            .meta({
                description:
                    "What the model must have to receive the full document. Every condition given must hold.",
            }),
        /** `distill` ships the committed compact file; summarising an identity automatically drops
         * exactly the parts that produce voice, so it is never done at runtime. */
        onUnmet: z.enum(["distill", "omit", "fail"]).default("distill").meta({
            description:
                "What ships when `requires` is not met: the hand-edited compact file, nothing, or a load failure.",
        }),
        /** The hand-edited compact file `soul distill` scaffolds. Required by `onUnmet: distill`. */
        distilled: z.string().min(1).optional().meta({
            description:
                "The hand-edited compact identity file that `soul distill` scaffolds, relative to the workspace directory. Needed when `onUnmet` is `distill` and the requirements are not met.",
        }),
    })
    .strict()

export const KnowledgeSchema = z
    .object({
        dir: z.string().min(1).meta({
            description:
                "Directory of keyword-gated knowledge files, relative to the manifest. A missing directory fails the load.",
        }),
        /** Entries activated in one turn. */
        maxActive: z.number().int().nonnegative().default(2).meta({
            description: "Knowledge entries activated in one turn.",
        }),
        /** Total across activated entries. Tier 3 is retrieved, never pinned, so it is outside
         * the workspace's 1,300-token cap. */
        budget: z.number().int().positive().default(600).meta({
            description:
                "Total tokens across the entries activated in one turn, outside the workspace budgets. An entry larger than this on its own fails the load.",
        }),
    })
    .strict()

export const ContextSchema = z
    .object({
        /** Total token budget. Defaults to the model's `contextWindow` capability. */
        window: z.number().int().positive().optional().meta({
            description:
                "Total token budget for one request. Unset, the main model's `contextWindow` capability is used.",
        }),
        reserveOutput: z.number().int().positive().default(4096).meta({
            description:
                "Tokens of the window held back for the reply, so the prompt cannot crowd it out. Must be less than the window, and never becomes `max_tokens`.",
        }),
        /** Absent means sized from the window — `observationBudget` in `context/budget.ts`. */
        observationMaxTokens: z.number().int().positive().optional().meta({
            description:
                "The most tokens of one tool observation the model sees; past it the output is cut to head and tail with an `artifact_read` pointer. Unset, a quarter of the window, between 2,000 and 32,000.",
        }),
        /**
         * Whether the agent may see which model it runs on (pilot.15). `hidden` drops the
         * model and media ids, endpoints, transports and key names from the prompt and from
         * `config_read`; everything else stays readable and settable. Events and the API keep them.
         */
        modelIdentity: z.enum(["shown", "hidden"]).default("shown").meta({
            description:
                "Whether the agent may see which model it runs on. Hidden drops model and media ids, endpoints, transports and key names from the prompt and from `config_read`; events and the API keep them.",
        }),
        /**
         * **Deprecated from Phase 3.5** — an alias for `static`, warning at load.
         *
         * Kept resolving against the *manifest* directory rather than the workspace directory, which
         * is what makes it an alias rather than a rename: a manifest that worked before Phase 3.5
         * finds the same files after it.
         */
        files: z.array(z.string().min(1)).default([]).meta({
            description:
                "Deprecated: use `static`. An alias that warns at load and resolves against the manifest directory; setting both is a load failure.",
        }),
        /** Directory the tier lists resolve against. Relative to the manifest. */
        workspace: z.string().min(1).default("./workspace").meta({
            description:
                "Directory the workspace file lists (`static`, `volatile`, `reminder`, `soul`) resolve against, relative to the manifest.",
        }),
        /** Tier 0, slot 0. Cache-stable, read-only, before breakpoint A. */
        static: z.array(z.string().min(1)).default([]).meta({
            description:
                "Workspace files sent first in every prompt: cache-stable and read-only to the agent.",
        }),
        /** Tier 1, slot 4. Writable, *after* breakpoint A so a write leaves the cache intact. */
        volatile: z.array(z.string().min(1)).default([]).meta({
            description:
                "Workspace files the agent may write to, such as its notes, sent after the cached prefix so a write does not invalidate it. The only writable tier.",
        }),
        /** Tier 2, slot 9. After the history, before the current input. One or two rules. */
        reminder: z.string().min(1).optional().meta({
            description:
                "A workspace file injected after the conversation history and before the current input, for one or two rules the model must not lose.",
        }),
        budgets: WorkspaceBudgetsSchema.prefault({}).meta({
            description:
                "Token caps per workspace tier and overall, measured after frontmatter and comments are stripped. Every token inside them is paid on every turn.",
        }),
        rules: RulesSchema.prefault({}).meta({
            description:
                "The guard on how many imperative rules the static and reminder tiers may hold, given how reliably the model follows one.",
        }),
        /** Capability-gated long-form identity, with `requires` and `onUnmet`. */
        soul: SoulSchema.optional().meta({
            description:
                "A long-form identity document gated on the model, with a hand-edited compact fallback for models that cannot carry it.",
        }),
        /** Runtime-generated line about automatic compaction, rendered into slot 2. */
        compactionNotice: z.boolean().optional().meta({
            description:
                "Whether the prompt tells the model that context compacts automatically, so it does not wrap up work early on budget grounds. On unless set to `false`.",
        }),
        thresholds: ThresholdsSchema.prefault({}).meta({
            description:
                "Compaction ladder triggers, as fractions of the prompt budget (`window` minus `reserveOutput`). Strictly ascending in stage order and between 0 and 1.",
        }),
    })
    .strict()

export const ToolBudgetSchema = z
    .object({
        max: z.number().int().positive().default(24).meta({
            description:
                "The most tools the model is shown at once, built-ins included. Pinning more than this fails the load.",
        }),
        /** Slots held for mutating tools so reads cannot starve writes. */
        reserveWrite: z.number().int().nonnegative().default(6).meta({
            description:
                "Catalogue slots held for mutating tools when resolution expands past `max`, so reads cannot starve writes. Must be less than `max`.",
        }),
    })
    .strict()

/**
 * What happens when untrusted content is in the turn and a mutating tool is requested.
 *
 * `refuse` is the default and never prompts, which is what makes it right for the unattended runs
 * this runtime exists for. `confirm` asks, and therefore needs an approver to be reachable — with
 * none, it refuses like `refuse` rather than proceeding. `allow` accepts the risk, stated rather
 * than assumed.
 */
export const ToolsUntrustedSchema = z
    .object({
        onMutate: z.enum(["refuse", "confirm", "allow"]).default("refuse").meta({
            description:
                "What happens when a tool that changes something is requested in a turn that has read untrusted content. `confirm` refuses when no approver is reachable.",
        }),
    })
    .strict()

/**
 * Which calls run, which ask, and which are refused.
 *
 * Named `policy` rather than `permissions` deliberately: `permissions` is already the plugin
 * manifest's block, where it is advisory and unenforced. Giving an enforced control the same word
 * as the project's one famously unenforced block is the worst available name.
 */
export const ToolsPolicySchema = z
    .object({
        // `allow` matches DEFAULT_POLICY, and for the same reason: pinning is the primary
        // authorization, and `ask` would mean every unattended run denies every call.
        mode: z.enum(["ask", "allow", "deny"]).default("allow").meta({
            description: "What happens to a call no `allow` or `deny` rule mentions.",
        }),
        allow: z.array(z.string().min(1)).default([]).meta({
            description:
                "Rules permitting a call: a tool name, or `Tool(pattern)` such as `exec(git *)`. A matching rule is also what lets a mutating tool run after untrusted content.",
        }),
        deny: z.array(z.string().min(1)).default([]).meta({
            description:
                "Rules refusing a call, in the same `Tool(pattern)` form. Checked before `allow`, so a deny has no exceptions.",
        }),
        /**
         * What `ask` means with nobody to ask — a schedule, a pipe, a channel with no approver. `wait`
         * keeps the approver on channel, schedule and stand-in turns, for an embedder that answers
         * approvals from another client (decision 21.63); with no approver at all it is `deny`.
         */
        onNoApprover: z.enum(["deny", "allow", "wait"]).default("deny").meta({
            description:
                "What `ask` means with nobody to ask: a schedule, a pipe, or a channel with no approver. `wait` holds a channel, schedule or stand-in turn until someone answers from another client (the console, the API), as before 0.5.0; with no approver at all it refuses, as `deny` does.",
        }),
    })
    .strict()

/** One set of pinned tools that loads on demand. See `ToolsSchema.groups`. */
export const ToolGroupSchema = z
    .object({
        /** One line the model reads in `tools_load` when the set is not loaded: what the set is for. */
        description: z.string().min(1).meta({
            description:
                "One line the model reads in `tools_load` while the group is not loaded, saying what the set is for.",
        }),
        /** Pinned or local slugs. A slug belongs to at most one group. */
        tools: z.array(z.string().min(1)).min(1).meta({
            description:
                "The group's tools: slugs from `pinned` or `local`. A slug belongs to at most one group.",
        }),
        /**
         * Words that load the set when the person's message mentions one, matched at the start of a
         * word and case-insensitively, so `email` also loads on "emails". Empty: the set loads only
         * when the model asks for it or the session already used it.
         */
        keywords: z.array(z.string().min(1)).default([]).meta({
            description:
                'Words that load the group when the person\'s message mentions one, matched at the start of a word and ignoring case, so `email` also matches "emails". Empty, the group loads only through `tools_load` or earlier use in the session.',
        }),
    })
    .strict()

/** A group's name: what `tools_load` takes, so it is kept to one plain token. */
const groupName = z
    .string()
    .regex(/^[a-z][a-z0-9_-]*$/, "a lowercase letter, then letters, digits, - or _")

export const ToolsSchema = z
    .object({
        /** Config only — never auto-detected, so behaviour cannot drift with the model. */
        dialect: z.enum(["nlt", "native"]).default("nlt").meta({
            description:
                "How tool calls are written: as text the runtime parses, or through the endpoint's native tool-calling API. Set explicitly and never auto-detected.",
        }),
        /**
         * Provider id → that provider's own configuration.
         *
         * A map rather than a scalar because `system`, `web` and `composio` are not alternatives:
         * an agent that runs commands and reads the web wants both, and the scalar field made that
         * unexpressible. Insertion order is priority order, as everywhere else in this manifest.
         *
         * Each provider validates its own block — core cannot, since it may not import one — so an
         * unknown key inside is refused by the provider package rather than here.
         */
        providers: z.record(slug, z.record(z.string(), z.unknown())).default({}).meta({
            description:
                "Where tools come from: provider id (`system`, `web`, `composio`, `mcp`, or one a plugin registers) to that provider's settings. Each provider checks its own block and refuses unknown keys; key order is priority order.",
        }),
        /** @deprecated The single-provider alias for `providers`. Warns; conflicts are refused. */
        provider: slug.optional().meta({
            description:
                "Deprecated: use `providers`. A single provider id; it warns at load, and setting it beside `providers` is a load failure.",
        }),
        /** @deprecated Goes with `provider`. */
        providerConfig: z.record(z.string(), z.unknown()).default({}).meta({
            description: "Deprecated: use `providers`. The settings for `provider`.",
        }),
        budget: ToolBudgetSchema.prefault({}).meta({
            description: "Caps on the size of the tool catalogue the model is shown.",
        }),
        pinned: z.array(z.string().min(1)).default([]).meta({
            description:
                "The provider tools this agent may call, by slug, resolved at load. A slug no provider resolves is a warning and the tool is absent.",
        }),
        search: z
            .object({
                enabled: z.boolean().default(false).meta({
                    description:
                        "Reserved. `true` is refused at load: runtime tool search stays off by design, so pin the tools instead.",
                }),
            })
            .strict()
            .prefault({})
            .meta({
                description:
                    "Runtime search over the providers' tool catalogue (not web search). Not available in this release.",
            }),
        /**
         * Pinned tools held out of the catalogue until a conversation needs them (decision 18.2).
         *
         * Not tool search: every slug here is already pinned, so the working set is still fixed at
         * load. A group only decides *when* its tools are in the request — the harness loads one when
         * the person's message mentions a keyword, keeps it for the rest of the session, and the model
         * can load one itself with `tools_load` when the keywords missed. Schedules, subagents and a
         * turn with an explicit tool allowlist get every group.
         */
        groups: z.record(groupName, ToolGroupSchema).default({}).meta({
            description:
                "Named sets of pinned tools kept out of the request until a conversation needs them. A keyword in the person's message, a `tools_load` call, or a call to one of the group's tools loads a group for the rest of the session; that call runs in the same step. Names are a lowercase letter, then letters, digits, `-` or `_`.",
        }),
        local: z
            .array(z.string().min(1))
            .default([])
            .meta({ description: "Built-in tools to enable, by name, such as `memory_write`." }),
        untrusted: ToolsUntrustedSchema.prefault({}).meta({
            description:
                "How the runtime treats a turn that has read untrusted content, such as a provider tool's result.",
        }),
        policy: ToolsPolicySchema.prefault({}).meta({
            description:
                "Which tool calls run, which ask an approver, and which are refused. A policy decides whether a call runs, not where; it is not a sandbox.",
        }),
        /**
         * What `tool.call` and `tool.result` carry (pilot.5). `none` is the hash and
         * the size, as always. `redacted` adds the arguments and the first 2 KB of the output, with
         * values under secret-looking keys and the values of secret-named environment variables
         * replaced. Person-only: it decides what every event subscriber and webhook receives.
         */
        eventDetail: z.enum(["none", "redacted"]).default("none").meta({
            description:
                "What `tool.call` and `tool.result` events carry: a hash and size only, or also the arguments and the first 2 KB of output with secret-looking values redacted.",
        }),
    })
    .strict()

export const PhaseSchema = z
    .object({
        /** Slugs, `tag:<name>` annotations, or `*`. */
        allow: z.array(z.string().min(1)).meta({
            description:
                "Tools visible in this phase: slugs, `tag:<name>` annotations, or `*`. An entry matching no resolved tool fails the load.",
        }),
        entry: z.boolean().optional().meta({
            description:
                "Marks the phase a session starts in. With none marked, the first declared phase is the entry.",
        }),
    })
    .strict()

export const SkillsSchema = z
    .object({
        dir: z.string().min(1).default("./skills").meta({
            description:
                "Directory scanned for `*/SKILL.md`, relative to the manifest. A missing directory fails the load.",
        }),
        maxActive: z.number().int().nonnegative().default(1).meta({
            description: "Skill bodies injected into one turn.",
        }),
        /**
         * Normalised BM25 floor. Below it, no skill activates.
         *
         * Calibrated to the normalisation in `skills/select.ts`, which bounds a score in `[0, 1)` —
         * changing that formula invalidates this default, and both sides say so.
         */
        threshold: z.number().default(0.35).meta({
            description:
                "The normalised BM25 score, from 0 to 1, a skill must reach against the turn's input to activate.",
        }),
        /**
         * The skills whose scripts may run (pilot.14). Absent, every skill's do, as before;
         * present, a skill not named here is still selected and read, but its scripts are not tools.
         * The operator's list: a skill arriving by `git pull` or a person's upload cannot add itself,
         * and `config_set` cannot change it.
         */
        trusted: z.array(z.string().min(1)).optional().meta({
            description:
                "The skills whose scripts may run, by name. A skill not listed is still selected and read, but its scripts are documentation only; absent, every skill's scripts run. The agent cannot change this list.",
        }),
        // No `budget`, and its absence is the design (decision 11.59). A per-turn token cap on skills
        // only ever converted "the right procedure" into "no procedure": `maxActive` already bounds a
        // turn to one body, so the second limit added no protection and produced a refusal at install,
        // at load *and* mid-turn for a file somebody had deliberately chosen. Size is shown where the
        // choice is made — the catalogue prints every body's token count — and `skills validate` warns
        // above the spec's advised 5,000. Nothing refuses.
        // No `sources` field, and its absence is the design (decision 11.46). Where skills come from is
        // a machine-level list the CLI owns, not a property of one agent — and a fetchable URL inside the
        // document `Runtime.create` reads is an invitation to resolve it there, which is hard rule 4 and
        // the reason this project exists. The runtime's only relationship with a source is that a
        // directory was copied before it ever started.
    })
    .strict()

export const MemorySchema = z
    .object({
        /**
         * Which retriever backs slot 10. Only `fts5` exists; an unknown name is refused at load with
         * the known ones named, rather than silently retrieving nothing.
         *
         * A string rather than an enum because `MemoryRetriever` is a function-shaped seam and the
         * point of a seam is that something else can occupy it — the vectors this phase refuses until
         * lexical is proven insufficient arrive here as another name, not as another pipeline.
         */
        retriever: z.string().min(1).default("fts5").meta({
            description:
                "The retrieval backend. Only `fts5` exists in this release; an unknown name is refused at load.",
        }),
        /**
         * Where eviction files older notes, relative to the manifest. Indexed; never carried.
         *
         * The carried file is the workspace's `volatile` tier and is configured there. This directory
         * is its overflow: `memory_write` appends to the carried file, and when that file passes its
         * budget the oldest notes move here, where only retrieval reaches them.
         */
        dir: z.string().min(1).default("./memory").meta({
            description:
                "Where older notes move when the carried notes file passes its budget, relative to the manifest. Indexed for retrieval, never carried in the prompt.",
        }),
        /**
         * Passages injected in one turn. Slot 7 is retrieved, never pinned; compaction may drop it.
         *
         * Five rather than three since `includeHistory` began indexing conversations: a corpus that
         * holds both notes and exchanges answers "where did we get to" from several passages, and three
         * is one exchange plus the two notes that happen to share its vocabulary.
         */
        maxActive: z.number().int().nonnegative().default(5).meta({
            description:
                "Remembered passages injected into one turn. `0` turns injection off and leaves `memory search` working.",
        }),
        /**
         * Score floor after original-query coverage and recency. The lexical component still uses the
         * same `rank/bm25.ts` scale as skills; `memory search` exposes both terms.
         *
         * **Lower than skills' 0.35 on purpose, because the two want opposite errors.** A wrong skill
         * *displaces* the right one at `maxActive: 1`, so routing pays for precision; an extra
         * remembered passage costs twenty tokens under a budget that already caps the slot, so
         * retrieval pays for recall.
         *
         * Measured over 5,000 passages: the original thirteen direct cases remain green, while a
         * four-term question sharing only `1998` falls to 0.123. A genuine one-term query has coverage
         * 1 and remains eligible.
         */
        threshold: z.number().default(0.2).meta({
            description:
                "The score a passage must reach to be injected, after query coverage and recency are applied.",
        }),
        /**
         * Total tokens across injected passages. Outside the workspace cap — this tier is retrieved.
         *
         * **Raised from 600 when `includeHistory` was implemented, and the change was required rather
         * than generous.** 600 was sized for note bullets, which are one line; a conversation exchange
         * is a question and a reply, capped at 600 characters a side by `MAX_INDEXED_MESSAGE_CHARS`, so
         * a full one estimates near 320 tokens and bills nearer 370 — `estimateTokens` runs 16–20% low
         * on exactly this kind of mixed text. Two exchanges would have exhausted the old budget.
         *
         * The interaction with `selectPassages` is why an undersized budget is worse than it looks: it
         * stops at the first passage that does not fit and never skips past it, so one exchange too
         * large for the budget does not merely go uninjected — it sits at the top of the ranking and
         * blocks everything behind it. A ceiling, not a target: nothing is injected to fill it.
         */
        budget: z.number().int().positive().default(2000).meta({
            description:
                "Total tokens across the passages injected into one turn, outside the workspace budgets.",
        }),
        /**
         * Index the person's messages and the agent's replies as well as the notes.
         *
         * **Tool observations are never indexed, at any setting.** That is where untrusted text lives —
         * a fetched page, a provider result — and indexing it would make prompt injection *durable*:
         * text a stranger wrote, retrieved into slot 10 in a later session, long after the write gate
         * that fenced it stopped applying. `ChatMessage.origin` is what makes the distinction reliable,
         * since under a text dialect an observation comes back as a `user` message and the role does
         * not say.
         */
        includeHistory: z.boolean().default(true).meta({
            description:
                "Also index the person's messages and the agent's clean replies, not only saved notes. Tool observations are never indexed.",
        }),
        /**
         * Read and write `agents:<owner>`, the memory this agent's owner's agents share (decision 15.8).
         * Only matters when the agent is assigned. `false` opts out both ways: `memory_write` stays
         * private and the pool is never read. `docs/23-SPEC-SESSIONS.md`.
         */
        shared: z.boolean().default(true).meta({
            description:
                "For an agent assigned to an owner, read and write the memory the owner's agents share (`agents:<owner>`). `false` keeps `memory_write` private and never reads the pool.",
        }),
        /**
         * Fact capture (decision 18.6): after a turn that read outside content through a tool, the
         * harness records what the turn established in `file`, replacing an earlier fact on the same
         * subject. Absent means off. `memory/capture.ts` has the reasoning and the limits.
         */
        capture: z
            .object({
                file: z.string().min(1).meta({
                    description:
                        "The workspace file captured facts are written to. It must be listed in `context.volatile` (so every turn carries it) and declare `editable: none` (so only the runtime writes it). Its `budget` caps it; the oldest facts move to `facts-YYYY-MM.md` in `memory.dir`.",
                }),
                maxFacts: z.number().int().min(1).max(30).default(20).meta({
                    description: "The most facts one turn may add or replace.",
                }),
            })
            .strict()
            .optional()
            .meta({
                description:
                    "After a turn that read a file, an app or another tool's result, write down the facts it established, so a later conversation starts from them. Uses the `compactor` model role (`main` when none is set). Omit to turn off.",
            }),
    })
    .strict()

/**
 * How a turn's session key is chosen (decision 15.6, `docs/23-SPEC-SESSIONS.md`).
 *
 * `channel-peer` is the default and is what every surface did before: the key sent is the key used.
 * `owner` puts every turn from the assigned owner — any channel, the web, the terminal — in one
 * conversation; `peer` does the same for each registered participant. The default does not move:
 * embedders choose and parse their own keys, and `init` writes `owner` into what it generates.
 */
export const SESSION_SCOPES = ["owner", "peer", "channel-peer"] as const
export type SessionScope = (typeof SESSION_SCOPES)[number]

export const SessionsSchema = z
    .object({
        scope: z.enum(SESSION_SCOPES).default("channel-peer").meta({
            description:
                "How a turn's conversation is chosen: one per surface, one for the assigned owner across every surface, or that plus one per registered participant. A room, a schedule and a peer ask always keep their own.",
        }),
    })
    .strict()

/**
 * Not strict: `tokenEnv`, `mode`, `authDir` and friends are validated by the channel plugin's
 * own schema, and stripping them here would delete the channel's entire configuration.
 */
export const ChannelSchema = z
    .object({
        type: slug.meta({
            description:
                "The channel type: `telegram`, `whatsapp`, `teams`, `slack`, or one a plugin registers. Type-specific fields sit beside the common ones and are checked by the channel.",
        }),
        id: slug.meta({
            description:
                "This channel's id, unique within the agent. Used in session keys and delivery targets.",
        }),
        /** Inbound allowlist. `["*"]` permits anyone. Inbound only — no effect on delivery. */
        allowFrom: z.array(z.string().min(1)).optional().meta({
            description:
                "Who may message the agent on this channel, in the channel's own sender format; `*` permits anyone. Absent or empty permits nobody. Inbound only: it has no effect on delivery.",
        }),
        /**
         * Senders whose messages go to the embedder's `channel.claim` webhook hook before `allowFrom`
         * is asked (decision 19.1). A person's field, floored like `allowFrom`.
         */
        claim: z.array(z.string().min(1)).optional().meta({
            description:
                "Senders whose messages are offered first to a webhook subscription listing the `channel.claim` hook, matched like `allowFrom`; `*` offers everyone's. The hook answers handled (no turn) or pass (allowFrom and the turn as usual). Absent or empty offers nobody's.",
        }),
        /**
         * How old a message may be and still start a turn. A channel that was down receives what
         * piled up when it reconnects, and answering yesterday's "are you there?" is worse than not
         * answering it. Absent answers everything, as before.
         */
        maxAgeMs: z.number().int().positive().optional().meta({
            description:
                "A message older than this, by the provider's own timestamp, gets no turn: it is reported as `agent.channel.rejected` with reason `stale`. For what piled up while the channel was disconnected. Absent answers every message, however old.",
        }),
        /**
         * What a sender `allowFrom` refuses is told, once. Without it a stranger hears nothing and
         * cannot tell a refusal from a bot that is down (VelaCrew PL-18).
         */
        refusedReply: z.string().trim().min(1).optional().meta({
            description:
                "Sent once to a sender `allowFrom` refuses, in a direct chat only, then never again to that chat. Absent says nothing to a refused sender, as before.",
        }),
        enabled: z.boolean().default(true).meta({
            description: "Whether the channel is started. A disabled channel is never constructed.",
        }),
        /**
         * A model role declared under `model:` that this channel's turns run on (pilot.14,
         * OpenClaw's `modelByChannel`): WhatsApp on a cheaper model than the web chat. Absent is
         * `main`, as before. A role that is not declared refuses the manifest rather than falling
         * back, for the reason a schedule's `role:` does.
         */
        role: slug.optional().meta({
            description:
                "A model role declared under `model` that this channel's turns run on instead of `main`. An undeclared role refuses the manifest. Experimental.",
        }),
    })
    .passthrough()

export const DeliveryTargetSchema = z
    .object({
        channel: slug.meta({ description: "The id of a channel this agent declares." }),
        to: z.string().min(1).meta({
            description:
                "The address the channel sends to, in that channel's format, such as a Telegram chat id. Not the same vocabulary as `allowFrom`.",
        }),
    })
    .strict()

export const DeliverySchema = z
    .object({
        /** Channel used when a turn has no origin — schedules, API-initiated turns. */
        default: slug.optional().meta({
            description:
                "A channel id for turns with no originating channel. Checked against the declared channels; nothing in this release routes by it, since a schedule names its recipient in `deliver`.",
        }),
        /**
         * What a channel reply carries. `all`, the default, is every step's prose
         * joined, as before. `final` is the last step's alone (`finalText`) when there is one, so a
         * lead-in the model repeats before each tool call reaches the person once.
         */
        reply: z.enum(["all", "final"]).default("all").meta({
            description:
                "What a channel reply carries: every step's prose joined, or only the last step's, so a lead-in repeated before each tool call reaches the person once.",
        }),
        targets: z.record(z.string(), DeliveryTargetSchema).default({}).meta({
            description:
                "Named delivery targets. Each entry's `channel` is checked against the declared channels. `owner` is the one name the runtime reads: where `notify_owner` and `ask_owner` reach the agent's owner over MCP.",
        }),
    })
    .strict()

/**
 * A JSON Schema node, as a manifest may write one.
 *
 * Recursive, and deliberately the **same shape** `ToolSpec.parameters` takes — because a team
 * member's declared artifact schema *becomes* a tool's parameter schema (see `team/artifact.ts`).
 * Reusing it means the artifact is validated by `coerceArgs` and repaired by the same one-attempt
 * path every tool call already uses, rather than by a second validator that would disagree with it
 * at the edges.
 *
 * Not `.strict()`: a JSON Schema in the wild carries keywords this runtime does not read
 * (`title`, `minimum`, `$comment`), and refusing a schema for carrying one would make every
 * copy-pasted schema an error. Unknown keywords are dropped rather than honoured, which is
 * narrower than the author may expect and is said so in the spec.
 */
const JsonSchemaNodeSchema: z.ZodType<{
    type: "string" | "number" | "integer" | "boolean" | "array" | "object"
    // `| undefined` on each, not merely optional: under `exactOptionalPropertyTypes` an optional
    // field and one that may hold `undefined` are different types, and Zod's inferred output is
    // the second. Annotating it as the first makes the recursive type unassignable to itself.
    description?: string | undefined
    enum?: (string | number | boolean)[] | undefined
    items?: unknown
    properties?: Record<string, unknown> | undefined
    required?: string[] | undefined
}> = z.lazy(() =>
    z.object({
        type: z.enum(["string", "number", "integer", "boolean", "array", "object"]).meta({
            description: "The JSON type of this value.",
        }),
        description: z.string().optional().meta({
            description: "What the value means, shown to the model that fills it in.",
        }),
        enum: z
            .array(z.union([z.string(), z.number(), z.boolean()]))
            .optional()
            .meta({ description: "The only values allowed." }),
        items: JsonSchemaNodeSchema.optional().meta({
            description: "For an array: the schema every element must satisfy.",
        }),
        properties: z
            .record(z.string(), JsonSchemaNodeSchema)
            .optional()
            .meta({ description: "For an object: the schema of each field, by name." }),
        required: z
            .array(z.string())
            .optional()
            .meta({ description: "For an object: the field names that must be present." }),
    }),
)

export const TeamMemberSchema = z
    .object({
        /**
         * How the supervisor names this member, and it must equal the member manifest's own `id`.
         *
         * Two ids would mean the `handoff` argument, the session key, the `handoff.*` events and the
         * stored row could disagree about who ran — and the one a reader has is whichever surface
         * they happened to look at. Checked at load rather than trusted.
         */
        id: slug.meta({
            description:
                "The member's id, which must equal the `id` in its own manifest. The supervisor names the member by it in `handoff`.",
        }),
        /** Path to the member's own manifest, relative to this one. A member is a full agent. */
        manifest: z.string().min(1).meta({
            description:
                "Path to the member's own manifest, relative to this one. A member is a full agent.",
        }),
        /**
         * What this member is for, rendered as the `handoff` tool's guidance.
         *
         * Required, because the supervisor's only basis for choosing between members is this
         * sentence. A team whose members are described as "researcher" and "writer" and nothing
         * else is a team the model picks from by name-similarity.
         */
        task: z.string().min(1).meta({
            description:
                "What the member is for, rendered as the `handoff` tool's guidance. The supervisor chooses between members by this sentence.",
        }),
        /**
         * JSON Schema the member's returned artifact must satisfy.
         *
         * Becomes the parameter schema of a `submit_artifact` tool layered onto the member for the
         * duration of one handoff — so "did it work" is a boolean decided by the same coercion the
         * rest of the tool layer uses, which is what decision 10.3 asks for.
         */
        artifact: z
            .object({
                type: z
                    .literal("object")
                    .meta({ description: "An artifact is always a JSON object." }),
                properties: z.record(z.string(), JsonSchemaNodeSchema).meta({
                    description: "The artifact's fields, each a JSON Schema, by name.",
                }),
                required: z
                    .array(z.string())
                    .optional()
                    .meta({ description: "Field names the artifact must include." }),
            })
            .strict()
            .meta({
                description:
                    "JSON Schema object the member's result must satisfy. It becomes the parameters of the `submit_artifact` tool the member gets for one handoff.",
            }),
    })
    .strict()

/**
 * Sub-agents this agent may delegate to.
 *
 * Declaring it is what registers the `handoff` tool, which is why there is no separate switch —
 * decision 4.53's rule, one level up: a capability reachable only by someone who already knows the
 * field name is a capability the generated manifest is hiding, and a `team` block with no members
 * is a team.
 */
export const TeamSchema = z
    .object({
        members: z.array(TeamMemberSchema).min(1).meta({
            description:
                "The agents the supervisor may hand work to, each with its own manifest. They run one at a time.",
        }),
    })
    .strict()

/**
 * A throwaway child of this agent that runs a routed tool call in a context of its own (pilot.6), or a
 * task the model hands it with `delegate` when it declares `spawn: true` (decision 15.20).
 *
 * Routing is the harness's decision, never the model's: when the parent calls a slug under
 * `route.tools`, the policy and the write gate decide as they always do, and only then does the child
 * run instead of the tool. The parent's observation is the child's artifact, not the raw output.
 *
 * `tools` names slugs exactly, and each must be one the parent pins or lists under `tools.local`: a
 * child only ever narrows the parent's authority (decision 10.5). Checked in `validateManifest`, so
 * `validate` refuses what `run` would.
 */
export const SubagentSchema = z
    .object({
        name: slug.meta({
            description: "Unique name for the child, used in events, sessions and usage.",
        }),
        /** What the child is for. Rendered into its task ahead of the call it was handed. */
        task: z.string().min(1).meta({
            description:
                "What the child is for, written into its task ahead of the call or task it is handed.",
        }),
        tools: z.array(z.string().min(1)).min(1).meta({
            description:
                "The slugs the child may call, each in the parent's `tools.pinned` or `tools.local`. A child only narrows the parent's tools.",
        }),
        /** The slugs whose calls run this child. Optional when `spawn` is set; one of the two is required. */
        route: z
            .object({
                tools: z.array(z.string().min(1)).min(1).meta({
                    description:
                        "The slugs whose calls run this child instead of the tool. Each must be in this child's `tools`, and a slug is routed by one child only.",
                }),
            })
            .strict()
            .optional()
            .meta({
                description:
                    "Calls the harness hands to this child after the policy allows them. One of `route` or `spawn` is required.",
            }),
        /**
         * The model may start this child itself, with `delegate` (`docs/25-SPEC-FAN-OUT.md`, decision
         * 15.20). Opt-in per child: routing stays the harness's decision for every child that does not
         * say so.
         */
        spawn: z.boolean().default(false).meta({
            description: "Lets the model start this child itself with the `delegate` tool.",
        }),
        /** The artifact's schema. Absent: `{summary}`. */
        artifact: TeamMemberSchema.shape.artifact.optional().meta({
            description:
                "JSON Schema object for what the child returns. Absent, a single `summary` string.",
        }),
        /** A model role for this child. Absent: `model.subagent` when declared, else `main`. */
        model: z.string().min(1).optional().meta({
            description:
                "A model role declared under `model` for the child. Absent, `model.subagent` when declared, else `main`.",
        }),
        /** Lowers the parent's `limits.maxSteps` for the child, never raises it. */
        maxSteps: z.number().int().positive().optional().meta({
            description: "Step limit for the child. Lowers `limits.maxSteps`, never raises it.",
        }),
        /**
         * The routed call's bound in milliseconds, in place of `limits.toolTimeoutMs` for this child's
         * `route.tools` (pilot.15), and the bound on each `delegate` task this child runs. A child reading fifteen messages one call at a time needs
         * longer than one tool should be given, and raising the tool bound would raise it for `exec`
         * too. The child is still ended a second before it, so it reports a timeout.
         */
        timeoutMs: z.number().int().positive().optional().meta({
            description:
                "Time limit in milliseconds for a routed call, in place of `limits.toolTimeoutMs`, and for each `delegate` task this child runs.",
        }),
    })
    .strict()

/**
 * One media capability: which provider does it, with what model, bounded by a hard timeout.
 *
 * `provider` names a media provider the way `api` names a model transport — `openai` is built in (any
 * endpoint speaking `/audio/transcriptions` and `/images/generations`), `aws` comes from the
 * `media-aws` plugin (Amazon Transcribe, Nova Canvas), and an unknown one refuses the load.
 */
const MediaSectionFields = {
    provider: z.string().min(1).meta({
        description:
            "The media provider: `openai` (any compatible endpoint) is built in and `aws` comes from the media-aws package. An unknown provider refuses the load.",
    }),
    /** Sent to the provider as its model id: `whisper-1`, `gpt-image-1`, `amazon.nova-canvas-v1:0`. */
    model: z.string().min(1).optional().meta({
        description:
            "The provider's model id, such as `whisper-1`, `gpt-image-1` or `amazon.nova-canvas-v1:0`.",
    }),
    /** For `openai`: the endpoint's base URL ending at the version segment. */
    baseUrl: z.string().min(1).optional().meta({
        description: "For `openai`: the endpoint's base URL, ending at the version segment.",
    }),
    /** The *name* of an env var. A literal key here fails validation. */
    apiKeyEnv: z.string().min(1).optional().meta({
        description:
            "The NAME of the environment variable holding the provider's key, never the key itself.",
    }),
    /** Provider-specific settings, validated by that provider (for `aws`: `region`, `languageCode`). */
    options: z.record(z.string(), z.unknown()).optional().meta({
        description:
            "Provider-specific settings, checked by that provider (for `aws`: `region`, `languageCode`, `voiceId` and others).",
    }),
}

export const MediaSchema = z
    .object({
        /**
         * Voice notes on channels become text before the turn. The timeout covers the download and
         * the transcription together and is **hard**: a provider that never answers is abandoned and
         * the sender is told, because a hung transcription holds that conversation's queue and
         * silences the person for good.
         */
        transcription: z
            .object({
                ...MediaSectionFields,
                timeoutMs: z.number().int().positive().default(60_000).meta({
                    description:
                        "Hard limit in milliseconds on downloading and transcribing one voice note together. Past it the sender is told and no turn runs.",
                }),
                /** A voice note larger than this is refused before it is downloaded. */
                maxBytes: z
                    .number()
                    .int()
                    .positive()
                    .default(25 * 1024 * 1024)
                    .meta({
                        description:
                            "Largest voice note accepted, in bytes. Checked before downloading when the channel reports a size.",
                    }),
            })
            .strict()
            .optional()
            .meta({
                description: "Turns voice notes on channels into text before the turn runs.",
            }),
        /**
         * Speaks the reply to a voice note as a voice note too (pilot.15), after the text,
         * on a channel that can carry one. Only a turn that began as a voice note is answered in
         * audio; typed messages are never spoken to. The provider returns Ogg/Opus, which is what a
         * WhatsApp or Telegram voice note is.
         */
        speech: z
            .object({
                ...MediaSectionFields,
                timeoutMs: z.number().int().positive().default(60_000).meta({
                    description: "Time limit in milliseconds for synthesising one voice note.",
                }),
                /**
                 * Characters per voice note. A longer reply becomes several notes split at sentence
                 * ends rather than being cut: 3,000 is Polly's limit for one request.
                 */
                maxCharacters: z.number().int().positive().default(3000).meta({
                    description:
                        "Characters per voice note. A longer reply becomes several notes, split at sentence ends.",
                }),
            })
            .strict()
            .optional()
            .meta({
                description:
                    "Answers a voice note with a voice note, after the text reply, on channels that can carry one. Typed messages are never answered in audio.",
            }),
        /** Declaring it registers the `image_generate` tool; images land in the agent's `media/`. */
        image: z
            .object({
                ...MediaSectionFields,
                timeoutMs: z.number().int().positive().default(120_000).meta({
                    description: "Time limit in milliseconds for generating one image.",
                }),
                /** `WIDTHxHEIGHT`, the default shape; an `aspect` keeps its area (decision 19.5). */
                size: z
                    .string()
                    .regex(/^[0-9]+x[0-9]+$/)
                    .default("1024x1024")
                    .meta({
                        description:
                            "Image size in pixels as `WIDTHxHEIGHT`: the default shape, used when `image_generate` is not asked for an `aspect`.",
                    }),
            })
            .strict()
            .optional()
            .meta({
                description:
                    "Image generation. Declaring it registers the `image_generate` tool; images are saved under the agent's `media/`.",
            }),
    })
    .strict()

/**
 * Answering for the owner while they are away (Phase 28). Only in a DM between two people, and only
 * for the human the agent is assigned to. Off unless declared.
 */
export const StandInSchema = z
    .object({
        enabled: z.boolean().default(false).meta({
            description:
                "Whether the agent answers for its assigned owner in a DM between two people while the owner is offline.",
        }),
        /**
         * How long after a message to an offline owner the agent answers for them. 0 answers at once.
         * The owner coming online, or replying, before then cancels it.
         */
        escalateAfterMs: z.number().int().nonnegative().default(0).meta({
            description:
                "How long in milliseconds after a message to an offline owner the agent answers for them; `0` answers at once. The owner coming online or replying first cancels it.",
        }),
    })
    .strict()

/**
 * Handing work to other members' agents in the same silo (Phase 28). A target declares what it
 * offers; a coordinator declares whom it may use. The handoff that results is the team one: a fresh
 * session, a typed artifact, the same depth limit.
 */
export const DelegationSchema = z
    .object({
        /** What this agent takes on for others: a task line and the artifact it returns. */
        offer: z
            .object({
                task: z.string().min(1).meta({
                    description: "One line saying what this agent takes on for others.",
                }),
                artifact: z
                    .object({
                        type: z
                            .literal("object")
                            .meta({ description: "An artifact is always a JSON object." }),
                        properties: z.record(z.string(), JsonSchemaNodeSchema).meta({
                            description: "The artifact's fields, each a JSON Schema, by name.",
                        }),
                        required: z
                            .array(z.string())
                            .optional()
                            .meta({ description: "Field names the artifact must include." }),
                    })
                    .strict()
                    .meta({
                        description:
                            "JSON Schema object the returned result must satisfy, through `submit_artifact`.",
                    }),
            })
            .strict()
            .optional()
            .meta({
                description:
                    "What this agent takes on when another member's agent delegates to it: a task line and the artifact it returns.",
            }),
        /** The agents this one may delegate to, by id, or "*" for every agent that offers. */
        to: z
            .union([z.literal("*"), z.array(slug).min(1)])
            .optional()
            .meta({
                description:
                    "The agents this one may delegate to, by id, or `*` for every agent that declares an `offer`.",
            }),
        /**
         * Free-form asks between one person's agents (`ask_agent`, decisions 15.9 and 15.15;
         * `docs/24-SPEC-PEER-ASK.md`). Both sides opt in: an agent is offered another that declares it
         * too and is assigned to the same person, or to nobody (a shared agent). Off unless declared;
         * `init` writes it on.
         */
        ask: z.boolean().default(false).meta({
            description:
                "Lets this agent ask the same person's other agents free-form questions with `ask_agent`, and be asked by them. Both agents must declare it.",
        }),
    })
    .strict()

export const ScheduleSchema = z
    .object({
        id: slug.meta({
            description: "Stable id, unique on this agent. Used for updates and idempotency.",
        }),
        kind: z.enum(["cron", "every", "at"]).meta({
            description:
                "How `expr` is read: a cron expression, a repeating duration, or a single instant.",
        }),
        /** cron: 5 or 6 field. every: duration (`15m`). at: ISO 8601, max +10 years. */
        expr: z.string().min(1).meta({
            description:
                "cron: 5 or 6 fields (`0 9 * * 1-5`). every: a duration (`15m`, `2h`). at: an ISO 8601 instant, at most ten years ahead.",
        }),
        task: z.string().min(1).meta({
            description: "The message the agent receives when the schedule fires.",
        }),
        /** Required at write time — `{channel,to}` or the literal `"none"`. */
        deliver: z.union([z.literal("none"), DeliveryTargetSchema]).meta({
            description:
                'Where the reply goes: `{channel, to}` naming a declared channel, or `"none"` to leave it on the event stream.',
        }),
        session: z.string().min(1).default("isolated").meta({
            description:
                "`isolated` gives each run a fresh session; `shared:<key>` makes every run continue the session `<key>`. Any other value behaves as `isolated`.",
        }),
        /**
         * A model role this run uses instead of `main`.
         *
         * Names an entry under `model:` — one of the reserved three, or a custom one. Absent is
         * `main`, which is why it is optional rather than defaulted to the string: "unset" and
         * "explicitly main" are the same behaviour, and a default would make a listing claim the
         * author wrote something they did not.
         */
        role: slug.optional().meta({
            description: "A model role declared under `model` to run on instead of `main`.",
        }),
        /**
         * Limits for this schedule's runs (pilot.5). They only narrow what the agent already has:
         * `tools.allow` selects from its catalogue with the phase grammar (`slug`, `tag:read`, `*`),
         * and the two numbers are capped by `limits`. A schedule may be written by the agent itself
         * (`config_set`), so one that could raise them would be a way round its own budget.
         */
        tools: z
            .object({
                allow: z.array(z.string().min(1)).min(1).meta({
                    description:
                        "Tools these runs may use, in the phase grammar: a slug, `tag:<name>`, or `*`. An entry naming nothing the agent has is refused.",
                }),
            })
            .strict()
            .optional()
            .meta({ description: "Narrows the agent's tools for these runs." }),
        timeoutMs: z.number().int().positive().optional().meta({
            description: "A run's time limit in milliseconds. Capped by `limits.turnTimeoutMs`.",
        }),
        maxSteps: z.number().int().positive().optional().meta({
            description: "A run's step limit. Capped by `limits.maxSteps`.",
        }),
        enabled: z.boolean().default(true).meta({
            description: "A disabled schedule is kept and listed, and never fires.",
        }),
        /** IANA name. Defaults to `TZ`, then UTC. */
        timezone: z.string().min(1).optional().meta({
            description:
                "IANA zone name the cron expression is read in. Unset, the host's zone (`TZ`), then UTC.",
        }),
        /**
         * The first occurrence of an `every` series (decision 20.10). Whole-day intervals then count
         * calendar days at its local time in `timezone`, so "every 14d from Monday 09:00" stays 09:00.
         */
        start: z.string().min(1).optional().meta({
            description:
                "every only: the first occurrence, an ISO 8601 instant with an offset (`2026-12-14T09:00:00+06:00`). The series is start plus whole intervals; an interval of whole days is counted in calendar days at start's time of day in `timezone`, so it keeps that time across daylight saving. Absent: the first run is one interval after the schedule is written.",
        }),
        /** `none` fires on the occurrence itself (decision 20.11). Absent keeps decision 9.10's offset. */
        jitter: z.literal("none").optional().meta({
            description:
                "`none` fires at the occurrence itself. Absent displaces every fire by a fixed offset derived from the id, a tenth of the interval and at most 15 minutes, which spreads many schedules' load.",
        }),
    })
    .strict()

export const PluginRefSchema = z.union([
    z.string().min(1),
    z
        .object({
            spec: z.string().min(1).meta({
                description:
                    "The plugin: a package name, or a path relative to the manifest. Resolved at boot and never installed.",
            }),
            config: z
                .record(z.string(), z.unknown())
                .default({})
                .meta({ description: "Settings passed to the plugin." }),
        })
        .strict(),
])

/**
 * When to conclude the model is stuck rather than working.
 *
 * A step cap protects against a model that loops; it is simply bad at it. Set low enough to catch a
 * loop it also stops real work — a six-step budget cut an agent off one step after it had installed
 * the dependency it needed — and set high enough for real work it lets a loop run to the cap. What
 * actually distinguishes the two is repetition: a working agent's calls differ, a stuck one's do not.
 *
 * So the cap is generous and this is the guard. Compared on slug *and* arguments, because the same
 * tool with different arguments is progress; `exec ls` twice in a row is not.
 */
export const NoProgressSchema = z
    .object({
        /**
         * Identical consecutive tool calls before the turn ends as `no_progress`. Two is a retry, which
         * is often correct — a transient failure deserves one more try. Three is a pattern.
         */
        identicalCalls: z.number().int().min(2).default(3).meta({
            description:
                "Identical consecutive tool calls (same slug and arguments) before the turn ends as `no_progress`.",
        }),
        /**
         * Calls to any one tool in a turn, whatever the arguments, before it ends as `no_progress`
         * (pilot.13). Absent is no limit, which is what every turn had before. For churn the
         * identical-call check cannot see: a mail delta or a CRM lookup called forty times with new
         * arguments each time.
         */
        sameTool: z.number().int().min(2).optional().meta({
            description:
                "Calls to any one tool in a turn, whatever the arguments, before the turn ends as `no_progress`. Absent, no limit.",
        }),
    })
    .strict()

export const LimitsSchema = z
    .object({
        /**
         * Steps per turn before forced termination, reported as `reason: max_steps`.
         *
         * Generous on purpose. The previous default assumed a step budget was a *plan* — "a two-tool
         * chain needs five steps, one spare" — which is the budget for answering a question, not for
         * doing work. Real work recovers: a mangled command becomes a script file, a missing library
         * gets installed, a failed test gets read. `noProgress` is what stops a loop; this only stops
         * a runaway.
         */
        maxSteps: z.number().int().positive().default(40).meta({
            description:
                "Steps per turn before the turn ends as `max_steps`. It stops a runaway; `noProgress` is what stops a loop.",
        }),
        noProgress: NoProgressSchema.prefault({}).meta({
            description: "When a turn is stopped for repeating itself.",
        }),
        /** Must exceed any upstream timeout on the model endpoint. */
        turnTimeoutMs: z.number().int().positive().default(1_800_000).meta({
            description:
                "Time limit for one turn, in milliseconds. Must exceed any upstream timeout on the model endpoint.",
        }),
        toolTimeoutMs: z.number().int().positive().default(120_000).meta({
            description: "Time limit for one tool execution, in milliseconds.",
        }),
        /** Read-only tools only; mutating tools always serialise. */
        maxParallelTools: z.number().int().positive().default(4).meta({
            description:
                "Read-only tool calls that may run at once. Mutating calls always run one at a time.",
        }),
        /**
         * Turns of this agent running at once, across every session. Absent is unlimited, which is
         * what every agent had before this field existed. Over the cap a new turn is **refused**, not
         * queued — `429` over the wire, the refusal text on a channel, an error on a schedule run.
         */
        maxConcurrentTurns: z.number().int().positive().optional().meta({
            description:
                "Turns of this agent running at once, across every session. Over it a new turn is refused, not queued. Absent, no limit.",
        }),
        /**
         * How long a pending reload lets new turns keep running on the old configuration, in ms,
         * before they wait for the swap instead. Turns already running always finish on the old one;
         * this bound is what stops a constantly busy agent postponing a reload forever. 0 holds new
         * turns at once.
         */
        reloadHoldMs: z.number().int().nonnegative().default(30_000).meta({
            description:
                "While a reload waits for running turns, how long in milliseconds new turns keep starting on the old settings before they wait for the swap. `0` holds new turns at once.",
        }),
        /**
         * In a room, how many agent replies deep a message may be and still make this agent answer
         * (Phase 27). A human's message is hop 0; each agent reply is one more. Past it the agent
         * reads the message and does not answer, and `conversation.skipped` says why — the guard
         * against two agents replying to each other forever.
         */
        maxHops: z.number().int().nonnegative().default(4).meta({
            description:
                "In a room, how many agent replies deep a message may be and still make this agent answer; a human's message is hop 0. Experimental.",
        }),
        /**
         * Model tokens (prompt + output, every call the meter records) this agent may spend in a
         * rolling window. Checked when a turn **starts**: a turn under the budget runs to its end, so
         * the overshoot is bounded by one turn and stopping mid-work is never the outcome. Absent is
         * unlimited.
         */
        tokens: z
            .object({
                max: z.number().int().positive().meta({
                    description:
                        "Prompt plus output tokens, across every metered model call, allowed in one window.",
                }),
                windowMs: z.number().int().positive().meta({
                    description: "The rolling window's length, in milliseconds.",
                }),
            })
            .strict()
            .optional()
            .meta({
                description:
                    "A model token budget over a rolling window, checked when a turn starts, so a running turn is never cut off. Absent, no limit.",
            }),
    })
    .strict()

export const ServerSchema = z
    .object({
        enabled: z.boolean().default(false).meta({ description: "Whether to serve the HTTP API." }),
        port: z.number().int().min(1).max(65535).default(7420).meta({
            description: "TCP port the HTTP API listens on.",
        }),
        /** Loopback by default. A public bind is explicit, and requires a token. */
        host: z.string().min(1).default("127.0.0.1").meta({
            description:
                "Address the HTTP API binds. A non-loopback address is reachable from the network and requires a token.",
        }),
        tokenEnv: z.string().min(1).default(`${BRAND.envPrefix}API_TOKEN`).meta({
            description:
                "The NAME of the environment variable holding the API's bearer token, never the token itself.",
        }),
        /**
         * Origins a browser may call this server from, written in full — `https://app.example.com`.
         *
         * Not needed for the ordinary cases and deliberately not defaulted: a page served by this
         * server is always allowed, and so is anything on loopback whatever port it is on, because
         * a published port mapping (`-p 8080:7420`) and a dev proxy both change the port and
         * neither is an attacker. **There is no wildcard.** A `*` here would be worst exactly where
         * this matters most — a loopback bind, where the spec permits omitting the token entirely.
         */
        allowedOrigins: z.array(z.string().min(1)).default([]).meta({
            description:
                "Extra browser origins allowed to call this server, written in full (`https://app.example.com`). Pages it serves and loopback origins are allowed already. No wildcard.",
        }),
        /**
         * Extra `Host` values a *loopback* bind will answer to.
         *
         * A loopback server refuses a request addressed to any other name, because that is what a
         * DNS-rebinding attack cannot hide — the browser sends the name it resolved. This is the
         * escape for the legitimate version: a reverse proxy on the same machine, or a hosts-file
         * entry somebody added on purpose. Ignored on a public bind, where the set of legitimate
         * names is the operator's to know and not ours to guess.
         */
        allowedHosts: z.array(z.string().min(1)).default([]).meta({
            description:
                "Extra `Host` values a loopback bind answers to, for a reverse proxy or hosts-file entry on the same machine. Ignored on a public bind.",
        }),
    })
    .strict()

export const AgentManifestSchema = z
    .object({
        apiVersion: z
            .string()
            .min(1)
            .meta({
                description: `The manifest contract version. Must be \`${BRAND.apiVersion}\`; it is never upgraded silently.`,
            }),
        // `~` is reserved: a shared memory scope's corpus key starts with one (`memory/scopes.ts`), and
        // an agent sharing that key would read and reconcile a team's notes as its own.
        id: slug
            .refine((value) => !value.startsWith("~"), {
                message:
                    "An agent id may not start with `~`; that prefix is reserved for shared memory scopes.",
            })
            .meta({
                description:
                    "The agent's id: unique within a runtime, and used in session keys and API paths. May not start with `~`.",
            }),
        name: z.string().min(1).optional().meta({ description: "Display name." }),
        /**
         * What this agent is for, in one line (decision 15.15). Shown beside its id to the agents that
         * may ask it (`ask_agent`), in `GET /v1/agents` and in the console. One line because it is
         * rendered into a tool description, where a line break splits a listing.
         */
        description: z
            .string()
            .min(1)
            .max(200, {
                message:
                    "A description is one line of at most 200 characters; it is rendered into every peer's ask_agent description.",
            })
            .refine((value) => !/[\r\n]/.test(value), {
                message: "A description is one line; put the detail in AGENTS.md.",
            })
            .optional()
            .meta({
                description:
                    "What this agent is for, in one line. Shown to the agents that may ask it (`ask_agent`), in `GET /v1/agents` and in the console.",
            }),
        /** Path to a base manifest. Shallow merge; arrays replace. */
        extends: z.string().min(1).optional().meta({
            description:
                "Path to a base manifest, relative to this one. Merged at the top level only: a key set here replaces the base's whole value.",
        }),

        model: ModelSchema.meta({
            description:
                "The models this agent calls, by role. `main` is required; any other key is a custom role.",
        }),
        context: ContextSchema.prefault({}).meta({
            description:
                "How the prompt is budgeted and assembled: the window, workspace files, and compaction.",
        }),
        tools: ToolsSchema.prefault({}).meta({
            description:
                "Which tools the agent has, where they come from, and the policy on calling them.",
        }),
        phases: z.record(z.string(), PhaseSchema).optional().meta({
            description:
                "Named phases, each limiting which tools the model sees. Declaring more than one registers `phase_set`; key order matters.",
        }),
        skills: SkillsSchema.optional().meta({
            description:
                "Procedures the harness selects per turn by matching the input, and injects into the prompt.",
        }),
        knowledge: KnowledgeSchema.optional().meta({
            description:
                "Reference files that join the prompt when the turn's input mentions one of their keywords. Retrieved, never pinned.",
        }),
        memory: MemorySchema.optional().meta({
            description:
                "Long-term memory: saved notes and past conversations, indexed and recalled per turn. Omitting the section turns memory off; `memory: {}` turns it on.",
        }),
        sessions: SessionsSchema.optional().meta({
            description: "How turns are grouped into conversations.",
        }),
        channels: z.array(ChannelSchema).default([]).meta({
            description:
                "How people reach this agent: one entry per channel, with fields for the channel type beside the common ones.",
        }),
        delivery: DeliverySchema.optional().meta({
            description: "How replies reach a channel.",
        }),
        schedules: z.array(ScheduleSchema).default([]).meta({
            description:
                "Turns the agent runs unattended: on a cron expression, at an interval, or once.",
        }),
        team: TeamSchema.optional().meta({
            description:
                "Sub-agents this agent may hand work to. Declaring the block registers the `handoff` tool.",
        }),
        subagents: z.array(SubagentSchema).optional().meta({
            description:
                "Children that run a routed tool call or a delegated task in a context of their own and return an artifact.",
        }),
        media: MediaSchema.optional().meta({
            description:
                "Voice-note transcription, spoken replies and image generation. Experimental.",
        }),
        standIn: StandInSchema.optional().meta({
            description:
                "Answering for the assigned owner in a DM while they are offline. Experimental.",
        }),
        delegation: DelegationSchema.optional().meta({
            description:
                "Handing work to, and asking, other agents in the same silo. Experimental.",
        }),
        plugins: z.array(PluginRefSchema).default([]).meta({
            description:
                "Plugins loaded at boot, in order: a package name or path, or `{spec, config}`.",
        }),
        limits: LimitsSchema.prefault({}).meta({
            description: "Bounds on a turn: steps, time, concurrency and token spend.",
        }),
        server: ServerSchema.prefault({}).meta({ description: "The HTTP API." }),
    })
    .strict()

export type ModelCapabilitiesOverride = z.infer<typeof ModelCapabilitiesSchema>
export type ModelRoleConfig = z.infer<typeof ModelRoleSchema>
export type ModelConfig = z.infer<typeof ModelSchema>
export type ContextConfig = z.infer<typeof ContextSchema>
export type WorkspaceBudgetsConfig = z.infer<typeof WorkspaceBudgetsSchema>
export type RulesConfig = z.infer<typeof RulesSchema>
export type ThresholdsConfig = z.infer<typeof ThresholdsSchema>
export type ToolsConfig = z.infer<typeof ToolsSchema>
export type PhaseConfig = z.infer<typeof PhaseSchema>
export type SkillsConfig = z.infer<typeof SkillsSchema>
export type KnowledgeConfig = z.infer<typeof KnowledgeSchema>
export type SoulConfig = z.infer<typeof SoulSchema>
export type MemoryConfig = z.infer<typeof MemorySchema>
export type SessionsConfig = z.infer<typeof SessionsSchema>
export type ChannelConfig = z.infer<typeof ChannelSchema>
export type DeliveryConfig = z.infer<typeof DeliverySchema>
export type ScheduleConfig = z.infer<typeof ScheduleSchema>
export type TeamMemberConfig = z.infer<typeof TeamMemberSchema>
export type TeamConfig = z.infer<typeof TeamSchema>
export type SubagentConfig = z.infer<typeof SubagentSchema>
export type MediaConfig = z.infer<typeof MediaSchema>
export type StandInConfig = z.infer<typeof StandInSchema>
export type DelegationConfig = z.infer<typeof DelegationSchema>
export type TranscriptionConfig = NonNullable<MediaConfig["transcription"]>
export type ImageConfig = NonNullable<MediaConfig["image"]>
export type SpeechConfig = NonNullable<MediaConfig["speech"]>
export type PluginRef = z.infer<typeof PluginRefSchema>
export type LimitsConfig = z.infer<typeof LimitsSchema>
export type ServerConfig = z.infer<typeof ServerSchema>
export type AgentManifest = z.infer<typeof AgentManifestSchema>

/**
 * The role names the runtime itself uses. A manifest may declare others beside them.
 *
 * `main` is required and is the fallback for the other two. Anything else under `model:` is a custom
 * role, reachable only by a schedule naming it — the runtime never selects one on its own.
 */
export const MODEL_ROLES = ["main", "selector", "compactor"] as const
export type ModelRole = (typeof MODEL_ROLES)[number]

export function isReservedRole(name: string): name is ModelRole {
    return (MODEL_ROLES as readonly string[]).includes(name)
}

/** Role names declared beside the reserved three, in manifest order. */
export function customRoleNames(model: AgentManifest["model"]): readonly string[] {
    return Object.keys(model).filter((name) => !isReservedRole(name))
}
