/**
 * One turn: one inbound input to one delivered reply, containing 1..N steps.
 *
 * **The turn is not bound to whoever asked for it.** Nothing in this file takes a connection,
 * a socket, or a response object, and nothing cancels on disconnect. A turn ends when it is
 * finished, when it is explicitly stopped, when it times out, or when it fails — and each of
 * those is reported as what it is. `max_steps` in particular is an honest failure rather than a
 * completion dressed up as one.
 *
 * Cancellation is a state, not an exception: an aborted turn returns a `TurnResult` with
 * `reason: "stopped"` and whatever text had accumulated. No rejected promise, so nothing
 * upstream has to remember to catch one.
 */

import { relative } from "node:path"
import { assembleContext, reassemble, slotReport } from "../context/assemble.ts"
import type { ContextBlock } from "../context/blocks.ts"
import { SLOT } from "../context/blocks.ts"
import { type Calibration, comparableEstimate, observe, UNCALIBRATED } from "../context/budget.ts"
import { runLadder, type Thresholds } from "../context/compaction/ladder.ts"
import type { Displaced } from "../context/compaction/stages.ts"
import { estimateMessageTokens } from "../context/tokens.ts"
import {
    type ErrorDetail,
    isHarnessError,
    toolRepairFailed,
    turnStopped,
    turnTimeout,
} from "../errors.ts"
import type { EventBus } from "../events/bus.ts"
import type { EventContext, TurnEndReason } from "../events/types.ts"
import type { AgentFiles } from "../files/agent-files.ts"
import { imageReference } from "../media/image-input.ts"
import type { ChatMessage, ImageInput, ToolDefinition } from "../model/provider.ts"
import { type ResolvedRole, requestParamsFor } from "../model/roles.ts"
import { compose, type Middleware } from "../plugins/middleware.ts"
import { isChildSession } from "../team/child-session.ts"
import type { ParsedOutput, StepOutput, ToolDialect } from "../tools/dialect/dialect.ts"
import { nativeWireTokens } from "../tools/dialect/native.ts"
import type { EventDetail } from "../tools/event-detail.ts"
import { type Approver, type ExecuteInput, executeIntents } from "../tools/execute.ts"
import {
    missedSetNote,
    reachableGroups,
    readsAsMissed,
    TOOLS_LOAD,
    type ToolGroup,
    toolsLoadTool,
    withheldSlugs,
} from "../tools/groups.ts"
import { phaseSetTool } from "../tools/local.ts"
import type { PolicyConfig } from "../tools/policy.ts"
import type { ToolRegistry } from "../tools/registry.ts"
import { normaliseSlug } from "../tools/slug.ts"
import type { OnMutate } from "../tools/trust.ts"
import type {
    DisplacedArtifact,
    Tool,
    ToolContext,
    ToolResult,
    WorkspaceWriteTarget,
} from "../tools/types.ts"
import { newStepId, newTurnId } from "./ids.ts"
import { allowFor, otherPhases, type PhaseMap } from "./phases.ts"
import {
    type ActingParticipant,
    frameSenderInput,
    senderLabel,
    type TurnSender,
    trustOfSender,
} from "./sender.ts"
import { failedTransiently, SILENCE_NOTE, silenceOf, TRANSIENT_RETRIES } from "./silence.ts"
import { runStep, type StepUsage } from "./step.ts"

export interface TurnLimits {
    readonly maxSteps: number
    /**
     * When to conclude the model is looping rather than working.
     *
     * Separate from `maxSteps` because they answer different questions and want opposite settings: the
     * cap should be generous enough for real recovery, and this should be tight enough to catch a
     * repeat. Sizing one number for both is how a six-step budget came to cut an agent off mid-task.
     */
    readonly noProgress: { readonly identicalCalls: number; readonly sameTool?: number | undefined }
    readonly turnTimeoutMs: number
    readonly toolTimeoutMs: number
    readonly maxParallelTools: number
}

/**
 * Everything the step loop needs to run tools. Absent, or with an empty catalogue, the loop behaves
 * exactly as it did before tools existed: the first reply is the answer.
 */
export interface ToolRuntime {
    readonly registry: ToolRegistry
    readonly dialect: ToolDialect
    /** Slot 1, rendered once at agent load. Byte-stable, or prompt caching stops working. */
    readonly blocks: readonly ContextBlock[]
    /**
     * The request's `tools` parameter, built once at agent load beside the catalogue. Present under
     * `native`, absent under a text dialect.
     */
    readonly requestTools?: readonly ToolDefinition[]
    /**
     * What `requestTools` costs in prompt tokens, and why this field exists at all.
     *
     * Under NLT the catalogue is a context block, so `assembleContext` counts it and the budget is
     * honest. Under native it is in the request body, where the assembler cannot see it — so the
     * window handed to the assembler is reduced by this instead. Without it a turn believes it has
     * room it does not have, and the failure arrives as a context-length rejection from the endpoint
     * with nothing local to explain it.
     */
    readonly wireTokens: number
    /** The agent's directory. A tool touching the filesystem resolves against it, not the cwd. */
    readonly dir: string
    readonly files: AgentFiles
    /** Routed slugs whose subagent declares its own `timeoutMs`, used instead of the tool bound. */
    readonly timeoutFor?: ReadonlyMap<string, number>
    /** Where `memory_write` lands, resolved from the workspace at load. Absent means no workspace
     * declared anywhere writable, and the tool falls back to the agent's own directory. */
    readonly writeTarget?: WorkspaceWriteTarget
    /**
     * Where eviction files older notes: `memory.dir`, resolved. Forwarded to `ToolContext.memoryDir`.
     *
     * Declared here rather than only on the context because this object is built with conditional
     * spreads, so an undeclared property is **not** excess-property-checked — it type-checks, lands
     * nowhere, and `memory_write` silently degrades to appending without eviction. That is the fifth
     * time this exact shape has cost a debugging round in this repo (`apiKeyEnv`,
     * `ChatMessage.toolCalls`, `TurnInput.skills`, `ToolContext.readArtifact`), and it cost one here.
     */
    readonly memoryDir?: string
    /** `tools.eventDetail: redacted`. Absent: events carry the hash and sizes only. */
    readonly eventDetail?: EventDetail
    readonly observationMaxTokens: number
    /**
     * What to do when untrusted content is in the turn and the model asks for a mutating tool.
     *
     * Resolved once at agent construction, like `writeTarget`. `confirm` is settled before it gets
     * here — it needs an approver, which is a question about the front end rather than the loop.
     */
    readonly untrustedOnMutate: OnMutate
    /** Which calls run, ask, or are refused. Resolved once at agent construction. */
    readonly policy: PolicyConfig
    /**
     * How to ask a person, when one is reachable. Supplied by the front end — a terminal, a
     * channel, an HTTP surface — and absent for an unattended run, which is what makes
     * `tools.policy.onNoApprover` the answer there rather than an indefinite wait.
     */
    readonly approve?: Approver
    /** Injected so a tool that reads the clock is testable. */
    readonly now?: () => Date
}

