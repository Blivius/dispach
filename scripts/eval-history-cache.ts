/**
 * Do the history's two cache marks (decision 18.1) make a turn read the conversation from the cache?
 *
 * 18.1 says that before it, nothing in the history was a prefix the next turn could read: the slots
 * after the history (reminder, recalled memory, the note, the input) sit in a different place every
 * turn, so the transport's rolling marker at the end of a request was never a prefix of the next
 * turn's request, and the first call of every turn paid the cache-*write* price for the whole
 * history. H2 (end of the prior history) writes this turn's prefix for the next turn; H1 (end of the
 * turn before the last) reads at the exact position the previous turn's H2 was written, because a
 * provider looks back only about twenty positions for an earlier entry.
 *
 * ## What is measured
 *
 * One synthetic, tool-heavy session (native tool calls, JSON and shell observations, two turns with
 * more than twenty positions) played turn by turn and step by step, the way `runTurn` plays it: each
 * step's prompt is built by the **real** `assembleContext` with `traceAfterInput`, and sent through
 * the **real** `ANTHROPIC_MESSAGES_TRANSPORT` — so the four-marker cap and the rolling tail marker
 * are the shipped ones. The reply is discarded (`max_tokens` 16, thinking off) and the usage read:
 * uncached input, `cache_read_input_tokens`, `cache_creation_input_tokens`.
 *
 * Two arms over identical bytes:
 *
 * - **after** — the messages exactly as `messagesOf` marks them on this branch.
 * - **before** — the same messages with every history mark removed and the skill mark restored:
 *   v0.2.14's static-plus-skill marks. Derived by editing the marks, not by checking out the old
 *   code, because 18.1 changes the marks and nothing else (the prompt is byte-identical).
 *
 * Two variants: `base` (no skill), and `skill` (an active skill, and a knowledge entry that changes
 * every third turn) — the trade-off 18.1 names: with both history marks present the skill mark is
 * dropped, so on a turn where knowledge changes H1 misses and the skill is written again.
 *
 * Every run carries its own nonce at the start of the static prefix, so no arm, variant or repeat can
 * ever read another's cache entries. Runs proceed concurrently; each run's calls are sequential and
 * seconds apart, well inside the 5-minute TTL.
 *
 * ## What it does not measure
 *
 * Answer quality (the prompt is byte-identical in both arms, so there is none to measure), a session
 * with pauses longer than the TTL, the 1-hour TTL, or any model other than the one named. Prices are
 * Claude Haiku 5.5's list prices; the session is sized to stay under the 100K-token tier.
 *
 *   bun run eval:history-cache [--repeats 2] [--model claude-haiku-5-5] [--out evals/history-cache]
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { assembleContext } from "../packages/core/src/context/assemble.ts"
import { SLOT } from "../packages/core/src/context/blocks.ts"
import { parseDotEnv } from "../packages/core/src/manifest/env.ts"
import type { ModelRoleConfig } from "../packages/core/src/manifest/schema.ts"
import { ANTHROPIC_MESSAGES_TRANSPORT } from "../packages/core/src/model/anthropic-messages.ts"
import type {
    ChatMessage,
    FetchLike,
    ModelProvider,
    ToolDefinition,
} from "../packages/core/src/model/provider.ts"

const FLAGS = ["repeats", "model", "out", "help"] as const

/** Claude Haiku 5.5 list prices per million tokens, prompts under 100K (read 2026-11-28). */
const PRICE = { input: 0.1, write: 0.125, read: 0.01, output: 0.5 } as const
const SPEND_CAP_USD = 3

function arg(name: string): string | undefined {
    const argv = process.argv.slice(2)
    for (const [index, token] of argv.entries()) {
        if (token === `--${name}`) {
            const next = argv[index + 1]
            return next === undefined || next.startsWith("--") ? "" : next
        }
        if (token.startsWith(`--${name}=`)) return token.slice(name.length + 3)
    }
    return undefined
}

function loadEnv(): Record<string, string | undefined> {
    try {
        return { ...process.env, ...parseDotEnv(readFileSync(".env", "utf8")) }
    } catch {
        return { ...process.env }
    }
}

