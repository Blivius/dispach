/**
 * `${VAR}` expansion and `.env` loading.
 *
 * An unset variable is a load failure naming the variable — never an expansion to the empty
 * string. The alternative surfaces three layers away as a 401 from a provider, and that
 * translation costs an afternoon every time.
 */

import { envVarMissing } from "../errors.ts"

export type EnvSource = Record<string, string | undefined>

/** `${NAME}` only. `$NAME` is not expanded, so shell-looking strings pass through untouched. */
const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

const DOUBLE_QUOTE_ESCAPES: Record<string, string> = {
    n: "\n",
    r: "\r",
    t: "\t",
    '"': '"',
    "\\": "\\",
}

/** Read escapes once, so a literal backslash followed by `n` stays two characters. */
function readQuotedValue(value: string): string | undefined {
    const quote = value.charAt(0)
    if (quote !== '"' && quote !== "'") return undefined

    let decoded = ""
    for (let i = 1; i < value.length; i++) {
        const char = value.charAt(i)
        if (char === quote) {
            const rest = value.slice(i + 1).trimStart()
            return rest === "" || rest.startsWith("#") ? decoded : undefined
        }
        if (quote === '"' && char === "\\") {
            const escaped = value.charAt(++i)
            decoded += DOUBLE_QUOTE_ESCAPES[escaped] ?? `\\${escaped}`
        } else {
            decoded += char
        }
    }
    return undefined
}

/**
 * Minimal `.env` parser — `KEY=value`, `export KEY=value`, `#` comments, single or double
 * quotes, backslash escapes inside double quotes only.
 */
export function parseDotEnv(text: string): Record<string, string> {
    const out: Record<string, string> = {}

    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (line === "" || line.startsWith("#")) continue

        const withoutExport = line.startsWith("export ") ? line.slice(7).trim() : line
        const eq = withoutExport.indexOf("=")
        if (eq <= 0) continue

        const key = withoutExport.slice(0, eq).trim()
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue

        const value = withoutExport.slice(eq + 1).trim()
        const quoted = readQuotedValue(value)
        if (quoted !== undefined) {
            out[key] = quoted
            continue
        }

        // Unquoted values end at an inline comment.
        const comment = value.indexOf(" #")
        out[key] = comment === -1 ? value : value.slice(0, comment).trimEnd()
    }

    return out
}

/** Which env references a string contains. Used for reporting, not expansion. */
export function envReferencesIn(value: string): string[] {
    return [...value.matchAll(ENV_REFERENCE)].map((match) => match[1] ?? "")
}

function expandString(value: string, env: EnvSource, path: string): string {
    return value.replace(ENV_REFERENCE, (_match, name: string) => {
        const resolved = env[name]
        if (resolved === undefined) throw envVarMissing(name, path)
        return resolved
    })
}

/**
 * Recursively expand `${VAR}` in every string leaf, reporting the dotted path of any
 * unresolved reference.
 */
export function expandEnvDeep(value: unknown, env: EnvSource, path = ""): unknown {
    if (typeof value === "string") return expandString(value, env, path === "" ? "(root)" : path)

    if (Array.isArray(value)) {
        return value.map((item, index) => expandEnvDeep(item, env, `${path}[${index}]`))
    }

    if (value !== null && typeof value === "object") {
        const out: Record<string, unknown> = {}
        for (const [key, item] of Object.entries(value)) {
            out[key] = expandEnvDeep(item, env, path === "" ? key : `${path}.${key}`)
        }
        return out
    }

    return value
}

/**
 * Merge a parsed `.env` under the real environment. The real environment always wins, so a
 * committed `.env` cannot override what an operator explicitly exported.
 *
 * A snapshot, suitable for load-time checks. For anything read *later* — an API key on every
 * request — use `layeredEnv`, which stays live.
 */
/** One variable the ambient environment took away from the agent's own `.env`. */
export interface EnvOverride {
    readonly key: string
    /** What the `.env` beside the manifest said. Absent for a name that looks like a secret. */
    readonly mine?: string
    /** What the ambient environment said instead. Absent for the same reason. */
    readonly theirs?: string
}

/** Names whose values never appear in a message, however useful the diff would be. */
const SECRETISH = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i

/**
 * Variables where the agent's own `.env` and the ambient environment disagree.
 *
 * The layering is deliberate and stays: an operator's explicit export has to beat a committed file,
 * or a container cannot configure the agent it is running. What is not acceptable is the layering
 * being **silent**. A sandbox agent whose `.env` names `deepseek-v4-flash` ran on `deepseek-v4-pro`
 * for a whole session because a `.env` in the directory the binary was launched from said so, and
 * the banner reported the model it was actually using — correctly, and unhelpfully, since the person
 * had just written the other one and had no reason to look.
 *
 * Only a genuine disagreement counts. A variable the ambient environment supplies and the `.env`
 * does not is the normal case and says nothing; identical values are not an override.
 */
export function envOverrides(dotEnv: Record<string, string>, real: EnvSource): EnvOverride[] {
    const out: EnvOverride[] = []
    for (const [key, mine] of Object.entries(dotEnv)) {
        const theirs = real[key]
        if (theirs === undefined || theirs === mine) continue
        out.push(SECRETISH.test(key) ? { key } : { key, mine, theirs })
    }
    return out
}

export function mergeEnv(dotEnv: Record<string, string>, real: EnvSource): EnvSource {
    const merged: EnvSource = { ...dotEnv }
    for (const [key, value] of Object.entries(real)) {
        if (value !== undefined) merged[key] = value
    }
    return merged
}

/**
 * A live view of the same two layers: reads hit the real environment first, then the `.env`
 * beside the manifest.
 *
 * Both properties matter and a plain merge only gives one of them.
 *
 * - **Live**, because the API key is read on every request so that rotating it needs no restart.
 *   A snapshot taken at load would pin the old value forever.
 * - **Not global**, because the alternative is `process.env[key] ??= value`, which is what
 *   dotenv libraries do and what a runtime hosting several agents from several directories must
 *   not do — agent A's `.env` would silently become agent B's configuration.
 */
export function layeredEnv(dotEnv: Record<string, string>, real: EnvSource): EnvSource {
    return new Proxy({} as Record<string, string | undefined>, {
        get: (_target, key: string | symbol) =>
            typeof key === "string" ? (real[key] ?? dotEnv[key]) : undefined,
        has: (_target, key: string | symbol) =>
            typeof key === "string" && (real[key] !== undefined || dotEnv[key] !== undefined),
        ownKeys: () => [...new Set([...Object.keys(dotEnv), ...Object.keys(real)])],
        getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    })
}
