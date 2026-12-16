#!/usr/bin/env bun
/**
 * The published benchmark: one summary over the current sweep and the rival harnesses.
 *
 *   bun scripts/bench/summary.ts            write evals/harness/summary.json and the docs page
 *   bun scripts/bench/summary.ts --check    fail when either is stale
 *
 * The landing page, the docs page and anything shared outside read this one file, so a number cannot
 * differ between them. Every figure goes through `report.ts`'s `summarise`: the same Wilson interval,
 * and throttled rows left out of the rate. Which run directory each arm comes from is the one thing
 * written by hand, in SOURCES below.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { BRAND } from "../../packages/core/src/brand.ts"
import { RIVAL_VERSIONS } from "./adapters.ts"
import { type Arm, load } from "./report.ts"

const ROOT = resolve(import.meta.dirname, "..", "..")
const RUNS = join(ROOT, "evals", "harness", "runs")
const OUT = join(ROOT, "evals", "harness", "summary.json")
const PAGE = join(ROOT, "developer-docs", "runtime", "benchmarks.md")
const README = join(ROOT, "README.md")
const CHECK = process.argv.includes("--check")

/**
 * The sweeps this summary publishes, each at the commit its image was built from: the 0.3.0 sweep, and
 * the arms added after it. A model's arms come from whichever directory holds them.
 */
const SWEEPS = [
    { dir: "sweep-5a2dabf", commit: "5a2dabf" },
    { dir: "sweep-042e8db", commit: "042e8db" },
] as const
/** The rivals, at the versions their images are built with, and where their arms were measured. */
const RIVALS = {
    hermes: { name: "Hermes", version: RIVAL_VERSIONS.hermes },
    openclaw: { name: "OpenClaw", version: RIVAL_VERSIONS.openclaw },
    nanobot: { name: "nanobot", version: RIVAL_VERSIONS.nanobot },
    zeroclaw: { name: "ZeroClaw", version: RIVAL_VERSIONS.zeroclaw },
} as const
type Rival = keyof typeof RIVALS
const RIVAL_KEYS = Object.keys(RIVALS) as Rival[]
const RIVAL_DIRS = ["sweep-042e8db"]
/** A rival arm no run can fill: shown with its reason, never scored as 0%. */
const UNMEASURED: Partial<Record<`${Rival}.${string}`, { label: string; reason: string }>> = {
    "nanobot.haiku-5.5-direct": {
        label: "not supported",
        reason: "nanobot 0.4.2 sends `temperature`, which Claude Haiku 5.5 refuses. Fixed on its main branch, not yet released.",
    },
    "nanobot.qwen3.5-9b": {
        label: "stopped",
        reason: "stopped after 24 of 125 runs: on the long-file tasks it made 149 and 210 model calls, $1.58 and $2.14 a run, and failed both, so the full arm would have cost over $30. The 24 runs are in `nanobot.qwen3.5-9b.stopped-looping.jsonl`.",
    },
    "nanobot.gpt-6.2-sol-plan": {
        label: "can't be recorded",
        reason: "nanobot sends a ChatGPT sign-in only to a hard-coded `https://chatgpt.com` address, so its calls cannot pass through the recording proxy.",
    },
    "openclaw.gpt-6.2-sol-plan": {
        label: "can't be recorded",
        reason: "OpenClaw sends a ChatGPT sign-in only to `https://chatgpt.com`, and by default hands those turns to the Codex app-server rather than its own loop.",
    },
}
/** The iterate family's run: each model on its vendor's own API, so the arms are `native.<key>@direct`. */
const ITERATE = { dir: "iterate-190d093", commit: "190d093" }
/**
 * A measured arm whose number needs its cause beside it: the cell keeps its score and gains a footnote.
 * For a rival's own failure, so a low rate is not read as a harness we set up wrong.
 */
