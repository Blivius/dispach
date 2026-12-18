/**
 * Manifest loading: read → extends → $ref → secret scan → env expansion → schema → rules.
 *
 * The order is deliberate.
 *
 * - `apiVersion` is checked first, on the raw document. A v2 manifest hitting a v1 schema
 *   produces a dozen confusing field errors; naming the version once is the honest answer.
 * - The secret scan runs *before* the schema, so `apiKey: sk-…` is reported as a literal
 *   secret rather than as an unknown key. The user's mistake is the secret, not the spelling.
 * - Env expansion runs *after* `$ref` resolution, so a shared block expands per use site, and
 *   *before* the schema, so `${PORT}` can satisfy a numeric field via YAML coercion.
 *
 * Nothing here touches the network. Loading a manifest resolves files and environment only.
 */

import { dirname, isAbsolute, resolve } from "node:path"
import { parse as parseYaml } from "yaml"
import {
    type ErrorDetail,
    extendsUnresolved,
    isHarnessError,
    isLinkRefusal,
    manifestNotObject,
    manifestNotYaml,
    manifestUnreadable,
    schemaInvalid,
    validationFailed,
} from "../errors.ts"
import { type AgentFiles, agentFiles, readManifestText } from "../files/agent-files.ts"
import { commandReach, leadsTo, type Reach, systemConfig } from "../files/links.ts"
import { resolveCapabilities } from "../model/capabilities.ts"
import {
    type EnvOverride,
    type EnvSource,
    envOverrides,
    expandEnvDeep,
    layeredEnv,
    mergeEnv,
    parseDotEnv,
} from "./env.ts"
import type { ProviderFields } from "./providers.ts"
import { resolveRefs, shallowMerge } from "./refs.ts"
import { type AgentManifest, AgentManifestSchema } from "./schema.ts"
import { assertApiVersion, scanForLiteralSecrets, validateManifest } from "./validate.ts"

export interface LoadedManifest {
    readonly manifest: AgentManifest
    /** Absolute path the manifest was read from, or `"(object)"` for the programmatic path. */
    readonly path: string
    /** Directory that relative paths inside the manifest resolve against. */
    readonly dir: string
    /** Window after capability resolution — what the budget actually gets to spend. */
    readonly window: number
    /**
     * Live environment for this manifest: the real environment layered over any `.env` beside it.
     *
     * Carried on the result because the provider reads the API key on every request, and it must
     * see the same variables the load-time validation checked. Without this, `validate` approves a
     * manifest whose `.env` supplies the key and `run` then fails with "not set" — a validator
     * that disagrees with the runtime is worse than no validator.
     */
    readonly env: EnvSource
    /**
     * Variables the ambient environment took away from the `.env` beside this manifest.
     *
     * Carried rather than warned about here, because `loadManifest` is also what `validate --json`
     * calls and a silent load has to stay silent. `Agent.create` turns it into an `agent.warning`,
     * which is where a person still sees it after boot.
     */
    readonly envOverrides: readonly EnvOverride[]
    /**
     * How anything in this agent's directory is opened. With `tools.providers.system.confine` it keeps
     * the runtime from following a link one of the agent's commands planted; without, it is `node:fs`.
     * Always set by the loaders here; an object an embedder built without it gets one (`filesOf`).
     */
    readonly files?: AgentFiles
}

/** A manifest the loaders here returned: its files are always set. */
export type Loaded = LoadedManifest & { readonly files: AgentFiles }

/** `loaded.files`, or for an object built without them, worked out from its manifest. Never plain by default. */
export function filesOf(loaded: LoadedManifest): AgentFiles {
    return loaded.files ?? agentFiles(commandReach(systemConfig(loaded.manifest.tools), loaded.dir))
}

export interface LoadOptions {
    /** Defaults to `process.env`. Injectable so tests never depend on ambient environment. */
    env?: EnvSource
    /** Skip reading a `.env` beside the manifest. */
    skipEnvFile?: boolean
    /** Read a file as UTF-8. Injectable for tests. */
    readFile?: (path: string) => string
}

