/**
 * The typed client's public surface, read from its source: each method of `DispachClient`,
 * `AgentClient` and `TurnHandle`, its doc comment, and the HTTP routes its implementation calls.
 *
 * Read from source rather than from a type checker because the repo's TypeScript is 7 (no JS
 * compiler API) and the shape being read is narrow and Biome-formatted: interface members at one
 * indent, implementation members at another, every request through `json`, `request` or `streamBody`.
 * `docs-reference.ts` fails when a member yields nothing it can read, so a change of shape is loud.
 */

import { readFileSync } from "node:fs"

export interface ClientMember {
    readonly owner: "DispachClient" | "AgentClient" | "TurnHandle"
    readonly name: string
    /** The declaration as written, doc comment removed, whitespace collapsed. */
    readonly signature: string
    /** The doc comment's text, `undefined` when it has none. */
    readonly doc: string | undefined
    readonly kind: "method" | "property"
    /** `METHOD /v1/...` with path parameters as `{}`. */
    readonly routes: readonly string[]
    /** Sibling members the implementation calls instead of a route (`text()` drains `stream()`). */
    readonly via: readonly string[]
}

const OWNERS = ["DispachClient", "AgentClient", "TurnHandle"] as const

/** The text between `start` and the brace that closes the block opened at or after it. */
function block(source: string, start: number): string {
    const open = source.indexOf("{", start)
    let depth = 0
    for (let at = open; at < source.length; at++) {
        const char = source[at]
        if (char === "{") depth++
        else if (char === "}" && --depth === 0) return source.slice(open + 1, at)
    }
    throw new Error(`unbalanced block at ${start}`)
}

/** Split a block into its members at `indent` spaces, each with the doc comment above it. */
function members(body: string, indent: number) {
    const lines = body.split("\n")
    const pad = " ".repeat(indent)
    const head = new RegExp(`^${pad}(?:readonly |async \\*?|\\*)?([a-zA-Z]\\w*)\\??(?=[(<:])`)
    const found: { name: string; doc: string | undefined; text: string }[] = []
    let doc: string[] = []
    let inDoc = false
    for (const line of lines) {
        if (line.startsWith(`${pad}/**`)) {
            inDoc = !line.trimEnd().endsWith("*/")
            doc = [line]
            continue
        }
        if (inDoc) {
            doc.push(line)
            if (line.trimEnd().endsWith("*/")) inDoc = false
            continue
        }
        const match = head.exec(line)
        if (match !== null) {
            found.push({ name: match[1] as string, doc: docText(doc), text: line })
            doc = []
        } else if (found.length > 0 && !line.startsWith(`${pad}//`)) {
            const last = found[found.length - 1] as { text: string }
            last.text += `\n${line}`
        }
    }
    return found
}

function docText(lines: readonly string[]): string | undefined {
    if (lines.length === 0) return undefined
    const text = lines
        .map((line) =>
            line
                .trim()
                .replace(/^\/\*\*\s?/, "")
                .replace(/\s?\*\/$/, "")
                .replace(/^\*\s?/, ""),
        )
        .join("\n")
        .trim()
    return text === "" ? undefined : text
}

/** Stands for one `${…}` hole in a path literal. */
const HOLE = "\u0000"

/** `/v1/agents/<hole>/tools<hole>` → `/v1/agents/{}/tools`: a whole-segment hole is a parameter. */
export function routePath(template: string): string {
    const path = template.split("?")[0] as string
    return path
        .split("/")
        .map((segment) => (segment === HOLE ? "{}" : segment.replaceAll(HOLE, "")))
        .join("/")
        .replace(/\/$/, "")
}

/**
 * The string or template literal starting at `from`, each `${…}` hole (nested literals included)
 * replaced by `HOLE`, so `/v1/backup${x ? "" : `?a=${y}`}` reads as `/v1/backup` plus a hole.
 */
