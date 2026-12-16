/**
 * `confine: agent` (0.2.6): a command runs inside its own agent's directory and nowhere else.
 *
 * Several agents share one runtime on a hosted silo, all as the same user, so a plain `exec` could
 * read another agent's notes, the runtime's `store.db` (every conversation) and
 * `/proc/<runtime>/environ` (its credentials). The roots never bound `exec` because a shell string
 * carries its targets where no path check can see them; a kernel boundary can.
 *
 * **Landlock**, because it needs no privilege: the runtime runs as an ordinary user with no
 * capabilities, and Docker's default seccomp blocks the user namespaces bubblewrap would need. The
 * launcher below restricts itself (a Landlock ruleset is inherited by everything it starts, and cannot
 * be loosened), then execs the command. Allowed: the agent's own directory and its writeRoots
 * read-write, the system's programs and libraries read-only, a few devices. Everything else, the
 * other agents and the runtime's state included, is refused by the kernel. Landlock also refuses a
 * confined process access to a less-confined one, which is what keeps `/proc/<runtime>/environ`
 * closed although `/proc` itself is readable.
 *
 * Python, because Node cannot make the three syscalls and Python's `ctypes` can, and `python3` is
 * already in the image. Passed as `python3 -I -c` so there is no file to ship and `-I` ignores the
 * environment and the working directory, which belong to the agent. Linux only, like Landlock; where
 * it is missing a confined `exec` refuses rather than runs unconfined (decided 2026-11-13).
 *
 * Measured on a Docker Desktop bind mount from macOS (virtiofs): the rules did not match the agent's
 * own directory, so its own writes were refused too. That fails closed, never open. A named volume,
 * which is what a silo uses, and an ordinary Linux filesystem both behave.
 *
 * **sandhold** (Phase 45, decision 21.41) is used instead wherever it is found: it confines on macOS
 * too, holds `network` and `limits`, and on Linux gives a command the same reach as the launcher. The
 * launcher stays as Linux's fallback for a confinement with neither network nor limits.
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, statSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { type AgentFiles, BRAND, holdPlace, isLinkRefusal, plainFiles, within } from "@dispach/core"
import { spillDir } from "./paths.ts"
import { makeOutputDir, real } from "./root.ts"

/** What a confined command may read on Linux besides its own roots: the system's programs and libraries. */
const SYSTEM_READ = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt", "/proc", "/sys"]

/**
 * argv: `<rw dir>... r:<read-only dir>... -- <file> <args>...`. Exit 125 with a `dispach-confine:` line when the kernel
 * cannot confine, before anything runs. The places come as `/proc/self/fd/N` where the runtime holds them
 * (`heldPlaces`), and those descriptors are closed before the command starts.
 */
export const LAUNCHER = String.raw`
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
def die(why):
    sys.stderr.write("dispach-confine: " + why + "\n"); sys.exit(125)
abi = libc.syscall(444, None, 0, 1)
if abi < 1: die("Landlock is not available: " + os.strerror(ctypes.get_errno()))
FS = (1 << 13) - 1
if abi >= 2: FS |= 1 << 13
if abi >= 3: FS |= 1 << 14
FILE = (1 << 0) | (1 << 1) | (1 << 2) | (FS & (1 << 14))
READ = (1 << 0) | (1 << 2) | (1 << 3)
class Attr(ctypes.Structure): _fields_ = [("fs", ctypes.c_uint64)]
class Rule(ctypes.Structure):
    _pack_ = 1
    _fields_ = [("allowed", ctypes.c_uint64), ("fd", ctypes.c_int32)]
attr = Attr(FS)
rs = libc.syscall(444, ctypes.byref(attr), ctypes.sizeof(attr), 0)
if rs < 0: die("could not create a ruleset: " + os.strerror(ctypes.get_errno()))
def allow(path, rights):
    try: fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
    except OSError: return
    if not os.path.isdir(path): rights &= FILE
    rule = Rule(rights, fd)
    ok = libc.syscall(445, rs, 1, ctypes.byref(rule), 0)
    os.close(fd)
    if ok != 0: die("could not allow " + path + ": " + os.strerror(ctypes.get_errno()))
split = sys.argv.index("--")
for path in ${JSON.stringify(SYSTEM_READ)}:
    allow(path, READ)
for path in ["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/ptmx", "/dev/pts"]:
    allow(path, FS)
for path in sys.argv[1:split]: allow(path[2:], READ) if path.startswith("r:") else allow(path, FS)
if libc.prctl(38, 1, 0, 0, 0) != 0: die("could not set no_new_privs")
if libc.syscall(446, rs, 0) != 0: die("could not restrict: " + os.strerror(ctypes.get_errno()))
os.closerange(3, 256)
os.execvp(sys.argv[split + 1], sys.argv[split + 1:])
`