interface Resolved {
    /** Snapshot, for load-time checks. */
    env: EnvSource
    /** Live view, for anything read per request. */
    liveEnv: EnvSource
    /** Where the two layers disagree. Empty on the `skipEnvFile` path, which has one layer. */
    overrides: readonly EnvOverride[]
}

type Read = (path: string) => string

/** How a file is read while the manifest is loading: as a test says, or by the link rule. */
function readerFor(reach: Reach | undefined, options: LoadOptions): Read {
    const files = agentFiles(reach)
    return options.readFile ?? ((path) => files.readFileSync(path, "utf8"))
}

/** The `.env` beside the manifest, under the real environment. `document` is the manifest as written. */
function resolveEnv(document: unknown, dir: string, options: LoadOptions): Resolved {
    const realEnv = options.env ?? process.env

    if (options.skipEnvFile === true) {
        return { env: realEnv, liveEnv: realEnv, overrides: [] }
    }

    let dotEnv: Record<string, string> = {}
    try {
        const read = readerFor(reachOf(document, dir, realEnv).reach, options)
        dotEnv = parseDotEnv(read(resolve(dir, ".env")))
    } catch (cause) {
        // No .env beside the manifest is the normal case, not an error.
        if (isLinkRefusal(cause)) throw cause
    }

    return {
        env: mergeEnv(dotEnv, realEnv),
        liveEnv: layeredEnv(dotEnv, realEnv),
        overrides: envOverrides(dotEnv, realEnv),
    }
}

/**
 * Where this agent's commands can write, read from a manifest nobody has validated or expanded yet: the
 * loader needs it to open the manifest again and to open `.env`. A string is a manifest that does not
 * parse, whose own load says so.
 *
 * Not `sure` when `confine` is there and its settings cannot be read, because they name a variable that
 * may only be in `.env`. The whole agent directory counts then, so a link there has to stay there.
 */
function reachOf(
    document: unknown,
    dir: string,
    env: EnvSource,
): { readonly reach: Reach | undefined; readonly sure: boolean } {
    const open = { reach: undefined, sure: true }
    const closed = () => ({
        reach: { scope: "agent", places: [leadsTo(dir)] } as const,
        sure: false,
    })

    let tools: ProviderFields | null | undefined
    try {
        if (typeof document === "string") throw new Error("not parsed")
        tools = (resolveRefs(document) as { tools?: ProviderFields } | undefined)?.tools
    } catch {
        return /\bconfine\b/.test(JSON.stringify(document)) ? closed() : open
    }
    if (typeof tools !== "object" || tools === null) return open
    const legacy = tools.provider?.toString().includes("${") ? "system" : tools.provider
    const config = systemConfig({ ...tools, provider: legacy })
    if (config?.confine === undefined) return open

    let settings: Record<string, unknown>
    try {
        const { confine, writeRoots } = config
        settings = expandEnvDeep({ confine, writeRoots }, env) as Record<string, unknown>
    } catch {
        return closed()
    }
    return { reach: commandReach(settings, dir), sure: true }
}

function readDocument(path: string, readFile: Read): Record<string, unknown> {
    let text: string
    try {
        text = readFile(path)
    } catch (cause) {
        throw isHarnessError(cause) ? cause : manifestUnreadable(path, cause)
    }

    let parsed: unknown
    try {
        parsed = parseYaml(text)
    } catch (cause) {
        throw manifestNotYaml(path, cause)
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw manifestNotObject(path)
    }

    return parsed as Record<string, unknown>
}

