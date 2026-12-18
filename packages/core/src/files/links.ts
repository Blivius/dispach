/**
 * Where a path really leads, and where an agent's commands can write.
 *
 * Several agents share one runtime. With `tools.providers.system.confine` a command is held to its own
 * agent's directory, but the runtime is not, so a command that replaces one of its own files with a link
 * makes the runtime open another agent's. The rule that stops it (`agent-files.ts` applies it): a link
 * that sits where a command can write is followed only to another such place. Any other link was made by a
 * person and is trusted.
 */

import { readlinkSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { linkLeadsOutside, linkUnresolved } from "../errors.ts"
import type { ProviderFields } from "../manifest/providers.ts"

/** Links followed before giving up, as on Linux: past it the kernel refuses the path as well. */
const MAX_LINKS = 40

/** The folder the file tools work in, under the agent's directory. */
const WORKSPACE = "workspace"
/** A confined command's `TMPDIR` and `HOME`, under the agent's directory. */
const TEMP = ".tmp"

/** Where an agent's commands can write. Fixed when the manifest loads. */
export interface Reach {
    /** `confine: agent` or `confine: workspace`. */
    readonly scope: "agent" | "workspace"
    /**
     * Real paths. None lies inside another, and none was reached through a link a command could
     * replace, so a command cannot move one of them. Hand these to a sandbox, never the configured ones.
     */
    readonly places: readonly string[]
}

export interface Followed {
    /** The absolute path with every link followed, the part that does not exist kept as written. */
    readonly real: string
    /** Every link met on the way, each by its own real path. */
    readonly links: readonly string[]
}

/**
 * Not `realpath`, which fails on a path that is about to be created, and that is the one a write has to
 * check. One name at a time, as the kernel does it, because a dangling link is also followed: writing
 * through it creates its target. And `..` inside a link means the parent of where the link leads, so it
 * cannot be collapsed as text.
 *
 * Throws when it cannot tell. The kernel walks the short path as written and may still arrive where this
 * could not follow, so a guess would be a check on a different file than the one opened. The two ways
 * there need no luck: links whose targets add up to more than the system's path limit, and a target
 * that is not valid UTF-8, which is changed on its way into a string.
 */
export function follow(path: string): Followed {
    const rest = (isAbsolute(path) ? path : resolve(path)).split(sep)
    const links: string[] = []
    let at: string = sep
    while (rest.length > 0) {
        const next = join(at, rest.shift() ?? "")
        let target: string
        try {
            target = readlinkSync(next)
        } catch (cause) {
            const code = (cause as NodeJS.ErrnoException).code ?? String(cause)
            // Not a link (EINVAL), or not there yet. Any other answer leaves it unknown.
            if (code !== "EINVAL" && code !== "ENOENT" && code !== "ENOTDIR") {
                throw linkUnresolved(path, code)
            }
            at = next
            continue
        }
        if (target.includes("�")) throw linkUnresolved(path, "a link is not valid UTF-8")
        links.push(next)
        if (links.length > MAX_LINKS) throw linkUnresolved(path, "too many links")
        if (isAbsolute(target)) at = sep
        rest.unshift(...target.split(sep))
    }
    return { real: at, links }
}

/** Where a path leads, links followed. Whether it may lead there is `AgentFiles.real`. */
export function leadsTo(path: string): string {
    return follow(path).real
}

/** Is `absolute` inside `root`, counting the root itself? */
export function within(absolute: string, root: string): boolean {
    if (absolute === root) return true
    const rel = relative(root, absolute)
    return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)
}

const under = (path: string, places: readonly string[]) =>
    places.some((place) => within(path, place))

/**
 * The rule, after the caller's own `check` of where the path leads. Returns that place and whether commands
 * can write there.
 */
export function settle(
    path: string,
    reach: Reach | undefined,
    check?: (real: string) => void,
): { real: string; inside: boolean } {
    const { real, links } = follow(path)
    check?.(real)
    if (reach === undefined) return { real, inside: false }
    const inside = under(real, reach.places)
    const planted = links.findLast((link) => under(link, reach.places))
    if (planted !== undefined && !inside) throw refused(planted, real)
    return { real, inside }
}

function refused(link: string, target: string) {
    let folder = dirname(target)
    try {
        if (statSync(target).isDirectory()) folder = target
    } catch {
        // Nothing there, or not ours to look at. Its folder is still the one to name.
    }
    return linkLeadsOutside(link, target, folder)
}

/** The system provider's own settings, from `tools.providers.system` or the older scalar. */
export function systemConfig(tools: ProviderFields): Readonly<Record<string, unknown>> | undefined {
    const named = tools.providers?.system
    if (named !== undefined) return named
    return tools.provider === "system" ? tools.providerConfig : undefined
}

/**
 * Where this agent's commands can write, from the system provider's settings: undefined when `confine`
 * is not set. `tools-system` gives its sandbox these same places.
 *
 * A value that is not one of the two is refused by the provider; here it counts as `agent`.
 *
 * A root inside another place is left out, because it is writable already and a command could replace it
 * with a link. One that such a link already leads outside fails, as does `workspace/` under
 * `confine: agent`: taken as a root it would open whatever the link names.
 */
export function commandReach(
    config: Readonly<Record<string, unknown>> | undefined,
    dir: string,
): Reach | undefined {
    if (config === undefined || config.confine === undefined) return undefined
    const scope = config.confine === "workspace" ? "workspace" : "agent"
    const base = resolve(dir)
    const extra = Array.isArray(config.writeRoots) ? config.writeRoots.map(String) : []
    const roots = [
        ...(scope === "agent" ? [base] : [join(base, WORKSPACE), join(base, TEMP)]),
        ...extra.map((root) => resolve(base, root)),
    ].map(follow)

    const all = roots.map((root) => root.real)
    const planted = (root: Followed) => root.links.findLast((link) => under(link, all))
    const fixed = roots.filter((root) => planted(root) === undefined).map((root) => root.real)
    for (const root of roots) {
        const link = planted(root)
        if (link !== undefined && !under(root.real, fixed)) throw refused(link, root.real)
    }
    const places = fixed.filter(
        (place, at) =>
            !fixed.some(
                (other, i) => i !== at && within(place, other) && (place !== other || i < at),
            ),
    )
    const reach: Reach = { scope, places }
    settle(join(base, WORKSPACE), reach)
    return reach
}