function literalAt(text: string, from: number): string | undefined {
    const quote = text[from]
    if (quote === '"') return text.slice(from + 1, text.indexOf('"', from + 1))
    if (quote !== "`") return undefined
    let out = ""
    for (let at = from + 1; at < text.length; at++) {
        const char = text[at]
        if (char === "`") return out
        if (char === "$" && text[at + 1] === "{") {
            let depth = 0
            for (at += 1; at < text.length; at++) {
                const c = text[at] as string
                if (c === "{") depth++
                else if (c === "}" && --depth === 0) break
                else if (c === "`") at = skipTemplate(text, at)
            }
            out += HOLE
            continue
        }
        out += char
    }
    return undefined
}

function skipTemplate(text: string, from: number): number {
    let depth = 0
    for (let at = from + 1; at < text.length; at++) {
        const char = text[at]
        if (char === "$" && text[at + 1] === "{") depth++
        else if (char === "}" && depth > 0) depth--
        else if (char === "`" && depth === 0) return at
    }
    return text.length
}

/** The routes and sibling calls in one implementation member's text. */
function calls(text: string, agentPrefix: string) {
    const routes = new Set<string>()
    const path = (from: number): string | undefined => {
        const rest = text.slice(from)
        const atCall = /^\s*at\(\s*/.exec(rest)
        const start = from + (atCall?.[0].length ?? (/^\s*/.exec(rest)?.[0].length as number))
        const raw = literalAt(text, start)
        if (raw === undefined) return undefined
        return routePath(atCall === null ? raw : `${agentPrefix}${raw}`)
    }
    for (const m of text.matchAll(/"(GET|POST|PUT|PATCH|DELETE)",/g)) {
        const found = path((m.index as number) + m[0].length)
        if (found !== undefined) routes.add(`${m[1]} ${found}`)
    }
    for (const m of text.matchAll(/streamBody\(/g)) {
        const found = path((m.index as number) + m[0].length)
        if (found !== undefined) routes.add(`GET ${found}`)
    }
    const via = new Set([...text.matchAll(/\bhandle\.(\w+)\(/g)].map((m) => m[1] as string))
    return { routes: [...routes], via: [...via] }
}

export function clientSurface(file: string): ClientMember[] {
    const source = readFileSync(file, "utf8")
    const declared = new Map<string, ReturnType<typeof members>>()
    for (const owner of OWNERS) {
        const at = source.indexOf(`export interface ${owner} {`)
        if (at < 0) throw new Error(`${file} declares no interface ${owner}`)
        declared.set(owner, members(block(source, at), 4))
    }

    // Where each interface is implemented, and at what indent its members sit.
    const impl = {
        TurnHandle: { at: source.indexOf("const handle: TurnHandle = {"), indent: 12 },
        AgentClient: { at: source.indexOf("function agent(id: string): AgentClient"), indent: 12 },
        DispachClient: { at: source.lastIndexOf("    return {\n        agent,"), indent: 8 },
    }
    const agentPrefix = `/v1/agents/${HOLE}`
    const result: ClientMember[] = []
    for (const owner of OWNERS) {
        const { at, indent } = impl[owner]
        if (at < 0) throw new Error(`${file}: cannot find the ${owner} implementation`)
        let body = block(source, at)
        if (owner === "AgentClient") body = block(body, body.indexOf("return {"))
        const implemented = new Map(members(body, indent).map((m) => [m.name, m.text]))
        for (const member of declared.get(owner) ?? []) {
            const firstLine = member.text.split("\n")[0] as string
            const isMethod = /^\s*(?:readonly )?\w+\??[(<]/.test(firstLine)
            const text = implemented.get(member.name) ?? ""
            const found = calls(text, owner === "TurnHandle" ? "" : agentPrefix)
            result.push({
                owner,
                name: member.name,
                signature: member.text.replace(/\s+/g, " ").trim().replace(/;$/, ""),
                doc: member.doc,
                kind: isMethod ? "method" : "property",
                routes: found.routes,
                via: found.via,
            })
        }
    }
    return result
}