const NOTES: Partial<Record<`${Rival}.${string}`, string>> = {
    "openclaw.qwen3.5-9b":
        "80 of the 125 runs ended in OpenClaw's own error (`agent database integrity gate … reason=file-mismatch`) after 2 to 17 model calls, and an errored run scores 0. The same error ends 0 to 16 of its 125 runs on every other model.",
}
/** An arm stopped before it finished: shown as partial, never as a rate. */
const PAUSED: Record<string, string> = {}

/** Display names, in the order the tables list them. */
const MODELS: readonly [key: string, name: string][] = [
    ["opus-5.5-direct", "Claude Opus 5.5"],
    ["sonnet-5.5-direct", "Claude Sonnet 5.5"],
    ["haiku-5.5-direct", "Claude Haiku 5.5"],
    ["gpt-6.2-sol-plan", "GPT-6.2 Sol"],
    ["gpt-6.1-terra-plan", "GPT-6.1 Terra"],
    ["gpt-6-luna-plan", "GPT-6 Luna"],
    ["gemini-4-hydrogen", "Gemini 4 Hydrogen"],
    ["gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite"],
    ["glm-5.3", "GLM 5.3"],
    ["deepseek-v4-pro-direct", "DeepSeek V4 Pro"],
    ["deepseek-v4.1-flash-direct", "DeepSeek V4.1 Flash"],
    ["kimi-k3.1-pro", "Kimi K3.1 Pro"],
    ["kimi-k3", "Kimi K3"],
    ["minimax-m3.1-flash", "MiniMax M3.1 Flash"],
    ["mistral-large-4", "Mistral Large 4"],
    ["llama-4-maverick", "Llama 4 Maverick"],
    ["nemotron-3-ultra", "Nemotron 3 Ultra"],
    ["nemotron-3.5-super", "Nemotron 3.5 Super"],
    ["nemotron-3.5-lightning", "Nemotron 3.5 Lightning"],
    ["qwen3.8-27b", "Qwen 3.8 27B"],
    ["gemma4-31b", "Gemma 4 31B"],
    ["gemma4-26b-a4b", "Gemma 4 26B-A4B"],
    ["granite-4.2-8b", "Granite 4.2 8B"],
    ["gpt-oss-120b", "gpt-oss-120b"],
    ["gpt-oss-20b", "gpt-oss-20b"],
    ["qwen3.5-9b", "qwen3.5-9b"],
]

export interface Cell {
    readonly pass: number
    readonly n: number
    readonly rate: number
    readonly low: number
    readonly high: number
    /** Tasks passed on every trial (pass^k), beside the pass rate. */
    readonly passK: { readonly pass: number; readonly tasks: number }
    readonly cost: number
    readonly measured: string
    /** The commit this runtime's image was built from; a rival's version is in `rivals`. */
    readonly commit?: string
    readonly paused?: true
}

/**
 * Pass^k over an arm: tasks where every trial passed. `arm.tasks` already counts
 * each task once however its rows were sharded (`load` merges `<arm>.rN.jsonl`
 * shards into one arm) and already leaves throttled rows out (`summarise` scores
 * only what was measured), so a throttled trial never counts against its task.
 */
export function passK(arm: Arm): Cell["passK"] {
    const tasks = Object.values(arm.tasks)
    return { pass: tasks.filter((t) => t.pass === t.n).length, tasks: tasks.length }
}

const dateOf = (dir: string, arm: string): string => {
    const lines = readFileSync(join(RUNS, dir, `${arm}.jsonl`), "utf8")
        .trim()
        .split("\n")
    return (JSON.parse(lines[0] ?? "{}") as { at?: string }).at?.slice(0, 10) ?? ""
}

function cell(arm: Arm, measured: string, paused = false, commit?: string): Cell {
    const { pass, n, rate, low, high } = arm.overall
    return {
        pass,
        n,
        rate,
        low,
        high,
        passK: passK(arm),
        cost: arm.cost,
        measured,
        ...(commit === undefined ? {} : { commit }),
        ...(paused ? { paused } : {}),
    }
}

