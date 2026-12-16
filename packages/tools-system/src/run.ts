/**
 * Starting a command, waiting for it, and stopping it — the part that touches the operating system.
 *
 * ## Output goes to a file, never through a pipe
 *
 * The child's stdout and stderr are both handed the same open file descriptor, so it writes straight
 * to disk and this process never buffers a byte of it. Three things fall out of that, and each one
 * was a design problem before it was a consequence:
 *
 * - **Memory is bounded by construction.** A command printing a gigabyte costs nothing here; only the
 *   preview is ever read back.
 * - **Backgrounding actually works.** A child whose output is piped to us dies of `EPIPE` the moment
 *   we stop reading, so "background it instead of killing it" is not implementable over pipes. With a
 *   file it is `unref()` and nothing else.
 * - **Interleaving is preserved.** One descriptor for both streams means the file holds them in the
 *   order they were written, which is the order a person would have seen at a terminal. The cost is
 *   that the two are no longer distinguishable, and that is the right trade: a compiler's error is
 *   useless without the line of output it refers to.
 *
 * ## The status descriptor
 *
 * A second, tiny file receives the exit code and the final working directory, written by the wrapper
 * after the command finishes. The shell gets it as an open descriptor, never as a path: this process is
 * not confined, so a path the command can write is one it can turn into a link to any file this process
 * can. It exists because neither can be trusted from the spawn alone:
 *
 * - Under `pty: true` the command runs beneath `script`, whose own exit status is not the command's
 *   on every platform. A wrong exit code is a *silent* wrong answer — a failed build reported as
 *   green — so it is read from the shell that ran the command rather than inferred from the wrapper.
 * - `cd` changes a directory this process cannot see. Carrying it forward is what makes a sequence of
 *   calls behave like a session (see `session.ts`), and the only way to learn it is to ask the shell.
 *
 * ## Process groups
 *
 * Every child is spawned `detached`, which makes it a process-group leader. That is not about
 * outliving this process — it is what makes `kill(-pid)` reach the whole tree. `sh -c "a | b | c"`
 * killed by pid leaves `b` and `c` running; killed by group, nothing survives.
 */

import { type ChildProcess, spawn } from "node:child_process"
import { closeSync, readSync } from "node:fs"
import { isAbsolute } from "node:path"
import { plainFiles, subcommands } from "@dispach/core"
import { type Confinement, confinedCommand, confinedTemp } from "./confine.ts"
import { execPtyUnavailable, execSpawnFailed, execTooManyBackground } from "./errors.ts"

export type RunEnding = "finished" | "backgrounded" | "killed"

/**
 * Every child left running past its deadline, so shutdown can reach it.
 *
 * Backgrounding is deliberate — a long build becomes something to check back on rather than work
 * thrown away at 120 seconds — but "left running" was implemented as `unref()` and nothing else, so
 * the child outlived not just the turn but the entire runtime, with its output going to a temp file
 * nobody would ever open again.
 *
 * The cost was measured rather than imagined. One test backgrounded `while true; do :; done` and did
 * not clean up; a day of test runs left **33 orphaned shells** at ~23% CPU each, a load average of
 * **351**, and a `runtime.ready` that took **132 seconds** — the boot budget this project exists to
 * defend, blown by the runtime's own litter, on a machine where nothing was obviously wrong.
 *
 * Module-level rather than per-provider because the spawn happens here and a registry the spawner
 * cannot reach is a registry with a hole in it.
 */
const BACKGROUNDED = new Map<number, { command: string; since: number; outPath: string }>()

/**
 * How many may be running at once, per process.
 *
 * A cap rather than trust: a model in a retry loop can background a command per step, and the
 * failure is invisible until the fans come on. Exceeding it is a loud refusal naming what is already
 * running, which is far better than the thirty-third silent success.
 */
export const MAX_BACKGROUNDED = 8

/** What is still running, newest first. For the refusal message and for `stop`. */
export function backgroundedCommands(): readonly {
    pid: number
    command: string
    since: number
    outPath: string
}[] {
    return [...BACKGROUNDED.entries()]
        .map(([pid, entry]) => ({ pid, ...entry }))
        .sort((a, b) => b.since - a.since)
}

/**
 * Kill every backgrounded child's process **group** and forget it. Returns what it reached.
 *
 * By group, not by pid: `sh -c "a | b | c"` killed by pid orphans two of the three. Called from the
 * system provider's `stop`, which `Runtime.stop` calls — the seam that did not exist when the
 * orphans accumulated.
 */
