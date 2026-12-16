/**
 * Links an agent's command can plant, and the runtime opening the right file anyway.
 *
 * `own` is the agent, `other` another agent's directory beside it. Everything about links runs twice,
 * through `/proc` where there is one and by device and inode as on macOS. The races are for `/proc`,
 * where there is nothing left to win: a child process swaps a folder or a file for a link as fast as it can
 * while the runtime works on it.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import {
    chmodSync,
    closeSync,
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    readSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type AgentFiles, agentFiles, plainFiles } from "../src/files/agent-files.ts"
import { commandReach, leadsTo } from "../src/files/links.ts"
import { HarnessError, isLinkRefusal } from "../src/index.ts"
import { afterEach, beforeEach, describe, expect, test } from "./_harness.ts"

const PROC = existsSync("/proc/self/fd")
/** `RACE_MS=5000` for a long look; the default is enough to lose every race the guard is not there for. */
const RACE_MS = Number(process.env.RACE_MS ?? 250)

let root = ""
let own = ""
let other = ""

beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "agent-files-")))
    own = join(root, "own")
    other = join(root, "other")
    for (const dir of [own, other]) mkdirSync(join(dir, "workspace"), { recursive: true })
    writeFileSync(join(own, "mine.txt"), "mine")
    writeFileSync(join(other, "secret.txt"), "theirs")
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** The refusal, or a failed test. */
function refusal(act: () => unknown) {
    try {
        act()
    } catch (error) {
        if (isLinkRefusal(error)) return error
        throw error
    }
    throw new Error("it was not refused")
}

/** What a directory tree holds, as text, so "nothing changed" is one comparison. */
function tree(dir: string): string {
    return readdirSync(dir, { withFileTypes: true })
        .map((entry) => {
            const path = join(dir, entry.name)
            if (entry.isDirectory()) return `${entry.name}/ {${tree(path)}}`
            const mode = (lstatSync(path).mode & 0o777).toString(8)
            return entry.isSymbolicLink()
                ? `${entry.name} -> ${readlinkSync(path)}`
                : `${entry.name} ${mode} ${readFileSync(path, "utf8")}`
        })
        .sort()
        .join(", ")
}

describe("where an agent's commands can write", () => {
    test("nowhere that matters without confine, and the directory or the workspace with it", () => {
        expect(commandReach(undefined, own)).toBe(undefined)
        expect(commandReach({ writeRoots: ["/srv"] }, own)).toBe(undefined)
        expect(commandReach({ confine: "agent" }, own)).toEqual({ scope: "agent", places: [own] })
        expect(commandReach({ confine: "workspace" }, own)).toEqual({
            scope: "workspace",
            places: [join(own, "workspace"), join(own, ".tmp")],
        })
        // Refused by the provider. Until then it must not read as "not confined".
        expect(commandReach({ confine: "agnet" }, own)?.scope).toBe("agent")
    })

    test("real paths, when the agent's own directory is reached through a link", () => {
        symlinkSync(own, join(root, "alias"))
        expect(commandReach({ confine: "agent" }, join(root, "alias"))?.places).toEqual([own])
    })

    test("a write root inside another is left out, and one outside is kept by its real path", () => {
        mkdirSync(join(own, "out"))
        mkdirSync(join(root, "drive"))
        symlinkSync(join(root, "drive"), join(root, "team"))
        const reach = commandReach(
            { confine: "agent", writeRoots: ["out", "../team", join(root, "drive")] },
            own,
        )
        expect(reach?.places).toEqual([own, join(root, "drive")])
    })

    test("a write root a command replaced with a link fails, and the hint names the real folder", () => {
        symlinkSync(other, join(own, "out"))
        const error = refusal(() => commandReach({ confine: "agent", writeRoots: ["out"] }, own))
        expect(error.message).toContain(join(own, "out"))
        expect(error.hint).toContain(`${other} to tools.providers.system.writeRoots`)
        // Named, it is a person's decision and the link is fine.
        expect(commandReach({ confine: "agent", writeRoots: ["out", other] }, own)?.places).toEqual(
            [own, other],
        )
    })

    test("two write roots that only lead to each other are neither of them a root", () => {
        mkdirSync(join(root, "a"))
        mkdirSync(join(root, "b"))
        symlinkSync(join(root, "a"), join(root, "b", "to-a"))
        symlinkSync(join(root, "b"), join(root, "a", "to-b"))
        refusal(() =>
            commandReach(
                { confine: "workspace", writeRoots: ["../b/to-a/to-b", "../a/to-b/to-a"] },
                own,
            ),
        )
    })

    test("workspace/ as a link fails under agent, where a command makes it, not under workspace", () => {
        rmSync(join(own, "workspace"), { recursive: true })
        symlinkSync(join(other, "workspace"), join(own, "workspace"))
        refusal(() => commandReach({ confine: "agent" }, own))
        expect(commandReach({ confine: "workspace" }, own)?.places[0]).toBe(
            join(other, "workspace"),
        )
        // Unless the workspace is inside a write root, and then a command makes it again.
        refusal(() => commandReach({ confine: "workspace", writeRoots: ["."] }, own))
    })
})

