/**
 * The one way to open a file in an agent's directory.
 *
 * Without `confine` this is `node:fs`, after a caller's own `check`. With it, every path is followed by the rule in
 * `links.ts`, and the file opened is the one that was checked. Checking a path and then opening it is not
 * enough: a command left running can put a link there in between.
 *
 * So the folder is opened first and asked where it is, and the last name is used through that open
 * folder, never following a link there. On Linux `/proc/self/fd/N` answers the question and is the folder
 * itself, so `/proc/self/fd/N/name` stays in it whatever the path names a moment later.
 *
 * macOS has no such path. There the open folder, and the open file, are compared by device and inode
 * with what the path names, several times, before anything is read or changed. What remains is a small
 * race: a command that swaps a folder for a link and back in exactly the right microseconds can have a
 * file or folder created, renamed or removed, or a folder listed, where the link led. For a file that
 * exists it has to win every comparison in a row. Any other system without `/proc` is the same.
 */

import { randomBytes } from "node:crypto"
import {
    chmodSync,
    closeSync,
    constants,
    type Dirent,
    existsSync,
    fchmodSync,
    fstatSync,
    ftruncateSync,
    lstatSync,
    mkdirSync,
    openSync,
    promises,
    readdirSync,
    readFile,
    readFileSync,
    readlinkSync,
    renameSync,
    rmdirSync,
    rmSync,
    type Stats,
    statSync,
    unlinkSync,
    writeFile,
    writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import { isHarnessError, linkUnresolved, manifestNotAFile, notAFile } from "../errors.ts"
import { leadsTo, type Reach, settle } from "./links.ts"

export type FileData = string | Uint8Array

/** `w+` is `w` that can also be read back. */
export type OpenFlag = "r" | "w" | "w+" | "wx" | "a"

export interface WriteOptions {
    /** For a file this creates; one that exists keeps its own. */
    readonly mode?: number
    /** `w` replaces the contents and is the default, `wx` fails on a file that exists, `a` appends. */
    readonly flag?: "w" | "wx" | "a"
}

/**
 * `node:fs` for one agent. The names, results and errors are its own, with these differences:
 *
 * - a path that leads where the rule forbids throws `link_leads_outside` (`isLinkRefusal`), from
 *   `existsSync` as well;
 * - under `confine`, a folder, a pipe or a socket where a file is asked for is refused too
 *   (`file_link_unresolved`, the same `isLinkRefusal`), since a command can put one there and opening a
 *   pipe would stop every agent in the process;
 * - `mkdirSync` always makes the missing parents, `readdir` always returns entries with their type, and
 *   `removeSync` does not mind when nothing is there.
 */
export interface AgentFiles {
    /** Where this agent's commands can write. Undefined without `confine`. */
    readonly reach: Reach | undefined
    /** Where `path` leads, links followed. A path that does not exist yet is fine. */
    real(path: string): string
    /** A descriptor the caller closes: for a stream, or a size check on the file that is then read. */
    openSync(path: string, flag?: OpenFlag, mode?: number): number
    readFileSync(path: string): Buffer
    readFileSync(path: string, encoding: "utf8"): string
    readFile(path: string): Promise<Buffer>
    readFile(path: string, encoding: "utf8"): Promise<string>
    /** In place, so the file keeps its mode. */
    writeFileSync(path: string, data: FileData, options?: WriteOptions): void
    writeFile(path: string, data: FileData, options?: WriteOptions): Promise<void>
    /**
     * Written beside `path` under another name, then renamed over it, so a reader sees the old file or
     * the new one. It replaces a link at `path` rather than following it, and the mode is a new file's.
     */
    replaceSync(path: string, data: FileData, options?: { readonly mode?: number }): void
    mkdirSync(path: string, options?: { readonly mode?: number }): void
    /** A file, a link itself rather than what it names, or with `recursive` a folder. */
    removeSync(path: string, options?: { readonly recursive?: boolean }): void
    readdirSync(path: string): Dirent[]
    readdir(path: string): Promise<Dirent[]>
    statSync(path: string): Stats
    existsSync(path: string): boolean
    chmodSync(path: string, mode: number): void
}

const { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_TRUNC, O_APPEND, O_NOFOLLOW } = constants
const OPEN = {
    r: O_RDONLY,
    w: O_WRONLY | O_CREAT | O_TRUNC,
    "w+": O_RDWR | O_CREAT | O_TRUNC,
    wx: O_WRONLY | O_CREAT | O_EXCL,
    a: O_WRONLY | O_CREAT | O_APPEND,
}
const FOLDER = O_RDONLY | constants.O_DIRECTORY | O_NOFOLLOW
/** Linux: a handle that needs no right to read the folder. Node does not name it. */
const O_PATH = 0o10000000

const HAS_PROC = existsSync("/proc/self/fd")

const ATTEMPTS = 5
/** Times a path is compared with what was opened, without `/proc`. See `steady`. */
const ROUNDS = 8
/** Thrown inside an attempt when the path no longer names what was checked. */
const CHANGED = new Error("changed while it was opened")

const readFd = promisify(readFile)
const writeFd = promisify(writeFile)

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code
const temporary = (path: string) => `${path}.${randomBytes(6).toString("hex")}.tmp`

export interface AgentFilesOptions {
    /** `false` is for testing the way without `/proc`. */
    readonly proc?: boolean
    /**
     * A rule of the caller's own, such as the file tools' roots: given where a path leads, it throws when
     * that may not be opened, made or listed. Asked before the link rule, and with a `reach` about the
     * very file that is then opened. `replaceSync` and `removeSync` ask about the folder.
     */
    readonly check?: (real: string) => void
}

/** `reach` from the loaded manifest, or `commandReach`. */
export function agentFiles(reach: Reach | undefined, options: AgentFilesOptions = {}): AgentFiles {
    if (reach !== undefined) return new HeldFiles(reach, options.proc ?? HAS_PROC, options.check)
    return options.check === undefined ? plainFiles : checkedFiles(options.check)
}

/** `node:fs` as it is, for an agent whose commands are not confined. */
export const plainFiles: AgentFiles = {
    reach: undefined,
    real: leadsTo,
    openSync: (path, flag = "r", mode) => openSync(path, flag, mode),
    readFileSync: ((path: string, encoding?: "utf8") =>
        readFileSync(path, encoding)) as AgentFiles["readFileSync"],
    readFile: ((path: string, encoding?: "utf8") =>
        promises.readFile(path, encoding)) as AgentFiles["readFile"],
    writeFileSync: (path, data, options) => writeFileSync(path, data, options),
    writeFile: (path, data, options) => promises.writeFile(path, data, options),
    replaceSync: (path, data, options) => {
        const temp = temporary(path)
        try {
            writeFileSync(temp, data, { ...options, flag: "wx" })
            renameSync(temp, path)
        } catch (error) {
            rmSync(temp, { force: true })
            throw error
        }
    },
    mkdirSync: (path, options) => {
        mkdirSync(path, { ...options, recursive: true })
    },
    removeSync: (path, options) => rmSync(path, { ...options, force: true }),
    readdirSync: (path) => readdirSync(path, { withFileTypes: true }),
    readdir: (path) => promises.readdir(path, { withFileTypes: true }),
    statSync: (path) => statSync(path),
    existsSync: (path) => existsSync(path),
    chmodSync: (path, mode) => chmodSync(path, mode),
}

/**
 * `node:fs` after the caller's check, for an agent without `confine`. A link swapped in between the two is
 * followed: a command that nothing confines needs no link.
 */
function checkedFiles(check: (real: string) => void): AgentFiles {
    const real = (path: string) => {
        const target = leadsTo(path)
        check(target)
        return target
    }
    const ask = (path: string) => {
        real(path)
        return path
    }
    const askFolder = (path: string) => {
        real(dirname(path))
        return path
    }
    const fs = plainFiles
    return {
        reach: undefined,
        real,
        openSync: (path, flag, mode) => fs.openSync(ask(path), flag, mode),
        readFileSync: ((path: string, encoding: "utf8") =>
            fs.readFileSync(ask(path), encoding)) as AgentFiles["readFileSync"],
        readFile: (async (path: string, encoding: "utf8") =>
            fs.readFile(ask(path), encoding)) as AgentFiles["readFile"],
        writeFileSync: (path, data, options) => fs.writeFileSync(ask(path), data, options),
        writeFile: async (path, data, options) => fs.writeFile(ask(path), data, options),
        replaceSync: (path, data, options) => fs.replaceSync(askFolder(path), data, options),
        mkdirSync: (path, options) => fs.mkdirSync(ask(path), options),
        removeSync: (path, options) => fs.removeSync(askFolder(path), options),
        readdirSync: (path) => fs.readdirSync(ask(path)),
        readdir: async (path) => fs.readdir(ask(path)),
        statSync: (path) => fs.statSync(ask(path)),
        existsSync: (path) => fs.existsSync(ask(path)),
        chmodSync: (path, mode) => fs.chmodSync(ask(path), mode),
    }
}

class HeldFiles implements AgentFiles {
    readonly reach: Reach
    readonly #proc: boolean
    readonly #check: AgentFilesOptions["check"]

    constructor(reach: Reach, proc: boolean, check: AgentFilesOptions["check"]) {
        this.reach = reach
        this.#proc = proc
        this.#check = check
    }

    real(path: string): string {
        return this.#settle(path).real
    }

    #settle(path: string): { real: string; inside: boolean } {
        return settle(path, this.reach, this.#check)
    }

    openSync(path: string, flag: OpenFlag = "r", mode = 0o666): number {
        const flags = OPEN[flag]
        return this.#attempt(path, () => {
            const { real, inside } = this.#settle(path)
            if (!inside && this.#check === undefined) return openSync(real, flag, mode)
            return this.#within(dirname(real), (folder) => {
                // Emptied only once the file is known to be the right one, and never waiting on a pipe:
                // a command of this agent, or of another, may have made it.
                const careful = (flags & ~O_TRUNC) | O_NOFOLLOW | constants.O_NONBLOCK
                let fd: number
                try {
                    fd = openSync(named(folder, real), careful, mode)
                } catch (error) {
                    // A folder opened to write, and a socket or a pipe nobody reads.
                    if (codeOf(error) === "EISDIR" || codeOf(error) === "ENXIO") {
                        throw notAFile(path)
                    }
                    throw error
                }
                try {
                    const found = fstatSync(fd)
                    if (!this.#proc && !steady(found, real)) throw CHANGED
                    const device = !inside && found.isCharacterDevice()
                    if (!found.isFile() && !found.isDirectory() && !device) throw notAFile(path)
                    if ((flags & O_TRUNC) !== 0 && found.isFile()) ftruncateSync(fd)
                    return fd
                } catch (error) {
                    closeSync(fd)
                    throw error
                }
            })
        })
    }

    readFileSync(path: string): Buffer
    readFileSync(path: string, encoding: "utf8"): string
    readFileSync(path: string, encoding?: "utf8"): Buffer | string {
        const fd = this.openSync(path)
        try {
            if (fstatSync(fd).isDirectory()) throw notAFile(path)
            return readFileSync(fd, encoding)
        } finally {
            closeSync(fd)
        }
    }

    readFile(path: string): Promise<Buffer>
    readFile(path: string, encoding: "utf8"): Promise<string>
    async readFile(path: string, encoding?: "utf8"): Promise<Buffer | string> {
        const fd = this.openSync(path)
        try {
            // Node gives a folder's contents as empty here.
            if (fstatSync(fd).isDirectory()) throw notAFile(path)
            return await readFd(fd, encoding)
        } finally {
            closeSync(fd)
        }
    }

    writeFileSync(path: string, data: FileData, options: WriteOptions = {}): void {
        const fd = this.openSync(path, options.flag ?? "w", options.mode)
        try {
            writeFileSync(fd, data)
        } finally {
            closeSync(fd)
        }
    }

    async writeFile(path: string, data: FileData, options: WriteOptions = {}): Promise<void> {
        const fd = this.openSync(path, options.flag ?? "w", options.mode)
        try {
            await writeFd(fd, data)
        } finally {
            closeSync(fd)
        }
    }

    replaceSync(path: string, data: FileData, options: { readonly mode?: number } = {}): void {
        this.#attempt(path, () => {
            const parent = this.#settle(dirname(path)).real
            this.#within(parent, (folder, still) => {
                const at = join(folder, basename(path))
                const temp = temporary(at)
                const fd = openSync(temp, OPEN.wx | O_NOFOLLOW, options.mode)
                try {
                    try {
                        writeFileSync(fd, data)
                    } finally {
                        closeSync(fd)
                    }
                    still()
                    renameSync(temp, at)
                } catch (error) {
                    rmSync(temp, { force: true })
                    throw error
                }
            })
        })
    }

    mkdirSync(path: string, options: { readonly mode?: number } = {}): void {
        this.#attempt(path, () => this.#make(this.#settle(path).real, options.mode))
    }

    #make(real: string, mode: number | undefined): void {
        try {
            this.#within(real, () => {})
            return
        } catch (error) {
            if (codeOf(error) !== "ENOENT") throw error
        }
        this.#make(dirname(real), mode)
        this.#within(dirname(real), (folder) => {
            try {
                mkdirSync(join(folder, basename(real)), { mode })
            } catch (error) {
                if (codeOf(error) !== "EEXIST") throw error
            }
        })
        // What is there now may be a link somebody else made first.
        this.#within(real, () => {})
    }

    removeSync(path: string, options: { readonly recursive?: boolean } = {}): void {
        try {
            this.#attempt(path, () => {
                const parent = this.#settle(dirname(path)).real
                const real = join(parent, basename(path))
                const folder = options.recursive === true && lstatSync(real).isDirectory()
                if (folder) {
                    for (const entry of this.readdirSync(real)) {
                        this.removeSync(join(real, entry.name), options)
                    }
                }
                this.#within(parent, (held) => {
                    const at = join(held, basename(path))
                    if (folder) rmdirSync(at)
                    else unlinkSync(at)
                })
            })
        } catch (error) {
            if (codeOf(error) !== "ENOENT") throw error
        }
    }

    readdirSync(path: string): Dirent[] {
        return this.#attempt(path, () =>
            this.#within(this.#settle(path).real, (folder, still) => {
                const entries = readdirSync(folder, { withFileTypes: true })
                still()
                return entries.map((entry) => placed(entry, path))
            }),
        )
    }

    async readdir(path: string): Promise<Dirent[]> {
        const { fd, real } = this.#attempt(path, () => {
            const { real } = this.#settle(path)
            return { fd: this.#hold(real), real }
        })
        try {
            const folder = this.#proc ? `/proc/self/fd/${fd}` : real
            const entries = await promises.readdir(folder, { withFileTypes: true })
            if (!this.#names(fd, real)) throw keepsChanging(path)
            return entries.map((entry) => placed(entry, path))
        } catch (error) {
            throw shown(error, path)
        } finally {
            closeSync(fd)
        }
    }

    statSync(path: string): Stats {
        return this.#attempt(path, () => {
            const { real } = this.#settle(path)
            return this.#within(dirname(real), (folder, still) => {
                const found = lstatSync(named(folder, real))
                still()
                if (found.isSymbolicLink()) throw CHANGED
                return found
            })
        })
    }

    existsSync(path: string): boolean {
        try {
            this.statSync(path)
            return true
        } catch (error) {
            if (isHarnessError(error)) throw error
            return false
        }
    }

    chmodSync(path: string, mode: number): void {
        const fd = this.openSync(path)
        try {
            fchmodSync(fd, mode)
        } finally {
            closeSync(fd)
        }
    }

    /** Run `once` again when something was swapped under it. Nothing in it may have taken effect. */
    #attempt<T>(path: string, once: () => T): T {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return once()
            } catch (error) {
                const code = codeOf(error)
                // ELOOP and ENOTDIR are how a link put there after the check answers an open that
                // refuses links.
                if (error !== CHANGED && code !== "ELOOP" && code !== "ENOTDIR") {
                    throw shown(error, path)
                }
                if (attempt < ATTEMPTS) continue
                // Or a file where a folder should be, which is nothing to do with a link.
                throw code === "ENOTDIR" ? shown(error, path) : keepsChanging(path)
            }
        }
    }

    /**
     * Give `act` a path that means the folder `real`, and `still`, which throws when that is no longer
     * certain. On Linux it always is.
     */
    #within<T>(real: string, act: (folder: string, still: () => void) => T): T {
        const fd = this.#hold(real)
        try {
            if (this.#proc) return act(`/proc/self/fd/${fd}`, () => {})
            return act(real, () => {
                if (!this.#names(fd, real)) throw CHANGED
            })
        } finally {
            closeSync(fd)
        }
    }

    /** An open folder that is the one `real` names. The caller closes it. */
    #hold(real: string): number {
        const fd = openSync(real, this.#proc ? FOLDER | O_PATH : FOLDER)
        try {
            if (this.#names(fd, real)) return fd
            throw CHANGED
        } catch (error) {
            closeSync(fd)
            throw error
        }
    }

    #names(fd: number, real: string): boolean {
        if (this.#proc) return readlinkSync(`/proc/self/fd/${fd}`) === real
        return steady(fstatSync(fd), real)
    }
}

/**
 * Does `real` name `open`, without a link on the way? Two questions, and a link can come and go between
 * them, so they are asked in turn until one is answered wrong. Against a tight loop of swaps, opening
 * after a check alone read the wrong file 6 times in 100, asking once 6 in 1,000, and eight times never
 * in 27,000.
 */
function steady(open: Stats, real: string): boolean {
    for (let round = 0; round < ROUNDS; round += 1) {
        const named = lstatSync(real)
        if (named.dev !== open.dev || named.ino !== open.ino || leadsTo(real) !== real) return false
    }
    return true
}

const keepsChanging = (path: string) =>
    linkUnresolved(
        path,
        CHANGED.message,
        "Nothing was read or changed. A command keeps replacing it, or a folder on the way to it, while it is opened. Stop that command, then try again.",
    )

/**
 * A file read before anything has said whether its agent is confined, such as `agent.yaml`. Only a real
 * file: a command may put a pipe there, and waiting on one would stop every agent in the process.
 */
export function readText(path: string, refuse: (path: string) => Error = notAFile): string {
    const fd = openSync(path, O_RDONLY | constants.O_NONBLOCK)
    try {
        if (!fstatSync(fd).isFile()) throw refuse(path)
        return readFileSync(fd, "utf8")
    } finally {
        closeSync(fd)
    }
}

/**
 * For a sandbox on Linux: a handle on what `real` names now, never a link, to hand over as
 * `/proc/self/fd/N` instead of the path. A command that can write the folder above it could otherwise
 * swap the path for a link between this check and the sandbox reading it (another agent's write root
 * that contains this one's). Undefined when nothing is there, or without `/proc`. The caller closes it.
 */
export function holdPlace(real: string): number | undefined {
    if (!HAS_PROC) return undefined
    let fd: number
    try {
        fd = openSync(real, O_PATH | O_NOFOLLOW)
    } catch (error) {
        if (codeOf(error) === "ENOENT") return undefined
        throw error
    }
    if (fstatSync(fd).isSymbolicLink() || readlinkSync(`/proc/self/fd/${fd}`) !== real) {
        closeSync(fd)
        throw keepsChanging(real)
    }
    return fd
}

export const readManifestText = (path: string): string => readText(path, manifestNotAFile)

/** The last name of `real` in the open folder. Not `join`: `/` has none, and needs the slash to be followed. */
const named = (folder: string, real: string) => `${folder}/${basename(real)}`

/** An entry that says where it was asked for, not which descriptor it was read through. */
function placed(entry: Dirent, path: string): Dirent {
    entry.parentPath = path
    return entry
}

/** The same error, naming the path that was asked for. */
function shown(error: unknown, path: string): unknown {
    const raw = error as NodeJS.ErrnoException | undefined
    if (!(error instanceof Error) || !raw?.path?.startsWith("/proc/self/fd/")) return error
    error.message = error.message.replace(/\/proc\/self\/fd\/\d+(\/[^']*)?/g, path)
    raw.path = path
    return error
}