export function build() {
    // A later directory wins when two hold the same arm.
    const sweep = new Map<string, { arm: Arm; dir: string; commit: string }>()
    for (const { dir, commit } of SWEEPS)
        for (const arm of load(join(RUNS, dir)))
            if (/^(native|nlt)\./.test(arm.arm)) sweep.set(arm.arm, { arm, dir, commit })
    for (const [arm, sub] of Object.entries(PAUSED)) {
        const dir = SWEEPS.at(-1)
        const found = dir && load(join(RUNS, dir.dir, sub)).find((a) => a.arm === arm)
        if (dir && found) sweep.set(`${arm} (paused)`, { arm: found, ...dir })
    }
    const rivals = new Map<string, { arm: Arm; dir: string }>()
    const rivalArm = new RegExp(`^(${RIVAL_KEYS.join("|")})\\.`)
    for (const dir of RIVAL_DIRS)
        for (const arm of load(join(RUNS, dir)))
            if (rivalArm.test(arm.arm)) rivals.set(arm.arm, { arm, dir })

    const dateIn = (dir: string, arm: string) =>
        existsSync(join(RUNS, dir, `${arm}.jsonl`)) ? dateOf(dir, arm) : dateOf(dir, `${arm}.r1`)
    const models = MODELS.map(([key, name]) => {
        const dispach = (dialect: string) => {
            const found = sweep.get(`${dialect}.${key}`)
            if (found !== undefined)
                return cell(found.arm, dateIn(found.dir, `${dialect}.${key}`), false, found.commit)
            const paused = sweep.get(`${dialect}.${key} (paused)`)
            return paused === undefined
                ? undefined
                : cell(paused.arm, "2026-10-23", true, paused.commit)
        }
        const rival = (h: Rival) => {
            const found = rivals.get(`${h}.${key}`)
            return found === undefined
                ? undefined
                : cell(found.arm, dateIn(found.dir, `${h}.${key}`))
        }
        const unmeasured = Object.fromEntries(
            RIVAL_KEYS.flatMap((h) => {
                const why = UNMEASURED[`${h}.${key}`]
                return why === undefined ? [] : [[h, why]]
            }),
        )
        const notes = Object.fromEntries(
            RIVAL_KEYS.flatMap((h) => {
                const note = NOTES[`${h}.${key}`]
                return note === undefined || rival(h) === undefined ? [] : [[h, note]]
            }),
        )
        return {
            key,
            name,
            native: dispach("native"),
            nlt: dispach("nlt"),
            ...Object.fromEntries(RIVAL_KEYS.map((h) => [h, rival(h)])),
            ...(Object.keys(unmeasured).length === 0 ? {} : { unmeasured }),
            ...(Object.keys(notes).length === 0 ? {} : { notes }),
        } as {
            key: string
            name: string
            native?: Cell
            nlt?: Cell
            unmeasured?: Partial<Record<Rival, { label: string; reason: string }>>
            notes?: Partial<Record<Rival, string>>
        } & Partial<Record<Rival, Cell>>
    })
    const iterateArms = load(join(RUNS, ITERATE.dir))
    // Its arms predate the route suffix on the roster key: `native.sonnet-5.5@direct`.
    const iterate = MODELS.flatMap(([key, name]) => {
        const arm = iterateArms.find(
            (a) => a.arm === `native.${key.replace(/-direct$/, "")}@direct`,
        )
        return arm === undefined ? [] : [{ key, name, ...cell(arm, dateOf(ITERATE.dir, arm.arm)) }]
    })
    return {
        generatedBy: "scripts/bench/summary.ts",
        tasks: 25,
        repeats: 5,
        sweeps: SWEEPS.map((s) => ({ ...s, harness: BRAND.name })),
        rivals: RIVALS,
        models,
        iterate: { ...ITERATE, repeats: 5, models: iterate },
    }
}

const pct = (c: Cell) => `${Math.round(c.rate * 100)}%`
const score = (c: Cell | undefined) =>
    c === undefined
        ? "not measured"
        : c.paused
          ? `paused at ${c.pass}/${c.n}`
          : `${c.pass}/${c.n} (${pct(c)})`
