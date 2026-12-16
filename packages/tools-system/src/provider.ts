/**
 * The system `ToolProvider`.
 *
 * Everything here is local, so `resolve()` is synchronous in everything but its signature: there is
 * no cache, no network, and no `refresh()`. That is the whole reason this can be a provider rather
 * than a set of built-ins — hard rule 4 forbids network I/O before `runtime.ready`, and a provider
 * with nothing to fetch has nothing to defer.
 *
 * ## Why these are not built into core
 *
 * Core is what an embedder runs *other people's* agents on — VelaOps provisions a container per
 * agent. A shell tool in core is a shell tool every provisioned agent has, with no way for the
 * platform to decline it. As a package it is a line in the embedder's provider table: present in
 * `dispach run`, absent wherever it should be.
 *
 * ## Trust
 *
 * Every tool declares its trust explicitly rather than relying on the registry's default for provider
 * tools, and the two answers are not the same. Anything that returns bytes off the disk or the
 * network is `untrusted`: a file may have been downloaded five minutes ago, a filename is
 * attacker-controlled, and `curl` through `exec` is the entire internet. The three *writers* are
 * `trusted`, because what they return is a sentence this runtime composed and never any of the
 * content — marking them untrusted would mean a write tainted the turn and gated the next write,
 * which is the once-per-turn trap arrived at by accident instead of by design.
 *
 * Declaring either way explicitly is also what keeps the registry's `tool_trust_overridden` warning
 * meaningful: if this package left the field off, the thing that warning exists to catch would be
 * indistinguishable from a package that simply forgot.
 */

import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import {
    ConfigError,
    type MediaProviderFactory,
    type Tool,
    type ToolAvailability,
    type ToolProvider,
    type ToolProviderContext,
    type ToolProviderFactory,
} from "@dispach/core"
import { configTools } from "./config.ts"
import { type Confinement, confinedTemp, LIMIT_KEYS, type Limits, type Network } from "./confine.ts"
import { childEnv, type EnvPolicy, envPolicy } from "./env.ts"
import { execTool } from "./exec.ts"
import { fileTools } from "./files.ts"
import { SYSTEM_PROVIDER_ID } from "./paths.ts"
import { outputDir, type Roots, resolveRoots } from "./root.ts"
import { reapBackgrounded } from "./run.ts"
import { searchTools } from "./search.ts"
import { ShellSessions } from "./session.ts"

export interface SystemProviderOptions {
    /** The manifest's environment layered over the ambient one. Values, not names. */
    readonly env: Readonly<Record<string, string | undefined>>
    /**
     * The agent's own directory. The protected set is anchored to it, so the manifest and the
     * workspace files are identified by where they are rather than only by what they are called.
     */
    readonly dir: string
    /** The runtime's provider factories, so `config_set` can have a `tools.providers` edit checked. */
    readonly providers?: Readonly<Record<string, ToolProviderFactory>>
    /** The runtime's media providers, so a `media` edit is checked before it is written. */
    readonly mediaProviders?: Readonly<Record<string, MediaProviderFactory>>
    /**
     * Extra protected patterns from `tools.providerConfig.protect`.
     *
     * Widening only. There is deliberately no setting that removes something from the protected set:
     * the set contains the policy file, so a setting able to unprotect it would be a setting able to
     * unprotect itself.
     */
    readonly protect?: readonly string[]
    /** Extra writable directories. Absolute, or relative to the agent directory. */
    readonly writeRoots?: readonly string[]
    /** Confine `file_read`, `glob` and `grep` to the same roots (pilot.14). Off by default. */
    readonly confineReads?: boolean
    /**
     * `confine: agent` (0.2.6): commands run inside the agent's own directory under Landlock, and
     * reads are confined as by `confineReads`. `workspace` (0.2.7) narrows commands to the workspace.
     * `true` is `agent`. Off by default.
     */
    readonly confine?: boolean | "agent" | "workspace"
    /** Under `confine`: the domains a command may reach (sandhold). Absent: any. */
    readonly network?: Network
    /** Under `confine`: what a command and everything it starts may use (sandhold). */
    readonly limits?: Limits
}

