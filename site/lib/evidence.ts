import openapiDoc from "../../developer-docs/reference/openapi.json"
import bootResult from "../../evals/boot/results.json"
import benchResult from "../../evals/harness/summary.json"
import memoryResult from "../../evals/memory/results.json"
import roster from "../../evals/models.json"
import tenancyResult from "../../evals/tenancy/results.json"
import toolsResult from "../../evals/tools/results.json"
import cliPackage from "../../packages/cli/package.json"

/**
 * The landing page's numbers, read from the committed results at build time so the page cannot
 * say something `evals/` does not. Each figure has a row in `evals/CLAIMS.md`.
 */
const boot = bootResult as {
    processMs: { median: number }
    machine: { cpu: string }
    runs: number
    ciFailMs: number
    runtime: string
}
const memory = memoryResult as {
    corpus: { passages: number }
    latencyMs: { median: number; slowest: number }
}
const tenancy = tenancyResult as {
    results: Record<string, { median: { idleRssKb: number } }>
}
const tools = toolsResult as {
    results: {
        id: string
        nlt: { summary: { accuracy: number } }
        native: { summary: { accuracy: number } }
    }[]
}
const openapi = openapiDoc as {
    paths: Record<string, Record<string, unknown>>
}

export interface BenchCell {
    pass: number
    n: number
    rate: number
    low: number
    high: number
    passK: { pass: number; tasks: number }
    cost: number
    measured: string
    commit?: string
    paused?: true
}
const RIVALS = ["hermes", "openclaw", "nanobot", "zeroclaw"] as const
type Rival = (typeof RIVALS)[number]
/** A rival arm no run can fill, with the reason the page prints in its place. */
export interface Unmeasured {
    label: string
    reason: string
}
type BenchModel = {
    key: string
    name: string
    native?: BenchCell
    nlt?: BenchCell
    unmeasured?: Partial<Record<Rival, Unmeasured>>
    /** A measured arm whose score needs its cause beside it, such as the rival's own errors. */
    notes?: Partial<Record<Rival, string>>
} & Partial<Record<Rival, BenchCell>>
const bench = benchResult as {
    tasks: number
    repeats: number
    sweeps: { dir: string; commit: string }[]
    rivals: Record<Rival, { name: string; version: string }>
    models: BenchModel[]
}
/** Open weights or not, from the roster, so a new model needs no list kept here. */
const openWeight = new Map(
    (roster as { models: { key: string; openWeight: boolean }[] }).models.map((m) => [
        m.key,
        m.openWeight,
    ]),
)

/** One harness's column in a row: a measured cell, or the reason there is none. */
export interface BenchEntry {
    id: "runtime" | Rival
    name: string
    version?: string
    cell?: BenchCell
    unmeasured?: Unmeasured
    /** A footnote on a measured cell: the score stands, with its cause beside it. */
    note?: string
    /** Not separable from the row's best: its 95% interval reaches the top cell's. */
    leader: boolean
}

/**
 * Where this runtime stands on a row. Ahead only when its 95% interval sits above every measured
 * rival's, behind when some rival's sits above its own; any overlap is within noise. Strict on
 * purpose: a few runs out of 125 is not a result.
 */
export type Verdict = "ahead" | "tied" | "behind"
export function verdict(runtime: BenchCell, rivals: readonly BenchCell[]): Verdict {
    if (rivals.every((r) => runtime.low > r.high)) return "ahead"
    if (rivals.some((r) => r.low > runtime.high)) return "behind"
    return "tied"
}

