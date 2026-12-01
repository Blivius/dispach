import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { SiteFooter } from "@/components/site-footer"
import { COMPARISONS, type Comparison } from "@/lib/compare"
import { type BenchCell, benchmark, verdict } from "@/lib/evidence"
import { brand, docsRoute, siteUrl } from "@/lib/shared"

export function generateStaticParams() {
    return Object.keys(COMPARISONS).map((rival) => ({ rival }))
}

export async function generateMetadata(props: PageProps<"/compare/[rival]">): Promise<Metadata> {
    const c = COMPARISONS[(await props.params).rival]
    if (c === undefined) notFound()
    return {
        title: `${brand.name} vs ${c.name}: how they differ, and when to choose each`,
        description: c.summary,
        alternates: { canonical: `${siteUrl}/compare/${c.id}` },
    }
}

const cellText = (cell: BenchCell) => `${cell.pass}/${cell.n} · $${cell.cost.toFixed(2)}`
const VERDICT = { ahead: `${brand.name} ahead`, tied: "Within noise", behind: "Behind" } as const

/**
 * The benchmark rows this rival was measured on, each judged pairwise by the same rule the home page
 * uses: ahead or behind only when the 95% intervals do not overlap.
 */
function headToHead(c: Comparison) {
    return benchmark.rows.flatMap((row) => {
        const them = row.entries.find((e) => e.id === c.id)
        if (them === undefined) return []
        return [
            {
                model: row.name,
                us: row.runtime,
                them: them.cell,
                unmeasured: them.unmeasured,
                note: them.note,
                verdict: them.cell === undefined ? undefined : verdict(row.runtime, [them.cell]),
            },
        ]
    })
}