export interface TurnInput {
    readonly agentId: string
    /** Handed to every `runStep` this turn makes. See `StepInput.meter`. */
    readonly meter?: (usage: StepUsage) => void
    /** Who sent this turn, onto every `model.result` it produces. Absent for the operator. */
    readonly sender?: string
    /** Whether the turn serves the agent's owner, onto every request (`ChatRequest.forOwner`). */
    readonly forOwner?: boolean
    readonly sessionKey: string
    readonly input: string
    readonly history: readonly ChatMessage[]
    readonly identity: string
    /** Slot 2: the agent's own configuration, rendered once at load. See `config-summary.ts`. */
    readonly configSummary?: string
    /** Workspace example blocks as a user message, slot 2 — under `examplesIn: user`. */
    readonly examples?: string
    /** Workspace `volatile` tier, slot 3 — after the cache breakpoint. */
    readonly volatile?: string
    /**
     * Activated knowledge entries, `SLOT.knowledge`. Selected by the caller *per turn* — activation
     * depends on the turn's input and nothing else, so it is stable across the steps within one.
     */
    readonly knowledge?: readonly { readonly name: string; readonly content: string }[]
    /**
     * Activated skills: the body for `SLOT.skill`, and the script tools callable for this turn.
     *
     * Both halves travel together on purpose. A body describing `skill.pdf-processing.extract` while the
     * executor has never heard of it is an agent that reads an instruction it cannot follow, and the
     * reverse — a callable tool nothing told the model about — is a capability it cannot know it has.
     *
     * `tools` are layered onto the registry for the duration of the turn and are **never** rendered into
     * slot 1, which is built once at load and must stay byte-identical.
     */
    /**
     * Retrieved memory passages, `SLOT.memory`. Selected by the caller *per turn*, for the same reason
     * knowledge is: two steps of one turn must not argue from different remembered facts.
     */
    readonly memory?: readonly {
        readonly source: string
        readonly at: string
        readonly text: string
        readonly because?: string
    }[]
    readonly skills?: readonly {
        readonly name: string
        readonly content: string
        readonly role: "system" | "user"
        readonly tools: readonly Tool[]
    }[]
    /** Workspace `reminder` tier, slot 9 — after the history. */
    readonly reminder?: string
    readonly role: ResolvedRole
    readonly window: number
    readonly reserveOutput: number
    readonly limits: TurnLimits
    /**
     * Compaction, when the caller has a store and thresholds to give it.
     *
     * Absent means the blunt oldest-first window in `assembleContext` is the only protection, which is
     * what every phase before this one had. Present is not a promise that anything runs: the ladder does
     * nothing until a threshold is crossed, which on an ordinary turn is never.
     */
    readonly compaction?: TurnCompaction
    /** Declared phases and where this session currently is. Absent means one implicit phase. */
    readonly phases?: TurnPhases
    /**
     * Told when a tool pinned this turn made `tools.pinned` differ from what the agent loaded with
     * (pilot.14). The agent queues a reload, so whatever could not be added to this turn is there
     * from the next message, with no restart.
     */
    readonly onPinned?: () => void
    /**
     * Tools layered onto the registry for this turn only, beside any a skill brought.
     *
     * The same seam a skill's script tools use and for the same reason: they are **never** rendered
     * into slot 1, which is built once at load and must stay byte-identical for the prompt cache.
     * A handoff uses it to hand the member a `submit_artifact` tool whose parameter schema is the
     * supervisor's declared artifact — so the schema travels with the delegation instead of being
     * baked into an agent that has no opinion about it.
     */
    readonly turnTools?: readonly Tool[]
    readonly tools?: ToolRuntime
    readonly bus: EventBus
    /**
     * Plugin middleware for this agent, in the order it was registered.
     *
     * Threaded rather than reached for, because a turn is the unit a middleware wraps and the turn
     * has to be able to run without one — an embedder with no plugins passes nothing and every
     * `compose` call returns the core function unchanged.
     */
    readonly middleware?: readonly Middleware[]
    /** Where the turn came from, for the `turn.start` event: `repl`, `api`, `schedule`, … */
    readonly source: string
    /** `voice` when the input is a transcribed voice note, for the `turn.start` event. */
    readonly inputKind?: "voice"
    /**
     * Who sent `input`, when it was not the operator.
     *
     * Absent is the default and means today's behaviour exactly: the prompt is assembled from the
     * raw input and the turn starts clean. Present with `kind: "agent"` fences the input and starts
     * the turn **tainted** — see `sender.ts` for why `kind` decides that and no separate field may.
     *
     * `source` and this are different questions and both are kept: `source` is which surface the
     * turn arrived through, `from` is who was on the other end of it. A schedule has a source and
     * no sender; a peer agent reaching the API has both.
     */
    readonly from?: TurnSender
    /** Who the turn acts for, handed to every tool as `ToolContext.actingParticipant`. Absent: nobody. */
    readonly participant?: ActingParticipant
    /** Nobody can answer an approval (decision 21.23). Handed to every tool as `ToolContext.unattended`. */
    readonly unattended?: boolean
    /**
     * A sentence the runtime puts before the input, outside any fence around it: a stand-in's
     * instructions. Runtime-authored, so it is not the sender's text and is not framed as theirs.
     */
    readonly runtimeNote?: string
    /**
     * The embedder's note about this message (`POST /messages {runtimeNote}`). Its own block before
     * the input, never in history: unlike `runtimeNote` above, which is a stand-in's instructions and
     * is stored with the input because every later turn of that conversation needs it.
     */
    readonly turnNote?: string
    /** Images sent with the input. Sent on every step of this turn, stored as references. */
    readonly images?: readonly ImageInput[]
    /**
     * A schedule's `tools.allow`: the agent's own catalogue narrowed for this turn, with the phase
     * grammar. Applied before a skill's scripts and the turn's own tools are layered on, so it narrows
     * what the agent may call without breaking what the turn itself brings.
     */
    readonly toolsAllow?: readonly string[]
    /**
     * Pinned tools held out of the catalogue until loaded (decision 18.2): the manifest's groups and
     * the ones this turn starts with. A group not in `active` is withheld from slot 1 and the wire
     * schemas, and `tools_load` is offered to load it mid-turn. Absent: every tool, as before.
     */
    readonly toolGroups?: {
        readonly groups: readonly ToolGroup[]
        readonly active: ReadonlySet<string>
    }
    /** Personal tools withheld from this turn (pilot.15). See `ExecuteInput.withheld`. */
    readonly withheld?: readonly string[]
    /** Every mutating call is queued rather than run: a stand-in's turn. See `ExecuteInput.defer`. */
    readonly deferMutations?: ExecuteInput["defer"]
    /** A subagent's handed call, cleared on its parent. See `ExecuteInput.claimDelegated`. */
    readonly claimDelegated?: ExecuteInput["claimDelegated"]
    /** Forwarded to `ToolContext.writeNote`: set when this agent is the space writer (Phase 29). */
    readonly writeNote?: (text: string) => Promise<string>
    /** Forwarded to `ToolContext.shareNote`: the owner's pool, beside a private save (15.8). */
    readonly shareNote?: (text: string) => Promise<string>
    /** Forwarded to `ToolContext.forgetMemory` (pilot.15). */
    readonly forgetMemory?: ToolContext["forgetMemory"]
    /**
     * The turn starts tainted, by this source: a subagent of a parent turn that had read untrusted
     * content. Its task was written by a model that read it, so the write gate applies from step one.
     */
    readonly taintedBy?: string
    /** A subagent's parent turn, stamped on every event this turn emits. */
    readonly parent?: { readonly turnId: string; readonly sessionKey: string }
    /** Caller's cancellation. A disconnect must never be wired to this. */
    readonly signal?: AbortSignal
    readonly turnId?: string
}

export interface TurnPhases {
    readonly config: PhaseMap
    /** Where the session is when the turn begins. */
    readonly current: string
    /**
     * Persists a change. Awaited inside the turn, so a crash right after the model was told its tools
     * changed does not resume in the phase it thought it had left.
     */
    readonly persist?: (to: string) => Promise<void>
}

export interface TurnCompaction {
    readonly thresholds: Thresholds
    /**
     * What the estimator has learned about its own bias, carried in by the caller.
     *
     * Passed in and handed back on `TurnResult` rather than mutated through a callback, because it is
     * session state and the session's owner is the only thing that can decide how long it lives. A
     * fresh `UNCALIBRATED` is correct and merely means the first turn runs on the raw estimate.
     */
    readonly calibration: Calibration
    /**
     * The `compactor` role. Absent, throwing and empty-returning are all handled the same way.
     *
     * Takes the turn's signal, because it makes a network call and had none: it was invoked with a
     * fresh `new AbortController().signal` that nothing ever aborted, so a hanging compactor blocked
     * the step forever — outside the turn signal *and* outside `turnTimeoutMs`, which is the one
     * bound the rest of the turn has.
     */
    readonly summarise?: (messages: readonly ChatMessage[], signal: AbortSignal) => Promise<string>
    /**
     * Persists what a stage displaced. Awaited *inside* the step loop, not at the end of the turn.
     *
     * The pointer a stage leaves behind can be followed by the very next model call, so an artifact
     * written at turn end is one the model was invited to read and could not.
     */
    readonly persist?: (artifacts: readonly Displaced[]) => Promise<void>
    /** Backs `artifact_read`. Scoped to this session by whoever supplies it. */
    readonly read?: (id: string) => Promise<DisplacedArtifact | undefined>
    /** How many times S5 has already fired in this session. A second is a misconfiguration. */
    readonly resets?: number
}

export interface TurnResult {
    readonly turnId: string
    /**
     * The session the turn ran in, set by `Agent.send`: the requested key unless the agent's
     * `sessions.scope` put it in a person's conversation (`docs/23-SPEC-SESSIONS.md`).
     */
    readonly sessionKey?: string
    readonly text: string
    /**
     * The last step's prose alone (pilot.14). `text` joins every step's prose, so a model
     * that writes the same lead-in before each tool call ("Yes, Outlook. Let me try…") says it once
     * per step there. Absent when no step wrote any, and when a `wrapTurn` middleware rewrote `text`,
     * since it could still hold what that middleware removed.
     */
    readonly finalText?: string
    readonly reasoning: string
    readonly reason: TurnEndReason
    readonly steps: number
    readonly tokens: {
        readonly prompt: number
        readonly output: number
        /**
         * Prompt tokens the last step's endpoint served from cache, when it reported a figure.
         *
         * From the *last* step for the same reason `prompt` is: a turn's steps share a growing prefix,
         * so the final call is the one whose prompt the turn actually cost. Absent means unreported,
         * never a measured zero.
         */
        readonly cachedPrompt?: number
        readonly cacheSource?: string
    }
    readonly durationMs: number
    /** Present when `reason` is `error`. Carries a field path when one applies. */
    readonly error?: ErrorDetail
    /** Messages appended to the session by this turn. */
    readonly appended: readonly ChatMessage[]
    /**
     * The calibration after this turn's observations, for the caller to carry to the next one.
     *
     * Absent when no compaction seam was supplied or no endpoint reported `prompt_tokens` — and those
     * are different states with the same shape here, which is why `context.pressure` carries its own
     * `source` rather than leaving anyone to infer it from this.
     */
    readonly calibration?: Calibration
    /** Stages that ran across every step of this turn. Zero on an ordinary turn. */
    readonly compactions?: number
    /** S5 firings in this turn, to be added to the session's running count. */
    readonly resets?: number
    /** The phase the turn ended in. Absent when the agent declares no phases. */
    readonly phase?: string
    /** Files tools produced for the reply, absolute paths. Absent when there are none. */
    readonly attachments?: readonly TurnAttachmentFile[]
    /** Untrusted content reached this turn: its input, or a tool result. */
    readonly tainted?: true
}

/** A file a tool handed to `ToolContext.attach`. */
export interface TurnAttachmentFile {
    readonly path: string
    readonly mimeType: string
}

/**
 * Links a caller signal and a timeout into one signal, and remembers which of them fired —
 * `stopped` and `timeout` are different outcomes and collapsing them loses the diagnosis.
 */
function linkSignals(
    external: AbortSignal | undefined,
    timeoutMs: number,
): { signal: AbortSignal; cause: () => "stopped" | "timeout" | undefined; dispose: () => void } {
    const controller = new AbortController()
    let cause: "stopped" | "timeout" | undefined

    const onExternal = () => {
        cause ??= "stopped"
        controller.abort()
    }

    const timer = setTimeout(() => {
        cause ??= "timeout"
        controller.abort()
    }, timeoutMs)

    if (external !== undefined) {
        if (external.aborted) onExternal()
        else external.addEventListener("abort", onExternal, { once: true })
    }

    return {
        signal: controller.signal,
        cause: () => cause,
        dispose: () => {
            clearTimeout(timer)
            external?.removeEventListener("abort", onExternal)
        },
    }
}

/**
 * The detail for a turn that ended because it was aborted.
 *
 * `turnTimeout` and `turnStopped` were written in Phase 1 with hints already in them and **never
 * called** — grep found only the definitions. So a timed-out turn carried `status: "timeout"` and
 * three empty error columns, the plain path printed "(timed out after N ms)" and exited **0**, and
 * the one sentence naming the field to raise sat unreachable in `errors.ts` for six phases.
 *
 * Returns the detail rather than throwing it: cancellation is a state in this loop, not an exception,
 * and a `reason` other than these two has no detail to give.
 */
function abortDetail(
    reason: TurnEndReason,
    turnId: string,
    timeoutMs: number,
): ErrorDetail | undefined {
    if (reason === "timeout") return turnTimeout(turnId, timeoutMs).toDetail()
    if (reason === "stopped") return turnStopped(turnId).toDetail()
    return undefined
}

/**
 * Run a turn, with any `wrapTurn` middleware around it.
 *
 * A thin wrapper rather than a restructured loop: the body below declares its state up front and
 * threading a closure through it would be a large change to the most load-bearing function here for
 * a hook most agents do not use. `compose` returns the core unchanged when nothing implements
 * `wrapTurn`, so the common path is one array filter.
 *
 * **The turn id is generated here and passed down**, or the middleware's context and the turn's own
 * events would name two different turns — which is the kind of defect that only shows up when
 * somebody tries to correlate them months later.
 *
 * **The signal handed to a middleware is the caller's, not the turn's.** `wrapTurn` wraps the turn
 * *including* its timeout, so exposing the linked signal would tell a middleware the work was
 * cancelled at the moment the thing it is wrapping timed out — true of the inside, wrong for the
 * outside.
 *
 * A middleware may replace `text`, `reason` and `steps`, and may short-circuit by returning them
 * without calling `next()`. It cannot fabricate the rest of a `TurnResult`: a short-circuited turn
 * ran nothing, so it appends nothing and spent nothing, and letting a plugin claim otherwise would
 * put invented token counts in the store.
 */
