"use client"

import Link from "next/link"
import { useState } from "react"
import type { BenchCell, BenchEntry, BenchmarkRow, Verdict } from "@/lib/evidence"

interface BenchmarkTableProps {
    brandName: string
    runs: number
    tasks: number
    repeats: number
    commits: readonly string[]
    rivals: readonly { id: string; name: string; version: string }[]
    rows: readonly BenchmarkRow[]
    ahead: number
    tied: number
    behind: number
    cheapest: number
    measured: { from: string; to: string }
    benchmarkHref: string
    runsHref: string
    scriptHref: string
    disputeHref: string
}

type Filter = "all" | "frontier" | "open"

const pct = (x: number) => Math.round(x * 100)
const VERDICT: Record<Verdict, string> = {
    ahead: "ahead",
    tied: "within noise",
    behind: "behind",
}

/**
 * The 95% interval drawn to scale on 0–100%, with the pass rate as a tick. Every bar shares the
 * axis, so two of them can be compared by eye: no truncated scale, no bar longer than its number.
 */
function Interval({ cell, accent }: { cell: BenchCell; accent: boolean }) {
    return (
        <div className="relative mt-1.5 h-1.5 rounded-full bg-fd-border" aria-hidden>
            <div
                className={`absolute h-1.5 rounded-full ${accent ? "bg-term-accent/40" : "bg-fd-muted-foreground/30"}`}
                style={{ left: `${cell.low * 100}%`, width: `${(cell.high - cell.low) * 100}%` }}
            />
            <div
                className={`absolute -top-0.5 h-2.5 w-0.5 rounded ${accent ? "bg-term-accent" : "bg-fd-foreground/70"}`}
                style={{ left: `calc(${cell.rate * 100}% - 1px)` }}
            />
        </div>
    )
}

/** One harness's result: the count, cost, interval and all-trials figure, or why there is none. */
function Result({ entry, accent, note }: { entry: BenchEntry; accent: boolean; note?: number }) {
    const cell = entry.cell
    if (cell === undefined)
        return (
            <span className="text-xs text-fd-muted-foreground">
                {entry.unmeasured?.label ?? "not measured"}
                {note === undefined ? null : <sup>{note}</sup>}
            </span>
        )
    return (
        <div>
            <div className="flex items-baseline justify-between gap-3 font-mono text-sm">
                <span>
                    <span
                        className={
                            entry.leader
                                ? "font-semibold text-fd-foreground"
                                : "text-fd-muted-foreground"
                        }
                    >
                        {cell.pass}
                    </span>
                    <span className="text-xs text-fd-muted-foreground">/{cell.n}</span>
                    {note === undefined ? null : (
                        <sup className="text-fd-muted-foreground">{note}</sup>
                    )}
                </span>
                <span className="text-xs text-fd-muted-foreground">${cell.cost.toFixed(2)}</span>
            </div>
            <Interval cell={cell} accent={accent} />
            <div className="mt-1 flex flex-wrap gap-x-3 font-mono text-[11px] leading-snug text-fd-muted-foreground">
                <div className="whitespace-nowrap">
                    {pct(cell.rate)}% ({pct(cell.low)}–{pct(cell.high)})
                </div>
                <div className="whitespace-nowrap">
                    all 5: {cell.passK.pass}/{cell.passK.tasks}
                </div>
            </div>
        </div>
    )
}