function normalise(slug: string): string {
    return slug.toLowerCase().replace(/[\s_.-]+/g, "")
}

export class SystemProvider implements ToolProvider {
    readonly id = SYSTEM_PROVIDER_ID

    /**
     * One per provider instance, and a provider instance is one per agent. Two agents in the same
     * runtime therefore never inherit each other's working directory — which they would if this were
     * module state, and which would be a surprising way to leak one agent's activity into another's.
     */
    readonly #sessions = new ShellSessions()
    readonly #tools: readonly Tool[]

    constructor(options: SystemProviderOptions) {
        const roots = resolveRoots(
            options.dir,
            options.writeRoots ?? [],
            options.confineReads === true || !!options.confine,
        )
        // 0.2.7 passed `true` here and so ran every command at `agent` scope: the workspace scope
        // reached only skill scripts, and `exec` could still read the agent's `.env`.
        const confine = options.confine
            ? confinementFor(
                  options.dir,
                  roots,
                  options.confine === "workspace" ? "workspace" : "agent",
                  options.network,
                  options.limits,
              )
            : undefined
        const shared = {
            sessions: this.#sessions,
            agentDir: options.dir,
            roots,
            ...(options.protect === undefined ? {} : { protect: options.protect }),
        }
        this.#tools = [
            execTool({
                sessions: this.#sessions,
                env: options.env,
                roots,
                ...(confine === undefined ? {} : { confine }),
            }),
            ...fileTools(shared),
            ...searchTools({ sessions: this.#sessions, roots }),
            ...configTools({
                agentDir: options.dir,
                ...(options.providers === undefined ? {} : { providers: options.providers }),
                ...(options.mediaProviders === undefined
                    ? {}
                    : { mediaProviders: options.mediaProviders }),
            }),
        ]
    }

    /**
     * Every tool this provider offers, whether or not the manifest pinned it.
     *
     * The registry uses this to tell the model what it *could* have. Bounded by construction — eight
     * entries — which is why the method is optional on `ToolProvider` rather than required: a provider
     * with twenty-five thousand tools has nothing useful to say here and omits it.
     */
    available(): Promise<readonly ToolAvailability[]> {
        return Promise.resolve(
            this.#tools.map((tool) => ({ slug: tool.spec.slug, summary: tool.spec.summary })),
        )
    }

    /**
     * Omits what it does not recognise rather than throwing, exactly like the Composio provider: the
     * registry diffs the answer against the request and names every missing slug at once with the
     * nearest match, so failing on the first would report one typo and hide the other three.
     */
    resolve(slugs: readonly string[]): Promise<readonly Tool[]> {
        const wanted = new Set(slugs.map(normalise))
        return Promise.resolve(this.#tools.filter((tool) => wanted.has(normalise(tool.spec.slug))))
    }

    /**
     * Kill anything `exec` left running in the background. Called once, from `Runtime.stop`.
     *
     * This provider is the reason `ToolProvider.stop` exists: it is the only one that owns an OS
     * process. `exec` backgrounds a command that outruns its deadline rather than discarding its
     * work — deliberate — and "left running" was `unref()` and nothing else, so the child outlived
     * the whole runtime with its output going to a temp file nobody would open. A day of test runs
     * left 33 orphaned shells, a load average of 351, and a 132-second `runtime.ready`.
     *
     * Killed by process *group*: `sh -c "a | b | c"` killed by pid orphans two of the three.
     */
    stop(): Promise<readonly string[]> {
        return Promise.resolve(reapBackgrounded())
    }

    list(): Promise<readonly string[]> {
        return Promise.resolve(this.#tools.map((tool) => tool.spec.slug))
    }
}

/** Slugs a manifest may pin from this provider. */
export const SYSTEM_TOOL_SLUGS: readonly string[] = [
    "exec",
    "file_read",
    "file_write",
    "file_edit",
    "glob",
    "grep",
    "config_read",
    "config_set",
]

/**
 * The read-only subset, for a manifest that wants an agent which can look and not touch.
 *
 * Worth naming rather than leaving people to assemble: getting it wrong by one slug is the
 * difference between an agent that can read a repository and one that can rewrite it.
 */
export const SYSTEM_READONLY_SLUGS: readonly string[] = ["file_read", "glob", "grep"]

const CONFIG_KEYS = [
    "protect",
    "writeRoots",
    "env",
    "confineReads",
    "confine",
    "network",
    "limits",
] as const

/**
 * Everything a confined command may change. `agent`: the agent's directory and the operator's
 * writeRoots. `workspace` (0.2.7): the workspace and the agent's temp (made here, since Landlock can
 * only allow a path that exists) and the writeRoots, with the agent's skills readable for their scripts.
 * Both may read the agent's own command output, whose path the model is given.
 */
export function confinementFor(
    dir: string,
    roots: Roots,
    scope: "agent" | "workspace" = "agent",
    network?: Network,
    limits?: Limits,
): Confinement {
    const agentDir = resolve(dir)
    const held = {
        ...(network === undefined ? {} : { network }),
        ...(limits === undefined ? {} : { limits }),
    }
    const output = outputDir(agentDir)
    if (scope === "agent") {
        return { agentDir, writable: [agentDir, ...roots.extra], readable: [output], ...held }
    }
    const temp = confinedTemp(agentDir)
    mkdirSync(temp, { recursive: true })
    return {
        agentDir,
        writable: [join(agentDir, "workspace"), temp, ...roots.extra],
        readable: [join(agentDir, "skills"), output],
        ...held,
    }
}

/** `network: none`, or `{allow, deny}` lists of domains in sandhold's syntax. Absent: any. */
function networkOf(value: unknown): Network | undefined {
    if (value === undefined || value === "none") return value
    const invalid = (why: string) =>
        new ConfigError({
            code: "system_config_invalid",
            message: `tools.providers.system.network ${why}.`,
            hint: 'Write network: none, or network: { allow: ["github.com", "*.npmjs.org"], deny: [...] }. Leave it out to allow every connection. Entries are names, *.name, localhost or addresses, each with an optional :port.',
            field: "tools.providers.system.network",
        })
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw invalid(`is ${JSON.stringify(value)}`)
    }
    const extra = Object.keys(value).filter((key) => key !== "allow" && key !== "deny")
    if (extra.length > 0) throw invalid(`has ${extra.join(", ")}, and takes only allow and deny`)
    const list = (key: "allow" | "deny"): string[] | undefined => {
        const entries = (value as Record<string, unknown>)[key]
        if (entries === undefined) return undefined
        if (!Array.isArray(entries) || entries.some((e) => typeof e !== "string" || e === "")) {
            throw invalid(`.${key} must be a list of domains`)
        }
        return entries as string[]
    }
    const allow = list("allow")
    if (allow === undefined) throw invalid("has no allow list")
    const deny = list("deny")
    return deny === undefined ? { allow } : { allow, deny }
}

/** Whole numbers above 0, each optional. sandhold refuses 0 the same way. */
function limitsOf(value: unknown): Limits | undefined {
    if (value === undefined) return undefined
    const invalid = (why: string) =>
        new ConfigError({
            code: "system_config_invalid",
            message: `tools.providers.system.limits ${why}.`,
            hint: `Each of ${LIMIT_KEYS.join(", ")} is optional and a whole number above 0; leave one out for no limit. They hold the command and everything it starts, together.`,
            field: "tools.providers.system.limits",
        })
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw invalid(`is ${JSON.stringify(value)}`)
    }
    const limits: Record<string, number> = {}
    for (const [key, entry] of Object.entries(value)) {
        if (!LIMIT_KEYS.includes(key as (typeof LIMIT_KEYS)[number])) {
            throw invalid(`has ${key}, which is not a limit`)
        }
        if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 1) {
            throw invalid(`.${key} is ${JSON.stringify(entry)}`)
        }
        limits[key] = entry
    }
    return limits
}