/**
 * What a confined command runs inside. `confine: agent`: the agent's directory and any
 * operator-granted roots. `confine: workspace` (0.2.7): only the agent's workspace and its temp, with
 * its skills readable - so the rest of the agent's directory (`.env`, `agent.yaml`, a channel's
 * session) is out of a command's reach, and an agent that holds credentials can still have a shell.
 */
export interface Confinement {
    readonly agentDir: string
    /** Core's `commandReach`: real paths, none of them inside another. */
    readonly writable: readonly string[]
    /** How the runtime opens anything these commands could have replaced with a link. */
    readonly files?: AgentFiles
    readonly readable?: readonly string[]
    /** `tools.providers.system.network`: absent, every connection is allowed, as before sandhold. */
    readonly network?: Network
    /** `tools.providers.system.limits`, passed to sandhold as they are. */
    readonly limits?: Limits
}

export type Network =
    | "none"
    | { readonly allow: readonly string[]; readonly deny?: readonly string[] }

export interface Limits {
    readonly memoryMb?: number
    readonly processes?: number
    readonly cpuSeconds?: number
    readonly wallSeconds?: number
    readonly fileSizeMb?: number
}

export const LIMIT_KEYS = [
    "memoryMb",
    "processes",
    "cpuSeconds",
    "wallSeconds",
    "fileSizeMb",
] as const

/** The agent's private temp: `TMPDIR` and `HOME`. The command's, so nothing the runtime opens is here. */
export function confinedTemp(agentDir: string): string {
    return join(agentDir, ".tmp")
}

/** Where sandhold was found, or why it was not. Looked up once, at the first confined command. */
let found: { path?: string; why: string } | null = null

/**
 * `<PREFIX>SANDHOLD` names the binary (empty turns sandhold off), then the `sandhold-<os>-<arch>`
 * package beside this one, then `PATH`. A walk of the disk, never an execution.
 */
export function findSandhold(env: NodeJS.ProcessEnv = process.env): { path?: string; why: string } {
    found ??= lookFor(env)
    return found
}

function runnable(path: string): boolean {
    try {
        const stat = statSync(path)
        return stat.isFile() && (stat.mode & 0o111) !== 0
    } catch {
        return false
    }
}

function lookFor(env: NodeJS.ProcessEnv): { path?: string; why: string } {
    const variable = `${BRAND.envPrefix}SANDHOLD`
    const named = env[variable]
    if (named === "") return { why: `${variable} is empty, which turns sandhold off` }
    if (named !== undefined) {
        return runnable(named)
            ? { path: named, why: "" }
            : { why: `${variable} names ${named}, which is not a program` }
    }
    const pkg = `sandhold-${process.platform}-${process.arch}`
    try {
        const at = createRequire(import.meta.url).resolve(`${pkg}/package.json`)
        const path = join(dirname(at), "bin", "sandhold")
        if (runnable(path)) return { path, why: "" }
    } catch {
        // Not installed: optional, and PATH may have it.
    }
    for (const dir of (env.PATH ?? "").split(delimiter)) {
        if (dir !== "" && runnable(join(dir, "sandhold"))) {
            return { path: join(dir, "sandhold"), why: "" }
        }
    }
    return { why: `sandhold is not installed (no ${pkg} package, and none on PATH)` }
}

/**
 * The sandhold settings for a confinement. Linux reads what the Python launcher lets it read, the
 * system's folders and the agent's roots; macOS keeps its tools all over the disk, so there the home
 * folder and the folder of agents are closed instead, the agent's own roots excepted. `.git/config`
 * stays writable, as under the launcher; sandhold still keeps `.git/hooks` and the shell's startup files.
 *
 * The runtime's output folders are closed, the agent's own excepted for reading: macOS reads the temp
 * directory by default, and an operator's writeRoots may cover it. Landlock only adds, so under the
 * Python launcher such a writeRoot does open them to a command.
 */
export function sandholdSettings(
    confinement: Confinement,
    platform: string = process.platform,
    // HOME first, as Node reads it; Bun's homedir() keeps the value it started with.
    home: string = process.env.HOME || homedir(),
): Record<string, unknown> {
    const agentDir = real(confinement.agentDir)
    const open = confinement.writable.some((root) => within(agentDir, root))
    // Inside a wider write root, the agent's directory is not one itself, and macOS needs it named.
    const readable = [
        ...(open && platform !== "linux" && !confinement.writable.includes(agentDir)
            ? [agentDir]
            : []),
        ...(confinement.readable ?? []),
    ]
    const network = confinement.network
    return {
        denyRead:
            platform === "linux"
                ? ["/"]
                : [home, dirname(agentDir), spillDir(), ...(open ? [] : [agentDir])],
        read: platform === "linux" ? [...SYSTEM_READ, ...readable] : readable,
        write: confinement.writable,
        denyWrite: [spillDir()],
        allowGitConfig: true,
        network:
            network === undefined
                ? "any"
                : network === "none"
                  ? "none"
                  : { allowedDomains: network.allow, deniedDomains: network.deny ?? [] },
        ...(confinement.limits === undefined ? {} : { limits: confinement.limits }),
    }
}