// ─── The session ──────────────────────────────────────────────────────────────────────────

const IDENTITY_RULES = [
    "You are Milo, the operations assistant for a small platform team.",
    "You answer from what the tools return, never from memory of an earlier run.",
    "You keep replies short: the finding first, then the evidence, then the next step if there is one.",
    "When a check fails you say which check and what it printed, not that something went wrong.",
    "You never run a command that writes outside the workspace without being asked.",
    "You name files by their path from the repository root.",
    "You quote a log line rather than paraphrasing it when the wording matters.",
    "You prefer reading a file over guessing at its contents.",
    "You say when a result is partial, and which part is missing.",
    "You do not apologise for tool errors; you report them and try the next reasonable step.",
]

/** Slot 0. Long enough to be a realistic static tier (~1,400 tokens) and well above any minimum. */
function identity(nonce: string): string {
    const sections = ["Voice", "Evidence", "Safety", "Reporting", "Escalation", "Handoffs"]
    const body = sections
        .map(
            (title, index) =>
                `## ${title}\n\n${IDENTITY_RULES.map((rule, line) => `- ${rule} (${title.toLowerCase()} ${index + 1}.${line + 1})`).join("\n")}`,
        )
        .join("\n\n")
    return `run ${nonce}\n\n# Milo\n\n${body}`
}

const VOLATILE =
    "## What you know about the person you work for\n\n- Ada runs the platform team and is on call this week.\n- She prefers numbers over adjectives and a single recommendation over a menu.\n- The staging cluster is `stg-eu-1`; production is `prd-eu-1` and `prd-us-2`."

const REMINDER =
    "Before you reply: answer from the tool results in this conversation, say which check you ran, and keep it to five lines unless asked for more."

const SKILL = {
    name: "incident-timeline",
    role: "system" as const,
    content: `# Skill: incident timeline\n\nUse when the person asks what happened during an outage or a deploy.\n\n${Array.from(
        { length: 24 },
        (_, index) =>
            `${index + 1}. Collect the events for step ${index + 1} from the logs and the deploy history, order them by timestamp, and mark each with its source file and line.`,
    ).join("\n")}`,
}

const KNOWLEDGE = [
    {
        name: "deploys",
        content: `Deploys go out through the release pipeline in three waves: staging, then prd-eu-1, then prd-us-2. ${"A wave waits for the previous wave's health checks to pass for ten minutes. ".repeat(12)}`,
    },
    {
        name: "billing",
        content: `Billing exports run nightly at 02:00 UTC and write to the warehouse bucket. ${"A failed export is retried twice, then pages the on-call engineer. ".repeat(12)}`,
    },
]

const TOOLS: readonly ToolDefinition[] = [
    ["read_file", "Read a file from the repository.", { path: { type: "string" } }],
    [
        "grep",
        "Search files for a regular expression.",
        { pattern: { type: "string" }, glob: { type: "string" } },
    ],
    ["list_dir", "List a directory.", { path: { type: "string" } }],
    ["run_tests", "Run a test file and return its output.", { file: { type: "string" } }],
    ["git_log", "Show recent commits for a path.", { path: { type: "string" } }],
    ["http_get", "Fetch a JSON status endpoint.", { url: { type: "string" } }],
].map(([name, description, properties]) => ({
    name: name as string,
    description: description as string,
    parameters: { type: "object", properties, required: Object.keys(properties as object) },
}))