/** The models with a rival arm, measured or explained, and where this runtime stands on each. */
const h2h = bench.models.flatMap((m) => {
    const runtime = m.native
    const measured = RIVALS.flatMap((h) => (m[h] === undefined ? [] : [m[h]]))
    if (runtime === undefined || measured.length === 0) return []
    const top = [runtime, ...measured].reduce((a, b) => (b.rate > a.rate ? b : a))
    const entry = (id: BenchEntry["id"], cell: BenchCell | undefined): BenchEntry => {
        const rival = id === "runtime" ? undefined : bench.rivals[id]
        const unmeasured = id === "runtime" ? undefined : m.unmeasured?.[id]
        const note = id === "runtime" ? undefined : m.notes?.[id]
        return {
            id,
            name: rival?.name ?? "",
            ...(rival ? { version: rival.version } : {}),
            ...(cell ? { cell } : {}),
            ...(unmeasured ? { unmeasured } : {}),
            ...(note ? { note } : {}),
            leader: cell !== undefined && cell.high >= top.low,
        }
    }
    const costs = measured.map((c) => c.cost)
    const passes = measured.map((c) => c.pass)
    return [
        {
            key: m.key,
            name: m.name,
            tier: (openWeight.get(m.key) ? "open" : "frontier") as "frontier" | "open",
            runtime,
            entries: [entry("runtime", runtime), ...RIVALS.map((h) => entry(h, m[h]))],
            verdict: verdict(runtime, measured),
            cheapest: runtime.cost < Math.min(...costs),
            /** The measured rivals' spread, for a sentence that names no single rival. */
            rivals: {
                passLow: Math.min(...passes),
                passHigh: Math.max(...passes),
                costLow: Math.min(...costs),
                costHigh: Math.max(...costs),
            },
        },
    ]
})
export type BenchmarkRow = (typeof h2h)[number]

const sonnetRow = h2h.find((r) => r.name.toLowerCase().includes("sonnet")) ?? h2h[0]
const dates = h2h
    .flatMap((r) => r.entries.flatMap((e) => (e.cell ? [e.cell.measured] : [])))
    .filter((d) => d !== "")
    .sort()

export const benchmark = {
    runs: bench.tasks * bench.repeats,
    tasks: bench.tasks,
    repeats: bench.repeats,
    /** The commits this runtime's arms were measured at, in the order the sweeps ran. */
    commits: [...new Set(h2h.map((r) => r.runtime.commit).filter((c) => c !== undefined))],
    rivals: RIVALS.map((h) => ({ id: h, ...bench.rivals[h] })),
    rows: h2h,
    sonnet: sonnetRow,
    perfect: h2h.filter((r) => r.runtime.pass === r.runtime.n).length,
    ahead: h2h.filter((r) => r.verdict === "ahead").length,
    tied: h2h.filter((r) => r.verdict === "tied").length,
    behind: h2h.filter((r) => r.verdict === "behind").length,
    cheapest: h2h.filter((r) => r.cheapest).length,
    measured: { from: dates.at(0) ?? "", to: dates.at(-1) ?? "" },
}

const endpointCount = Object.values(openapi.paths).reduce(
    (count, ops) => count + Object.keys(ops).length,
    0,
)

export const evidence = {
    bootMs: Math.round(boot.processMs.median),
    bootMachine: boot.machine.cpu,
    bootRuns: boot.runs,
    bootCiFailMs: boot.ciFailMs,
    /** The runtime the boot was measured under, e.g. "bun 1.3.5": not what ships, so say so. */
    bootRuntime: boot.runtime,
    memoryMedianMs: Number(memory.latencyMs.median.toFixed(2)),
    memorySlowestMs: Number(memory.latencyMs.slowest.toFixed(1)),
    memoryPassages: memory.corpus.passages,
    endpoints: endpointCount,
    agents: 100,
    idleMiB: Math.round((tenancy.results["100"]?.median.idleRssKb ?? 0) / 1024),
    dialect: tools.results.map((r) => ({
        model: r.id,
        nlt: Math.round(r.nlt.summary.accuracy * 1000) / 10,
        native: Math.round(r.native.summary.accuracy * 1000) / 10,
    })),
    version: cliPackage.version,
    /** The release line a reader can rely on, `0.2.x`, from the same version. */
    line: `${cliPackage.version.split(".").slice(0, 2).join(".")}.x`,
    /** The Node floor `npm` enforces, from `engines.node`. */
    node: cliPackage.engines.node.replace(/^>=\s*/, ""),
}
