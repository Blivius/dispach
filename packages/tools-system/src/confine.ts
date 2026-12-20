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
 */

import { spawnSync } from "node:child_process"
import { closeSync } from "node:fs"
import { join } from "node:path"
import { type AgentFiles, holdPlace, isLinkRefusal, plainFiles } from "@dispach/core"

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
    _layout_ = "ms"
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
}

/** The agent's private temp: `TMPDIR` and `HOME`. The command's, so nothing the runtime opens is here. */
export function confinedTemp(agentDir: string): string {
    return join(agentDir, ".tmp")
}

/**
 * The places as the launcher is given them, at each command. Each is first followed by the agent's own
 * rule, so one a command has since replaced with a link out is refused. On Linux each is then held open
 * and named as `/proc/self/fd/N`, the descriptor the child gets at N (from 3), so a link swapped in
 * after this is not followed: another agent's write root can contain this one's, and its commands can
 * replace it. A readable place that now leads out is left out, as the skills loader has said already.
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
 * `file args` wrapped in the Python Landlock launcher. `held` go to the child from descriptor 3 on,
 * and the caller closes them once it has started.
 */
export function confinedCommand(
    confinement: Confinement,
    file: string,
    args: readonly string[],
): { file: string; args: string[]; held: readonly number[] } {
    const { confinement: given, held } = heldPlaces(confinement)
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

/** Why confinement cannot be applied here, or undefined when it can. Checked once per process. */
export function confineUnsupported(): string | undefined {
    if (support !== null) return support
    if (process.platform !== "linux") {
        support = `this runs on ${process.platform}, and Landlock is Linux-only`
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

/** For tests: forget the cached answer. */
export function resetConfineSupport(): void {
    support = null
}