describe("without confine it is node:fs", () => {
    test("the same results, links followed wherever they lead", async () => {
        const files = agentFiles(undefined)
        expect(files).toBe(plainFiles)
        symlinkSync(other, join(own, "out"))
        const path = join(own, "out", "secret.txt")
        expect(files.readFileSync(path, "utf8")).toBe("theirs")
        expect(await files.readFile(path, "utf8")).toBe("theirs")
        expect(files.readFileSync(path)).toEqual(readFileSync(path))
        files.writeFileSync(path, "a")
        await files.writeFile(path, "b", { flag: "a" })
        expect(readFileSync(join(other, "secret.txt"), "utf8")).toBe("ab")
        expect(files.statSync(path).ino).toBe(statSync(path).ino)
        expect(files.readdirSync(join(own, "out")).map((entry) => entry.name)).toEqual(
            readdirSync(other),
        )
        files.replaceSync(path, "c", { mode: 0o600 })
        expect(tree(other)).toBe("secret.txt 600 c, workspace/ {}")
        files.mkdirSync(join(own, "out", "x", "y"))
        files.removeSync(join(own, "out", "x"), { recursive: true })
        files.removeSync(join(own, "out", "absent"))
        files.removeSync(join(own, "out"))
        expect(existsSync(join(own, "out"))).toBe(false)
        expect(tree(other)).toBe("secret.txt 600 c, workspace/ {}")
    })

    test("the same errors", () => {
        for (const [ours, theirs] of [
            [() => plainFiles.readFileSync("/absent"), () => readFileSync("/absent")],
            [() => plainFiles.readFileSync(own), () => readFileSync(own)],
            [() => plainFiles.statSync("/absent"), () => statSync("/absent")],
            [
                () => plainFiles.writeFileSync(join(own, "mine.txt"), "", { flag: "wx" }),
                () => writeFileSync(join(own, "mine.txt"), "", { flag: "wx" }),
            ],
        ] as const) {
            expect(messageOf(ours)).toBe(messageOf(theirs))
        }
    })
})

function messageOf(act: () => unknown): string {
    try {
        act()
        return "none"
    } catch (error) {
        return (error as Error).message
    }
}

/** Every operation that takes a path, by name. Each would succeed on an ordinary file. */
const ACTS: Readonly<Record<string, (files: AgentFiles, path: string) => unknown>> = {
    read: (files, path) => files.readFileSync(path),
    open: (files, path) => files.openSync(path),
    write: (files, path) => files.writeFileSync(path, "planted"),
    append: (files, path) => files.writeFileSync(path, "planted", { flag: "a" }),
    stat: (files, path) => files.statSync(path),
    exists: (files, path) => files.existsSync(path),
    chmod: (files, path) => files.chmodSync(path, 0o777),
    real: (files, path) => files.real(path),
}

