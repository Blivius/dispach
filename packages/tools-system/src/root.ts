/**
 * Where the agent is allowed to change things.
 *
 * Protected paths (`protect.ts`) answer "which files are never writable". This answers the opposite
 * and more useful question: **which files are writable at all.** A deny list has to anticipate every
 * path worth protecting; a root has to anticipate nothing, because everything outside it is refused
 * by default and the list of exceptions is written by a person.
 *
 * ## The default is the workspace, not the agent directory
 *
 * `<agentDir>/workspace` — the directory the agent's own files already live in. An agent asked to
 * "save a summary" writes it beside its notes rather than into whatever directory the process happened
 * to start in, and an agent that has misunderstood a request cannot damage anything a person cares
 * about while misunderstanding it.
 *
 * A manifest with no `workspace/` falls back to the agent's own directory, because refusing every
 * write on a layout the runtime supports would be a worse answer than a narrower root.
 *
 * ## How a person opens it up
 *
 * `tools.providerConfig.writeRoots` — absolute paths, or paths relative to the agent directory. That
 * *is* "the user named where it may operate": it is in the manifest, in the file they read to
 * understand their agent, and it took a deliberate edit. Nothing the model says at runtime can add
 * one, which is the property that makes the default worth having.
 *
 * ## What this does not cover, said plainly
 *
 * **`exec` is not confined by it, and cannot be.** `sh -c "echo x > ~/notes"` carries its target
 * inside a string no path check can see; all this can do is decide where the shell *starts*. An agent
 * that pins `exec` has been granted the machine, and the roots below then apply only to the file
 * tools. That is a real reduction for a read-only or file-only agent and close to decorative for a
 * shell one — worth saying rather than leaving to be discovered.
 *
 * Reads are deliberately **not** confined. Being pointed at a project and asked about it is the
 * ordinary case, credentials are already refused everywhere by `protect.ts`, and a runtime that could
 * not read outside one directory would be answering a different question than the one anyone asked.
 */

import { createHash } from "node:crypto"
import { existsSync, readlinkSync } from "node:fs"
import { lstat, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { JsonSchemaNode, ToolSpec } from "@dispach/core"
import { execOutputUnsafe, fileLinkUnresolved, fileReadOutsideRoot } from "./errors.ts"
import { spillDir } from "./paths.ts"

/**
 * Expand a leading `~` before anything compares the path to a root.
 *
 * Not a convenience. `~/sample/x.txt` is not absolute, so without this it resolved *against the
 * workspace* and created a directory literally named `~` inside it — a silently wrong location that
 * passes every confinement check. Expanded, it is the home directory, is outside the root, and is
 * refused by name. A model that writes `~` means the home directory and should be told it cannot have
 * it, not quietly given somewhere else.
 */
export function expandTilde(path: string): string {
    if (path === "~") return homedir()
    return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path
}

/** The subdirectory a workspace lives in, relative to the agent's own directory. */
export const WORKSPACE_DIR = "workspace"

export interface Roots {
    /** Where a relative path resolves and where writes are confined. Absolute. */
    readonly primary: string
    /** Additional writable roots from the manifest. Absolute. */
    readonly extra: readonly string[]
    /**
     * Reads confined to the same roots (pilot.14, `tools.providers.system.confineReads`). Off, a read
     * may go anywhere but a secret, as it always could; on, another agent's notes in the same silo
     * are out of reach too. `exec` is not bound by it, which its description says.
     */
    readonly confineReads: boolean
    /**
     * Where `primary` and `extra` really are, links followed, and what a path is compared with. Fixed
     * when the roots are resolved: a shell confined to the agent's directory can replace `workspace/`
     * with a link, and following that one later would make its target a root.
     */
    readonly real: readonly string[]
    /** Where this agent's command output is kept, readable besides the roots. Only with confined reads. */
    readonly output?: string
}

/**
 * One agent's own folder for command output, beside every other agent's. The runtime writes here
 * unconfined, so it is never a place a confined command can write: one that could would replace the
 * folder with a link and choose which file the runtime opens next.
 */
export function outputDir(agentDir: string): string {
    const name = createHash("sha256")
        .update(real(resolve(agentDir)))
        .digest("hex")
        .slice(0, 16)
    // The last name stays as it is, so `makeOutputDir` sees a link there and refuses it.
    return join(real(spillDir()), name)
}

/**
 * Make the folder a command's output goes to: the agent's own where it has one, else the shared one.
 * Its path can be guessed and the temp directory may be open to every user, so what is already there is
 * used only when nobody else could have made it or can write in it.
 */
export async function makeOutputDir(own?: string): Promise<string> {
    for (const dir of own === undefined ? [spillDir()] : [spillDir(), own]) {
        try {
            await mkdir(dir, { recursive: true, mode: 0o700 })
        } catch (cause) {
            throw execOutputUnsafe(dir, String(cause))
        }
        const found = await lstat(dir)
        if (!found.isDirectory()) throw execOutputUnsafe(dir, "it is a link, not a folder")
        if (found.uid !== process.geteuid?.()) throw execOutputUnsafe(dir, "another user owns it")
        if ((found.mode & 0o022) !== 0) throw execOutputUnsafe(dir, "other users can write in it")
    }
    return own ?? spillDir()
}

/**
 * Resolve the roots for an agent.
 *
 * `existsSync` rather than a promise because provider construction is synchronous, and because the
 * answer cannot change while the process lives: a `workspace/` created later does not retroactively
 * become the root of a session already running under a different one.
 */
export function resolveRoots(
    agentDir: string,
    writeRoots: readonly string[] = [],
    confineReads = false,
): Roots {
    const base = resolve(agentDir)
    const workspace = resolve(base, WORKSPACE_DIR)
    const primary = existsSync(workspace) ? workspace : base
    const extra = writeRoots.map((entry) =>
        isAbsolute(entry) ? resolve(entry) : resolve(base, entry),
    )
    return {
        primary,
        extra,
        confineReads,
        real: [primary, ...extra].map(real),
        ...(confineReads ? { output: outputDir(base) } : {}),
    }
}

/** Links followed before giving up, as on Linux: past it the kernel refuses the path as well. */
const MAX_LINKS = 40

/**
 * An absolute path with its symlinks followed, the part that does not exist yet kept as written.
 *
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
export function leadsTo(path: string): string {
    const rest = path.split(sep)
    let at: string = sep
    let links = 0
    while (rest.length > 0) {
        const next = join(at, rest.shift() ?? "")
        let target: string
        try {
            target = readlinkSync(next)
        } catch (cause) {
            const code = (cause as NodeJS.ErrnoException).code ?? String(cause)
            // Not a link (EINVAL), or not there yet. Any other answer leaves it unknown.
            if (code !== "EINVAL" && code !== "ENOENT" && code !== "ENOTDIR") {
                throw fileLinkUnresolved(path, code)
            }
            at = next
            continue
        }
        if (target.includes("\ufffd")) throw fileLinkUnresolved(path, "a link is not valid UTF-8")
        links += 1
        if (links > MAX_LINKS) throw fileLinkUnresolved(path, "too many links")
        if (isAbsolute(target)) at = sep
        rest.unshift(...target.split(sep))
    }
    return at
}

/**
 * `leadsTo`, or the path as written when that cannot be followed. Only for a path nobody has to be
 * stopped at: one a person configured, or one that is shown. A check on the model's path uses `leadsTo`.
 */
export function real(path: string): string {
    try {
        return leadsTo(path)
    } catch {
        return path
    }
}

/**
 * Refuse a read outside the roots when reads are confined, the agent's own command output excepted.
 * Both sides are real paths: a symlink inside the workspace that points at another agent's directory
 * is that directory, and macOS's `/var` → `/private/var` would otherwise refuse every path under a
 * temp root.
 */
export function assertReadable(absolute: string, roots: Roots): void {
    if (!roots.confineReads || isWritable(absolute, roots)) return
    if (roots.output !== undefined && within(leadsTo(absolute), roots.output)) return
    throw fileReadOutsideRoot(absolute, writable(roots))
}

/** Is `absolute` inside `root`, counting the root itself? */
export function within(absolute: string, root: string): boolean {
    if (absolute === root) return true
    const rel = relative(root, absolute)
    return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)
}

