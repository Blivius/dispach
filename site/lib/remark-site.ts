/**
 * Markdown the site renders richer than GitHub does, written so GitHub still renders it well. The
 * docs stay plain Markdown on purpose: every page reads on GitHub, and `docs:check` reads it as text.
 *
 * - `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]` are GitHub's alerts;
 *   here they become callouts.
 * - `[site:runtime-hub]: #` on a line of its own places a hand-built block (`SITE_BLOCKS`). It is a
 *   link definition, which GitHub never displays; an HTML comment would be stripped before this runs.
 *
 * Numbered steps (`### 1. Install`) and tabbed code blocks (```` ```bash tab="npm" ````) come from
 * fumadocs' own `remarkSteps` and `remarkCodeTab`, which use the same GitHub-safe syntax.
 */

interface MdNode {
    type: string
    value?: string
    name?: string
    attributes?: unknown[]
    children?: MdNode[]
}

const ALERTS: Record<string, { type: string; title: string }> = {
    NOTE: { type: "info", title: "Note" },
    TIP: { type: "idea", title: "Tip" },
    IMPORTANT: { type: "warning", title: "Important" },
    WARNING: { type: "warn", title: "Warning" },
    CAUTION: { type: "error", title: "Caution" },
}

/** Component names a `[site:name]: #` marker may place; each is registered in `getMDXComponents`. */
export const SITE_BLOCKS = {
    "runtime-hub": "RuntimeDocsHub",
    "reference-hub": "ReferenceDocsHub",
} as const

const jsx = (
    name: string,
    attributes: Record<string, string>,
    children: MdNode[] = [],
): MdNode => ({
    type: "mdxJsxFlowElement",
    name,
    attributes: Object.entries(attributes).map(([key, value]) => ({
        type: "mdxJsxAttribute",
        name: key,
        value,
    })),
    children,
})

/** A blockquote opening with `[!KIND]` → `<Callout type title>`, the marker removed. */
function alert(node: MdNode): MdNode | undefined {
    const first = node.children?.[0]
    const text = first?.type === "paragraph" ? first.children?.[0] : undefined
    const match = text?.type === "text" ? /^\[!(\w+)\]\s*/.exec(text.value ?? "") : null
    const kind = match === null || match === undefined ? undefined : ALERTS[match[1] as string]
    if (kind === undefined || text === undefined || match == null) return undefined
    text.value = (text.value ?? "").slice(match[0].length)
    const children = node.children ?? []
    // The marker sat on a line of its own: drop the paragraph if nothing else was in it.
    if (text.value === "" && first?.children?.length === 1) children.shift()
    return jsx("Callout", { type: kind.type, title: kind.title }, children)
}

export function remarkSite() {
    return (tree: MdNode) => {
        const walk = (node: MdNode): void => {
            const children = node.children
            if (children === undefined) return
            for (let i = 0; i < children.length; i++) {
                const child = children[i] as MdNode
                if (child.type === "blockquote") {
                    const callout = alert(child)
                    if (callout !== undefined) children[i] = callout
                }
                if (child.type === "definition") {
                    const name = /^site:([\w-]+)$/.exec(
                        (child as { label?: string }).label ?? "",
                    )?.[1]
                    if (name !== undefined) {
                        const component = SITE_BLOCKS[name as keyof typeof SITE_BLOCKS]
                        if (component === undefined)
                            throw new Error(`[site:${name}]: # names no block in SITE_BLOCKS`)
                        children[i] = jsx(component, {})
                    }
                }
                walk(children[i] as MdNode)
            }
        }
        walk(tree)
    }
}