export function reapBackgrounded(): readonly string[] {
    const reaped: string[] = []
    for (const [pid, entry] of BACKGROUNDED) {
        try {
            process.kill(-pid, "SIGTERM")
            reaped.push(`${pid} (${entry.command})`)
        } catch {
            // Already gone, which is the outcome being asked for. Still dropped from the map.
        }
    }
    BACKGROUNDED.clear()
    return reaped
}

/** Drop entries whose process has exited, so the cap counts what is actually running. */
function forgetDead(): void {
    for (const pid of [...BACKGROUNDED.keys()]) {
        try {
            // Signal 0 tests for existence without delivering anything.
            process.kill(pid, 0)
        } catch {
            BACKGROUNDED.delete(pid)
        }
    }
}

export interface RunRequest {
    readonly command: string
    readonly cwd: string
    readonly env: Readonly<Record<string, string | undefined>>
    /** After this, the command is either backgrounded or killed — never silently waited on. */
    readonly timeoutMs: number
    readonly pty: boolean
    /** Detach as soon as it is clear the command started, rather than waiting for it. */
    readonly background: boolean
    readonly signal: AbortSignal
    /** Merged stdout and stderr. */
    readonly outPath: string
    /**
     * Run inside the agent's own directory under sandhold or Landlock (`confine.ts`). `TMPDIR` and `HOME` move
     * to its private temp; `outPath` must be somewhere the command cannot write.
     */
    readonly confine?: Confinement
}

export interface RunResult {
    readonly ending: RunEnding
    /** From the status where the shell wrote one, from the spawn otherwise. Absent when nothing waited. */
    readonly code?: number
    readonly killedBy?: string
    readonly cwdAfter?: string
    readonly pid?: number
}

/** Long enough for a command that cannot start to say so, short enough to feel immediate. */
const BACKGROUND_GRACE_MS = 250

/** Between asking a process group to stop and insisting. */
const KILL_GRACE_MS = 2_000

/**
 * Commands that are killed at the deadline rather than backgrounded.
 *
 * Not a risk list — a *pointlessness* list. Every entry either has nothing to gain from continuing
 * (`sleep`) or is hanging precisely because it wants an answer from a person: git waiting on
 * credentials or an editor, ssh on a passphrase, sudo on a password. Detaching one of those leaves an
 * invisible process holding a lock or a terminal, waiting for input that can no longer arrive.
 */
const NEVER_BACKGROUNDED = new Set(["sleep", "git", "ssh", "scp", "sudo", "su", "doas"])