for (const proc of PROC ? [true, false] : [false]) {
    describe(`under confine, ${proc ? "through /proc" : "by device and inode"}`, () => {
        const held = (config: Record<string, unknown> = {}) =>
            agentFiles(commandReach({ confine: "agent", ...config }, own), { proc })

        test("ordinary work is ordinary", async () => {
            const files = held()
            const path = join(own, "a", "b", "c.txt")
            files.mkdirSync(join(own, "a", "b"), { mode: 0o700 })
            files.mkdirSync(join(own, "a", "b"))
            expect(statSync(join(own, "a")).mode & 0o777).toBe(0o700)
            files.writeFileSync(path, "one two three")
            files.writeFileSync(path, "one")
            files.writeFileSync(path, " two", { flag: "a" })
            await files.writeFile(path, " three", { flag: "a" })
            expect(files.readFileSync(path, "utf8")).toBe("one two three")
            expect(await files.readFile(path, "utf8")).toBe("one two three")
            expect(files.readFileSync(path)).toEqual(readFileSync(path))
            const bytes = new Uint8Array([0, 255, 254, 10])
            files.writeFileSync(path, bytes)
            expect([...(await files.readFile(path))]).toEqual([...bytes])
            expect(files.statSync(path).size).toBe(4)
            expect(files.statSync(own).isDirectory()).toBe(true)
            expect(files.existsSync(path)).toBe(true)
            expect(files.existsSync(`${path}.no`)).toBe(false)
            const [entry] = files.readdirSync(join(own, "a"))
            expect([entry?.name, entry?.parentPath, entry?.isDirectory()]).toEqual([
                "b",
                join(own, "a"),
                true,
            ])
            expect((await files.readdir(join(own, "a"))).map((one) => one.name)).toEqual(["b"])
            files.removeSync(path)
            files.removeSync(path)
            expect(files.existsSync(path)).toBe(false)
            files.writeFileSync(path, "again")
            files.removeSync(join(own, "a"), { recursive: true })
            expect(existsSync(join(own, "a"))).toBe(false)
        })

        test("errors are the system's, and name the path that was asked for", () => {
            const files = held()
            const code = (act: () => unknown) => {
                try {
                    act()
                } catch (error) {
                    expect(String(error)).not.toContain("/proc/")
                    expect(String((error as NodeJS.ErrnoException).path)).not.toContain("/proc/")
                    return (error as NodeJS.ErrnoException).code
                }
                return "none"
            }
            expect(code(() => files.readFileSync(join(own, "absent")))).toBe("ENOENT")
            expect(code(() => files.readFileSync(join(own, "no", "absent")))).toBe("ENOENT")
            expect(code(() => files.readFileSync(join(own, "mine.txt", "x")))).toBe("ENOTDIR")
            expect(code(() => files.readFileSync(own))).toBe("file_link_unresolved")
            expect(code(() => files.writeFileSync(join(own, "no", "x"), ""))).toBe("ENOENT")
            expect(code(() => files.writeFileSync(join(own, "mine.txt"), "", { flag: "wx" }))).toBe(
                "EEXIST",
            )
            expect(code(() => files.readdirSync(join(own, "absent")))).toBe("ENOENT")
            expect(code(() => files.replaceSync(join(own, "workspace"), ""))).toBe("EISDIR")
            expect(messageOf(() => files.readFileSync(join(own, "absent")))).toContain(
                join(own, "absent"),
            )
        })

        test("a file keeps its mode when written in place, and takes one when made", () => {
            const files = held()
            chmodSync(join(own, "mine.txt"), 0o600)
            files.writeFileSync(join(own, "mine.txt"), "new", { mode: 0o644 })
            files.writeFileSync(join(own, "made.txt"), "new", { mode: 0o600 })
            files.replaceSync(join(own, "swapped.txt"), "new", { mode: 0o600 })
            expect(tree(own)).toBe(
                "made.txt 600 new, mine.txt 600 new, swapped.txt 600 new, workspace/ {}",
            )
            files.chmodSync(join(own, "made.txt"), 0o640)
            expect(statSync(join(own, "made.txt")).mode & 0o777).toBe(0o640)
        })

        test("a link planted at any level is refused by every operation, and nothing is touched", () => {
            const before = tree(other)
            mkdirSync(join(other, "workspace", "deep"))
            writeFileSync(join(other, "workspace", "deep", "f"), "theirs")
            const after = tree(other)
            mkdirSync(join(own, "workspace", "x"))
            symlinkSync("../other/secret.txt", join(own, "file"))
            symlinkSync("../other", join(own, "dir"))
            symlinkSync("../../../other/workspace", join(own, "workspace", "x", "up"))
            symlinkSync("dir", join(own, "twice"))
            symlinkSync("../other/../other/workspace/./deep/../deep", join(own, "dots"))
            symlinkSync(join(other, "secret.txt"), join(own, "absolute"))
            const files = held()
            for (const path of [
                "file",
                "dir/secret.txt",
                "workspace/x/up/deep/f",
                "twice/secret.txt",
                "dots/f",
                "absolute",
                // Dangling: writing through one creates its target.
                "dir/new.txt",
                "dir",
            ]) {
                for (const [name, act] of Object.entries(ACTS)) {
                    const error = refusal(() => act(files, join(own, path)))
                    expect(`${name} ${error.message}`).toContain(root)
                    expect(error.hint).toContain("writeRoots")
                }
            }
            for (const act of [
                () => files.readdirSync(join(own, "dir")),
                () => files.mkdirSync(join(own, "dir")),
                () => files.mkdirSync(join(own, "dir", "made", "here")),
                () => files.replaceSync(join(own, "dir", "secret.txt"), "planted"),
                () => files.removeSync(join(own, "dir", "secret.txt")),
                () => files.removeSync(join(own, "dir", "workspace"), { recursive: true }),
            ]) {
                refusal(act)
            }
            expect(before === after).toBe(false)
            expect(tree(other)).toBe(after)
        })

        test("the async operations refuse the same way", async () => {
            symlinkSync("../other", join(own, "dir"))
            const files = held()
            const path = join(own, "dir", "secret.txt")
            for (const act of [
                () => files.readFile(path),
                () => files.writeFile(path, "planted"),
                () => files.readdir(join(own, "dir")),
            ]) {
                let seen: unknown
                await act().catch((error: unknown) => {
                    seen = error
                })
                expect(isLinkRefusal(seen)).toBe(true)
            }
            expect(readFileSync(join(other, "secret.txt"), "utf8")).toBe("theirs")
        })

        test("a link at the last name is replaced or removed itself, never followed", () => {
            symlinkSync("../other/secret.txt", join(own, "one"))
            symlinkSync("../other/secret.txt", join(own, "two"))
            symlinkSync("../other", join(own, "three"))
            mkdirSync(join(own, "four"))
            symlinkSync("../../other", join(own, "four", "in"))
            const before = tree(other)
            const files = held()
            files.replaceSync(join(own, "one"), "mine now")
            files.removeSync(join(own, "two"))
            files.removeSync(join(own, "three"), { recursive: true })
            files.removeSync(join(own, "four"), { recursive: true })
            expect(tree(own)).toBe("mine.txt 644 mine, one 644 mine now, workspace/ {}")
            expect(tree(other)).toBe(before)
        })

        test("a planted temporary is not written through", () => {
            const before = tree(other)
            symlinkSync("../other/secret.txt", join(own, "cache.json.partial"))
            symlinkSync("../other/secret.txt", join(own, `cache.json.${process.pid}.tmp`))
            held().replaceSync(join(own, "cache.json"), "{}")
            expect(readFileSync(join(own, "cache.json"), "utf8")).toBe("{}")
            expect(tree(other)).toBe(before)
        })

        test("links that stay inside are followed, as a Kubernetes ConfigMap needs", () => {
            mkdirSync(join(own, "..2026"))
            writeFileSync(join(own, "..2026", "agent.yaml"), "id: a")
            symlinkSync("..2026", join(own, "..data"))
            symlinkSync("..data/agent.yaml", join(own, "agent.yaml"))
            const files = held()
            expect(files.readFileSync(join(own, "agent.yaml"), "utf8")).toBe("id: a")
            files.writeFileSync(join(own, "agent.yaml"), "id: b")
            expect(readFileSync(join(own, "..2026", "agent.yaml"), "utf8")).toBe("id: b")
            expect(lstatSync(join(own, "agent.yaml")).isSymbolicLink()).toBe(true)
        })

        test("an agent directory that is itself behind a link works, and holds", () => {
            symlinkSync(own, join(root, "alias"))
            symlinkSync("../other/secret.txt", join(own, "file"))
            const alias = join(root, "alias")
            const files = agentFiles(commandReach({ confine: "agent" }, alias), { proc })
            expect(files.readFileSync(join(alias, "mine.txt"), "utf8")).toBe("mine")
            files.writeFileSync(join(alias, "new.txt"), "x")
            expect(files.real(join(alias, "new.txt"))).toBe(join(own, "new.txt"))
            refusal(() => files.readFileSync(join(alias, "file")))
        })

        test("under workspace a person's link beside it is trusted, a command's inside is not", () => {
            mkdirSync(join(root, "shared"))
            writeFileSync(join(root, "shared", "fact.md"), "shared")
            symlinkSync("../shared", join(own, "knowledge"))
            symlinkSync("../../shared/fact.md", join(own, "workspace", "fact.md"))
            const files = held({ confine: "workspace" })
            const fact = join(own, "knowledge", "fact.md")
            expect(files.readFileSync(fact, "utf8")).toBe("shared")
            expect(files.readdirSync(join(own, "knowledge")).length).toBe(1)
            refusal(() => files.readFileSync(join(own, "workspace", "fact.md")))
            // A trusted link into the workspace does not vouch for one found there.
            symlinkSync("workspace", join(own, "ws"))
            refusal(() => files.readFileSync(join(own, "ws", "fact.md")))
            // Under agent a command makes both, until a person names the real folder.
            refusal(() => held().readFileSync(fact))
            const named = held({ writeRoots: ["../shared"] })
            expect(named.readFileSync(fact, "utf8")).toBe("shared")
        })

        test("a path outside that passes through nothing of the agent's is left alone", () => {
            mkdirSync(join(root, "team"))
            writeFileSync(join(root, "team", "REAL.md"), "soul")
            symlinkSync("REAL.md", join(root, "team", "SOUL.md"))
            const files = held()
            expect(files.readFileSync(join(own, "..", "team", "SOUL.md"), "utf8")).toBe("soul")
            files.writeFileSync(join(root, "team", "SOUL.md"), "new")
            expect(readFileSync(join(root, "team", "REAL.md"), "utf8")).toBe("new")
        })

        test("a circle of links is refused, and a pipe does not hold the runtime", () => {
            symlinkSync("round", join(own, "about"))
            symlinkSync("about", join(own, "round"))
            const files = held()
            expect(refusal(() => files.readFileSync(join(own, "round"))).message).toContain(
                "too many links",
            )
            if (spawnSync("mkfifo", [join(own, "pipe")]).status !== 0) return
            expect(refusal(() => files.readFileSync(join(own, "pipe"))).message).toContain(
                "not a file",
            )
        })

        test("no descriptor is left open, whatever happened", async () => {
            if (!PROC) return
            symlinkSync("../other", join(own, "dir"))
            symlinkSync("../other/secret.txt", join(own, "file"))
            spawnSync("mkfifo", [join(own, "pipe")])
            const files = held()
            const count = () => readdirSync("/proc/self/fd").length
            const quietly = async (act: () => unknown) => {
                try {
                    await act()
                } catch {
                    // The point is what is left open after it.
                }
            }
            const round = async () => {
                for (const path of [
                    "mine.txt",
                    "absent",
                    "file",
                    "pipe",
                    "dir/secret.txt",
                    "dir",
                    "",
                ]) {
                    const at = join(own, path)
                    for (const [name, act] of Object.entries(ACTS)) {
                        if (name === "open") await quietly(() => closeSync(files.openSync(at)))
                        else await quietly(() => act(files, at))
                    }
                    await quietly(() => files.readFile(at))
                    await quietly(() => files.writeFile(at, "x"))
                    await quietly(() => files.readdir(at))
                    await quietly(() => files.readdirSync(at))
                    await quietly(() => files.replaceSync(join(at, "n"), "x"))
                    await quietly(() => files.mkdirSync(join(at, "d", "e")))
                    await quietly(() => files.removeSync(join(at, "d"), { recursive: true }))
                }
            }
            await round()
            const before = count()
            for (let i = 0; i < 20; i += 1) await round()
            expect(count()).toBe(before)
        })
    })
}

