"use client"

import { useEffect, useId, useState, useSyncExternalStore } from "react"

/**
 * A ```mermaid block in the docs, drawn in the browser. `remarkMdxMermaid` (lib/source.ts) turns the
 * block into this component before code highlighting would have turned it into coloured text.
 *
 * `mermaid` is imported on first render rather than at the top, so pages without a diagram never load
 * it. The theme follows the `dark` class fumadocs puts on `<html>`, and a toggle redraws the diagram.
 */
const subscribe = (onChange: () => void) => {
    const observer = new MutationObserver(onChange)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
    return () => observer.disconnect()
}
const isDark = () => document.documentElement.classList.contains("dark")

export function Mermaid({ chart }: { chart: string }) {
    const id = useId().replaceAll(":", "")
    const dark = useSyncExternalStore(subscribe, isDark, () => false)
    const [svg, setSvg] = useState<string>()
    const [error, setError] = useState<string>()

    useEffect(() => {
        let live = true
        import("mermaid")
            .then(async ({ default: mermaid }) => {
                mermaid.initialize({
                    startOnLoad: false,
                    securityLevel: "strict",
                    // The page's resolved font, never "inherit": mermaid sizes each box by measuring its
                    // label, and a box measured in one font and drawn in another clips the last line.
                    fontFamily: getComputedStyle(document.body).fontFamily,
                    theme: dark ? "dark" : "default",
                    // Tighter than mermaid's 50/50: a docs column is about 670 px wide, and a wide chart is
                    // scaled to fit it, which shrinks every label with it.
                    flowchart: { nodeSpacing: 28, rankSpacing: 36, padding: 12 },
                    // Long messages set the gap between participants; wrapping them keeps a sequence diagram
                    // near the column's width instead of shrinking its text to fit.
                    sequence: { wrap: true, width: 120, actorMargin: 24, messageMargin: 28 },
                    state: { nodeSpacing: 28, rankSpacing: 36 },
                })
                const { svg } = await mermaid.render(`mermaid-${id}-${dark ? "d" : "l"}`, chart)
                if (live) setSvg(svg)
            })
            // A diagram that fails to parse shows its source and the parser's message, never a blank gap.
            .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)))
        return () => {
            live = false
        }
    }, [chart, dark, id])

    if (error !== undefined)
        return (
            <pre className="text-sm">
                {chart}
                {`\n\nmermaid: ${error}`}
            </pre>
        )
    return (
        <div
            // The docs body sets a reading line-height on every <p>, and mermaid's labels are <p>s it sized
            // at 1.5: without the reset, each label's last line is cut off.
            className="my-6 flex justify-center overflow-x-auto [&_svg]:max-w-full [&_svg]:h-auto [&_foreignObject_p]:!m-0 [&_foreignObject_p]:!leading-[1.5]"
            role="img"
            aria-label="diagram"
            // mermaid's own output, rendered with securityLevel "strict" (no scripts, no click handlers).
            // biome-ignore lint/security/noDangerouslySetInnerHtml: the SVG mermaid just rendered
            dangerouslySetInnerHTML={svg === undefined ? undefined : { __html: svg }}
        />
    )
}
