import { Bot, Braces, Download, Radio } from "lucide-react"
import Link from "next/link"
import { evidence } from "@/lib/evidence"
import { docsRoute } from "@/lib/shared"

const RUNTIME_PATHS = [
    {
        icon: Download,
        title: "Install and serve",
        desc: `npm, Homebrew or one curl line, and /v1/ready in under ${evidence.bootCiFailMs} ms.`,
        href: `${docsRoute}/runtime/quickstart/install-and-serve`,
    },
    {
        icon: Bot,
        title: "Create an agent",
        desc: "From the CLI, or over HTTP with POST /v1/provision, no restart needed.",
        href: `${docsRoute}/runtime/quickstart/create-an-agent`,
    },
    {
        icon: Radio,
        title: "Send and stream a turn",
        desc: "A detached 202 turn with an idempotency key, streamed and replayed over SSE.",
        href: `${docsRoute}/runtime/quickstart/send-and-stream-a-turn`,
    },
    {
        icon: Braces,
        title: "HTTP API reference",
        desc: `All ${evidence.endpoints} routes, generated from the schemas the server validates with.`,
        href: `${docsRoute}/reference`,
    },
] as const

const API_STARTERS = [
    {
        method: "POST",
        path: "/v1/agents/{id}/messages",
        note: "Start a detached turn (202)",
    },
    {
        method: "GET",
        path: "/v1/agents/{id}/turns/{turnId}/stream",
        note: "Stream & replay events over SSE",
    },
    {
        method: "GET",
        path: "/v1/agents/{id}/turns/{turnId}",
        note: "Read authoritative turn state",
    },
    {
        method: "POST",
        path: "/v1/keys",
        note: "Mint a scoped bearer key",
    },
] as const

/** The docs home's release line and four starting points, placed by `<!-- site:runtime-hub -->`. */
export function RuntimeDocsHub() {
    return (
        <div className="not-prose my-8 space-y-4">
            <Link
                href={`${docsRoute}/runtime/whats-new-since-0-2-0`}
                className="group flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-fd-border bg-fd-card/60 px-4 py-2.5 text-sm transition-colors hover:border-term-accent/60"
            >
                <span className="rounded-md bg-term-accent/15 px-1.5 py-0.5 text-xs font-medium text-term-accent">
                    Latest
                </span>
                <span className="font-mono text-xs text-fd-foreground">v{evidence.version}</span>
                <span className="text-xs text-fd-muted-foreground">
                    Ready in {evidence.bootMs} ms · Apache-2.0
                </span>
                <span className="ms-auto text-xs text-fd-muted-foreground group-hover:text-term-accent">
                    What&apos;s new →
                </span>
            </Link>
            <div className="grid gap-3 sm:grid-cols-2">
                {RUNTIME_PATHS.map((item) => (
                    <Link
                        key={item.href}
                        href={item.href}
                        className="group flex gap-3 rounded-xl border border-fd-border bg-fd-card/45 p-4 transition-colors hover:border-term-accent/60 hover:bg-fd-card"
                    >
                        <item.icon
                            className="mt-0.5 size-4 shrink-0 text-term-accent"
                            aria-hidden
                        />
                        <span>
                            <span className="block text-sm font-semibold text-fd-foreground">
                                {item.title}
                            </span>
                            <span className="mt-1 block text-xs leading-relaxed text-fd-muted-foreground">
                                {item.desc}
                            </span>
                        </span>
                    </Link>
                ))}
            </div>
        </div>
    )
}

export function ReferenceDocsHub() {
    return (
        <div className="not-prose my-6 grid gap-2.5 sm:grid-cols-2">
            {API_STARTERS.map((ep) => (
                <div
                    key={ep.path}
                    className="rounded-xl border border-fd-border bg-fd-card/50 px-3.5 py-3"
                >
                    <div className="flex items-center gap-2 font-mono text-xs">
                        <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                ep.method === "POST"
                                    ? "bg-term-accent/20 text-term-accent"
                                    : "bg-term-info/20 text-term-info"
                            }`}
                        >
                            {ep.method}
                        </span>
                        <span className="truncate text-fd-foreground">{ep.path}</span>
                    </div>
                    <p className="mt-1.5 text-xs text-fd-muted-foreground">{ep.note}</p>
                </div>
            ))}
        </div>
    )
}