export async function runTurn(input: TurnInput): Promise<TurnResult> {
    const applicable = (input.middleware ?? []).filter(
        (entry) => typeof entry.wrapTurn === "function",
    )
    if (applicable.length === 0) return runTurnCore(input)

    const turnId = input.turnId ?? newTurnId()
    const started = performance.now()
    let core: TurnResult | undefined

    const run = compose(applicable, "wrapTurn", async () => {
        core = await runTurnCore({ ...input, turnId })
        return { text: core.text, reason: core.reason, steps: core.steps }
    })

    const outcome = await run({
        agentId: input.agentId,
        sessionKey: input.sessionKey,
        turnId,
        input: input.input,
        source: input.source,
        ...(input.from === undefined ? {} : { from: input.from }),
        signal: input.signal ?? new AbortController().signal,
    })

    if (core === undefined) {
        // Short-circuited. Everything the loop would have recorded is genuinely absent rather than
        // zeroed by convention — no messages were appended because none were produced.
        return {
            turnId,
            text: outcome.text,
            reasoning: "",
            reason: outcome.reason as TurnResult["reason"],
            steps: outcome.steps,
            tokens: { prompt: 0, output: 0 },
            durationMs: Math.round(performance.now() - started),
            appended: [],
        }
    }
    const { finalText, ...rest } = core
    return {
        ...rest,
        // Kept only if the middleware left the reply alone; a rewrite may have removed text it holds.
        ...(finalText !== undefined && outcome.text === core.text ? { finalText } : {}),
        text: outcome.text,
        reason: outcome.reason as TurnResult["reason"],
        steps: outcome.steps,
    }
}

/**
 * Layer tools onto a `ToolRuntime`, re-rendering the catalogue only when asked.
 *
 * `rerender` is what separates a skill's script (registry only, described in its own block) from a
 * handoff's return channel (registry *and* catalogue, because the model will not call a tool the
 * catalogue does not list). Both go through one function so the two cannot drift about anything
 * else — the registry, the dialect, the wire tokens.
 */
function withRenderedTools(
    tools: ToolRuntime,
    layered: readonly Tool[],
    rerender: boolean,
): ToolRuntime {
    const registry = tools.registry.withTools(layered)
    if (!rerender) return { ...tools, registry }
    const specs = registry.specs()
    const requestTools = tools.dialect.requestTools(specs)
    return {
        ...tools,
        registry,
        blocks: tools.dialect.renderCatalogue(specs, registry.notEnabled),
        ...(requestTools === undefined ? {} : { requestTools }),
        // Recomputed with the catalogue: under `native` the schemas travel in the request body, so a
        // stale figure would have the budget reserving room for a different set of tools.
        // The same helper the phase view uses, not a second arithmetic: two ways to count the wire
        // would let a budget disagree with itself about how much room the schemas take.
        wireTokens: requestTools === undefined ? 0 : nativeWireTokens(requestTools),
    }
}

/**
 * The catalogue a schedule's `tools.allow` leaves, re-rendered like a phase view: slot 1 and the wire
 * schemas both shrink, so the model is told about exactly the tools it may call. A different slot 1
 * means no cache hit on the agent's usual prefix, which costs nothing here: a schedule run's session
 * is its own.
 */
function narrowedTools(tools: ToolRuntime, allow: readonly string[]): ToolRuntime {
    const registry = tools.registry.inPhase(allow)
    if (registry === tools.registry) return tools
    const specs = registry.specs()
    const requestTools = tools.dialect.requestTools(specs)
    const { requestTools: _wide, ...rest } = tools
    return {
        ...rest,
        registry,
        blocks: tools.dialect.renderCatalogue(specs, registry.notEnabled),
        ...(requestTools === undefined ? {} : { requestTools }),
        wireTokens: requestTools === undefined ? 0 : nativeWireTokens(requestTools),
    }
}

/**
 * The agent's own catalogue as one turn may see it: a schedule's allowlist, minus every slug in a tool
 * group that is not loaded, plus `tools_load` while any group is withheld (decision 18.2).
 *
 * One function for the turn and for `Agent.previewContext`, so `GET /context` reports the catalogue a
 * turn would actually send rather than the agent's whole one. With no allowlist and nothing withheld it
 * returns `wide` itself, so the cached prefix of an agent without groups is untouched.
 */
export function turnCatalogue(
    wide: ToolRuntime,
    toolsAllow: readonly string[] | undefined,
    groups: readonly ToolGroup[],
    loaded: ReadonlySet<string>,
): ToolRuntime {
    const held = withheldSlugs(groups, loaded)
    const allowed = toolsAllow ?? wide.registry.specs().map((spec) => spec.slug)
    const allow =
        held.size === 0 ? toolsAllow : allowed.filter((slug) => !held.has(normaliseSlug(slug)))
    const own = allow === undefined ? wide : narrowedTools(wide, allow)
    const notLoaded = unloadedReachable(wide, toolsAllow, groups, loaded)
    return notLoaded.length === 0 ? own : withRenderedTools(own, [toolsLoadTool(notLoaded)], true)
}

/**
 * The groups this turn has not loaded and could load: one of their tools is in the catalogue the turn
 * is allowed. What `tools_load` offers and what the missed-set nudge names — one function, so the two
 * cannot offer a non-owner a set of the owner's that neither could deliver.
 */
export function unloadedReachable(
    wide: ToolRuntime,
    toolsAllow: readonly string[] | undefined,
    groups: readonly ToolGroup[],
    loaded: ReadonlySet<string>,
): readonly ToolGroup[] {
    if (groups.length === 0) return []
    const inCatalogue = new Set(wide.registry.specs().map((spec) => normaliseSlug(spec.slug)))
    const available =
        toolsAllow === undefined
            ? inCatalogue
            : new Set(toolsAllow.map(normaliseSlug).filter((slug) => inCatalogue.has(slug)))
    return reachableGroups(groups, available).filter((group) => !loaded.has(group.name))
}

/**
 * The refusals a delegated run shares with the turn that delegated it, by the run's session. One count
 * for the whole request, so a no given on either side is known on both: a child is not told to make the
 * call its parent was just refused, and the parent is not told to make the one its child was. The session
 * key is minted for one run, and the delegating turn removes it when it ends.
 */
const delegatedRefusals = new Map<string, { count: number }>()