/**
 * `box` and `box/f` in the agent's directory, each swapped for a link to `other` and back until the
 * test is done. The second only while the first is a folder, so both races are run.
 */
const SWAPPER = `
const { existsSync, renameSync, rmSync, symlinkSync, unlinkSync } = require("node:fs")
const [own, other] = process.argv.slice(1)
const tries = (act) => { try { act() } catch {} }
process.stdout.write("ready")
const pause = new Int32Array(new SharedArrayBuffer(4))
for (;;) {
    Atomics.wait(pause, 0, 0, 1)
    for (let i = 0; i < 100; i++) {
        tries(() => renameSync(own + "/box", own + "/kept"))
        tries(() => symlinkSync(other + "/box", own + "/box"))
        tries(() => unlinkSync(own + "/box"))
        tries(() => renameSync(own + "/kept", own + "/box"))
        // The test made a box of its own while there was none.
        if (existsSync(own + "/kept")) tries(() => rmSync(own + "/box", { recursive: true }))
    }
    for (let i = 0; i < 100; i++) {
        tries(() => renameSync(own + "/box/f", own + "/box/g"))
        tries(() => symlinkSync(other + "/box/f", own + "/box/f"))
        tries(() => unlinkSync(own + "/box/f"))
        tries(() => renameSync(own + "/box/g", own + "/box/f"))
    }
}
`

