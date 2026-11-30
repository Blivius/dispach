"use client"

import { Check, ChevronDown, Copy } from "lucide-react"
import { useState } from "react"

/**
 * "Copy page" and its menu, like the docs sites people paste from into an agent: the page's own
 * Markdown, served at `markdown`, copied whole or opened in a chat with the page's address.
 */
export function PageActions({ markdown, pageUrl }: { markdown: string; pageUrl: string }) {
    const [state, setState] = useState<"idle" | "copied" | "failed">("idle")
    const ask = encodeURIComponent(`Read ${pageUrl} and answer my questions about it.`)

    async function copy() {
        try {
            const response = await fetch(markdown)
            if (!response.ok) throw new Error(String(response.status))
            await navigator.clipboard.writeText(await response.text())
            setState("copied")
        } catch {
            setState("failed")
        }
        setTimeout(() => setState("idle"), 2000)
    }

    const item =
        "block rounded-md px-2.5 py-1.5 text-sm text-fd-muted-foreground hover:bg-fd-accent hover:text-fd-accent-foreground"
    return (
        <div className="not-prose flex items-stretch rounded-lg border border-fd-border text-xs">
            <button
                type="button"
                onClick={copy}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-fd-muted-foreground hover:text-fd-foreground"
            >
                {state === "copied" ? (
                    <Check className="size-3.5" />
                ) : (
                    <Copy className="size-3.5" />
                )}
                {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy page"}
            </button>
            <details className="relative border-s border-fd-border">
                <summary className="flex h-full cursor-pointer list-none items-center px-1.5 text-fd-muted-foreground hover:text-fd-foreground [&::-webkit-details-marker]:hidden">
                    <ChevronDown className="size-3.5" />
                    <span className="sr-only">More ways to use this page</span>
                </summary>
                <div className="absolute end-0 z-20 mt-1 w-52 rounded-lg border border-fd-border bg-fd-popover p-1 shadow-lg">
                    <a className={item} href={markdown} target="_blank" rel="noreferrer">
                        View as Markdown
                    </a>
                    <a
                        className={item}
                        href={`https://chatgpt.com/?hints=search&q=${ask}`}
                        target="_blank"
                        rel="noreferrer"
                    >
                        Open in ChatGPT
                    </a>
                    <a
                        className={item}
                        href={`https://claude.ai/new?q=${ask}`}
                        target="_blank"
                        rel="noreferrer"
                    >
                        Open in Claude
                    </a>
                </div>
            </details>
        </div>
    )
}