async function runTurnCore(input: TurnInput): Promise<TurnResult> {
    const turnId = input.turnId ?? newTurnId()
    const context: EventContext = {
        agentId: input.agentId,
        sessionKey: input.sessionKey,
        turnId,
        ...(input.parent === undefined
            ? {}
            : { parentTurnId: input.parent.turnId, parentSessionKey: input.parent.sessionKey }),
    }
    const started = performance.now()

    /**
     * The input as the prompt carries it: fenced when the sender is a peer, unchanged otherwise.
     *
     * Computed **once**, here, and used by all three readers — the `turn.start` token estimate, the
     * trace's first message, and `assembleContext`'s input block. A second derivation is how the
     * prompt and the persisted history come to hold different text for one message, which would make
     * the fence disappear from a resumed conversation with nothing reporting it.
     *
     * The *stored turn row* deliberately keeps the raw text (see `Agent.send`): the row is the audit
     * record of what was said, and `sender` is a column beside it, so the framing is reconstructible
     * and does not have to be baked into the evidence. History is the other way round — it is prompt
     * material, so it carries the fence, exactly as a rendered observation already does.
     */
    const framedInput = frameSenderInput(input.input, input.from)
    const noted =
        input.runtimeNote === undefined ? framedInput : `${input.runtimeNote}\n\n${framedInput}`
    // The reference lines are in the text the prompt and the history both carry, so the model knows
    // the image's path, and a later turn knows one was sent, after the bytes are gone.
    const promptInput =
        input.images === undefined || input.images.length === 0
            ? noted
            : `${noted}\n\n${input.images.map(imageReference).join("\n")}`
    const inputTrust = trustOfSender(input.from)

    const link = linkSignals(input.signal, input.limits.turnTimeoutMs)

    /**
     * Once a person has said no, no nudge is sent: every note asks for the call or for more looking, so
     * sending one is the runtime arguing with the person. `approval.resolved` with `by: "approver"` is
     * the signal that means it: a policy deny asks nobody, and a crashed or abandoned approver decided
     * nothing. The count is shared with the runs this turn delegates (`delegatedRefusals`).
     */
    const refusals = delegatedRefusals.get(input.sessionKey) ?? { count: 0 }
    /** How many of those refusals had happened when the model last wrote something visible. */
    let refusalsAnswered = 0
    const delegated: string[] = []
    const unwatch = [
        input.bus.on("handoff.start", (event) => {
            if (event.type !== "handoff.start" || event.turnId !== turnId) return
            delegated.push(event.data.sessionKey)
            delegatedRefusals.set(event.data.sessionKey, refusals)
        }),
        input.bus.on("approval.resolved", (event) => {
            if (event.type !== "approval.resolved" || event.turnId !== turnId) return
            if (!event.data.granted && event.data.by === "approver") refusals.count += 1
        }),
    ]

    let text = ""
    let reasoning = ""
    let steps = 0
    let promptTokens = 0
    let cachedPromptTokens: number | undefined
    let cacheSource: string | undefined
    let outputTokens = 0
    /**
     * Turn-scoped, and outside the `try` because the result is built after it.
     *
     * The calibration is carried in and handed back rather than owned here: it is session state, and a
     * turn is the wrong lifetime for it — one turn's worth of observations is a sample, not a bias.
     */
    let calibration = input.compaction?.calibration ?? UNCALIBRATED
    let compactions = 0
    let resets = 0
    /**
     * The current phase, outside the `try` because the result is built after it and a turn that failed
     * still moved phase if `phase_set` succeeded before the failure. Losing that would resume the next
     * turn in a phase the agent had already left.
     */
    let phase = input.phases?.current ?? ""
    let reason: TurnEndReason = "final"
    /**
     * The model produced a reply with no tool call, so it decided it was done.
     *
     * A flag rather than a comparison after the loop, for the reason `pinned` is a flag in the
     * transcript: "did the budget stop this?" cannot be answered from `steps >= maxSteps`, because an
     * answer that arrives exactly on the last permitted step satisfies it too. Inferring it from state
     * is what made the previous version need `pendingWork`, which was wrong in the other direction.
     */
    let answered = false
    let error: TurnResult["error"]
    /** Consecutive repair attempts. Reset by any step whose calls were usable. */
    let repairs = 0
    /** The silence nudge has been spent this turn: once, then the reply stands (decision 14.123). */
    let nudged = false
    /**
     * A draft was withdrawn and the model has said nothing since. Withdrawing takes the person's only
     * answer away, so a turn that then ends with no new text has answered nothing, and recording it
     * `final` is the empty-reply shape rule 8 forbids. The draft is not put back: it was withdrawn
     * because it was wrong.
     */
    let withdrawnUnanswered = false
    /** A tool call of this turn succeeded, for the missed-set nudge: a turn that looked is not a miss. */
    let looked = false
    /**
     * Signatures of the most recent tool-calling steps, oldest first, capped at the threshold.
     *
     * A ring rather than a full history: the question is whether the *last* N are identical, and
     * keeping every signature of a forty-step turn to answer it would grow with the turn.
     */
    const identicalCalls = input.limits.noProgress.identicalCalls
    const recentCalls: string[] = []
    /**
     * The signature whose last run failed in words that say the failure is temporary, and how many times
     * each signature has been let past the identical-call check for that (decision 14.127). A retry the
     * server asked for is not a loop: `recover-persist` writes after two "temporarily unavailable" refusals,
     * and the guard refused the third attempt on every model. Bounded, so a tool that always says "try
     * again" still ends the turn.
     */
    let transientFailed: string | undefined
    const transientRetries = new Map<string, number>()
    const sameTool = input.limits.noProgress.sameTool
    /** Calls per tool this turn, for `sameTool`. */
    const callsByTool = new Map<string, number>()

    input.bus.emit(
        "turn.start",
        {
            source: input.source,
            // The *prompt's* cost, not the message's: a fenced input is billed with its fence, and
            // reporting the bare message would understate every peer turn by the notice's length.
            inputTokens: estimateMessageTokens(promptInput),
            trust: inputTrust,
            ...(input.inputKind === undefined ? {} : { inputKind: input.inputKind }),
            ...(input.from === undefined
                ? {}
                : { from: { id: input.from.id, kind: input.from.kind } }),
        },
        context,
    )

    // Built during the loop rather than after it: with tools, what gets persisted is a trace of
    // several messages, and reconstructing it from the final state afterwards loses the order.
    const trace: ChatMessage[] = [
        {
            role: "user",
            content: promptInput,
            // Marked so `memory/conversation.ts` refuses to index it. Without this a peer's text is
            // indexed as ordinary prose and retrieved into a later session's `SLOT.memory` — long
            // after the turn's taint expired, which makes an injection *durable*. That exclusion
            // already existed for tool output; nothing had ever produced a tainted *user* message.
            ...(inputTrust === "untrusted" ? { tainted: true } : {}),
        },
    ]
    /** Prose from the current step that no history message carries yet. */
    let pendingProse = ""
    let finalText = ""
    /** A mutating tool succeeded. Its effect happened, whatever the turn's outcome turns out to be. */
    let sideEffects = false
    /**
     * Untrusted output reached this turn, and which tool brought it.
     *
     * Turn-scoped by decision 4.26: the injected text stays in the context influencing every later
     * step, so clearing it between steps would gate the wrong thing. It does *not* survive into the
     * next turn — a known, deliberate boundary, since a taint that outlives a human message is a
     * different control and the human message is what a `confirm` policy consults.
     */
    /**
     * Seeded from the sender, which is the security property this whole feature rests on.
     *
     * The fence around the input is advisory — a model can be talked past an intact one, which
     * `trust.ts` says in as many words. The write gate is not, because it sits at the tool call
     * where prose cannot reach. So an `agent` sender starting the turn tainted is what makes
     * `tools.untrusted.onMutate` apply from **step one** rather than from whenever some tool
     * happens to return something; a turn whose only untrusted content is the message itself would
     * otherwise pass the gate freely.
     *
     * It still does not survive into the next turn, per decision 4.26 — but the next turn's input
     * re-derives it from *that* message's sender, so a conversation with a peer stays gated for as
     * long as the peer is the one talking.
     */
    let untrustedSeen = inputTrust === "untrusted" || input.taintedBy !== undefined
    // Files a tool produced for the reply (`image_generate`). Collected across every step, carried
    // out on the result, and sent by whichever surface delivers the text.
    const attachments: TurnAttachmentFile[] = []
    let untrustedSource =
        input.taintedBy ?? (input.from === undefined ? undefined : senderLabel(input.from))

    try {
        const history: ChatMessage[] = [...input.history]
        /**
         * Where the current turn's trace begins — the protected tail's boundary.
         *
         * Set before the loop, because `history` grows during the turn as calls and observations are
         * pushed onto it. Without this a stage firing at step three could replace the observation the
         * model is about to reason over: a compaction that breaks the turn it was called to rescue.
         *
         * And moved when the ladder replaces the history, because a digesting stage changes how many
         * messages come *before* the trace. Left fixed, the difference was read as trace: under
         * `traceAfterInput` the earlier requests a `reset` kept were placed after the current input, so
         * the model saw the previous question last and answered it (measured on Bedrock, decision 18.7),
         * and once the kept spine ended on an answer, Converse refused the request as assistant prefill.
         */
        let traceStart = history.length
        // The active skills' script tools, layered on for this turn only. `withTools` returns a new
        // registry and leaves the one slot 1 was rendered from untouched, which is what keeps the cached
        // prefix out of reach — `tools.blocks` is still the catalogue built at load.
        const turnScripts = (input.skills ?? []).flatMap((skill) => skill.tools)
        /**
         * `turnTools`, which is the same layering and the **opposite** answer about the catalogue.
         *
         * A skill's script is deliberately absent from slot 1: the skill's own slot-5 block
         * describes it, and a per-turn slot-1 entry would quietly multiply the bill of a *persisting*
         * session. A handoff's `submit_artifact` had no such block, and the first attempt at this
         * put its description in the **input** instead. That was refuted by a real model in one run:
         *
         *   "The tool is not listed? Wait tools listed: now only … We cannot call a tool not in
         *    available tools. 'Use only the tools listed below.'"
         *
         * The catalogue is authoritative to the model because the NLT preamble says so in as many
         * words, so describing a tool anywhere else creates a contradiction the model resolves
         * correctly and expensively — that member spent several hundred reasoning tokens deciding
         * not to call it.
         *
         * So these **are** rendered, and the reason it costs nothing is specific rather than
         * general: a handoff's session is fresh per delegation (`handoff:<runId>`), so there is no
         * cached prefix to preserve. Two mechanisms with two names, each right for the lifetime it
         * serves — not one mechanism with a compromise.
         */
        const rendered = input.turnTools ?? []
        const layered = [...turnScripts, ...rendered]
        // Tool groups (decision 18.2): the sets loaded so far this turn. `tools_load` adds to it.
        const groups = input.toolGroups?.groups ?? []
        const loadedGroups = new Set(input.toolGroups?.active ?? [])
        /**
         * The agent's own catalogue as this turn may see it: a schedule's allowlist, minus every slug
         * in a group that is not loaded, plus `tools_load` while any group is withheld. With no
         * allowlist and nothing withheld it returns `wide` itself, so the usual cached prefix is
         * untouched — the case every agent without groups is in.
         */
        const narrow = (wide: ToolRuntime): ToolRuntime =>
            turnCatalogue(wide, input.toolsAllow, groups, loadedGroups)
        // `let`: a tool pinned mid-turn (`pinTools`) widens this, and `build` derives the rest from it.
        let wideTools = input.tools
        const build = (): ToolRuntime | undefined => {
            if (wideTools === undefined) return undefined
            const own = narrow(wideTools)
            return layered.length === 0 ? own : withRenderedTools(own, layered, rendered.length > 0)
        }
        // `let`: a mid-turn pin or a group load rebuilds it, and the views with it.
        let baseTools = build()

        /**
         * The catalogue as one phase sees it, rebuilt only when the phase changes.
         *
         * Memoised per phase name rather than per step, because rendering it is the expensive half and
         * a phase is stable across most turns. `wireTokens` is recomputed with it: under `native` the
         * schemas travel in the request body, so a phase that hides four tools makes the body smaller
         * and a stale figure would have the budget reserving room for tools that are no longer sent.
         */
        const views = new Map<string, ToolRuntime>()
        const viewFor = (phase: string): ToolRuntime | undefined => {
            if (baseTools === undefined || input.phases === undefined) return baseTools
            const cached = views.get(phase)
            if (cached !== undefined) return cached

            const allow = allowFor(input.phases.config, phase)
            const all = baseTools.registry.specs()
            const registry = baseTools.registry.inPhase(allow).withTools([
                phaseSetTool({
                    phases: Object.keys(input.phases.config),
                    current: phase,
                    others: otherPhases(input.phases.config, phase, all),
                }),
            ])
            const specs = registry.specs()
            const requestTools = baseTools.dialect.requestTools(specs)
            const view: ToolRuntime = {
                ...baseTools,
                registry,
                blocks: baseTools.dialect.renderCatalogue(specs, registry.notEnabled),
                ...(requestTools === undefined ? {} : { requestTools }),
                wireTokens: requestTools === undefined ? 0 : nativeWireTokens(requestTools),
            }
            views.set(phase, view)
            return view
        }

        // Read once. Every `compose` below returns its core function unchanged when this is empty,
        // so an agent with no plugins pays one array filter per step and no closures at all.
        const middleware = input.middleware ?? []

        // Reassigned by `setPhase` below — the whole point is that a phase change takes effect for the
        // rest of *this* turn. Biome's linter would rather this were const; it cannot be.
        let tools = viewFor(phase)

        /**
         * Loads a set into the catalogue from the next step of this turn (decision 18.2), for `tools_load`
         * and for a call to one of the set's tools (18.9). Returns the slugs that reached the model — the
         * view in force, since a phase may hide some of the set. None reached: the load is undone, so the
         * set is not loaded behind a "nothing was loaded" error and `tools_load` still offers it after a
         * `phase_set` that would let it through.
         */
        const loadGroup = (name: string): readonly string[] => {
            const had = loadedGroups.has(name)
            const rebuild = (): ToolRuntime | undefined => {
                baseTools = build()
                views.clear()
                return viewFor(phase)
            }
            loadedGroups.add(name)
            const next = rebuild()
            const group = groups.find((one) => one.name === name)
            const reached = (group?.tools ?? []).filter((slug) => next?.registry.has(slug) === true)
            if (reached.length > 0) {
                tools = next
                return reached
            }
            if (!had) loadedGroups.delete(name)
            tools = rebuild()
            return []
        }

        while (steps < input.limits.maxSteps) {
            if (link.signal.aborted) break

            // The window as this step sees it: reduced by whatever the dialect puts in the request body
            // rather than in a block. Named once because two readers need it — `assembleContext`'s
            // budget, and the over-window check below.
            const windowForTurn = Math.max(1, input.window - (tools?.wireTokens ?? 0))
            const assembleWith = (messages: readonly ChatMessage[]) =>
                assembleContext({
                    identity: input.identity,
                    ...(tools === undefined ? {} : { toolBlocks: tools.blocks }),
                    ...(input.configSummary === undefined
                        ? {}
                        : { configSummary: input.configSummary }),
                    ...(input.examples === undefined ? {} : { examples: input.examples }),
                    ...(input.volatile === undefined ? {} : { volatile: input.volatile }),
                    ...(input.memory === undefined || input.memory.length === 0
                        ? {}
                        : { memory: input.memory }),
                    ...(input.knowledge === undefined || input.knowledge.length === 0
                        ? {}
                        : { knowledge: input.knowledge }),
                    ...(input.skills === undefined || input.skills.length === 0
                        ? {}
                        : {
                              skills: input.skills.map((skill) => ({
                                  name: skill.name,
                                  content: skill.content,
                                  role: skill.role,
                              })),
                          }),
                    ...(input.reminder === undefined ? {} : { reminder: input.reminder }),
                    history: messages,
                    // The current turn's trace, which the blunt trim may not cut. Derived from the
                    // messages it is handed rather than from `history`, because the ladder may have
                    // replaced that array by the time this runs.
                    protectedTail: Math.max(0, messages.length - traceStart),
                    // On for every model since 0.2.0. Behind the input, the person's request reads as
                    // unanswered and finished calls are re-issued into the repeat guard; Claude's signed
                    // thinking also needs it, and a cached prefix is only reused if each step appends.
                    // See `traceAfterInput`.
                    traceAfterInput:
                        input.role.capabilities.thinking === "anthropic" ||
                        input.role.capabilities.promptCache === "bedrock" ||
                        input.role.capabilities.promptCache === "anthropic" ||
                        input.role.capabilities.traceAfterInput !== false,
                    input: promptInput,
                    ...(input.turnNote === undefined ? {} : { note: input.turnNote }),
                    ...(input.images === undefined || input.images.length === 0
                        ? {}
                        : { inputImages: input.images }),
                    // Reduced by whatever the dialect puts in the request body rather than in a block.
                    // Zero under NLT, so this is the same arithmetic it always was.
                    window: windowForTurn,
                    reserveOutput: input.reserveOutput,
                })

            let assembled = assembleWith(history)

            if (input.compaction !== undefined) {
                // Everything that is not history: pinned blocks, the input, the reminder. Taken from
                // the assembled blocks rather than recomputed, so the ladder's arithmetic and the
                // prompt's cannot disagree — and taken from the *kept* history, because a blunt trim
                // may already have dropped some and charging the ladder for messages the prompt does
                // not contain would make it compact against a fiction.
                const historyCost = assembled.blocks
                    .filter((b) => b.slot === SLOT.history)
                    .reduce((sum, b) => sum + b.tokens, 0)
                const fixed = Math.max(0, assembled.totalTokens - historyCost)

                const result = await runLadder({
                    history,
                    protectedTail: history.length - traceStart,
                    budget: assembled.promptBudget,
                    fixed,
                    thresholds: input.compaction.thresholds,
                    calibration,
                    ...(input.compaction.summarise === undefined
                        ? {}
                        : { summarise: input.compaction.summarise }),
                    // So a hanging compactor dies with the turn rather than outliving it.
                    signal: link.signal,
                })

                // After the ladder, describing the prompt that will actually be sent. Emitting
                // `result.before` here put `ctx 128%` on a status line for a session compaction had
                // handled — a true statement about a prompt nobody sent, and indistinguishable from a
                // window that had just overflowed. `peak` keeps the diagnostic figure.
                input.bus.emit(
                    "context.pressure",
                    {
                        fraction: result.after,
                        tokens: Math.round(result.after * assembled.promptBudget),
                        budget: assembled.promptBudget,
                        source: calibration.samples === 0 ? "estimated" : "corrected",
                        ...(result.before === result.after ? {} : { peak: result.before }),
                    },
                    context,
                )

                // A compactor was configured and the digest came from the fallback anyway. Silent, this
                // is how "configured and never once worked" survives: the ladder catches every reason
                // the call can fail — absent, throwing, empty — and reports the outcome only as a
                // field on an event nobody reads. The measured cause is the span: sized against
                // main's window it overflows a smaller compactor on the first real compaction.
                if (
                    input.compaction.summarise !== undefined &&
                    result.digestSource === "mechanical"
                ) {
                    input.bus.emit(
                        "agent.warning",
                        {
                            code: "compactor_fell_back",
                            message:
                                "A compactor role is configured, but the digest was written mechanically because the model call did not produce one.",
                            hint: "Check that model.compactor's endpoint and key work, and that its context window fits the span it is asked to summarise — a compactor much smaller than model.main is the usual cause. The mechanical digest is factual but thin, so the session keeps working and remembers less.",
                            field: "model.compactor",
                        },
                        context,
                    )
                }

                for (const record of result.stages) {
                    input.bus.emit(
                        "compaction.stage",
                        {
                            stage: record.stage,
                            before: record.before,
                            after: record.after,
                            changed: record.changed,
                            ...(result.digestSource === undefined
                                ? {}
                                : { digest: result.digestSource }),
                        },
                        context,
                    )
                    if (record.stage === "reset" && record.changed) {
                        resets += 1
                        const count = (input.compaction.resets ?? 0) + resets
                        input.bus.emit(
                            "context.reset",
                            {
                                count,
                                // Not an error: the session keeps working. But a second reset means the
                                // window is too small for how this agent is configured, and saying so
                                // once is the difference between a fixable setting and a session that
                                // mysteriously forgets everything twice an hour.
                                ...(count > 1
                                    ? {
                                          warning:
                                              "The whole conversation has now been replaced by a digest more than once. That is a configuration problem rather than a busy session: raise context.window, lower context.reserveOutput, or cut what slots 0-2 carry.",
                                      }
                                    : {}),
                            },
                            context,
                        )
                    }
                }

                if (result.stages.length > 0) {
                    compactions += result.stages.length
                    // Awaited before the next model call, not at turn end: the pointer a stage just
                    // wrote into history can be followed by the very next reply.
                    if (result.displaced.length > 0 && input.compaction.persist !== undefined) {
                        await input.compaction.persist(result.displaced)
                    }
                    // Copied before the clear: a ladder whose stages changed nothing returns the
                    // array it was given, which is this one, so clearing first and pushing from it
                    // emptied the turn's whole history (since d1deecb). The model then lost its own
                    // call and result, repeated the call, and the turn ended in `no_progress`.
                    const compacted = [...result.history]
                    // No stage alters the protected tail, so the trace is the same messages at the
                    // new end of a history that may now hold fewer, or more, before it.
                    const trace = history.length - traceStart
                    history.length = 0
                    history.push(...compacted)
                    traceStart = Math.max(0, history.length - trace)
                    assembled = assembleWith(history)
                }
            }

            input.bus.emit(
                "context.assembled",
                { slots: slotReport(assembled.blocks), total: assembled.totalTokens },
                context,
            )

            // `droppedMessages` has been on `AssembledContext` since Phase 1, documented as "Reported,
            // never silent", with no reader anywhere. So the budget could remove the oldest half of a
            // conversation and the only trace was slightly less history in the prompt. It is the
            // ladder falling short by another name, and it belongs on the bus for the same reason
            // `compaction.stage` does.
            // The prompt passed the window, which the budget exists to prevent and cannot always.
            // Two things are deliberately allowed past `promptBudget` — the current turn's own trace
            // and the person's requests — because the alternative is a turn reasoning about a tool
            // result that was removed from its own prompt. What must not happen is that they pass the
            // *window* in silence: measured live, a 12-step turn on a 6,000-token window assembled
            // **6,743** tokens and was simply sent, which an endpoint with a smaller real window
            // refuses and nothing here would have explained.
            if (assembled.totalTokens > windowForTurn) {
                input.bus.emit(
                    "agent.warning",
                    {
                        code: "prompt_over_window",
                        message: `The assembled prompt is ${assembled.totalTokens} tokens against a ${windowForTurn}-token window.`,
                        hint: "The current turn's own calls and results cannot be compacted — dropping them would leave the model reasoning about a tool result absent from its prompt — so a turn that generates more than the window holds cannot be rescued by the ladder. Raise context.window if the model has the room, lower limits.maxSteps, or cut context.observationMaxTokens so each result costs less.",
                        field: "context.window",
                    },
                    context,
                )
            }

            if (assembled.droppedMessages > 0) {
                input.bus.emit(
                    "context.dropped",
                    {
                        messages: assembled.droppedMessages,
                        budget: assembled.promptBudget,
                        keptTokens: assembled.totalTokens,
                    },
                    context,
                )
            }

            steps += 1
            const stepContext = { ...context, stepId: newStepId() }
            const params = {
                ...requestParamsFor(input.role, input.window),
                ...(input.forOwner === undefined ? {} : { forOwner: input.forOwner }),
            }

            // The last thing that happens to the prompt before it is sent, which is the only honest
            // place for it: applied after compaction, so a middleware sees the blocks the model will
            // actually receive rather than a draft the ladder is about to rewrite. `reassemble`
            // re-derives `messages` and `totalTokens` from whatever comes back, and recomputes each
            // block's token count, so an edit cannot leave the prompt and the accounting disagreeing.
            if (middleware.length > 0) {
                const wrapContext = compose(middleware, "wrapContext", async () => assembled.blocks)
                const blocks = await wrapContext({
                    agentId: input.agentId,
                    sessionKey: input.sessionKey,
                    turnId,
                    step: steps,
                    signal: link.signal,
                })
                if (blocks !== assembled.blocks) {
                    assembled = reassemble(
                        blocks,
                        assembled.promptBudget,
                        assembled.droppedMessages,
                    )
                }
            }

            const callStep = compose(middleware, "wrapModelCall", () =>
                runStep({
                    role: input.role,
                    provider: input.role.provider,
                    messages: assembled.messages,
                    params,
                    promptTokens: assembled.totalTokens,
                    ...(tools?.requestTools === undefined ? {} : { tools: tools.requestTools }),
                    bus: input.bus,
                    context: stepContext,
                    signal: link.signal,
                    ...(input.meter === undefined ? {} : { meter: input.meter }),
                    ...(input.sender === undefined ? {} : { sender: input.sender }),
                }),
            )
            const step = await callStep({
                agentId: input.agentId,
                sessionKey: input.sessionKey,
                turnId,
                step: steps,
                role: input.role.role,
                model: input.role.config.id,
                request: {
                    model: input.role.config.id,
                    messages: assembled.messages,
                    ...(tools?.requestTools === undefined ? {} : { tools: tools.requestTools }),
                },
                signal: link.signal,
            })

            reasoning += step.reasoning
            promptTokens = step.promptTokens
            // Last step wins, matching `promptTokens` above. Left untouched by a step that reported
            // nothing, so one silent step in a turn does not erase a figure an earlier one gave.
            if (step.cachedPromptTokens !== undefined) {
                cachedPromptTokens = step.cachedPromptTokens
                cacheSource = step.cacheSource
            }
            outputTokens += step.outputTokens

            // The anchor. Only a figure the endpoint actually reported teaches anything — `promptTokens`
            // is seeded with our own estimate, so feeding back an unreported one converges the
            // correction on exactly 1.0 and makes every accuracy check pass by construction.
            if (input.compaction !== undefined && step.promptTokensReported) {
                calibration = observe(calibration, {
                    // Compared against the same bytes the endpoint counted: under `native` the tool
                    // schemas travel in the request body, absent from the assembled total and present
                    // in `prompt_tokens`. Skip this and the correction absorbs the whole catalogue.
                    estimated: comparableEstimate(assembled.totalTokens, tools?.wireTokens ?? 0),
                    reported: step.promptTokens,
                })
            }

            // With no catalogue there is nothing to look for, and running a parser over the reply
            // could only ever find a false positive in the model's prose.
            //
            // The dialect gets both halves of what the step produced — the text and whatever the
            // transport reported structurally — because which half carries the protocol is the
            // dialect's decision, not this loop's.
            const parsed: ParsedOutput =
                tools === undefined || tools.registry.size === 0
                    ? { intents: [], text: step.text }
                    : tools.dialect.parse({ text: step.text, calls: step.calls })

            // The reply the person reads is the prose *outside* the blocks, accumulated across
            // steps: "let me check the calendar" is narration they should see, and the block that
            // follows it is not. What it was before this step is kept, so a nudge that withdraws
            // this step's wrong answer can take it back out.
            const textBefore = text
            const finalBefore = finalText
            if (parsed.text !== "") text = text === "" ? parsed.text : `${text}\n\n${parsed.text}`
            if (parsed.text !== "") finalText = parsed.text
            if (parsed.text !== "") withdrawnUnanswered = false
            if (parsed.text.trim() !== "") refusalsAnswered = refusals.count
            pendingProse = parsed.text

            if (step.aborted) break

            // An empty reply that stopped at the output limit is a failure, and reporting it as
            // `final` would be exactly the "healthy but does nothing" shape rule 8 exists to
            // prevent. It happens for real: on a reasoning model, reasoning tokens are billed to
            // the output budget, so a `max_tokens` that does not cover the thinking returns no
            // content at all. Measured against deepseek-v4-pro with max_tokens=16.
            // `max_tokens` is only sent when configured, so the limit that was hit is either
            // that number or the endpoint's own — and saying which is the whole value of the
            // message. Reporting a cap this runtime never sent is what made the previous
            // version read as "the harness truncated me" when it had not.
            const cap =
                params.maxTokens === undefined
                    ? "the endpoint's own output limit"
                    : `the configured limit of ${params.maxTokens} tokens`
            const spent =
                step.outputTokens > 0
                    ? `${step.outputTokens} output tokens were reported`
                    : "the endpoint reported no usage, so how much it actually generated is unknown"
            const capHint =
                input.role.capabilities.thinking === "none"
                    ? "Set model.<role>.maxTokens to raise the ceiling, if one is configured. Otherwise this is the endpoint's own limit and the request needs to ask for less."
                    : "This model bills its thinking to the output budget and thinks harder the more it is constrained, so a ceiling that fits a bare question may leave nothing for the answer under a longer prompt. Either raise model.<role>.maxTokens, or set model.<role>.reasoningEffort — `none` is the measured fix when the work is short and well specified."

            // A call cut off mid-`arguments` is unreadable JSON, so it lands in `malformed`, never in
            // `intents`. Both limit checks below skip such a step so it reaches the repair, which
            // tells the model to split the work (a whole web page in one file write is the live
            // case). Before this, both checks saw "no intents" and ended the turn.
            const cutCall = (parsed.malformed?.length ?? 0) > 0

            if (
                step.finishReason === "length" &&
                text.trim() === "" &&
                parsed.intents.length === 0 &&
                !cutCall
            ) {
                reason = "error"
                const detail: ErrorDetail = {
                    code: "empty_reply_output_exhausted",
                    message: `The model produced no text and stopped at ${cap} — ${spent}${reasoning === "" ? "" : `, and ${reasoning.length} characters arrived as reasoning`}.`,
                    hint: capHint,
                    field: "model.main.maxTokens",
                }
                error = detail
                input.bus.emit("agent.warning", detail, context)
                break
            }

            // Same tool, new arguments, over and over: checked before the calls run, for the reason
            // above. Counted per call, so one step calling a tool twice counts twice.
            const over =
                sameTool === undefined
                    ? undefined
                    : parsed.intents.find((intent) => {
                          const count = (callsByTool.get(intent.slug) ?? 0) + 1
                          callsByTool.set(intent.slug, count)
                          return count > sameTool
                      })
            if (over !== undefined && sameTool !== undefined) {
                reason = "no_progress"
                const detail: ErrorDetail = {
                    code: "no_progress",
                    message: `The model called ${over.slug} more than ${sameTool} times in this turn, so the turn was stopped.`,
                    hint: "Each call had new arguments, so the identical-call check could not see it, but the turn was going round one tool. Usually the tool returns a page or a delta the model keeps following; return more per call, or say in its result when there is nothing further. `limits.noProgress.sameTool` sets the number.",
                    field: "limits.noProgress.sameTool",
                }
                error = detail
                input.bus.emit("agent.warning", detail, context)
                break
            }

            // The same limit, with text on the floor. Untreated this was the quietest ending in the
            // runtime: the reply is cut mid-sentence, the loop falls through the no-tool-call break
            // below, and the turn is recorded `final` — a truncated answer reported as a complete
            // one, exiting 0, with `finishReason` living only on an event no first-party consumer
            // reads. The empty case above was handled and this one was not, which is the harder half
            // to notice, because the output looks like an answer.
            //
            // Calls are excluded deliberately, the cut-off ones (`cutCall`) included. A `length` finish
            // mid-`arguments` produces invalid JSON under `native`, which `readArguments` catches and
            // turns into a repair — a better remedy than ending the turn, and one that already exists.
            if (step.finishReason === "length" && parsed.intents.length === 0 && !cutCall) {
                reason = "truncated"
                const detail: ErrorDetail = {
                    code: "reply_truncated",
                    message: `The reply stopped at ${cap} part-way through — ${spent}.`,
                    hint: capHint,
                    field: "model.main.maxTokens",
                }
                error = detail
                input.bus.emit("agent.warning", detail, context)
                break
            }

            // The model, or a guardrail in front of it, declined. Ended as an error rather than recorded
            // as the answer: a refusal often arrives with no text, and a turn that ends `final` on an
            // empty reply is the silent shape. `content_filter` is chat-completions' spelling and the
            // Bedrock transport's for a refusal, a guardrail and a content filter alike.
            if (step.finishReason === "content_filter" || step.finishReason === "refusal") {
                reason = "error"
                const detail: ErrorDetail = {
                    code: "model_refused",
                    message: `The model declined to answer (finish reason ${step.finishReason})${step.text.trim() === "" ? " and returned no text" : ""}.`,
                    hint: "A safety classifier or a guardrail stopped this reply; retrying the same request will usually end the same way. Rephrase it, or give this kind of task to a different model. model.<role>.fallbacks does not apply: it moves on only when the endpoint fails, and a refusal is an answer.",
                }
                error = detail
                input.bus.emit("agent.warning", detail, context)
                break
            }

            const output: StepOutput = { text: step.text, calls: step.calls }
            /**
             * Calls the dialect could not read at all. Only `native` can produce these. One cut off by
             * the output limit says so: "send it again" alone repeats the same call into the same
             * limit, and the single repair is spent on it.
             */
            const unreadable = (parsed.malformed ?? []).map((problem) =>
                step.finishReason === "length"
                    ? {
                          ...problem,
                          message: `was cut off at ${cap} before its arguments ended, so nothing ran.`,
                          hint: "Sent again whole, it will be cut off the same way. Split the work across several smaller calls instead: for a long file, write the first part, then add the rest one part per call (file_write takes append: true).",
                      }
                    : problem,
            )

            // No tool call means this reply is the answer. The overwhelming majority of steps.
            // An unreadable call counts as work: breaking here would drop it silently and report the
            // turn as a clean reply, which is the one outcome that must never happen.
            if (tools === undefined || (parsed.intents.length === 0 && unreadable.length === 0)) {
                // A step that ends the turn without doing what it needs (nothing visible after a tool
                // result, or a promise to act with no call) gets one framed note and one more step.
                const silence =
                    tools === undefined || nudged || refusals.count > 0
                        ? undefined
                        : silenceOf(parsed.text, trace, sideEffects)
                // Decision 18.2's backstop: a reply that says it has nothing, cannot see or check
                // something, or offers to look, while tool sets are still unloaded. The keywords missed
                // and the model did not load a set itself, so it answered from what it had — the one way
                // a withheld group turns into a wrong answer. Same single nudge per turn as the rest.
                // Only a turn that did not look: once any tool call succeeded — `tools_load`, a tool from
                // a set, or an ungrouped one such as `glob` or `web_search` — "I found nothing" is a
                // finding, and nudging it sent the model on into every other set: seen live, a mail
                // search that found nothing went on to load and search the CRM too.
                // Only sets this turn could load, and only while the view in force offers the loader:
                // a phase or a policy that leaves `tools_load` out would make the note an instruction to
                // call a tool that is not there.
                const notLoaded =
                    wideTools === undefined
                        ? []
                        : unloadedReachable(wideTools, input.toolsAllow, groups, loadedGroups)
                const missed =
                    silence === undefined &&
                    tools !== undefined &&
                    !nudged &&
                    refusals.count === 0 &&
                    !looked &&
                    notLoaded.length > 0 &&
                    tools.registry.has(TOOLS_LOAD) &&
                    readsAsMissed(parsed.text)
                if ((silence !== undefined || missed) && tools !== undefined) {
                    nudged = true
                    // A draft that is a wrong answer is withdrawn: one saying it has nothing while sets
                    // were unloaded, or that a change was made when nothing ran. It leaves the reply and
                    // goes back as the runtime's record (`repair`), and the note says the person never
                    // saw it. Kept, it was delivered *and* answered: live, a fresh agent listed what it
                    // could do, loaded the CRM, then wrote "I need to correct my last answer" under it
                    // (2026-12-04), and on a channel, which delivers the last step's prose alone, only
                    // the correction arrived. A "let me check" lead-in (`promise`) is narration, not an
                    // answer, and stays.
                    const withdrawn = missed || silence === "claim"
                    if (withdrawn) {
                        text = textBefore
                        finalText = finalBefore
                        if (parsed.text !== "") withdrawnUnanswered = true
                    }
                    const said: ChatMessage[] =
                        parsed.text === ""
                            ? []
                            : withdrawn
                              ? [{ role: "assistant", content: parsed.text, origin: "repair" }]
                              : [{ ...tools.dialect.renderCall(output), origin: "call" }]
                    const note: ChatMessage = {
                        role: "user",
                        content:
                            silence === undefined
                                ? missedSetNote(notLoaded)
                                : SILENCE_NOTE[silence],
                        origin: "repair",
                    }
                    history.push(...said, note)
                    trace.push(...said, note)
                    pendingProse = ""
                    input.bus.emit(
                        "tool.repair",
                        {
                            slugs: [],
                            errors: [
                                silence === undefined
                                    ? "said it had nothing while tool sets were not loaded"
                                    : silence === "empty"
                                      ? "no visible reply after a tool result"
                                      : silence === "claim"
                                        ? "said it was done and nothing that acts ran"
                                        : "said it would act and made no call",
                            ],
                            ...(withdrawn && parsed.text !== ""
                                ? { withdrawn: true as const }
                                : {}),
                        },
                        stepContext,
                    )
                    continue
                }
                if (withdrawnUnanswered) {
                    reason = "error"
                    const detail: ErrorDetail = {
                        code: "reply_withdrawn",
                        message:
                            "The reply was withdrawn as wrong, and the model then ended the turn without writing another, so the person has no answer.",
                        hint: "The model was sent back once to check its work and stopped without a word. Asking again usually gets an answer; if it keeps happening on this model, the task may need a more capable one.",
                    }
                    error = detail
                    input.bus.emit("agent.warning", detail, context)
                    break
                }
                // Nothing after the person's no. Not nudged, and not `final` either: an empty reply
                // recorded as a clean answer is the silent ending rule 8 forbids. Prose beside a later
                // call is a reply; prose from before the refusal is not. Except in a delegated
                // run: its answer is the artifact it submitted, an error here would throw that away, and
                // a run that submitted nothing is already reported to the turn that delegated it.
                if (refusals.count > refusalsAnswered && !isChildSession(input.sessionKey)) {
                    reason = "error"
                    const detail: ErrorDetail = {
                        code: "no_reply_after_refusal",
                        message:
                            "A person refused a tool call in this turn, so that call did not run, and the model then ended the turn without writing a reply.",
                        hint: "The refusal was kept and the model was not asked to try again. Send another message to say what you want instead; if the model often stops without a word, the task may need a more capable one.",
                    }
                    error = detail
                    input.bus.emit("agent.warning", detail, context)
                    break
                }
                // The model chose to stop. Recorded, because this is the *only* exit that means the
                // work is finished, and it is indistinguishable afterwards from the cap being reached:
                // both leave `steps === maxSteps` when the answer arrives on the last permitted step.
                answered = true
                break
            }

            // Is the model working, or looping? Compared on slug *and* arguments, because the same
            // tool with different arguments is progress and `exec ls` three times running is not.
            //
            // Checked before the calls run rather than after. A loop that has already been executed
            // twice has had its side effects twice, and refusing the third is the only refusal still
            // worth making — the same reasoning that puts the write gate ahead of the handler.
            const signature = JSON.stringify(
                parsed.intents.map((intent) => [intent.slug, intent.args]),
            )
            if (parsed.intents.length > 0) {
                recentCalls.push(signature)
                if (recentCalls.length > identicalCalls) recentCalls.shift()
            }
            const forgiven =
                signature === transientFailed &&
                (transientRetries.get(signature) ?? 0) < TRANSIENT_RETRIES
            if (forgiven)
                transientRetries.set(signature, (transientRetries.get(signature) ?? 0) + 1)
            if (
                !forgiven &&
                recentCalls.length === identicalCalls &&
                recentCalls.every((entry) => entry === signature)
            ) {
                reason = "no_progress"
                const detail: ErrorDetail = {
                    code: "no_progress",
                    message: `The model called ${parsed.intents.map((intent) => intent.slug).join(", ")} ${identicalCalls} times in a row with identical arguments, so the turn was stopped.`,
                    hint: "The same call with the same arguments cannot produce a different result, so the remaining steps would have been spent repeating it. Usually the observation does not say what the model needs — check whether the tool failed with a message it cannot act on, or succeeded with output it cannot read. `limits.noProgress.identicalCalls` sets how many in a row it takes.",
                    field: "limits.noProgress.identicalCalls",
                }
                error = detail
                input.bus.emit("agent.warning", detail, context)
                break
            }

            // What the model just did, as its own dialect records it: the raw text under NLT, prose
            // plus the structured calls under native. Either way the next model call sees the call it
            // made rather than a cleaned-up version that no longer explains the observation below.
            // Tagged here rather than in each dialect: `origin` is a fact about who produced the
            // message, and the loop is the only place that knows. Compaction reads it to tell a tool
            // observation from a human message, which under a text dialect the *role* cannot.
            //
            // Signed thinking rides on the call when the model's family requires it back with the
            // tool results (decision 14.18). Within the turn only: `history` reaches the store, which
            // drops the field, and the next turn starts a fresh tool loop that needs none of it.
            const call: ChatMessage = {
                ...tools.dialect.renderCall(output),
                origin: "call",
                ...(input.role.capabilities.thinking === "anthropic" && step.thinking.length > 0
                    ? { thinking: step.thinking }
                    : {}),
            }
            history.push(call)
            trace.push(call)
            pendingProse = ""

            if (unreadable.length > 0) {
                // Emitted here because nothing was executed, so `executeIntents` — which normally
                // owns this event — never ran. A repair that fired no event looks like a slow turn on
                // every surface subscribed to the bus.
                input.bus.emit(
                    "tool.repair",
                    {
                        slugs: [
                            ...new Set(
                                step.calls
                                    .map((entry) => entry.name.trim())
                                    .filter((name) => name !== ""),
                            ),
                        ],
                        errors: unreadable.map((error) => `${error.field}: ${error.message}`),
                    },
                    stepContext,
                )
            }

            // Call-to-load (decision 18.9): a call to a tool in a set this turn has not loaded opens the
            // set and runs in this step, where it used to be refused as a tool that does not exist. The
            // model knows the name from `tools_load`'s list, so asking it to load first and call second
            // is a second step of its own for nothing — and a model that stopped after the load left the
            // person a turn short. `loadGroup` keeps a load only when a tool reached the view in force,
            // so a set this turn may not use (a non-owner's turn, a phase that hides it) stays closed
            // and the call is the usual repair. Not when a call is unreadable: nothing in the step runs.
            if (unreadable.length === 0 && groups.length > 0) {
                const offered = tools.registry
                const closed = parsed.intents
                    .filter((intent) => !offered.has(intent.slug))
                    .map((intent) => normaliseSlug(intent.slug))
                for (const group of groups) {
                    if (
                        !loadedGroups.has(group.name) &&
                        group.tools.some((slug) => closed.includes(normaliseSlug(slug)))
                    ) {
                        loadGroup(group.name)
                    }
                }
            }

            // The catalogue these calls run against, kept: a call in this step may replace `tools`
            // (`phase_set`, `tools_load`, a mid-turn pin), and what a call *was* is a fact about the
            // catalogue that ran it. Read from the new one, the last group's `tools_load` was gone from
            // it, and asking whether that call changed anything failed the whole turn (2026-11-26).
            const ranWith = tools.registry
            // A step is all-or-nothing, so an unreadable call stops it before anything runs.
            // Executing the readable calls and repairing the rest would re-run a mutating call that
            // had already succeeded, and there is no idempotency key at this layer to make that safe.
            const outcome =
                unreadable.length > 0
                    ? { results: [] as readonly ToolResult[], repair: unreadable }
                    : await executeIntents({
                          registry: tools.registry,
                          intents: parsed.intents,
                          ...(middleware.length === 0 ? {} : { middleware }),
                          context: {
                              agentId: input.agentId,
                              sessionKey: input.sessionKey,
                              turnId,
                              dir: tools.dir,
                              files: tools.files,
                              ...(tools.writeTarget === undefined
                                  ? {}
                                  : { writeTarget: tools.writeTarget }),
                              ...(tools.memoryDir === undefined
                                  ? {}
                                  : { memoryDir: tools.memoryDir }),
                              ...(input.writeNote === undefined
                                  ? {}
                                  : { writeNote: input.writeNote }),
                              ...(input.shareNote === undefined
                                  ? {}
                                  : { shareNote: input.shareNote }),
                              ...(input.forgetMemory === undefined
                                  ? {}
                                  : { forgetMemory: input.forgetMemory }),
                              // Wired from the compaction seam rather than from `tools`, because the
                              // artifact store and the compaction that fills it are one capability:
                              // an agent with a store but no thresholds has no pointers to follow,
                              // and one with thresholds but no store has pointers that resolve to
                              // nothing. Passing them together is what keeps those two from drifting.
                              ...(input.compaction?.read === undefined
                                  ? {}
                                  : { readArtifact: input.compaction.read }),
                              // The three things a phase change has to reach, none of which the tool
                              // can see: the catalogue for the rest of this turn, the store, and the
                              // event stream. `tools` is reassigned here, which is what makes the
                              // change take effect on the *next step of this turn* rather than the next
                              // turn — deferring it would recreate the two-hop shape 4.7 refuses in the
                              // feature that exists for the models which fail it.
                              // A tool pinned by `config_set` this turn (pilot.14): added for the next
                              // step when a provider resolves it without the network, and rendered
                              // into the catalogue, because a tool the catalogue does not list is one
                              // the model will not call. Slot 1 changes for the rest of this turn,
                              // the price of not asking the person twice (decision 14.96).
                              pinTools: async (slugs: readonly string[]) => {
                                  input.onPinned?.()
                                  const wide = wideTools
                                  if (wide === undefined) return []
                                  const found = await wide.registry.resolveMore(slugs)
                                  if (found.length === 0) return []
                                  // Pinned onto the wide catalogue and narrowed again by `build`: a
                                  // turn narrowed to some tools (a schedule's `tools.allow`, a peer ask
                                  // without `handoff`) stays narrowed, and a pin cannot widen it.
                                  wideTools = withRenderedTools(wide, found, true)
                                  baseTools = build()
                                  views.clear()
                                  tools = viewFor(phase)
                                  const now = baseTools
                                  return found
                                      .map((tool) => tool.spec.slug)
                                      .filter((slug) => now?.registry.has(slug) === true)
                              },
                              // A group loaded by `tools_load` (decision 18.2): in the catalogue from
                              // the next step of this turn, the way a phase change is — deferring it to
                              // the next turn would make the backstop a second message from the person.
                              ...(groups.length === 0
                                  ? {}
                                  : { loadToolGroup: async (name: string) => loadGroup(name) }),
                              ...(input.phases === undefined
                                  ? {}
                                  : {
                                        setPhase: async (to: string) => {
                                            phase = to
                                            tools = viewFor(to)
                                            await input.phases?.persist?.(to)
                                            input.bus.emit(
                                                "phase.changed",
                                                { to, tools: tools?.registry.size ?? 0 },
                                                stepContext,
                                            )
                                        },
                                    }),
                              signal: link.signal,
                              // Overwritten per call by `runOne`, which is the only place that knows
                              // the deadline actually in force. Seeded here so the shape is complete.
                              deadlineMs: input.limits.toolTimeoutMs,
                              now: tools.now ?? (() => new Date()),
                              actingParticipant: input.participant ?? null,
                              unattended: input.unattended === true,
                              attach: (file) => {
                                  attachments.push(file)
                              },
                          },
                          bus: input.bus,
                          eventContext: stepContext,
                          timeoutMs: input.limits.toolTimeoutMs,
                          ...(tools.timeoutFor === undefined
                              ? {}
                              : { timeoutFor: tools.timeoutFor }),
                          ...(input.withheld === undefined || input.withheld.length === 0
                              ? {}
                              : { withheld: new Set(input.withheld) }),
                          maxParallel: input.limits.maxParallelTools,
                          observationMaxTokens: tools.observationMaxTokens,
                          ...(tools.eventDetail === undefined
                              ? {}
                              : { eventDetail: tools.eventDetail }),
                          // Both halves or neither, for the reason `readArtifact` above gives: a stored
                          // artifact nothing can read is a pointer to nowhere.
                          ...(input.compaction?.persist === undefined ||
                          input.compaction.read === undefined
                              ? {}
                              : { keepFull: input.compaction.persist }),
                          untrustedInTurn: untrustedSeen,
                          onMutate: tools.untrustedOnMutate,
                          policy: tools.policy,
                          ...(tools.approve === undefined ? {} : { approve: tools.approve }),
                          ...(untrustedSource === undefined ? {} : { untrustedSource }),
                          ...(input.deferMutations === undefined
                              ? {}
                              : { defer: input.deferMutations }),
                          ...(input.claimDelegated === undefined
                              ? {}
                              : { claimDelegated: input.claimDelegated }),
                      })

            if (outcome.results.some((result) => result.ok)) looked = true
            // `approvalMiddleware` asks a person too, and a middleware has no bus to say so on.
            if (outcome.results.some((result) => result.error?.code === "denied_by_approval"))
                refusals.count += 1

            transientFailed =
                outcome.results.length > 0 && outcome.results.every(failedTransiently)
                    ? signature
                    : undefined

            if (outcome.results.some((result) => result.ok)) {
                // The registry that ran the call (`ranWith`), not `tools`: `phase_set` or `tools_load`
                // may have swapped the view during the await above, and the new one need not hold the
                // tool that swapped it.
                sideEffects ||= outcome.results.some(
                    (result) =>
                        result.ok &&
                        ranWith.has(result.slug) &&
                        ranWith.resolve(result.slug).spec.mutating === true,
                )
            }

            // Seeds the next step's gate. No `ok` guard, for the same reason the executor has none:
            // a failed untrusted call still carries upstream text into the context.
            if (!untrustedSeen) {
                const first = outcome.results.find((result) => result.trust === "untrusted")
                if (first !== undefined) {
                    untrustedSeen = true
                    untrustedSource = first.slug
                }
            }

            if (outcome.repair.length > 0) {
                // One repair, and only one. A second identical failure is a catalogue or routing
                // problem that another attempt cannot fix, and looping on it spends the whole step
                // budget producing the same broken block.
                if (repairs > 0) {
                    reason = "error"
                    const detail = toolRepairFailed(
                        outcome.repair.map((field) => ({
                            code: "tool_arguments_invalid",
                            message: `${field.field} ${field.message}`,
                            hint: field.hint,
                            field: field.field,
                        })),
                    ).toDetail()
                    error = detail
                    input.bus.emit("agent.warning", detail, context)
                    // Every call the stored assistant message made is answered before the turn ends,
                    // or the conversation keeps a call with no result and Bedrock refuses every later
                    // turn in it, "hi" included (live, 2026-12-04). The tool results only: the retry
                    // note would ask for an attempt that is not coming.
                    const closing = tools.dialect
                        .renderRepair(outcome.repair, output)
                        .filter((message) => message.role === "tool")
                        .map((message): ChatMessage => ({ ...message, origin: "repair" }))
                    history.push(...closing)
                    trace.push(...closing)
                    break
                }
                repairs += 1
                const repairMessages = tools.dialect
                    .renderRepair(outcome.repair, output)
                    .map((message): ChatMessage => ({ ...message, origin: "repair" }))
                history.push(...repairMessages)
                trace.push(...repairMessages)
                continue
            }

            repairs = 0
            const observation = tools.dialect
                .renderObservation(outcome.results)
                .map((message): ChatMessage => ({ ...message, origin: "observation" }))
            history.push(...observation)
            trace.push(...observation)
        }

        if (link.signal.aborted) {
            reason = link.cause() ?? "stopped"
            error = abortDetail(reason, turnId, input.limits.turnTimeoutMs)
        } else if (reason === "final" && !answered && steps >= input.limits.maxSteps) {
            // Guarded on `reason` so a diagnosis already made inside the loop — an exhausted output
            // budget, say — is not overwritten by the coarser one.
            //
            // `answered` is the whole test, and it is a fact the loop recorded rather than an
            // inference from what the model happened to write. The previous condition —
            // `pendingWork || text === ""` — reached the same verdict on every case that matters,
            // including the one that prompted this: a turn whose last step called a tool. It is
            // replaced because it asked about the sentence to learn about the loop, needed a flag
            // reset at the top of every step to stay true, and had no answer at all for the shape
            // where narration and a finished answer look identical.
            reason = "max_steps"
        }
    } catch (caught) {
        if (link.signal.aborted) {
            reason = link.cause() ?? "stopped"
            error = abortDetail(reason, turnId, input.limits.turnTimeoutMs)
        } else {
            reason = "error"
            // `isHarnessError`, not `instanceof`: a model transport is a separate package (Bedrock's)
            // carrying its own copy of core, and `instanceof` against this copy turned its typed
            // error — `bedrock_credentials_missing`, hint and all — into "a bug worth reporting".
            // Found running the image, where the two copies are real.
            const harness = isHarnessError(caught) ? caught : undefined
            error = {
                code: harness?.code ?? "turn_failed",
                message: caught instanceof Error ? caught.message : String(caught),
                hint:
                    harness?.hint ??
                    "Unexpected failure inside the turn. The stack is on the `error` event; this is a bug worth reporting.",
                // A provider's own words (pilot.14), kept beside the message rather than in it.
                ...(harness?.detail === undefined ? {} : { detail: harness.detail }),
            }
            input.bus.emit(
                "error",
                {
                    ...error,
                    ...(caught instanceof Error && caught.stack !== undefined
                        ? { stack: caught.stack }
                        : {}),
                },
                context,
            )
        }
    } finally {
        link.dispose()
        for (const off of unwatch) off()
        for (const key of delegated) delegatedRefusals.delete(key)
    }

    const durationMs = Math.round(performance.now() - started)

    if (pendingProse !== "") {
        trace.push({
            role: "assistant",
            content: pendingProse,
            ...(untrustedSeen ? { tainted: true } : {}),
        })
    }

    // Partial content is kept on an explicit stop and on a timeout, both of which are decisions
    // someone made. It is never persisted for a disconnect, which cannot reach this code at all.
    //
    // A failed turn normally appends nothing: a half-answer in the history is something the next
    // turn would be conditioned on as though it were said. **Tool side effects are the exception.**
    // If a mutating tool succeeded, that happened — the email left, the row was written — and
    // discarding the record would let the next turn cheerfully do it again. So a turn that both
    // acted and failed keeps its trace, and the failure itself is on the turn row and in the pinned
    // error slot next turn. A person's refusal is kept for the same reason: without it the next turn
    // has no record that they said no, or of the note saying why, and asks again.
    const appended: ChatMessage[] =
        reason !== "error" || sideEffects || refusals.count > 0 ? trace : []

    input.bus.emit(
        "turn.end",
        {
            reason,
            steps,
            tokens: {
                prompt: promptTokens,
                output: outputTokens,
                ...(cachedPromptTokens === undefined ? {} : { cachedPrompt: cachedPromptTokens }),
                ...(cacheSource === undefined ? {} : { cacheSource }),
            },
            durationMs,
            ...(finalText === "" ? {} : { finalText }),
            ...(attachments.length === 0
                ? {}
                : {
                      attachments: attachments.map((file) => ({
                          path:
                              input.tools === undefined
                                  ? file.path
                                  : relative(input.tools.dir, file.path),
                          mimeType: file.mimeType,
                      })),
                  }),
        },
        context,
    )

    return {
        turnId,
        text,
        ...(finalText === "" ? {} : { finalText }),
        reasoning,
        reason,
        steps,
        tokens: {
            prompt: promptTokens,
            output: outputTokens,
            ...(cachedPromptTokens === undefined ? {} : { cachedPrompt: cachedPromptTokens }),
            ...(cacheSource === undefined ? {} : { cacheSource }),
        },
        durationMs,
        ...(error === undefined ? {} : { error }),
        appended,
        ...(input.compaction === undefined ? {} : { calibration, compactions, resets }),
        // The phase the turn *ended* in, which is not always the one it began in. The caller persists
        // it too — `persist` inside the turn covers a crash mid-turn, and this covers the ordinary path
        // without making the caller subscribe to an event to learn where its own session got to.
        ...(input.phases === undefined ? {} : { phase }),
        ...(attachments.length === 0 ? {} : { attachments }),
        ...(untrustedSeen ? { tainted: true as const } : {}),
    }
}