/** Resolve `extends` chains, innermost base first. Depth-capped to make a cycle terminate. */
function readWithExtends(path: string, readFile: Read, depth = 0): Record<string, unknown> {
    const document = readDocument(path, readFile)
    const base = document.extends

    if (typeof base !== "string" || base === "") return document
    if (depth >= 8) {
        throw extendsUnresolved(
            base,
            "extends",
            new Error("extends nesting exceeded 8 levels, which usually means a cycle"),
        )
    }

    const basePath = isAbsolute(base) ? base : resolve(dirname(path), base)
    let baseDocument: Record<string, unknown>
    try {
        baseDocument = readWithExtends(basePath, readFile, depth + 1)
    } catch (cause) {
        if (isLinkRefusal(cause)) throw cause
        throw extendsUnresolved(basePath, "extends", cause)
    }

    const merged = shallowMerge(baseDocument, document)
    delete merged.extends
    return merged
}

/**
 * The manifest and its bases. Only the manifest says whether links in this directory are to be trusted,
 * so it is read once to learn that and, when they are not, again by the rule.
 */
function readManifest(path: string, options: LoadOptions): Record<string, unknown> {
    const document = readWithExtends(path, options.readFile ?? readManifestText)
    const { reach } = reachOf(document, dirname(path), options.env ?? process.env)
    return reach === undefined ? document : readWithExtends(path, readerFor(reach, options))
}

/** `readManifest` for a manifest that may be broken, which is for its load to report. */
function readLoosely(path: string, options: LoadOptions): unknown {
    try {
        return readManifest(path, options)
    } catch (cause) {
        if (isLinkRefusal(cause)) throw cause
    }
    try {
        return (options.readFile ?? readManifestText)(path)
    } catch (cause) {
        // Missing is for the caller to find. Not a file is a refusal of its own.
        if (isHarnessError(cause)) throw cause
        return undefined
    }
}

interface ZodLikeIssue {
    code?: string
    path?: (string | number)[]
    message?: string
    keys?: string[]
    expected?: string
    received?: string
}

function issuePath(issue: ZodLikeIssue): string {
    const segments = issue.path ?? []
    if (segments.length === 0) return "(root)"
    return segments
        .map((segment, index) =>
            typeof segment === "number" ? `[${segment}]` : index === 0 ? segment : `.${segment}`,
        )
        .join("")
}

function hintForIssue(issue: ZodLikeIssue): string {
    switch (issue.code) {
        case "unrecognized_keys":
            return `Unknown key${(issue.keys?.length ?? 0) > 1 ? "s" : ""}: ${(issue.keys ?? []).join(", ")}. Unknown keys are refused rather than ignored, because a typo that silently does nothing is indistinguishable from working. See docs/02-SPEC-MANIFEST.md.`
        case "invalid_type":
            return `Expected ${issue.expected ?? "a different type"}. Check quoting — YAML reads 8080 as a number and "8080" as a string.`
        case "invalid_enum_value":
        case "invalid_value":
            return "Use one of the documented values. See the field reference in docs/02-SPEC-MANIFEST.md."
        case "too_small":
            return "The value is below the allowed minimum. Empty strings and empty required lists are rejected."
        case "too_big":
            return "The value is above the allowed maximum."
        default:
            return "See docs/02-SPEC-MANIFEST.md for this field's contract."
    }
}

function schemaIssuesToDetails(issues: unknown[]): ErrorDetail[] {
    return issues.map((raw) => {
        const issue = raw as ZodLikeIssue
        const field = issuePath(issue)
        return {
            code: "manifest_schema_invalid",
            message: `${field}: ${issue.message ?? "invalid value"}`,
            hint: hintForIssue(issue),
            field,
        }
    })
}

/**
 * Validate an already-parsed object. This is the programmatic path — `defineAgent()` and the
 * TS builder land here — and it is the same code path the YAML route uses, so there is no
 * YAML-only or TS-only behaviour.
 */