const money = (c: Cell | undefined) => (c === undefined ? "" : `$${c.cost.toFixed(2)}`)
/** Pass^k as a column: a paused arm ran no full sweep, so it has no all-trials figure. */
const all5 = (c: Cell | undefined) =>
    c === undefined ? "not measured" : c.paused ? "paused" : `${c.passK.pass}/${c.passK.tasks}`

/** The head-to-head table: the docs page and the root README both carry it. */
export function table(summary: ReturnType<typeof build>): string {
    const rows = headToHead(summary)
    const both = (c: Cell | undefined) => `${score(c)} · ${money(c)}`
    const rival = (m: (typeof rows)[number], h: Rival) => {
        const why = m.unmeasured?.[h]
        if (why !== undefined) return `${why.label}¹`
        return m.notes?.[h] === undefined ? both(m[h]) : `${both(m[h])}²`
    }
    return [
        `| Model | ${BRAND.name} | ${RIVAL_KEYS.map((h) => `${summary.rivals[h].name} ${summary.rivals[h].version}`).join(" | ")} |`,
        `| --- | --- | ${RIVAL_KEYS.map(() => "---").join(" | ")} |`,
        ...rows.map(
            (m) =>
                `| ${m.name} | ${both(m.native)} | ${RIVAL_KEYS.map((h) => rival(m, h)).join(" | ")} |`,
        ),
        "",
        ...rows.flatMap((m) =>
            RIVAL_KEYS.flatMap((h) => {
                const why = m.unmeasured?.[h]
                return why === undefined
                    ? []
                    : [`- ¹ ${summary.rivals[h].name} on ${m.name}: ${why.reason}`]
            }),
        ),
        ...rows.flatMap((m) =>
            RIVAL_KEYS.flatMap((h) => {
                const note = m.notes?.[h]
                return note === undefined
                    ? []
                    : [`- ² ${summary.rivals[h].name} on ${m.name}: ${note}`]
            }),
        ),
    ].join("\n")
}

/** The models with a rival arm, measured or explained. */
const headToHead = (summary: ReturnType<typeof build>) =>
    summary.models.filter((m) => RIVAL_KEYS.some((h) => m[h] !== undefined || m.unmeasured?.[h]))

/**
 * Where the runtime stands on each model with a measured rival, by the rule the site uses (`verdict` in
 * site/lib/evidence.ts): ahead when its interval's low end clears every rival's high end, behind when
 * any rival's low end clears its high end, tied otherwise.
 */
export function standing(summary: ReturnType<typeof build>) {
    const counts = { models: 0, ahead: 0, tied: 0, behind: 0 }
    for (const m of summary.models) {
        const rivals = RIVAL_KEYS.flatMap((h) => (m[h] === undefined ? [] : [m[h]]))
        if (m.native === undefined || rivals.length === 0) continue
        const own = m.native
        counts.models++
        if (rivals.every((r) => own.low > r.high)) counts.ahead++
        else if (rivals.some((r) => r.low > own.high)) counts.behind++
        else counts.tied++
    }
    return counts
}

/**
 * Native against NLT on every model measured both ways, paused arms left out. A lead is clear by the
 * rule `standing` uses: one arm's interval low end above the other's high end.
 */
export function dialects(summary: ReturnType<typeof build>) {
    const both = summary.models.flatMap((m) =>
        m.native === undefined || m.nlt === undefined || m.native.paused || m.nlt.paused
            ? []
            : [{ name: m.name, native: m.native, nlt: m.nlt }],
    )
    const nltAhead = both.filter((m) => m.nlt.pass > m.native.pass)
    return {
        models: both.length,
        nativeAtOrAbove: both.length - nltAhead.length,
        nativeClear: both.filter((m) => m.native.low > m.nlt.high).length,
        nltAhead,
        nltClear: nltAhead.filter((m) => m.nlt.low > m.native.high),
    }
}