describe("while a command keeps swapping a folder and a file for a link", () => {
    let swapper: ChildProcess | undefined

    beforeEach(async () => {
        for (const dir of [own, other]) {
            mkdirSync(join(dir, "box", "deep"), { recursive: true })
            for (const name of ["f", "deep/f"]) {
                writeFileSync(join(dir, "box", name), dir === own ? "mine" : "theirs")
            }
        }
        writeFileSync(join(other, "box", "theirs"), "theirs")
        const started = spawn(process.execPath, ["-e", SWAPPER, own, other], {
            stdio: ["ignore", "pipe", "ignore"],
        })
        swapper = started
        await new Promise<void>((done) => started.stdout.once("data", () => done()))
    })
    afterEach(() => {
        swapper?.kill("SIGKILL")
    })

    const reach = () => ({ scope: "agent" as const, places: [own] })

    /** Until the time is up. Returns how often it worked and how often the link was seen and refused. */
    async function keepAt(act: () => unknown): Promise<{ done: number; refused: number }> {
        const until = Date.now() + RACE_MS
        let done = 0
        let refused = 0
        while (Date.now() < until) {
            try {
                await act()
                done += 1
            } catch (error) {
                if (isLinkRefusal(error)) refused += 1
                // Between two renames there is no folder at all, which is an ordinary error.
                else if ((error as NodeJS.ErrnoException).code === undefined) throw error
            }
        }
        if (process.env.RACE_MS !== undefined) console.log(`done ${done}, refused ${refused}`)
        return { done, refused }
    }

    // By inode a race can still be won in principle. Reading and writing a file that exists is where it
    // is compared so often that none was in minutes of this, so these two run both ways.
    for (const proc of PROC ? [true, false] : [false]) {
        const how = proc ? "/proc" : "inode"

        test(`read never returns the other agent's file (${how})`, async () => {
            const files = agentFiles(reach(), { proc })
            const seen = new Set<string>()
            const counts = await keepAt(async () => {
                seen.add(files.readFileSync(join(own, "box", "f"), "utf8"))
                seen.add(await files.readFile(join(own, "box", "f"), "utf8"))
            })
            // A link further up than the folder that is opened, which opening without links misses.
            await keepAt(() => {
                seen.add(files.readFileSync(join(own, "box", "deep", "f"), "utf8"))
            })
            expect(seen.has("theirs")).toBe(false)
            // By inode it needs the folder to stay put for a while, which a tight loop may not allow.
            if (proc) expect(counts.done).toBeGreaterThan(0)
            expect(counts.refused).toBeGreaterThan(0)
        })

        test(`write and append never reach it (${how})`, async () => {
            const files = agentFiles(reach(), { proc })
            const before = tree(other)
            const counts = await keepAt(async () => {
                files.writeFileSync(join(own, "box", "f"), "mine")
                await files.writeFile(join(own, "box", "f"), "mine", { flag: "a" })
                files.chmodSync(join(own, "box", "f"), 0o600)
            })
            expect(tree(other)).toBe(before)
            if (proc) expect(counts.done).toBeGreaterThan(0)
            expect(counts.refused).toBeGreaterThan(0)
        })
    }

    if (PROC) {
        // Without confine nothing holds a command either, so this is the check before the open, as ever.
        test("with no reach a caller's check sees where a link leads, and the open is plain", async () => {
            const files = agentFiles(undefined, {
                check: (real) => {
                    if (!real.startsWith(`${own}/`)) throw elsewhere(real)
                },
            })
            const before = tree(other)
            const seen = new Set<string>()
            let refused = 0
            const until = Date.now() + RACE_MS
            while (Date.now() < until) {
                try {
                    seen.add(files.readFileSync(join(own, "box", "f"), "utf8"))
                } catch (error) {
                    if (error instanceof HarnessError) refused += 1
                }
            }
            expect(seen.has("mine")).toBe(true)
            expect(refused).toBeGreaterThan(0)
            expect(tree(other)).toBe(before)
        })

        test("list never returns its names", async () => {
            const files = agentFiles(reach())
            const seen = new Set<string>()
            const counts = await keepAt(async () => {
                for (const entry of files.readdirSync(join(own, "box"))) seen.add(entry.name)
                for (const entry of await files.readdir(join(own, "box"))) seen.add(entry.name)
                if (files.existsSync(join(own, "box", "theirs"))) seen.add("theirs")
            })
            expect(seen.size).toBeGreaterThan(0)
            expect(seen.has("theirs")).toBe(false)
            expect(counts.refused).toBeGreaterThan(0)
        })

        test("replace, make and remove never happen there", async () => {
            const files = agentFiles(reach())
            const before = tree(other)
            const box = (...names: string[]) => join(own, "box", ...names)
            // Each in a loop of its own, or the rarer races are hardly run.
            for (const acts of [
                [
                    () => files.writeFileSync(box("new"), "x", { flag: "wx" }),
                    () => files.removeSync(box("new")),
                ],
                [() => files.replaceSync(box("cache"), "x")],
                [() => files.replaceSync(box("deep", "f"), "mine")],
                [
                    () => files.mkdirSync(box("a", "b")),
                    () => files.removeSync(box("a"), { recursive: true }),
                ],
                [() => files.removeSync(box("theirs"))],
                [() => files.removeSync(box("deep"), { recursive: true })],
            ]) {
                let at = 0
                const counts = await keepAt(() => acts[at++ % acts.length]?.())
                expect(tree(other)).toBe(before)
                expect(counts.done).toBeGreaterThan(0)
                expect(counts.refused).toBeGreaterThan(0)
            }
        })
    }
})

