/**
 * Every error code the shipped packages can raise, read from source: each `code: "<snake_case>"` in
 * `packages/<name>/src`, with the hint (or message) written beside it and where it is raised.
 *
 * A code is data in this codebase (one `ErrorDetail` shape, no class per code), so the source is the
 * only complete list. The hint is what each refusal already tells the person who hit it (hard rule 7),
 * which is why the catalogue quotes it instead of keeping a second description per code.
 */

import { readFileSync } from "node:fs"

export interface ErrorCodeSite {
    readonly file: string
    readonly line: number
}

export interface ErrorCode {
    readonly code: string
    /** The package directory under `packages/` it is first raised in. */
    readonly pkg: string
    readonly sites: readonly ErrorCodeSite[]
    /** The first literal hint found beside it, `…` standing for interpolated text. */
    readonly hint: string | undefined
    /** The first literal message, used when no hint is literal. */
    readonly message: string | undefined
}

/** The literal at `from` (string, single-quoted or template), holes as `…`; `undefined` otherwise. */
function literal(text: string, from: number): { value: string; end: number } | undefined {
    const quote = text[from]
    if (quote === '"' || quote === "'") {
        let value = ""
        for (let at = from + 1; at < text.length; at++) {
            const char = text[at] as string
            if (char === "\\") {
                value += text[++at] ?? ""
                continue
            }
            if (char === quote) return { value, end: at + 1 }
            value += char
        }
        return undefined
    }
    if (quote !== "`") return undefined
    let value = ""
    for (let at = from + 1; at < text.length; at++) {
        const char = text[at] as string
        if (char === "\\") {
            value += text[++at] ?? ""
            continue
        }
        if (char === "`") return { value, end: at + 1 }
        if (char === "$" && text[at + 1] === "{") {
            at = skipExpression(text, at + 2, "}") - 1
            value += "…"
            continue
        }
        value += char
    }
    return undefined
}

/** Index just past the `close` that ends the expression starting at `from`, skipping literals. */
function skipExpression(text: string, from: number, close: string): number {
    let depth = 0
    for (let at = from; at < text.length; at++) {
        const char = text[at] as string
        if (char === '"' || char === "'" || char === "`") {
            at = (literal(text, at)?.end ?? at + 1) - 1
            continue
        }
        if (char === "{" || char === "(" || char === "[") depth++
        else if (char === "}" || char === ")" || char === "]") {
            if (depth === 0) return char === close ? at + 1 : at
            depth--
        } else if (char === "," && depth === 0 && close === "") return at
    }
    return text.length
}

/** The first literal in the value of `key:` inside `object`, or `undefined`. */
function field(object: string, key: string): string | undefined {
    const match = new RegExp(`\\b${key}:\\s*`).exec(object)
    if (match === null) return undefined
    const start = match.index + match[0].length
    const end = skipExpression(object, start, "")
    const expr = object.slice(start, end)
    // `cond ? "a" : "b"` and `TABLE[x] ?? "fallback"`: the first literal is the common case.
    for (let at = 0; at < expr.length; at++) {
        const found = literal(expr, at)
        if (found !== undefined) {
            // Adjacent `"a" + "b"` pieces read as one sentence.
            let value = found.value
            let next = found.end
            for (;;) {
                const plus = /^\s*\+\s*/.exec(expr.slice(next))
                const more = plus === null ? undefined : literal(expr, next + plus[0].length)
                if (more === undefined) break
                value += more.value
                next = more.end
            }
            return value.replace(/\s+/g, " ").trim()
        }
    }
    return undefined
}

/** The object literal around `at`: from the nearest unclosed `{` before it to its close. */
function enclosingObject(text: string, at: number): { open: number; object: string } {
    let depth = 0
    let open = 0
    for (let i = at; i >= 0; i--) {
        const char = text[i]
        if (char === "}") depth++
        else if (char === "{") {
            if (depth === 0) {
                open = i
                break
            }
            depth--
        }
    }
    return { open, object: text.slice(open, skipExpression(text, open + 1, "}")) }
}