export default async function ComparePage(props: PageProps<"/compare/[rival]">) {
    const c = COMPARISONS[(await props.params).rival]
    if (c === undefined) notFound()
    const rows = headToHead(c)
    const measured = rows.filter((r) => r.verdict !== undefined)
    const count = (v: keyof typeof VERDICT) => measured.filter((r) => r.verdict === v).length
    const cheaper = measured.filter((r) => r.them !== undefined && r.us.cost < r.them.cost).length
    const version = benchmark.rivals.find((r) => r.id === c.id)?.version

    return (
        <main className="flex flex-1 flex-col">
            <div className="mx-auto w-full max-w-4xl border-x border-fd-border/70 px-5 py-12 sm:px-8">
                <p className="font-mono text-xs uppercase tracking-wider text-fd-muted-foreground">
                    Comparison
                </p>
                <h1 className="mt-2 text-3xl font-semibold tracking-tight sm:text-4xl">
                    {brand.name} vs {c.name}
                </h1>
                <p className="mt-4 max-w-3xl leading-relaxed text-fd-muted-foreground">
                    {c.summary}
                </p>

                <section className="mt-10">
                    <h2 className="text-xl font-semibold tracking-tight">At a glance</h2>
                    <div className="mt-4 overflow-x-auto rounded-xl border border-fd-border">
                        <table className="w-full min-w-[560px] text-left text-sm">
                            <thead className="bg-fd-card/60 text-fd-muted-foreground">
                                <tr>
                                    <th className="px-4 py-2.5 font-medium" />
                                    <th className="px-4 py-2.5 font-medium">{brand.name}</th>
                                    <th className="px-4 py-2.5 font-medium">{c.name}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {c.rows.map((row) => (
                                    <tr key={row.aspect} className="border-t border-fd-border">
                                        <th className="px-4 py-2.5 align-top font-medium">
                                            {row.aspect}
                                        </th>
                                        <td className="px-4 py-2.5 align-top">{row.us}</td>
                                        <td className="px-4 py-2.5 align-top">{row.them}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </section>

                <section className="mt-12">
                    <h2 className="text-xl font-semibold tracking-tight">
                        On the same {benchmark.tasks} tasks
                    </h2>
                    <p className="mt-3 leading-relaxed text-fd-muted-foreground">
                        Both harnesses ran the same {benchmark.tasks} multi-turn tool tasks,{" "}
                        {benchmark.repeats} times each, on the same models and endpoints ({c.name}{" "}
                        {version}). On the {measured.length} models both were measured on,{" "}
                        {brand.name} was ahead on {count("ahead")}, within noise on {count("tied")}{" "}
                        and behind on {count("behind")}, and cost less on {cheaper}. Ahead or behind
                        means the 95% intervals do not overlap; anything closer is a tie.
                    </p>
                    <div className="mt-4 overflow-x-auto rounded-xl border border-fd-border">
                        <table className="w-full min-w-[560px] text-left text-sm">
                            <thead className="bg-fd-card/60 text-fd-muted-foreground">
                                <tr>
                                    <th className="px-4 py-2.5 font-medium">Model</th>
                                    <th className="px-4 py-2.5 font-medium">{brand.name}</th>
                                    <th className="px-4 py-2.5 font-medium">{c.name}</th>
                                    <th className="px-4 py-2.5 font-medium">Result</th>
                                </tr>
                            </thead>
                            <tbody className="font-mono text-xs">
                                {rows.map((r) => (
                                    <tr key={r.model} className="border-t border-fd-border">
                                        <td className="px-4 py-2.5 font-sans text-sm">{r.model}</td>
                                        <td className="px-4 py-2.5">{cellText(r.us)}</td>
                                        <td className="px-4 py-2.5">
                                            {r.them
                                                ? cellText(r.them)
                                                : (r.unmeasured?.label ?? "not measured")}
                                            {r.note ? (
                                                <span className="mt-1 block font-sans text-fd-muted-foreground">
                                                    {r.note}
                                                </span>
                                            ) : null}
                                        </td>
                                        <td className="px-4 py-2.5 font-sans text-sm">
                                            {r.verdict ? VERDICT[r.verdict] : ""}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    <p className="mt-3 text-sm text-fd-muted-foreground">
                        Cells read passed runs out of {benchmark.runs}, then the inference bill for
                        all of them. Method, caveats and the raw results are in the{" "}
                        <Link
                            href={`${docsRoute}/runtime/benchmarks`}
                            className="underline underline-offset-4"
                        >
                            benchmark write-up
                        </Link>
                        . A benchmark measures tool-use reliability and cost on these tasks, not
                        everything a harness is for.
                    </p>
                </section>

                <section className="mt-12 grid gap-8 sm:grid-cols-2">
                    <div>
                        <h2 className="text-xl font-semibold tracking-tight">Choose {c.name} if</h2>
                        <ul className="mt-3 list-disc space-y-2 ps-5 leading-relaxed">
                            {c.chooseThem.map((line) => (
                                <li key={line}>{line}</li>
                            ))}
                        </ul>
                    </div>
                    <div>
                        <h2 className="text-xl font-semibold tracking-tight">
                            Choose {brand.name} if
                        </h2>
                        <ul className="mt-3 list-disc space-y-2 ps-5 leading-relaxed">
                            {c.chooseUs.map((line) => (
                                <li key={line}>{line}</li>
                            ))}
                        </ul>
                    </div>
                </section>

                <section className="mt-12 text-sm text-fd-muted-foreground">
                    <h2 className="text-base font-semibold text-fd-foreground">Sources</h2>
                    <p className="mt-2">
                        What this page says about {c.name} comes from its own repository and
                        documentation, checked {c.checked}. If something here is out of date, open
                        an issue and it will be corrected.
                    </p>
                    <ul className="mt-2 space-y-1">
                        {c.sources.map((s) => (
                            <li key={s.url}>
                                <a href={s.url} className="underline underline-offset-4">
                                    {s.label}
                                </a>
                            </li>
                        ))}
                    </ul>
                </section>
            </div>
            <SiteFooter />
        </main>
    )
}