const elsewhere = (real: string) =>
    new HarnessError({ code: "elsewhere", message: `${real} is elsewhere`, hint: "Test." })

test("a check is asked where a path leads before anything there is opened, made or listed", async () => {
    symlinkSync(other, join(own, "dir"))
    symlinkSync("../other/new.txt", join(own, "dangling"))
    const before = tree(other)
    for (const reach of [undefined, { scope: "agent" as const, places: [own] }]) {
        const asked: string[] = []
        const files = agentFiles(reach, {
            check: (real) => {
                asked.push(real)
                if (!real.startsWith(`${own}/`)) throw elsewhere(real)
            },
        })
        expect(files.readFileSync(join(own, "mine.txt"), "utf8")).toBe("mine")
        expect(asked).toEqual([join(own, "mine.txt")])
        for (const act of [
            () => files.readFileSync(join(own, "dir", "secret.txt")),
            () => files.readFile(join(own, "dir", "secret.txt")),
            () => files.writeFileSync(join(own, "dangling"), "x"),
            () => files.mkdirSync(join(own, "dir", "new")),
            () => files.readdir(join(own, "dir")),
            () => files.existsSync(join(own, "dir", "secret.txt")),
        ]) {
            // The caller's own words, not the link rule's.
            const said = await (async () => act())().catch((error: HarnessError) => error.code)
            expect(said).toBe("elsewhere")
        }
    }
    expect(tree(other)).toBe(before)
})