/** The dialect comparison as one sentence, so no page restates it by hand and goes stale. */
export function dialectSentence(summary: ReturnType<typeof build>): string {
    const d = dialects(summary)
    const clear =
        d.nltClear.length === 0
            ? "each lead inside the 95% intervals"
            : `outside the 95% intervals only on ${d.nltClear
                  .map(
                      (m) =>
                          `${m.name} (${m.nlt.pass} of ${m.nlt.n} runs against ${m.native.pass})`,
                  )
                  .join(" and ")}`
    return `native scored at or above NLT on ${d.nativeAtOrAbove} of ${d.models} models, clearly ahead on ${d.nativeClear}; NLT was ahead on ${d.nltAhead.length}, ${clear}`
}

/** The README's inline facts the benchmark decides, each between `<!-- benchmark:NAME -->` and `<!-- /benchmark -->`. */
function inline(summary: ReturnType<typeof build>): Record<string, string> {
    const s = standing(summary)
    const names = RIVAL_KEYS.map((h) => summary.rivals[h].name)
    return {
        headline: `**Ahead on ${s.ahead} of ${s.models}** models, behind on ${s.behind}`,
        rivals: `Against ${names.slice(0, -1).join(", ")} and ${names.at(-1)}: same model, same tasks`,
        dialect: dialectSentence(summary),
    }
}

/** The README's copy sits between two markers, so the rest of the README stays hand-written. */
export function readme(source: string, summary: ReturnType<typeof build>): string {
    let text = source
    for (const [name, value] of Object.entries(inline(summary))) {
        const marker = new RegExp(`(<!-- benchmark:${name} -->)[\\s\\S]*?(<!-- /benchmark -->)`)
        if (!marker.test(text))
            throw new Error(
                `README.md has no <!-- benchmark:${name} --> … <!-- /benchmark --> marker.\n  hint: put it where that figure goes.`,
            )
        text = text.replace(marker, `$1${value}$2`)
    }
    const start = "<!-- benchmark:start -->"
    const end = "<!-- benchmark:end -->"
    const from = text.indexOf(start)
    const to = text.indexOf(end)
    if (from === -1 || to < from)
        throw new Error(
            `README.md has no ${start} … ${end} block.\n  hint: put both markers where the table goes.`,
        )
    return `${text.slice(0, from + start.length)}\n${table(summary)}\n${text.slice(to)}`
}

export function page(summary: ReturnType<typeof build>): string {
    const name = BRAND.name
    const h2h = headToHead(summary)
    const dates = (h: Rival) =>
        [...new Set(h2h.map((m) => m[h]?.measured).filter((d) => d !== undefined))].sort()
    const span = (d: string[]) => (d.length > 1 ? `${d.at(0)} to ${d.at(-1)}` : (d[0] ?? ""))
    const commits = [...new Set(h2h.map((m) => m.native?.commit).filter((c) => c !== undefined))]
    const rivalList = RIVAL_KEYS.map(
        (h) => `${summary.rivals[h].name} ${summary.rivals[h].version} on ${span(dates(h))}`,
    )
    return `<!-- Generated by ${summary.generatedBy} from evals/harness/runs. Edit that script, not this page. -->

# Benchmarks

${name} is measured on ${summary.tasks} multi-turn agent tasks, ${summary.repeats} times each, against the
same tools and pinned model providers as ${RIVAL_KEYS.length} other open-source harnesses. Each task is graded on the tools'
final state, never on the reply's wording. Every run is committed, with its replies, under
[\`evals/harness/\`](https://github.com/blivius/dispach/tree/main/evals/harness).

## Against other harnesses

Tasks passed out of ${summary.tasks * summary.repeats}, and what the ${summary.tasks * summary.repeats} runs cost:
OpenRouter's billed figure on its routes, and list price where a model is reached on its vendor's own API
(Claude, DeepSeek) or on the ChatGPT plan (GPT-6.2 Sol). Every harness reaches a model by the same route.
${name} uses native tool calls and was measured at ${commits.map((c) => `\`${c}\``).join(" and ")};
${rivalList.slice(0, -1).join(", ")} and ${rivalList.at(-1)}, with the same tasks, isolation and providers.