export function errorCodes(files: readonly string[]): ErrorCode[] {
    const codes = new Map<
        string,
        {
            pkg: string
            sites: ErrorCodeSite[]
            hint?: string | undefined
            message?: string | undefined
        }
    >()
    for (const file of files) {
        const text = readFileSync(file, "utf8")
        const add = (
            code: string,
            at: number,
            hint: string | undefined,
            message: string | undefined,
        ) => {
            const entry = codes.get(code) ?? { pkg: file.split("/")[1] as string, sites: [] }
            entry.sites.push({ file, line: text.slice(0, at).split("\n").length })
            entry.hint ??= hint?.replace(/\s+/g, " ").trim()
            entry.message ??= message?.replace(/\s+/g, " ").trim()
            codes.set(code, entry)
        }
        // `code: "x"`, and `code: cond ? "x" : "y"`, which names two.
        for (const match of text.matchAll(/\bcode:\s*/g)) {
            const start = (match.index as number) + match[0].length
            const expr = text.slice(start, skipExpression(text, start, ""))
            // Only a literal in result position is a code: `a === "x" ? "y" : "z"` names y and z.
            const found = [
                ...expr.matchAll(/(?:^|[?:])\s*"([a-z][a-z0-9]*(?:_[a-z0-9]+)+|[a-z]+)"/g),
            ].map((m) => m[1] as string)
            if (found.length === 0 || !/^[\w\s"?:.!=&|()]*$/.test(expr)) continue
            const { open, object } = enclosingObject(text, start)
            // Zod's own issue codes (`ctx.addIssue({ code: "custom" })`) are not Dispach's.
            if (/addIssue\(\s*$/.test(text.slice(Math.max(0, open - 40), open))) continue
            for (const code of found)
                add(
                    code,
                    start,
                    field(object, "hint") ?? field(object, "fix"),
                    field(object, "message") ?? field(object, "summary"),
                )
        }
        // The server's `notFound(kind, id, hint?)` builds `<kind>_not_found`, with its own hint
        // when the call passes none: the last line of the `hint ??` expression in its body.
        const fallback = /function notFound\([\s\S]*?hint \?\?[\s\S]*?\n\s*`([^`]*)`/.exec(
            text,
        )?.[1]
        for (const match of text.matchAll(/\bnotFound\(\s*"([a-z]+)",/g)) {
            const at = (match.index as number) + match[0].length
            const after = text.slice(at, skipExpression(text, at, ")"))
            const hint = [...after.matchAll(/,\s*(?=["`'])/g)].map(
                (m) => literal(after, (m.index as number) + m[0].length)?.value,
            )[0]
            add(`${match[1]}_not_found`, at, hint ?? fallback, `No ${match[1]} "…".`)
        }
        // The server's `unexpected(code, hint, error)` for a failure it did not anticipate.
        for (const match of text.matchAll(/\bunexpected\(\s*"([a-z][a-z0-9_]+)",\s*/g)) {
            const at = (match.index as number) + match[0].length
            add(
                match[1] as string,
                at,
                literal(text, at)?.value,
                "An unexpected failure; the server's log has the cause.",
            )
        }
        // A factory taking the code first, `refused("code", message, hint, field)`: the literals
        // after it are the message and the hint, in that order.
        for (const match of text.matchAll(
            /\b[a-zA-Z]\w*\(\s*"([a-z][a-z0-9]*(?:_[a-z0-9]+)+)",\s*(?=["`'])/g,
        )) {
            const at = (match.index as number) + match[0].length
            const code = match[1] as string
            const message = literal(text, at)
            const rest =
                message === undefined ? undefined : /^\s*,\s*/.exec(text.slice(message.end))
            const hint =
                rest === undefined || rest === null || message === undefined
                    ? undefined
                    : literal(text, message.end + rest[0].length)
            if (hint === undefined) continue
            add(code, at, hint.value, message?.value)
        }
    }
    return [...codes]
        .map(([code, entry]) => ({
            code,
            pkg: entry.pkg,
            sites: entry.sites,
            hint: entry.hint,
            message: entry.message,
        }))
        .sort((a, b) => a.code.localeCompare(b.code))
}