/** The command word, ignoring `VAR=value` prefixes and any path leading to the binary. */
function headWord(fragment: string): string {
    for (const word of fragment.split(/\s+/)) {
        if (/^[A-Za-z_]\w*=/.test(word)) continue
        return word.replace(/^.*\//, "").toLowerCase()
    }
    return ""
}

/**
 * Whether an over-running command should be left to finish instead of killed.
 *
 * Read the same way a policy rule is read — every fragment must qualify — because
 * `npm ci && git push` is not backgroundable just because its first half is.
 */
export function backgroundable(command: string): boolean {
    const fragments = subcommands(command)
    if (fragments.length === 0) return false
    return fragments.every((fragment) => !NEVER_BACKGROUNDED.has(headWord(fragment)))
}

/** POSIX single-quoting: everything is literal inside, and `'` closes, escapes, and reopens. */
function shellQuote(value: string): string {
    return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * What runs the command, its first argument, and then reports on it in two lines.
 *
 * An argument rather than text pasted in here, because one argument is limited to 128 KB on Linux and
 * quoting makes a command longer. And `eval` because the command is written by a model and may
 * legitimately end in a comment, a background `&`, or a here-document, all of which a wrapper that
 * appends to it would break. `3>&-` closes the status for the command alone, so an `exec 3>notes.txt`
 * of its own cannot send our two lines into that file.
 *
 * To do that, the shell keeps 3 open as 10 until `eval` returns. In bash (`/bin/sh` on macOS) a command
 * can name 10, and its own `exec 10>file` would then be the status, so there the status moves to 199
 * first. Programs the command starts inherit that one; all they can do with it is misreport the command.
 *
 * `$?` is captured on the very next line, before anything else can overwrite it, and re-raised at the
 * end so the spawn's own exit status stays truthful for the non-pty path.
 */
export const WRAPPER = [
    "__command=$1; shift; __status=3",
    // `true` first: a failed `exec` would end the shell, and the command would never run.
    `if [ -n "$BASH_VERSION" ] && { true >&3; } 2>/dev/null; then __status=199; exec 199>&3 3>&-; fi`,
    `eval "$__command" 3>&-`,
    "__code=$?",
    `{ { printf '%s\\n' "$__code"; pwd; } >&"$__status"; } 2>/dev/null`,
    "exit $__code",
].join("\n")

/**
 * Confined, the status arrives as stdin and moves to 3 here: sandhold lets nothing above 2 through to a
 * command on Linux, so that no file its caller holds open escapes the sandbox.
 */
const STATUS_FROM_STDIN = 'exec 3<&0 </dev/null; exec "$@"'

/**
 * How to run a command in the wrapper, with or without a terminal.
 *
 * A pty needs a native module or a helper binary, and `script` is the helper every Unix already has.
 * Its two calling conventions differ, which is the whole reason this is a function: util-linux takes
 * the command as a string after `-c`, which is the one place it has to be quoted; BSD (and therefore
 * macOS) takes it as trailing argv.
 *
 * `SHELL` is forced to `/bin/sh` for the pty path: util-linux `script` hands its command string to
 * `$SHELL`, and an interactive user's fish or zsh would parse it under different rules than the one
 * the wrapper was written for.
 */
export function commandLine(
    command: string,
    pty: boolean,
    platform: string = process.platform,
): { file: string; args: string[]; env: Record<string, string> } {
    const args = ["-c", WRAPPER, "/bin/sh", command]
    if (!pty) return { file: "/bin/sh", args, env: {} }
    if (platform === "linux") {
        return {
            file: "script",
            args: ["-qec", ["/bin/sh", ...args].map(shellQuote).join(" "), "/dev/null"],
            env: { SHELL: "/bin/sh" },
        }
    }
    return {
        file: "script",
        args: ["-q", "/dev/null", "/bin/sh", ...args],
        env: { SHELL: "/bin/sh" },
    }
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid
    if (pid === undefined) return
    try {
        // Negative pid means the group. `detached: true` at spawn is what makes the group exist.
        process.kill(-pid, signal)
    } catch {
        // ESRCH — it is already gone, which is the outcome that was being asked for.
    }
}

/** More than an exit code and the longest path. What a command may have added is not read into memory. */
const STATUS_BYTES = 8_192

/**
 * Exit code and final directory, as the wrapper left them. Empty means it never got there — `exec`,
 * `exit`, or a fatal signal — and the spawn's own exit code is used, which is right in exactly those cases.
 * Anything else is not the wrapper's, and a directory read from it would fail the next call.
 */
export async function readStatus(status: {
    readonly fd: number
}): Promise<{ code?: number; cwd?: string }> {
    const buffer = Buffer.alloc(STATUS_BYTES)
    const bytesRead = readSync(status.fd, buffer, 0, STATUS_BYTES, 0)
    const [first, second] = buffer.toString("utf8", 0, bytesRead).split("\n")
    if (!/^\d+$/.test(first ?? "")) return {}
    const cwd = second?.trim() ?? ""
    return { code: Number(first), ...(isAbsolute(cwd) ? { cwd } : {}) }
}

export async function runCommand(request: RunRequest): Promise<RunResult> {
    // Counted before spawning, and dead entries dropped first so the number is what is *running*
    // rather than what was ever started. A model in a retry loop can background one per step, and
    // that failure is invisible until the fans come on — thirty-three of them took one machine to a
    // load average of 351.
    forgetDead()
    if (BACKGROUNDED.size >= MAX_BACKGROUNDED) {
        throw execTooManyBackground(backgroundedCommands().map((entry) => entry.command))
    }

    const line = commandLine(request.command, request.pty)
    const { file, args, held } =
        request.confine === undefined
            ? { ...line, held: [] }
            : await confinedCommand(request.confine, "/bin/sh", [
                  "-c",
                  STATUS_FROM_STDIN,
                  "sh",
                  line.file,
                  ...line.args,
              ])
    try {
        return await prepared(request, file, args, held, line.env)
    } finally {
        for (const fd of held) closeSync(fd)
    }
}

/** The output and status files opened, and the command run on them. */
async function prepared(
    request: RunRequest,
    file: string,
    args: readonly string[],
    held: readonly number[],
    lineEnv: Readonly<Record<string, string>>,
): Promise<RunResult> {
    const temp = request.confine === undefined ? undefined : confinedTemp(request.confine.agentDir)
    // A confined command may have put a link at either of these: `.tmp` is its own, and an operator's
    // writeRoots can cover the output folder.
    const files = request.confine?.files ?? plainFiles
    if (temp !== undefined) files.mkdirSync(temp)
    const env = temp === undefined ? lineEnv : { ...lineEnv, TMPDIR: temp, HOME: temp }

    // Opened before the spawn so a failure to create it is reported as itself rather than as a
    // command that mysteriously produced nothing.
    const out = files.openSync(request.outPath, "w")
    try {
        const statusPath = `${request.outPath}.status`
        const status = files.openSync(statusPath, "w+")
        try {
            // Only the descriptor is used from here.
            files.removeSync(statusPath)
            return await supervise(request, file, args, env, out, status, held)
        } finally {
            closeSync(status)
        }
    } finally {
        closeSync(out)
    }
}

/** Start the child on the two open files, and wait for it to end or to be left running. */
async function supervise(
    request: RunRequest,
    file: string,
    args: readonly string[],
    env: Readonly<Record<string, string>>,
    out: number,
    status: number,
    held: readonly number[],
): Promise<RunResult> {
    let child: ChildProcess
    try {
        child = spawn(file, args, {
            cwd: request.cwd,
            env: { ...request.env, ...env } as NodeJS.ProcessEnv,
            // stdin is closed rather than inherited: a command that asks a question gets EOF and
            // fails, instead of hanging until the deadline holding a terminal nobody is watching.
            stdio:
                request.confine === undefined
                    ? ["ignore", out, out, status]
                    : [status, out, out, ...held],
            detached: true,
        })
    } catch (cause) {
        throw execSpawnFailed(request.command, String(cause))
    }

    const ending = await new Promise<RunResult>((resolve, reject) => {
        let settled = false
        let killedAtDeadline = false
        const timer = setTimeout(
            onDeadline,
            request.background ? BACKGROUND_GRACE_MS : request.timeoutMs,
        )

        const done = (outcome: RunResult): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            request.signal.removeEventListener("abort", onAbort)
            resolve(outcome)
        }

        function onDeadline(): void {
            if (request.background || backgroundable(request.command)) {
                // Left running on purpose. It keeps writing to the output file, which the model is
                // told the path of — so a long build becomes something to check back on rather than
                // something that was thrown away at 120 seconds.
                child.unref()
                if (child.pid !== undefined) {
                    BACKGROUNDED.set(child.pid, {
                        command: request.command,
                        since: Date.now(),
                        outPath: request.outPath,
                    })
                }
                done({
                    ending: "backgrounded",
                    ...(child.pid === undefined ? {} : { pid: child.pid }),
                })
                return
            }
            // No `done` here: the kill produces an `exit`, and that is what settles this — which
            // keeps the promise honest about *when* the process actually went away rather than when
            // it was asked to.
            killedAtDeadline = true
            killGroup(child, "SIGTERM")
            const insist = setTimeout(() => killGroup(child, "SIGKILL"), KILL_GRACE_MS)
            insist.unref?.()
        }

        function onAbort(): void {
            // The turn was cancelled. Nothing here can stop the harness abandoning this call, so the
            // only job left is to make sure the child does not outlive it unnoticed.
            killGroup(child, "SIGTERM")
            setTimeout(() => killGroup(child, "SIGKILL"), KILL_GRACE_MS).unref?.()
        }

        request.signal.addEventListener("abort", onAbort, { once: true })

        child.on("error", (cause) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            request.signal.removeEventListener("abort", onAbort)
            reject(
                request.pty && isMissingBinary(cause)
                    ? execPtyUnavailable(process.platform, String(cause))
                    : execSpawnFailed(request.command, String(cause)),
            )
        })

        child.on("exit", (code, killedBy) => {
            done({
                ending: killedAtDeadline ? "killed" : "finished",
                ...(code === null ? {} : { code }),
                ...(killedBy === null ? {} : { killedBy }),
                ...(child.pid === undefined ? {} : { pid: child.pid }),
            })
        })
    })

    const reported = await readStatus({ fd: status })
    return {
        ...ending,
        // The shell's own report wins. Under `pty` the spawn's status is `script`'s, not the command's,
        // and a build that failed being reported as exit 0 is the worst shape a bug in here could take.
        ...(reported.code === undefined ? {} : { code: reported.code }),
        ...(reported.cwd === undefined ? {} : { cwdAfter: reported.cwd }),
    }
}

function isMissingBinary(cause: unknown): boolean {
    return cause instanceof Error && "code" in cause && cause.code === "ENOENT"
}