/**
 * The places as a sandbox is given them, at each command. Each is first followed by the agent's own
 * rule, so one a command has since replaced with a link out is refused. On Linux each is then held open
 * and named as `/proc/self/fd/N`, the descriptor the child gets at N (from 3), so a link swapped in
 * after this is not followed: another agent's write root can contain this one's, and its commands can
 * replace it. A readable place that now leads out is left out, as the skills loader has said already.
 * Without `/proc` (macOS) the real paths are given, and the swap after this check remains.
 */
function heldPlaces(confinement: Confinement): {
    readonly confinement: Confinement
    readonly held: readonly number[]
} {
    const files = confinement.files ?? plainFiles
    const held: number[] = []
    const named = (path: string): string[] => {
        const real = files.real(path)
        const fd = holdPlace(real)
        if (fd === undefined) return process.platform === "linux" ? [] : [real]
        held.push(fd)
        return [`/proc/self/fd/${2 + held.length}`]
    }
    try {
        const writable = confinement.writable.flatMap(named)
        const readable = (confinement.readable ?? []).flatMap((path) => {
            try {
                return named(path)
            } catch (error) {
                if (isLinkRefusal(error)) return []
                throw error
            }
        })
        return { confinement: { ...confinement, writable, readable }, held }
    } catch (error) {
        for (const fd of held) closeSync(fd)
        throw error
    }
}

/**
 * `file args` wrapped in sandhold where it is found, in the Python launcher otherwise. The settings
 * file is named by its content and kept where the runtime writes and a confined command cannot.
 * `held` go to the child from descriptor 3 on, and the caller closes them once it has started.
 */
export async function confinedCommand(
    confinement: Confinement,
    file: string,
    args: readonly string[],
): Promise<{ file: string; args: string[]; held: readonly number[] }> {
    const sandhold = findSandhold().path
    // Held only after the settings folder is made, so nothing below can leave one open.
    if (sandhold !== undefined) await makeOutputDir()
    const { confinement: given, held } = heldPlaces(confinement)
    if (sandhold !== undefined) {
        try {
            const settings = JSON.stringify(sandholdSettings(given))
            const name = createHash("sha256").update(settings).digest("hex").slice(0, 16)
            const path = join(spillDir(), `sandhold-${name}.json`)
            await writeFile(path, settings, { mode: 0o600 })
            return { file: sandhold, args: ["--settings", path, "--", file, ...args], held }
        } catch (error) {
            for (const fd of held) closeSync(fd)
            throw error
        }
    }
    return {
        file: "python3",
        args: [
            "-I",
            "-c",
            LAUNCHER,
            ...given.writable,
            ...(given.readable ?? []).map((path) => `r:${path}`),
            "--",
            file,
            ...args,
        ],
        held,
    }
}

let support: string | undefined | null = null

/**
 * Why this confinement cannot be applied here, or undefined when it can. sandhold, where found, says
 * itself when the kernel falls short (exit 125 and a `sandhold:` line). Without it Linux has the Python
 * launcher, which holds the filesystem and neither the network nor limits.
 */
export function confineUnsupported(confinement?: Confinement): string | undefined {
    const sandhold = findSandhold()
    if (sandhold.path !== undefined) return undefined
    if (confinement?.network !== undefined || confinement?.limits !== undefined) {
        return `its network or limits need sandhold, and ${sandhold.why}`
    }
    if (support !== null) return support
    if (process.platform !== "linux") {
        support = `this runs on ${process.platform}, where only sandhold can confine a command, and ${sandhold.why}`
        return support
    }
    const probe = spawnSync(
        "python3",
        ["-I", "-c", "import ctypes;l=ctypes.CDLL(None);print(l.syscall(444,None,0,1))"],
        { encoding: "utf8", timeout: 5_000 },
    )
    const abi = Number(probe.stdout?.trim())
    support =
        probe.error !== undefined
            ? `python3 could not be started (${probe.error.message})`
            : Number.isInteger(abi) && abi >= 1
              ? undefined
              : "the kernel has no Landlock, or it is switched off"
    return support
}

/** For tests: forget the cached answers. */
export function resetConfineSupport(): void {
    support = null
    found = null
}