export function loadManifestFromObject(
    raw: Record<string, unknown>,
    options: LoadOptions & { dir: string; path?: string },
): Loaded {
    assertApiVersion(raw)

    // Before the schema: a literal credential is the real mistake, whatever key it sits under.
    const secrets = scanForLiteralSecrets(raw)
    if (secrets.length > 0) throw validationFailed(secrets)

    const withRefs = resolveRefs(raw) as Record<string, unknown>
    const { env, liveEnv, overrides } = resolveEnv(withRefs, options.dir, options)
    const expanded = expandEnvDeep(withRefs, env) as Record<string, unknown>

    const parsed = AgentManifestSchema.safeParse(expanded)
    if (!parsed.success) {
        throw schemaInvalid(schemaIssuesToDetails(parsed.error.issues as unknown[]))
    }

    const manifest = parsed.data
    const capabilities = resolveCapabilities(
        manifest.model.main.id,
        manifest.model.main.capabilities,
    )
    const window = manifest.context.window ?? capabilities.contextWindow

    const files = agentFiles(commandReach(systemConfig(manifest.tools), options.dir))
    const failures = validateManifest(manifest, {
        dir: options.dir,
        files,
        resolvedWindow: window,
        capabilities,
        env,
        raw: expanded,
    })
    if (failures.length > 0) throw validationFailed(failures)

    return {
        manifest: { ...manifest, context: { ...manifest.context, window } },
        path: options.path ?? "(object)",
        dir: options.dir,
        window,
        env: liveEnv,
        // The server token is the host's, not the agent's: one process serves every agent on one
        // token, and a container exporting it over a stale copy in the agent's `.env` is the design
        // working. Warning about it put a scary banner on every correctly configured container.
        envOverrides: overrides.filter((entry) => entry.key !== manifest.server.tokenEnv),
        files,
    }
}

/**
 * An agent's environment as `loadManifest` resolves it, and its files, before its manifest has loaded:
 * the `.env` beside the manifest, under the real environment (which wins, as everywhere).
 *
 * For the plugin loader, which runs *before* the manifest is loaded and had been handing plugins the
 * ambient environment alone, while `PluginContext.env` promised this. A plugin reading a key from
 * the agent's `.env` (an exporter's auth header, decision 16.4) found it unset. One derivation, so the
 * two cannot disagree about which variables an agent has.
 */
export function beforeLoad(
    source: string | Record<string, unknown>,
    options: LoadOptions & { dir: string },
): { readonly env: EnvSource; readonly files: AgentFiles } {
    const path = typeof source === "string" ? resolve(source) : undefined
    const dir = path === undefined ? options.dir : dirname(path)
    const document = path === undefined ? source : readLoosely(path, options)
    const { env, liveEnv } = resolveEnv(document, dir, options)
    return { env: liveEnv, files: agentFiles(reachOf(document, dir, env).reach) }
}

/**
 * The files of an agent that is not loaded, by its manifest's path: for an edit, a secret or a command
 * line. The manifest may be broken or lack a key. A running agent has `Agent.files` and a loaded one
 * `LoadedManifest.files`; use those where there is one, since the file may have been replaced since.
 */
export function manifestFiles(path: string, options: LoadOptions = {}): AgentFiles {
    const absolute = resolve(path)
    const dir = dirname(absolute)
    const document = readLoosely(absolute, options)
    const first = reachOf(document, dir, options.env ?? process.env)
    if (first.sure) return agentFiles(first.reach)
    return agentFiles(reachOf(document, dir, resolveEnv(document, dir, options).env).reach)
}

/** Load and fully validate a manifest from disk. */
export function loadManifest(path: string, options: LoadOptions = {}): Loaded {
    const absolute = isAbsolute(path) ? path : resolve(process.cwd(), path)
    const raw = readManifest(absolute, options)

    return loadManifestFromObject(raw, { ...options, dir: dirname(absolute), path: absolute })
}

/**
 * The programmatic construction path. Identical shape to the YAML file, validated by the same
 * code — `import { defineAgent }` is as first-class as `run agent.yaml`.
 *
 * `dir` defaults to the current working directory, because relative paths in a
 * programmatically-built manifest have nothing else to resolve against.
 */
export function defineAgent(
    manifest: Record<string, unknown>,
    options: LoadOptions & { dir?: string } = {},
): Loaded {
    return loadManifestFromObject(manifest, { ...options, dir: options.dir ?? process.cwd() })
}