/** Deterministic text from a seed, so every arm and repeat sees identical bytes. */
function observation(tool: string, seed: number): string {
    const rows = 6 + (seed % 6)
    if (tool === "http_get" || tool === "list_dir") {
        return JSON.stringify(
            Array.from({ length: rows }, (_, i) => ({
                id: `svc-${seed}-${i}`,
                service: ["api", "worker", "scheduler", "gateway", "billing"][(seed + i) % 5],
                status: (seed + i) % 7 === 0 ? "degraded" : "ok",
                latency_ms: 40 + ((seed * 31 + i * 17) % 400),
                region: ["eu-1", "us-2", "ap-1"][(seed + i) % 3],
                updated_at: `2026-11-${String(10 + ((seed + i) % 18)).padStart(2, "0")}T0${i % 10}:1${seed % 10}:00Z`,
                owner: ["ada", "grace", "linus", "ken"][(seed + i) % 4],
                tags: ["prod", "critical", `tier-${(seed + i) % 3}`],
            })),
            null,
            2,
        )
    }
    if (tool === "git_log") {
        return Array.from(
            { length: rows * 2 },
            (_, i) =>
                `${(seed * 7919 + i * 104729).toString(16).slice(0, 7)} 2026-11-${String(1 + ((seed + i) % 27)).padStart(2, "0")} fix(${["core", "cli", "server"][i % 3]}): handle the ${["timeout", "retry", "lease", "outbox"][(seed + i) % 4]} path in ${["turn.ts", "agent.ts", "serve.ts"][i % 3]} (#${100 + seed + i})`,
        ).join("\n")
    }
    if (tool === "run_tests") {
        return `${Array.from(
            { length: rows * 2 },
            (_, i) =>
                `${(seed + i) % 11 === 0 ? "(fail)" : "(pass)"} ${["scheduler", "outbox", "lease", "compaction"][i % 4]} > case ${i + 1} handles input ${seed}-${i} [${(i * 3.7 + seed).toFixed(2)}ms]`,
        ).join("\n")}\n\n ${rows * 2 - 1} pass\n 1 fail\nRan ${rows * 2} tests across 1 file.`
    }
    return Array.from(
        { length: rows * 3 },
        (_, i) =>
            `${String(i + 1).padStart(4)}  ${i % 6 === 0 ? `export function step${seed}_${i}(input: Input): Output {` : `    const value${i} = input.items.filter((item) => item.weight > ${seed + i}).map((item) => item.id)`}`,
    ).join("\n")
}

interface Turn {
    readonly input: string
    /** One entry per tool-calling step; each step makes 1–3 calls. The answer follows the last. */
    readonly steps: readonly (readonly string[])[]
}

/** Steps per turn. Two turns pass twenty positions (11 and 12 steps), the case H1 exists for. */
const STEP_PLAN = [0, 2, 1, 3, 0, 12, 2, 1, 4, 0, 11, 2, 3, 1, 5]
const TOOL_NAMES = TOOLS.map((tool) => tool.name)

const SESSION: readonly Turn[] = STEP_PLAN.map((steps, turn) => ({
    input: [
        "Is staging healthy right now?",
        "Which deploy went out last, and did its tests pass?",
        "Show me what changed in the scheduler this week.",
        "Why did the billing export fail overnight?",
        "Thanks. Summarise that in two lines for the channel.",
        "Walk the whole release pipeline and tell me where it is stuck.",
        "Check the outbox tests again.",
        "What does the lease file say about the current holder?",
        "Compare latency between eu-1 and us-2 for the API.",
        "Okay, and the gateway?",
        "Audit every service's status endpoint and list the degraded ones with their owners.",
        "Grep for the retry path in turn.ts.",
        "Which tests cover compaction, and do they pass?",
        "Read the scheduler config.",
        "Last one: give me a timeline of today's incidents.",
    ][turn] as string,
    steps: Array.from({ length: steps }, (_, step) =>
        Array.from(
            { length: 1 + ((turn + step) % 3) },
            (_, call) => TOOL_NAMES[(turn * 5 + step * 3 + call) % TOOL_NAMES.length] as string,
        ),
    ),
}))

// ─── One run ──────────────────────────────────────────────────────────────────────────────

type Variant = "base" | "skill"
type Arm = "before" | "after"

interface Call {
    readonly turn: number
    readonly step: number
    readonly prompt: number
    readonly uncached: number
    readonly read: number
    readonly write: number
    readonly output: number
    readonly markers: number
}

interface Run {
    readonly endpoint: string
    readonly variant: Variant
    readonly arm: Arm
    readonly repeat: number
    readonly calls: Call[]
}

/** v0.2.14's marks: the static prefix and the skill, nothing in the history. */
function beforeMarks(
    blocks: ReturnType<typeof assembleContext>["blocks"],
    messages: readonly ChatMessage[],
): ChatMessage[] {
    return messages.map((message, index) => {
        const slot = blocks[index]?.slot
        if (slot === SLOT.history && message.cacheBreakpoint === true) {
            const { cacheBreakpoint: _dropped, ...rest } = message
            return rest
        }
        if (slot === SLOT.skill) return { ...message, cacheBreakpoint: true as const }
        return message
    })
}

let spent = 0

/** Haiku 5.5 bills a prompt over 100K tokens at five times the rate; the session is sized under it. */
const LONG_PROMPT = 100_000

function cost(call: Omit<Call, "turn" | "step" | "markers">): number {
    const tier = call.prompt > LONG_PROMPT ? 5 : 1
    return (
        (tier *
            (call.uncached * PRICE.input +
                call.write * PRICE.write +
                call.read * PRICE.read +
                call.output * PRICE.output)) /
        1e6
    )
}

async function play(
    provider: ModelProvider,
    model: string,
    endpoint: string,
    variant: Variant,
    arm: Arm,
    repeat: number,
    sentMarkers: () => number,
): Promise<Run> {
    const nonce = `${endpoint}-${variant}-${arm}-${repeat}-${Date.now().toString(36)}`
    const history: ChatMessage[] = []
    const calls: Call[] = []
    let callId = 0

    for (const [turnIndex, turn] of SESSION.entries()) {
        const trace: ChatMessage[] = []
        for (let step = 0; step <= turn.steps.length; step += 1) {
            if (spent > SPEND_CAP_USD) throw new Error(`spend cap of $${SPEND_CAP_USD} reached`)
            const assembled = assembleContext({
                identity: identity(nonce),
                volatile: VOLATILE,
                reminder: REMINDER,
                ...(variant === "skill"
                    ? {
                          skills: [SKILL],
                          // A different entry every third turn: the turns where H1 can miss.
                          knowledge: KNOWLEDGE.slice(
                              Math.floor(turnIndex / 3) % 2,
                              (Math.floor(turnIndex / 3) % 2) + 1,
                          ),
                      }
                    : {}),
                history: [...history, ...trace],
                protectedTail: trace.length,
                traceAfterInput: true,
                input: turn.input,
                window: 1_000_000,
                reserveOutput: 4_096,
            })
            const messages =
                arm === "before"
                    ? beforeMarks(assembled.blocks, assembled.messages)
                    : [...assembled.messages]

            let usage = { prompt: 0, uncached: 0, read: 0, write: 0, output: 0 }
            for await (const chunk of provider.chat(
                {
                    model,
                    messages,
                    maxTokens: 16,
                    tools: TOOLS,
                    reasoningEffort: "none",
                },
                new AbortController().signal,
            )) {
                if (chunk.type !== "usage") continue
                const read = chunk.cachedPromptTokens ?? 0
                const write = chunk.cacheWriteTokens ?? 0
                usage = {
                    prompt: chunk.promptTokens,
                    uncached: chunk.promptTokens - read - write,
                    read,
                    write,
                    output: chunk.completionTokens,
                }
            }
            spent += cost(usage)
            calls.push({ turn: turnIndex + 1, step, ...usage, markers: sentMarkers() })

            const planned = turn.steps[step]
            if (planned === undefined) break
            callId += 1
            const toolCalls = planned.map((name, call) => ({
                id: `toolu_${String(callId).padStart(6, "0")}_${call}`,
                name,
                arguments: JSON.stringify({ path: `packages/core/src/${name}-${turnIndex}.ts` }),
            }))
            trace.push({ role: "assistant", content: "", toolCalls, origin: "call" })
            for (const [call, request] of toolCalls.entries()) {
                trace.push({
                    role: "tool",
                    content: observation(request.name, turnIndex * 31 + step * 7 + call),
                    toolCallId: request.id,
                    origin: "observation",
                })
            }
        }
        history.push({ role: "user", content: turn.input }, ...trace, {
            role: "assistant",
            content: `Checked ${turn.steps.flat().length} sources for "${turn.input}". The short answer is in the results above; the one item that needs attention is listed first.`,
        })
    }
    return { endpoint, variant, arm, repeat, calls }
}

// ─── Report ───────────────────────────────────────────────────────────────────────────────

interface Totals {
    readonly calls: number
    readonly prompt: number
    readonly uncached: number
    readonly read: number
    readonly write: number
    readonly hit: number
    readonly usd: number
}

function totals(calls: readonly Call[]): Totals {
    const sum = (key: "prompt" | "uncached" | "read" | "write" | "output") =>
        calls.reduce((total, call) => total + call[key], 0)
    const prompt = sum("prompt")
    return {
        calls: calls.length,
        prompt,
        uncached: sum("uncached"),
        read: sum("read"),
        write: sum("write"),
        hit: prompt === 0 ? 0 : sum("read") / prompt,
        usd: calls.reduce((total, call) => total + cost(call), 0),
    }
}

function mean(values: readonly Totals[]): Totals {
    const n = Math.max(1, values.length)
    const avg = (key: keyof Totals) => values.reduce((total, value) => total + value[key], 0) / n
    return {
        calls: avg("calls"),
        prompt: avg("prompt"),
        uncached: avg("uncached"),
        read: avg("read"),
        write: avg("write"),
        hit: avg("hit"),
        usd: avg("usd"),
    }
}

const fmt = (value: number) => Math.round(value).toLocaleString("en-US")
const pct = (value: number) => `${(value * 100).toFixed(1)}%`
const usd = (value: number) => `$${value.toFixed(4)}`

async function main(): Promise<number> {
    const unknown = process.argv
        .slice(2)
        .filter((token) => token.startsWith("--"))
        .map((token) => token.slice(2).split("=")[0] ?? "")
        .filter((name) => !FLAGS.includes(name as (typeof FLAGS)[number]))
    if (unknown.length > 0) {
        console.error(
            `eval-history-cache: unknown flag ${unknown.map((n) => `--${n}`).join(", ")}. Known: ${FLAGS.map((n) => `--${n}`).join(", ")}.`,
        )
        return 2
    }
    if (arg("help") !== undefined) {
        console.log(
            "bun run eval:history-cache [--repeats 2] [--model claude-haiku-5-5] [--out dir]",
        )
        return 0
    }

    const env = loadEnv()
    if ((env.ANTHROPIC_API_KEY ?? "") === "") {
        console.error(
            "eval-history-cache: ANTHROPIC_API_KEY is not set, so Claude cannot be reached.",
        )
        console.error(
            "  hint: put it in this repository's .env (gitignored) — never on the command line.",
        )
        return 2
    }
    const model = arg("model") || "claude-haiku-5-5"
    const repeats = Math.max(1, Number(arg("repeats") || 2))
    const outDir = arg("out") || join("evals", "history-cache")

    /** Counts the markers each request actually carried, read off the body that left the process. */
    function countingFetch(): { fetch: FetchLike; last: () => number } {
        let last = 0
        const fetch: FetchLike = async (input, init) => {
            const body = typeof init?.body === "string" ? init.body : ""
            last = (body.match(/"cache_control"/g) ?? []).length
            return globalThis.fetch(input, init)
        }
        return { fetch, last: () => last }
    }

    const config: ModelRoleConfig = { id: model, api: "anthropic-messages" }
    const jobs: Promise<Run>[] = []
    for (let repeat = 1; repeat <= repeats; repeat += 1) {
        for (const variant of ["base", "skill"] as const) {
            for (const arm of ["before", "after"] as const) {
                const counter = countingFetch()
                const provider = ANTHROPIC_MESSAGES_TRANSPORT.create({
                    id: "anthropic-messages:main",
                    field: "model.main",
                    config,
                    options: undefined,
                    env,
                    fetch: counter.fetch,
                })
                jobs.push(play(provider, model, "anthropic", variant, arm, repeat, counter.last))
            }
        }
    }
    console.log(
        `model ${model}, ${SESSION.length} turns, ${STEP_PLAN.reduce((a, b) => a + b, 0) + SESSION.length} calls per run, ${jobs.length} runs`,
    )
    const settled = await Promise.allSettled(jobs)
    const runs: Run[] = []
    for (const result of settled) {
        if (result.status === "fulfilled") runs.push(result.value)
        else console.error(`eval-history-cache: a run failed: ${(result.reason as Error).message}`)
    }
    if (runs.length === 0) return 1

    const groups = new Map<string, Run[]>()
    for (const run of runs) {
        const key = `${run.endpoint}/${run.variant}/${run.arm}`
        groups.set(key, [...(groups.get(key) ?? []), run])
    }

    const summary: Record<string, { all: Totals; firstCalls: Totals; repeats: number }> = {}
    console.log("")
    console.log(
        "arm                         repeats  prompt     uncached   read       write      hit     cost/run   first-call hit",
    )
    for (const [key, group] of [...groups.entries()].sort()) {
        const all = mean(group.map((run) => totals(run.calls)))
        const firstCalls = mean(group.map((run) => totals(run.calls.filter((c) => c.step === 0))))
        summary[key] = { all, firstCalls, repeats: group.length }
        console.log(
            `${key.padEnd(28)}${String(group.length).padStart(7)}  ${fmt(all.prompt).padStart(9)}  ${fmt(all.uncached).padStart(9)}  ${fmt(all.read).padStart(9)}  ${fmt(all.write).padStart(9)}  ${pct(all.hit).padStart(6)}  ${usd(all.usd).padStart(9)}  ${pct(firstCalls.hit).padStart(8)}`,
        )
    }

    /** Per turn, first call only, averaged over repeats: where the history is read or re-written. */
    const perTurn: Record<
        string,
        { turn: number; read: number; write: number; uncached: number }[]
    > = {}
    for (const [key, group] of groups) {
        perTurn[key] = SESSION.map((_, index) => {
            const firsts = group
                .map((run) => run.calls.find((c) => c.turn === index + 1 && c.step === 0))
                .filter((c): c is Call => c !== undefined)
            const avg = (k: "read" | "write" | "uncached") =>
                firsts.reduce((t, c) => t + c[k], 0) / Math.max(1, firsts.length)
            return {
                turn: index + 1,
                read: avg("read"),
                write: avg("write"),
                uncached: avg("uncached"),
            }
        })
    }
    for (const variant of ["base", "skill"]) {
        const before = perTurn[`anthropic/${variant}/before`]
        const after = perTurn[`anthropic/${variant}/after`]
        if (before === undefined || after === undefined) continue
        console.log("")
        console.log(`${variant}: first call of each turn (read / write), before → after`)
        for (const [index, row] of before.entries()) {
            const next = after[index]
            if (next === undefined) continue
            console.log(
                `  turn ${String(row.turn).padStart(2)}  ${fmt(row.read).padStart(7)} / ${fmt(row.write).padStart(7)}   →   ${fmt(next.read).padStart(7)} / ${fmt(next.write).padStart(7)}`,
            )
        }
    }

    const maxMarkers = Math.max(...runs.flatMap((run) => run.calls.map((c) => c.markers)))
    console.log("")
    console.log(`most markers on one request: ${maxMarkers} (the API allows 4)`)
    const maxPrompt = Math.max(...runs.flatMap((run) => run.calls.map((c) => c.prompt)))
    console.log(
        `largest prompt: ${fmt(maxPrompt)} tokens (Haiku 5.5 bills over ${fmt(LONG_PROMPT)} at 5x)`,
    )
    console.log(`estimated spend: ${usd(spent)}`)

    mkdirSync(outDir, { recursive: true })
    writeFileSync(
        join(outDir, "results.json"),
        `${JSON.stringify(
            {
                model,
                date: new Date().toISOString().slice(0, 10),
                prices: PRICE,
                stepPlan: STEP_PLAN,
                spentUsd: Number(spent.toFixed(4)),
                maxMarkers,
                maxPrompt,
                summary,
                perTurn,
                runs,
            },
            null,
            2,
        )}\n`,
    )
    console.log(`wrote ${join(outDir, "results.json")}`)
    return settled.some((result) => result.status === "rejected") ? 1 : 0
}

process.exit(await main())