function VerdictTag({ verdict }: { verdict: Verdict }) {
    const tone =
        verdict === "ahead"
            ? "bg-term-accent/15 text-term-accent"
            : verdict === "behind"
              ? "bg-fd-muted-foreground/15 text-fd-foreground"
              : "bg-fd-border/60 text-fd-muted-foreground"
    return (
        <span className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium ${tone}`}>
            {VERDICT[verdict]}
        </span>
    )
}

export function BenchmarkTable(props: BenchmarkTableProps) {
    const [filter, setFilter] = useState<Filter>("all")

    const frontierCount = props.rows.filter((r) => r.tier === "frontier").length
    const openCount = props.rows.filter((r) => r.tier === "open").length
    const visible = filter === "all" ? props.rows : props.rows.filter((row) => row.tier === filter)
    // Numbered once over every row, so a filter never renumbers a note.
    const notes = props.rows.flatMap((r) =>
        r.entries.flatMap((e) =>
            e.unmeasured
                ? [{ key: `${r.key}.${e.id}`, row: r.name, ...e, ...e.unmeasured }]
                : e.note
                  ? [{ key: `${r.key}.${e.id}`, row: r.name, ...e, reason: e.note }]
                  : [],
        ),
    )
    const noteOf = (row: BenchmarkRow, entry: BenchEntry) => {
        const i = notes.findIndex((n) => n.key === `${row.key}.${entry.id}`)
        return i === -1 ? undefined : i + 1
    }
    const nameOf = (e: BenchEntry) => (e.id === "runtime" ? props.brandName : e.name)

    return (
        <section className="border-t border-fd-border px-5 py-20 sm:px-8 lg:py-28">
            <div className="max-w-3xl">
                <h2 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
                    Across {props.rows.length} models, {props.brandName} is clearly ahead on{" "}
                    {props.ahead}
                </h2>
                <p className="mt-4 max-w-[62ch] text-[15px] leading-relaxed text-fd-muted-foreground">
                    It is within noise of the best other harness on {props.tied} and behind on{" "}
                    {props.behind === 0 ? "none" : props.behind}. Clearly ahead means its 95%
                    interval sits above every other harness&apos;s; any overlap counts as a tie. It
                    costs the least on {props.cheapest}. Each model ran {props.tasks} multi-turn
                    tool tasks {props.repeats} times on each harness, graded on what the tools were
                    left holding, every harness in its own container on its own defaults.
                </p>
            </div>

            <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
                <div
                    role="tablist"
                    aria-label="Filter benchmark models"
                    className="inline-flex flex-wrap gap-1 rounded-lg border border-fd-border bg-fd-card/50 p-1 text-xs"
                >
                    {[
                        { id: "all" as const, label: `All (${props.rows.length})` },
                        { id: "frontier" as const, label: `Frontier (${frontierCount})` },
                        { id: "open" as const, label: `Open-weight (${openCount})` },
                    ].map((tab) => {
                        const active = filter === tab.id
                        return (
                            <button
                                key={tab.id}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                onClick={() => setFilter(tab.id)}
                                className={`whitespace-nowrap rounded-md px-2.5 py-1.5 font-medium transition-colors ${
                                    active
                                        ? "bg-term-accent/15 text-term-accent"
                                        : "text-fd-muted-foreground hover:text-fd-foreground"
                                }`}
                            >
                                {tab.label}
                            </button>
                        )
                    })}
                </div>
                <span className="text-xs text-fd-muted-foreground">
                    Passed of {props.runs} runs · cost of all {props.runs} · bar is the 95% interval
                </span>
            </div>

            {/* Wide screens: one table, the model column held still while it scrolls. */}
            <div className="mt-4 hidden overflow-x-auto rounded-2xl border border-fd-border bg-fd-card/40 md:block">
                <table className="w-full min-w-[860px] text-left">
                    <thead className="border-b border-fd-border text-xs text-fd-muted-foreground">
                        <tr>
                            <th className="sticky left-0 z-10 bg-fd-background px-3.5 py-3 font-medium">
                                Model
                            </th>
                            <th className="px-3.5 py-3 font-medium text-term-accent">
                                {props.brandName}
                            </th>
                            {props.rivals.map((r) => (
                                <th key={r.id} className="px-3.5 py-3 font-medium">
                                    {r.name} <span className="font-mono">{r.version}</span>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-fd-border">
                        {visible.map((r) => (
                            <tr key={r.key} className="hover:bg-fd-accent/25">
                                <td className="sticky left-0 z-10 bg-fd-background px-3.5 py-3 align-top">
                                    <div className="text-sm font-medium">{r.name}</div>
                                    <div className="mt-1">
                                        <VerdictTag verdict={r.verdict} />
                                    </div>
                                </td>
                                {r.entries.map((e) => (
                                    <td
                                        key={e.id}
                                        className={`px-3 py-3 align-top ${e.id === "runtime" ? "bg-term-accent/[0.04]" : ""}`}
                                    >
                                        <Result
                                            entry={e}
                                            accent={e.id === "runtime"}
                                            note={noteOf(r, e)}
                                        />
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>

            {/* Phones: a card per model, every harness in it, nothing behind a scroll. */}
            <div className="mt-4 space-y-3 md:hidden">
                {visible.map((r) => (
                    <article
                        key={r.key}
                        className="rounded-2xl border border-fd-border bg-fd-card/40 p-4"
                    >
                        <div className="flex items-center justify-between gap-3">
                            <h3 className="text-sm font-semibold">{r.name}</h3>
                            <VerdictTag verdict={r.verdict} />
                        </div>
                        <ul className="mt-3 space-y-3">
                            {r.entries.map((e) => (
                                <li key={e.id}>
                                    <div
                                        className={`mb-1 text-xs ${e.id === "runtime" ? "font-medium text-term-accent" : "text-fd-muted-foreground"}`}
                                    >
                                        {nameOf(e)}
                                        {e.version ? (
                                            <span className="font-mono"> {e.version}</span>
                                        ) : null}
                                    </div>
                                    <Result
                                        entry={e}
                                        accent={e.id === "runtime"}
                                        note={noteOf(r, e)}
                                    />
                                </li>
                            ))}
                        </ul>
                    </article>
                ))}
            </div>

            <div className="mt-5 space-y-3 text-xs leading-relaxed text-fd-muted-foreground">
                <p>
                    {props.brandName} at{" "}
                    {props.commits.map((c, i) => (
                        <span key={c}>
                            {i > 0 ? " and " : ""}
                            <span className="font-mono">{c}</span>
                        </span>
                    ))}
                    ; {props.rivals.map((r) => `${r.name} ${r.version}`).join(", ")}. Measured{" "}
                    {props.measured.from === props.measured.to
                        ? props.measured.from
                        : `${props.measured.from} to ${props.measured.to}`}
                    . Every harness reaches a model by the same route. Cost is OpenRouter&apos;s
                    bill on its routes and list price on Anthropic&apos;s, DeepSeek&apos;s and the
                    ChatGPT plan. One benchmark of our own design; with {props.runs} runs a cell, a
                    gap of a few runs is noise.
                </p>
                {notes.length === 0 ? null : (
                    <ol className="space-y-1">
                        {notes.map((n, i) => (
                            <li key={n.key}>
                                <sup>{i + 1}</sup> {n.name} on {n.row}: {n.reason}
                            </li>
                        ))}
                    </ol>
                )}
                <p className="flex flex-wrap gap-x-4 gap-y-1">
                    <Link href={props.benchmarkHref} className="underline underline-offset-4">
                        Method, and where {props.brandName} loses
                    </Link>
                    <a href={props.runsHref} className="underline underline-offset-4">
                        Every run, with its replies
                    </a>
                    <a href={props.scriptHref} className="underline underline-offset-4">
                        Run it yourself
                    </a>
                    <a href={props.disputeHref} className="underline underline-offset-4">
                        Dispute a result
                    </a>
                </p>
            </div>
        </section>
    )
}