export function systemFromConfig(
    context: ToolProviderContext,
    onPolicy?: (policy: EnvPolicy, confine?: Confinement) => void,
): SystemProvider {
    const unknown = Object.keys(context.config).filter(
        (key) => !CONFIG_KEYS.includes(key as (typeof CONFIG_KEYS)[number]),
    )
    if (unknown.length > 0) {
        throw new ConfigError({
            code: "system_config_unknown",
            message: `tools.providerConfig has ${unknown.length === 1 ? "a key" : "keys"} the system provider does not read: ${unknown.join(", ")}.`,
            hint: `Accepted keys are ${CONFIG_KEYS.join(", ")} — extra paths the file tools refuse to write, and extra directories they may write. Refused rather than ignored, because a protection that looks applied and is not is worse than a rejected manifest.`,
            field: "tools.providerConfig",
        })
    }

    const protect = context.config.protect
    const writeRoots = context.config.writeRoots
    const confineReads = context.config.confineReads
    if (confineReads !== undefined && typeof confineReads !== "boolean") {
        throw new ConfigError({
            code: "system_config_invalid",
            message: "tools.providers.system.confineReads must be true or false.",
            hint: "true confines file_read, glob and grep to the agent's directory and its writeRoots; false, or leaving it out, keeps reads unconfined as before.",
            field: "tools.providers.system.confineReads",
        })
    }
    const confine = context.config.confine
    if (confine !== undefined && confine !== "agent" && confine !== "workspace") {
        throw new ConfigError({
            code: "system_config_invalid",
            message: `tools.providers.system.confine is ${JSON.stringify(confine)}; the values are agent and workspace.`,
            hint: "confine: agent runs every command inside the agent's own directory (under sandhold, or Landlock on Linux), confines reads, and scrubs the environment; confine: workspace narrows that to the agent's workspace, so its .env and channel sessions are out of reach. Leave it out for an agent that may use the whole machine.",
            field: "tools.providers.system.confine",
        })
    }
    const network = networkOf(context.config.network)
    const limits = limitsOf(context.config.limits)
    if ((network !== undefined || limits !== undefined) && confine === undefined) {
        const field = network !== undefined ? "network" : "limits"
        throw new ConfigError({
            code: "system_config_invalid",
            message: `tools.providers.system.${field} is set without confine, and only a confined command can be held to it.`,
            hint: "Add tools.providers.system.confine: agent (or workspace). network and limits are enforced by sandhold, which runs only confined commands.",
            field: `tools.providers.system.${field}`,
        })
    }
    // Confined, the environment is scrubbed unless it lists what to pass: the runtime's credentials
    // are what confinement keeps from a command, and an inherited environment would hand them over.
    const declared = envPolicy(context.config.env)
    const policy: EnvPolicy =
        confine !== undefined && declared === "inherit" ? { scrub: true, pass: [] } : declared
    const confinement =
        confine === "agent" || confine === "workspace"
            ? confinementFor(
                  context.dir,
                  resolveRoots(
                      context.dir,
                      Array.isArray(writeRoots) ? writeRoots.map(String) : [],
                      true,
                  ),
                  confine,
                  network,
                  limits,
              )
            : undefined
    // The same policy, and the same confinement, reach the skill-script runner this agent's plugin
    // setup registered.
    onPolicy?.(policy, confinement)
    return new SystemProvider({
        env: childEnv(context.env, policy),
        dir: context.dir,
        ...(context.providers === undefined ? {} : { providers: context.providers }),
        ...(context.mediaProviders === undefined ? {} : { mediaProviders: context.mediaProviders }),
        ...(Array.isArray(protect) ? { protect: protect.map((entry) => String(entry)) } : {}),
        ...(Array.isArray(writeRoots)
            ? { writeRoots: writeRoots.map((entry) => String(entry)) }
            : {}),
        ...(confineReads === true ? { confineReads: true } : {}),
        ...(confine !== undefined ? { confine } : {}),
        ...(network === undefined ? {} : { network }),
        ...(limits === undefined ? {} : { limits }),
    })
}
