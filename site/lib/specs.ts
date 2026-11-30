import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { repoUrl } from "./shared"

/**
 * The binding specs the site renders, read in place from `docs/` so each fact keeps one source. The
 * rest of `docs/` (decisions, plans, QA) stays on GitHub, and links into it go there.
 */
export const SPECS = [
    "02-SPEC-MANIFEST",
    "03-SPEC-PLUGIN-API",
    "04-SPEC-WIRE",
    "07-SPEC-WORKSPACE",
    "08-MEMORY",
    "23-SPEC-SESSIONS",
    "24-SPEC-PEER-ASK",
    "25-SPEC-FAN-OUT",
    "26-SPEC-TRACES",
] as const

/** Where they render: a group of the reference section. */
export const SPECS_DIR = "reference/specifications"

/** `04-SPEC-WIRE` → `wire`, `08-MEMORY` → `memory`. */
export const specSlug = (name: string): string => name.replace(/^\d+-(?:SPEC-)?/, "").toLowerCase()

/** GitHub's heading anchor, which is also the one fumadocs gives. */
export const headingSlug = (heading: string): string =>
    heading
        .toLowerCase()
        .replace(/`([^`]*)`/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .trim()
        .replace(/\s/g, "-")

/**
 * Where a relative link written in a Markdown file under `root` leads on the site, or `undefined` to
 * leave it to fumadocs (a page linking a sibling page). A rendered spec becomes its route; any other
 * file in the repository becomes its GitHub view, so a spec can say `../packages/core/src/x.ts` and
 * a guide can say `../../../docs/04-SPEC-WIRE.md#errors`, and `docs:check` can still see the target.
 */
export function siteHref(root: string, from: string, href: string): string | undefined {
    if (href === "" || /^(?:[a-z]+:|#|\/)/i.test(href)) return undefined
    const [path = "", hash] = href.split("#", 2)
    const anchor = hash === undefined ? "" : `#${hash}`
    const target = resolve(dirname(from), decodeURIComponent(path))
    const rel = relative(root, target)
    if (rel.startsWith("..")) return undefined
    const spec = SPECS.find((name) => rel === `docs/${name}.md`)
    if (spec !== undefined) return `/docs/${SPECS_DIR}/${specSlug(spec)}${anchor}`
    if (rel.startsWith("developer-docs/")) {
        // A page linking a page is fumadocs' job; a spec linking a page needs the route.
        if (relative(root, from).startsWith("developer-docs/")) return undefined
        return `/docs/${rel.slice("developer-docs/".length).replace(/(?:\/README)?\.md$/, "")}${anchor}`
    }
    const kind = existsSync(target) && statSync(target).isDirectory() ? "tree" : "blob"
    return `${repoUrl}/${kind}/main/${rel}${anchor}`
}

/** `## 14. The 0.2.0 line: …` in the decisions log → `{ "14": "#14-the-020-line-…" }`. */
function decisionSections(root: string): Map<string, string> {
    const text = readFileSync(join(root, "docs", "00-DECISIONS.md"), "utf8")
    return new Map(
        [...text.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => [
            m[1] as string,
            headingSlug(`${m[1]}. ${m[2]}`),
        ]),
    )
}

interface MdNode {
    type: string
    value?: string
    url?: string
    children?: MdNode[]
}

/**
 * Remark step for every rendered page: rewrites repository links (see `siteHref`), and in a spec turns
 * "decision 14.125" into a link to that section of the decisions log, which the site does not render.
 */
export function remarkRepoLinks(options: { root: string }) {
    const { root } = options
    const decisions = decisionSections(root)
    const decisionsUrl = `${repoUrl}/blob/main/docs/00-DECISIONS.md`
    return (tree: MdNode, file: { path?: string }) => {
        const from = file.path
        if (from === undefined) return
        const inSpec = relative(root, from).startsWith("docs/")
        const walk = (node: MdNode, inLink: boolean): void => {
            if ((node.type === "link" || node.type === "definition") && node.url !== undefined)
                node.url = siteHref(root, from, node.url) ?? node.url
            const children = node.children
            if (children === undefined) return
            for (let i = 0; i < children.length; i++) {
                const child = children[i] as MdNode
                if (inSpec && !inLink && child.type === "text" && child.value !== undefined) {
                    const parts = linkDecisions(child.value, decisions, decisionsUrl)
                    if (parts.length > 1) {
                        children.splice(i, 1, ...parts)
                        i += parts.length - 1
                        continue
                    }
                }
                walk(child, inLink || node.type === "link")
            }
        }
        walk(tree, false)
    }
}

function linkDecisions(text: string, sections: Map<string, string>, url: string): MdNode[] {
    const parts: MdNode[] = []
    let last = 0
    for (const match of text.matchAll(/\b[Dd]ecisions? (\d+)(?:\.\d+)*/g)) {
        const anchor = sections.get(match[1] as string)
        if (anchor === undefined) continue
        const at = match.index as number
        if (at > last) parts.push({ type: "text", value: text.slice(last, at) })
        parts.push({
            type: "link",
            url: `${url}#${anchor}`,
            children: [{ type: "text", value: match[0] }],
        })
        last = at + match[0].length
    }
    if (parts.length === 0) return [{ type: "text", value: text }]
    if (last < text.length) parts.push({ type: "text", value: text.slice(last) })
    return parts
}