${table(summary)}

With 125 runs an arm, a gap of a few runs is noise: the 95% intervals are in
[\`evals/harness/summary.json\`](https://github.com/blivius/dispach/blob/main/evals/harness/summary.json).

## Tool-call dialects

${name} can call tools through the provider's native function calling or through NLT, a plain-text
format. \`init\` writes native wherever the model supports it. The all 5 columns count tasks passed
on every trial (pass^k): what a user who repeats a task cares about, beside the rate over runs.

On this suite ${dialectSentence(summary)}. Clearly means the two 95% intervals do not overlap.

| Model | Native | Native all 5 | NLT | NLT all 5 |
| --- | --- | --- | --- | --- |
${summary.models.map((m) => `| ${m.name} | ${score(m.native)} | ${all5(m.native)} | ${score(m.nlt)} | ${all5(m.nlt)} |`).join("\n")}

## How it is run, and how to check it

A benchmark written by the team it ranks first is worth what can be checked. Everything below can be.

- **Same conditions for every harness.** One tool server with eight tools
  ([\`tools-server.ts\`](https://github.com/blivius/dispach/blob/main/scripts/bench/tools-server.ts)). Each model pinned
  to one provider with fallbacks off, reached through the same recording proxy by every harness.
- **Each harness set up as its docs say.** A released version (in the table's header), configured with its own
  \`init\` and settings, on its own defaults
  ([\`adapters.ts\`](https://github.com/blivius/dispach/blob/main/scripts/bench/adapters.ts)).
- **Isolation:** every harness, ${name} included, runs in its own container, its state restored before every attempt.
- **Graded on the outcome.** A task passes on what the tools were left holding (a file written, a value
  stored, a message sent), never on the reply's wording. Each task carries one trace that passes, which the
  tests replay through the real grader, and an empty reply fails every task
  ([\`tasks.ts\`](https://github.com/blivius/dispach/blob/main/scripts/bench/tasks.ts)).
- **Tasks:** single calls, chains, recall across turns, abstention, recovery from injected tool failures, and long files.
- **Repeats and noise.** Five trials of each task, 125 runs an arm, Wilson 95% intervals. ${name} counts as ahead on a
  model only when the low end of its interval is above the high end of every rival's; anything closer is a tie.
- **Scoring:** a run that errors scores 0 and stays in the denominator. A run the provider rate-limited is re-run, not
  scored. An arm that could not be run, or was stopped, is shown with its reason, never as 0%.
- **Everything is committed:** every run, with its reply, tokens and cost, under
  [\`evals/harness/runs/\`](https://github.com/blivius/dispach/tree/main/evals/harness/runs).
  A result that looks wrong can be
  [disputed](https://github.com/blivius/dispach/issues/new?template=benchmark.yml), pointing at the row or the setup line.

**What it does not show.** It is one benchmark of our own design, 25 tasks, each harness on its defaults; a rival
tuned by its own authors may do better. Frontier models pass nearly every task, so where ${name} is near the
ceiling the suite can show that it is not behind, not how far ahead it is. Where ${name} loses, and why, is in the
[benchmark README](https://github.com/blivius/dispach/blob/main/evals/harness/README.md).

## Why we benchmark this way, and what comes next

**The question.** If you are putting an agent inside your product, the model is only part of it. The harness around
the model decides what the model sees, how its tool calls are read, what happens when a tool fails and what gets
resent every step. So with the model held fixed, a different harness passes a different share of the same tasks at
a different cost. That is the one thing this page measures, and why every harness here gets the same model, through
the same route, on the same tools.

**The rules we hold to.**

1. Compare harnesses, not models: one model per row, reached the same way by every harness.
2. Rivals on their latest release, set up the way their own docs say. We do not tune them, and we do not tune ${name}
   for the tasks: it runs what \`init\` writes.
3. Grade what was done, not what was said.
4. Publish every row, losses included. A cell we could not measure says why, and an arm we stopped stays in the files.
5. Measure again when the loop changes, and move rivals to their new release when the table is refreshed.

**What our own suite cannot show, and how we plan to close it.** None of this is run yet; it is the order we
intend to do it in.

- **Harder tasks.** Frontier models pass nearly everything here, so the suite cannot rank them. The next tasks
  are longer and less forgiving.
- **Someone else's benchmark.** A suite we wrote is easy to doubt. [Harness-Bench](https://arxiv.org/abs/2605.27922)
  already scores OpenClaw, Hermes, nanobot and ZeroClaw, and [τ²-bench](https://github.com/sierra-research/tau2-bench)
  measures an agent following a policy while it talks to a simulated customer, which is the job ${name} is built
  for. We would add ${name} as one more row on their tasks and graders, and send the adapter upstream so its
  authors can review it. Coding benchmarks such as Claw-SWE-Bench come after ${name} has a coding mode.
- **Many agents on one machine.** A product with many users runs many agents. How many one container holds, and
  how they behave under load, is a separate benchmark, run against a mock model so it costs nothing to repeat.

## Iterate tasks

A separate family of fourteen small JavaScript projects. Each has a README, code with seeded bugs,
and a hidden test suite. It measures work that takes several rounds of editing and checking, which
the suite above does not ([\`scripts/bench/iterate.ts\`](https://github.com/blivius/dispach/blob/main/scripts/bench/iterate.ts)).

| Model | Passed | 95% CI | All ${summary.iterate.repeats} | Cost | Per success |
| --- | --- | --- | --- | --- | --- |
${summary.iterate.models.map((m) => `| ${m.name} | ${score(m)} | ${Math.round(m.low * 100)}–${Math.round(m.high * 100)}% | ${all5(m)} | ${money(m)} | $${(m.cost / m.pass).toFixed(4)} |`).join("\n")}

${name} native at \`${summary.iterate.commit}\`, each model ${summary.iterate.repeats} times per project through its
vendor's own API, measured ${[...new Set(summary.iterate.models.map((m) => m.measured))].join(", ")}. A vendor's API
reports no cost, so cost is the run's tokens at list price: Sonnet 5.5 $2 / $10 and Haiku 5.5
$0.10 / $0.50 per million input / output tokens.

- **The \`run_check\` tool** runs the project's suite against the files as they are now. It reports the
  pass count and the first two failures, each saying what was expected and what came back. A test
  that hangs is named.
- **Staged suites:** in two of the projects, a later stage of tests runs only once the earlier ones
  pass. Those later stages state rules the README leaves out, so reading the code alone cannot finish
  the task.
- **Running it:** \`--tasks iterate\` selects the family, which never runs by default. \`run_check\` is
  listed only on those runs, so the 25-task suite keeps the eight tools it was measured with.
  \`--endpoint <baseUrl>,<KEY_ENV>,<model id>[,<input $/M>,<output $/M>]\` calls a model's own API
  instead of its OpenRouter route; rows from those runs carry \`@direct\` in their model key and are
  costed at the prices given.
- **Limits:** fourteen projects of our own design, each small. The intervals overlap, so this says
  the two models pass about equally often here, not which one is better.
`
}

if (import.meta.main) {
    const summary = build()
    const json = `${JSON.stringify(summary, null, 4)}\n`
    const md = page(summary)
    const root = readme(readFileSync(README, "utf8"), summary)
    if (CHECK) {
        const stale = [
            [OUT, json],
            [PAGE, md],
            [README, root],
        ].filter(
            ([file, text]) => !existsSync(file ?? "") || readFileSync(file ?? "", "utf8") !== text,
        )
        if (stale.length > 0) {
            console.error(
                `benchmark summary is stale: ${stale.map(([f]) => f).join(", ")}\n  hint: run bun scripts/bench/summary.ts and commit the result.`,
            )
            process.exit(1)
        }
        console.log("benchmark summary: current")
    } else {
        writeFileSync(OUT, json)
        writeFileSync(PAGE, md)
        writeFileSync(README, root)
        console.log(`wrote ${OUT}, ${PAGE} and the README table`)
    }
}