/** Every writable root, primary first — the order the refusal message lists them in. */
export function writable(roots: Roots): readonly string[] {
    return [roots.primary, ...roots.extra]
}

/** True when what this path leads to, links followed, is inside a writable root. */
export function isWritable(absolute: string, roots: Roots): boolean {
    const target = leadsTo(absolute)
    return roots.real.some((root) => within(target, root))
}

/**
 * The sentence every path-taking argument carries, naming the actual directory.
 *
 * Enforcement without instruction is what produced the failure this exists to stop. The tools were
 * confined and the model was never told where it worked — so asked to "create a sample folder" it
 * chose the home directory, which is where a person would put one, and nothing in its context
 * suggested otherwise. A refusal it did not expect is a worse experience than a default it knew.
 *
 * On every argument rather than stated once, because the reminder has to be next to the decision. A
 * small model reads the field it is about to fill in, not the paragraph above the catalogue — the same
 * reasoning that keeps `whenNotToUse` on each tool instead of in a preamble. It costs a few tokens per
 * tool and it is fixed at load, so it stays inside the cache-stable prefix.
 */
export function whereYouWork(roots: Roots, mode: "write" | "read" | "shell"): string {
    const extra = roots.extra.length === 0 ? "" : ` Also writable: ${roots.extra.join(", ")}.`
    if (mode === "read") {
        return roots.confineReads
            ? ` Relative paths are resolved against ${roots.primary}. Only ${writable(roots).join(", ")} and the output files exec names can be read; anything elsewhere is refused.`
            : ` Relative paths are resolved against ${roots.primary}. Reading elsewhere is allowed — give an absolute path for it.`
    }
    if (mode === "write") {
        return ` You work in ${roots.primary}. A relative path lands there, and that is where anything you create belongs unless the person names somewhere else. Writing anywhere else is refused.${extra}`
    }
    // The shell gets a *different* sentence, and the difference is the point. Telling it that writing
    // outside the workspace "is refused" would be a lie — a command carries its target inside a string
    // no path check can look inside, and the model would discover that by succeeding. A prompt that
    // claims a guarantee the runtime does not provide is worse than one that claims none.
    return ` Every command starts in ${roots.primary}, and that is where anything you create belongs unless the person names somewhere else. Nothing stops a command from leaving it, so this one is on you: use a relative path, and do not reach for ~ or an absolute path outside it on your own initiative.${extra}`
}

/**
 * Copy a spec with the working directory named in the arguments that take a path.
 *
 * The specs are module constants so they can be asserted without building a provider; the directory is
 * only known per agent. Rewriting on construction keeps both.
 */
export function locate(
    spec: ToolSpec,
    roots: Roots,
    fields: readonly string[],
    mode: "write" | "read" | "shell" = spec.mutating ? "write" : "read",
): ToolSpec {
    const properties: Record<string, JsonSchemaNode> = { ...spec.parameters.properties }
    for (const field of fields) {
        const node = properties[field]
        if (node === undefined) continue
        properties[field] = {
            ...node,
            description: `${node.description ?? ""}${whereYouWork(roots, mode)}`,
        }
    }
    return { ...spec, parameters: { ...spec.parameters, properties } }
}