test("with a check alone, a path opens as node:fs opens it", async () => {
    const files = agentFiles(undefined, { check: () => {} })
    const code = async (act: () => unknown) =>
        (async () => act())().then(
            () => "",
            (error: NodeJS.ErrnoException) => error.code,
        )
    for (const path of ["/", own, join(own, "absent"), join(own, "mine.txt", "x")]) {
        // Node's readFile on an open folder is empty, with no error.
        expect(await code(() => files.readFile(path, "utf8"))).toBe(
            await code(() => plainFiles.readFile(path, "utf8")),
        )
    }
    expect(files.readFileSync("/dev/null", "utf8")).toBe("")
    const fd = files.openSync(join(own, "both"), "w+")
    try {
        writeFileSync(fd, "text")
        const back = Buffer.alloc(4)
        readSync(fd, back, 0, 4, 0)
        expect(back.toString()).toBe("text")
    } finally {
        closeSync(fd)
    }
})

test("leadsTo: `..` inside a link is the parent of where the link leads", () => {
    mkdirSync(join(own, "a"))
    mkdirSync(join(root, "far", "near"), { recursive: true })
    symlinkSync("../../far/near", join(own, "a", "l"))
    symlinkSync("l/../x", join(own, "a", "m"))
    expect(leadsTo(join(own, "a", "m"))).toBe(join(root, "far", "x"))
    renameSync(join(root, "far"), join(root, "gone"))
    expect(leadsTo(join(own, "a", "m"))).toBe(join(root, "far", "x"))
    linkSync(join(own, "mine.txt"), join(own, "hard"))
    expect(leadsTo(join(own, "hard"))).toBe(join(own, "hard"))
})
