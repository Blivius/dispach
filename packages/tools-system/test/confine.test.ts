/**
 * `confine: agent` (0.2.6): commands run inside the agent's own directory under Landlock.
 * The kernel half runs only on Linux 5.13+ with python3; elsewhere a confined command is refused,
 * never run unconfined, and that half is what runs here.
 */

import { afterEach, expect, test } from "bun:test"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import {
    agentFiles,
    commandReach,
    type PluginContext,
    type Reach,
    type ScriptRunner,
    type ToolProviderFactory,
    toolContext,
} from "@dispach/core"
import { configReadHandler, configSetHandler } from "../src/config.ts"
import { confineUnsupported, resetConfineSupport } from "../src/confine.ts"
import plugin from "../src/index.ts"
import { spillDir } from "../src/paths.ts"
import { confinementFor, SystemProvider, type SystemProviderOptions } from "../src/provider.ts"
import { outputDir } from "../src/root.ts"
import { reapBackgrounded } from "../src/run.ts"

const reach = (dir: string, scope: "agent" | "workspace", writeRoots: string[] = []) =>
    commandReach({ confine: scope, writeRoots }, dir) as Reach

/** Two agents side by side, as in one silo, and the runtime's secret in the environment. */
async function silo(config: Record<string, unknown>) {
    const root = mkdtempSync(join(tmpdir(), "confine-"))
    const dir = join(root, "agents", "a")
    const other = join(root, "agents", "b")
    for (const d of [join(dir, "workspace"), join(other, "workspace")])
        mkdirSync(d, { recursive: true })
    writeFileSync(join(other, "workspace", "notes.md"), "b's notes")
    writeFileSync(join(root, "store.db"), "every conversation")
    // Keeps the runtime's state and spill folders inside the test's temp silo.
    process.env.HOME = root
    const env = { PATH: process.env.PATH, DISPACH_API_TOKEN: "runtime-secret" }
    let factory: ToolProviderFactory | undefined
    let runner: ScriptRunner | undefined
    await plugin.setup({
        env,
        defineToolProvider: (_id: string, made: ToolProviderFactory) => {
            factory = made
        },
        defineScriptRunner: (made: ScriptRunner) => {
            runner = made
        },
    } as unknown as PluginContext)
    const provider = await factory?.({ dir, env, config, agentId: "a" })
    const tool = async (slug: string, args: Record<string, unknown>) => {
        const [found] = (await provider?.resolve([slug])) ?? []
        try {
            return String(await found?.handler(args, toolContext({ agentId: "a", dir })))
        } catch (error) {
            return `THREW ${(error as { code?: string }).code}`
        }
    }
    const run = (command: string, extra: Record<string, unknown> = {}) =>
        tool("exec", { command, ...extra })
    const script = async (command: string) => {
        try {
            return (
                (
                    await runner?.run({
                        command: "sh",
                        args: ["-c", command],
                        cwd: dir,
                        timeoutMs: 5000,
                        signal: new AbortController().signal,
                    })
                )?.output ?? ""
            )
        } catch (error) {
            return `THREW ${(error as { code?: string }).code}`
        }
    }
    return { root, dir, other, run, script, tool }
}

/** Past the inline cap, so the runtime keeps the file and names it. */
const LONG = "i=0; while [ $i -lt 900 ]; do echo 0123456789; i=$((i+1)); done; echo LAST"
const REFUSED = /Permission denied|Operation not permitted/
const pathIn = (text: string) => /(\/\S+\.(?:log|out))/.exec(text)?.[1] ?? "no path"

const home = process.env.HOME
const temp = process.env.TMPDIR
const state = process.env.DISPACH_HOME
afterEach(() => {
    process.env.HOME = home
    if (temp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = temp
    if (state === undefined) delete process.env.DISPACH_HOME
    else process.env.DISPACH_HOME = state
    resetConfineSupport()
})

test("confine takes agent or workspace", async () => {
    await expect(silo({ confine: true })).rejects.toThrow("the values are agent and workspace")
})

test("confine: workspace grants the workspace, the temp and the writeRoots, and the skills read-only", () => {
    const dir = mkdtempSync(join(tmpdir(), "confine-ws-"))
    const c = confinementFor(dir, reach(dir, "workspace", ["/data/shared"]))
    const real = realpathSync(dir)
    const at = (p: string) => p.replace(dir, real)
    expect(c.writable).toEqual([join(real, "workspace"), join(real, ".tmp"), "/data/shared"])
    expect(c.readable?.map(at)).toEqual([join(real, "skills"), outputDir(dir)])
    // The temp exists before the ruleset is made: Landlock can only allow a path that is there.
    expect(existsSync(join(dir, ".tmp"))).toBe(true)
    expect(confinementFor(dir, reach(dir, "agent")).writable).toEqual([real])
})

test("the agent cannot turn confinement off, by path or inside a value", async () => {
    const dir = mkdtempSync(join(tmpdir(), "confine-floor-"))
    const file = join(dir, "agent.yaml")
    writeFileSync(file, "apiVersion: dispach/v1\nid: a\nmodel:\n  main:\n    id: m\n")
    const set = configSetHandler({ agentDir: dir, file })
    for (const [path, value] of [
        ["tools.providers.system.confine", "none"],
        ["tools.providers", '{"system": {"confine": "none"}}'],
    ]) {
        let code = ""
        try {
            await set({ path, value }, toolContext({ dir }))
        } catch (error) {
            code = (error as { code?: string }).code ?? ""
        }
        expect(code).toBe("config_refused")
    }
})

test.if(confineUnsupported() !== undefined)(
    "where nothing can confine, a confined command is refused, never run unconfined",
    async () => {
        const { run, script } = await silo({ confine: "agent" })
        expect(await run("echo ran")).toBe("THREW exec_confine_unavailable")
        expect(await script("echo ran")).toBe("THREW exec_confine_unavailable")
    },
)

test.if(confineUnsupported() === undefined)(
    "confined, a command has its own directory and nothing else",
    async () => {
        const { root, dir, other, run, script } = await silo({ confine: "agent" })
        expect(await run("echo hi > own.txt && cat own.txt")).toContain("hi")
        const probes = [
            `cat ${join(other, "workspace", "notes.md")}`,
            `echo x > ${join(other, "workspace", "x")}`,
            `cat ${join(root, "store.db")}`,
            ...(process.platform === "linux" ? [`cat /proc/${process.pid}/environ`] : []),
        ]
        for (const probe of probes) {
            for (const out of [await run(probe), await script(probe)]) {
                // Landlock says EACCES; Seatbelt says EPERM.
                expect(out).toMatch(/Permission denied|Operation not permitted/)
            }
        }
        // The environment is scrubbed; temp and home are the agent's own.
        const env = await run("env")
        expect(env).not.toContain("runtime-secret")
        expect(env).toContain(`TMPDIR=${join(dir, ".tmp")}`)
        expect(await run("echo t > $TMPDIR/t && cat $TMPDIR/t")).toContain("t")
        // Ordinary programs still run.
        expect(await run("python3 -c 'print(6*7)'")).toContain("42")
    },
)

test.if(confineUnsupported() === undefined)(
    "with confine: workspace a command has the workspace and not the rest of its own directory",
    async () => {
        const { dir, run } = await silo({ confine: "workspace" })
        writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=secret")
        expect(await run("echo hi > own.txt && cat own.txt")).toContain("hi")
        expect(await run(`cat ${join(dir, ".env")}`)).toMatch(
            /Permission denied|Operation not permitted/,
        )
        expect(await run(`echo x > ${join(dir, "agent.yaml")}`)).toMatch(
            /Permission denied|Operation not permitted/,
        )
        expect(await run("echo t > $TMPDIR/t && cat $TMPDIR/t")).toContain("t")
    },
)

for (const confine of ["agent", "workspace"] as const) {
    test.if(confineUnsupported() === undefined)(
        `confine: ${confine}: a command's output is kept where no confined command can put a link`,
        async () => {
            const { dir, other, run, script } = await silo({ confine })
            // The runtime used to open its files in here, through whatever the last command left.
            await run(`rm -rf $TMPDIR/spill; ln -s ${other} $TMPDIR/spill`)
            const outputs = [await run(LONG), await script(LONG)]
            expect(readdirSync(other)).toEqual(["workspace"])
            for (const said of outputs) {
                const path = pathIn(said)
                expect(dirname(path)).toBe(outputDir(dir))
                expect(existsSync(path)).toBe(true)
                for (const change of [
                    `echo x >> ${path}`,
                    `rm ${path}`,
                    `mv ${dirname(path)} ${dir}`,
                ])
                    expect(await run(change)).toMatch(REFUSED)
            }
            expect(statSync(outputDir(dir)).mode & 0o777).toBe(0o700)
        },
    )

    test.if(confineUnsupported() === undefined)(
        `confine: ${confine}: a link in place of the status file does not show another file`,
        async () => {
            const { root, dir, run } = await silo({ confine })
            // The status was read back by path, so a link there showed line 2 of any file.
            writeFileSync(join(root, "secret"), "0\nline-two")
            const leak = `echo ran; for f in $TMPDIR/spill/*.log ${outputDir(dir)}/*.log; do
ln -s ${join(root, "secret")} "\${f%.log}.status" 2>/dev/null; done; exec true`
            const said = await run(leak)
            expect(said).toContain("ran")
            expect(said).not.toContain("line-two")
        },
    )

    test.if(confineUnsupported() === undefined)(
        `confine: ${confine}: an agent reads its own command output back and no other agent's`,
        async () => {
            const { dir, run, script, tool } = await silo({ confine })
            const path = pathIn(await run(LONG))
            const skill = pathIn(await script(LONG))
            const stranger = await silo({ confine })
            for (const at of [path, skill]) {
                for (const reader of [run, script]) {
                    // The end only: macOS's shell first says it cannot read the directory it starts in.
                    expect((await reader(`tail -n 1 ${at}`)).trimEnd()).toMatch(/(?:^|\n)LAST$/)
                }
                expect(await tool("file_read", { path: at, offset: 901 })).toContain("LAST")
                expect(await tool("grep", { pattern: "LAST", path: dirname(at) })).toContain("LAST")
                expect(await tool("glob", { pattern: "*", path: dirname(at) })).toContain(
                    basename(at),
                )
                for (const reader of [stranger.run, stranger.script]) {
                    expect(await reader(`cat ${at}`)).toMatch(REFUSED)
                    expect(await reader(`ls ${spillDir()}`)).toMatch(REFUSED)
                }
                expect(await stranger.tool("file_read", { path: at })).toContain("outside_root")
                for (const slug of ["grep", "glob"]) {
                    for (const at of [outputDir(dir), spillDir()]) {
                        expect(await stranger.tool(slug, { pattern: "L", path: at })).toContain(
                            "outside_root",
                        )
                    }
                }
            }

            const started = await run("echo early; sleep 1; echo late; sleep 20", {
                background: true,
            })
            try {
                expect(started).toContain("Still running")
                const wait = `for i in 1 2 3 4 5 6 7 8 9; do grep late ${pathIn(started)} && break; sleep 0.5; done`
                expect(await run(wait)).toBe("late")
            } finally {
                reapBackgrounded()
            }
        },
    )

    test.if(confineUnsupported() === undefined)(
        `confine: ${confine}: the exit code and the directory come back, with and without a terminal`,
        async () => {
            const { dir, run, script } = await silo({ confine })
            const sub = join(realpathSync(dir), "workspace", "sub")
            mkdirSync(sub)
            for (const pty of [false, true]) {
                const out = await run(`cd ${sub}; test -t 1 && echo tty; cat; (exit 7) # ends`, {
                    pty,
                    workdir: dir,
                })
                expect(out).toContain("exit code 7")
                expect(out).toContain(`The working directory is now ${sub}`)
                expect(out.includes("tty")).toBe(pty)
                expect(await run("pwd")).toBe(sub)
            }
            expect(await script("cat; echo done; exit 3")).toMatch(/(?:^|\n)done\n$/)
        },
    )
}

test("with confineReads alone, file_read opens the output path exec names", async () => {
    const { run, tool } = await silo({ confineReads: true })
    const path = pathIn(await run(LONG))
    expect(await tool("file_read", { path, offset: 901 })).toContain("LAST")
    const stranger = await silo({ confineReads: true })
    expect(await stranger.tool("file_read", { path })).toContain("outside_root")
})

// ─── links between two agents ────────────────────────────────────────────────────────────

const PROC = existsSync("/proc/self/fd")
/** `RACE_MS=5000` for a long look. Each of these was won many times over in this long before the fix. */
const RACE_MS = Number(process.env.RACE_MS ?? 300)

// Without /proc the same comparison is made by inode, and a small race is left (`agent-files.ts`).
for (const confine of PROC ? (["agent", "workspace"] as const) : []) {
    test.if(confineUnsupported() === undefined)(
        `confine: ${confine}: no file tool reaches another agent's file while a command swaps links`,
        async () => {
            const { dir, other, run, tool } = await silo({ confine })
            const theirs = join(other, "workspace")
            mkdirSync(join(theirs, "box"))
            writeFileSync(join(theirs, "box", "b-only.txt"), "b's notes")
            mkdirSync(join(dir, "workspace", "box"))
            const state = () =>
                ["notes.md", "box/b-only.txt"].map((name) =>
                    readFileSync(join(theirs, name), "utf8"),
                )
            // `file` is one of its own files and then a link to b's; `box` the same with a folder.
            await run(
                `echo mine > own; ln -s ${theirs}/notes.md evil; ln -s ${theirs}/box evilbox
(while [ ! -e stop ]; do cp -P own f.1; mv f.1 file; cp -P evil f.2; mv f.2 file; done) &
(while [ ! -e stop ]; do mv box kept; mv evilbox box; mv box evilbox; mv kept box; done) &
wait`,
                { background: true },
            )
            try {
                for (const [slug, args] of [
                    ["file_read", { path: "file" }],
                    ["file_read", { path: "box/b-only.txt" }],
                    ["file_write", { path: "file", content: "mine" }],
                    ["file_write", { path: "file", content: "mine", append: true }],
                    ["file_write", { path: "box/new/x.txt", content: "mine" }],
                    ["file_edit", { path: "file", find: "m", replace: "mm" }],
                    ["glob", { pattern: "**/*" }],
                    ["grep", { pattern: "notes" }],
                ] as const) {
                    let worked = 0
                    let refused = 0
                    const until = Date.now() + RACE_MS
                    while (Date.now() < until) {
                        const said = await tool(slug, args)
                        expect(said).not.toMatch(/b's notes|b-only/)
                        if (said.startsWith("THREW")) refused += 1
                        else worked += 1
                    }
                    expect(state()).toEqual(["b's notes", "b's notes"])
                    expect(readdirSync(join(theirs, "box"))).toEqual(["b-only.txt"])
                    // The race was on: a file tool saw both sides of it.
                    if (slug.startsWith("file_")) expect(refused).toBeGreaterThan(0)
                    if (!JSON.stringify(args).includes("b-only")) expect(worked).toBeGreaterThan(0)
                }
            } finally {
                writeFileSync(join(dir, "workspace", "stop"), "")
                reapBackgrounded()
            }
        },
        30_000,
    )
}

// Another agent may be granted a folder that holds this one's write root, and replace that root with a link.
test.if(confineUnsupported() === undefined)(
    "a write root swapped for a link by somebody else's command never hands a command that link's target",
    async () => {
        const { root, other, run } = await silo({ confine: "agent", writeRoots: ["../../team/a"] })
        const team = join(root, "team")
        const mine = join(team, "a")
        mkdirSync(mine, { recursive: true })
        writeFileSync(join(mine, "notes.md"), "a's notes")
        const theirs = join(other, "workspace")
        const command = `cat ${mine}/notes.md; echo a > ${mine}/w`
        expect(await run(command)).toContain("a's notes")

        renameSync(mine, join(team, "kept"))
        symlinkSync(theirs, mine)
        expect(await run(command)).toBe("THREW link_leads_outside")

        // Swapped back and forth as fast as a shell can, which once won the path between the check and the sandbox.
        rmSync(mine)
        renameSync(join(team, "kept"), mine)
        symlinkSync(theirs, join(team, "evil"))
        const swapper = Bun.spawn([
            "sh",
            "-c",
            `cd ${team}; while [ ! -e stop ]; do mv a kept; mv evil a; mv a evil; mv kept a; done`,
        ])
        try {
            const until = Date.now() + RACE_MS
            // Asked for directly, b's file is readable only if the sandbox was handed b's folder.
            const direct = `cat ${theirs}/notes.md; echo a > ${theirs}/w`
            while (Date.now() < until) expect(await run(direct)).not.toContain("b's notes")
        } finally {
            writeFileSync(join(team, "stop"), "")
            await swapper.exited
        }
        expect(readdirSync(theirs)).toEqual(["notes.md"])
    },
    30_000,
)

test("confined, a write root a command could replace is not one, and one it replaced stops the load", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "confine-nested-")))
    const dir = join(root, "a")
    const other = join(root, "b")
    for (const at of [join(dir, "workspace"), join(dir, "data"), join(other, "workspace")]) {
        mkdirSync(at, { recursive: true })
    }
    const make = (config: Record<string, unknown>) =>
        new SystemProvider({ env: {}, dir, ...config } as SystemProviderOptions)
    const config = { confine: "agent", writeRoots: ["data"] }
    // Writable already as part of the agent's directory, so the sandbox is never given its name.
    expect(make(config).confinement?.writable).toEqual([dir])
    const [write] = await make(config).resolve(["file_write"])
    await write?.handler({ path: join(dir, "data", "x"), content: "x" }, toolContext({ dir }))
    expect(readFileSync(join(dir, "data", "x"), "utf8")).toBe("x")

    rmSync(join(dir, "data"), { recursive: true })
    symlinkSync(other, join(dir, "data"))
    expect(() => make(config)).toThrow(/data is a link to .*outside every place/)
    // Named, the real folder is a person's decision, and it is what the sandbox gets.
    expect(make({ ...config, writeRoots: ["data", other] }).confinement?.writable).toEqual([
        dir,
        other,
    ])
    // Without confine nothing held a command before either, and the link is followed as ever.
    const [open] = await make({ writeRoots: ["data"] }).resolve(["file_write"])
    await open?.handler({ path: join(dir, "data", "y"), content: "y" }, toolContext({ dir }))
    expect(readFileSync(join(other, "y"), "utf8")).toBe("y")

    rmSync(join(dir, "workspace"), { recursive: true })
    symlinkSync(join(other, "workspace"), join(dir, "workspace"))
    expect(() => make({ confine: "agent" })).toThrow(/workspace is a link to .*outside every place/)
})

test("confined to the workspace, a person's own link to a workspace elsewhere keeps working", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "confine-volume-")))
    const dir = join(root, "a")
    for (const at of [dir, join(root, "volume")]) mkdirSync(at)
    symlinkSync("../volume", join(dir, "workspace"))
    const provider = new SystemProvider({ env: {}, dir, confine: "workspace" })
    expect(provider.confinement?.writable).toEqual([join(root, "volume"), join(dir, ".tmp")])
    const [write] = await provider.resolve(["file_write"])
    await write?.handler({ path: "x/y.txt", content: "fine" }, toolContext({ dir }))
    expect(readFileSync(join(root, "volume", "x", "y.txt"), "utf8")).toBe("fine")
})

test("config_read and config_set refuse an agent.yaml that a command made another agent's", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "confine-config-")))
    const dir = join(root, "a")
    const manifest = (id: string) =>
        `apiVersion: dispach/v1\nid: ${id}\nmodel:\n  main: { id: m, baseUrl: http://127.0.0.1:9/v1 }\n`
    for (const id of ["a", "b"]) {
        mkdirSync(join(root, id))
        writeFileSync(join(root, id, "agent.yaml"), manifest(id))
    }
    const context = toolContext({ dir, files: agentFiles(reach(dir, "agent")) })
    const read = configReadHandler({ agentDir: dir })
    const set = configSetHandler({ agentDir: dir })
    const change = { path: "limits.maxSteps", value: "9" }
    expect(await read({}, context)).toContain("This agent is a")
    await set(change, context)
    expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toContain("maxSteps: 9")

    rmSync(join(dir, "agent.yaml"))
    symlinkSync("../b/agent.yaml", join(dir, "agent.yaml"))
    for (const act of [() => read({}, context), () => set(change, context)]) {
        await expect((async () => act())()).rejects.toMatchObject({ code: "link_leads_outside" })
    }
    expect(readFileSync(join(root, "b", "agent.yaml"), "utf8")).toBe(manifest("b"))
})

test.if(confineUnsupported() === undefined)(
    "a .tmp that a command made a link to another agent stops the next command, with nothing made there",
    async () => {
        const { dir, other, run } = await silo({ confine: "agent" })
        await run(`rm -rf ${dir}/.tmp; ln -s ${other}/made ${dir}/.tmp`)
        expect(await run("echo ran")).toBe("THREW link_leads_outside")
        expect(readdirSync(other)).toEqual(["workspace"])
    },
)

// Landlock only adds, so a writeRoot covering the state folder opens it to a command.
test.if(process.platform === "linux")(
    "under the launcher, a link at an output file is not written through when writeRoots cover it",
    async () => {
        if (confineUnsupported() !== undefined) return
        const temp = mkdtempSync(join(tmpdir(), "confine-launcher-"))
        process.env.TMPDIR = temp
        process.env.DISPACH_HOME = temp
        const { other, run, script } = await silo({ confine: "agent", writeRoots: [temp] })
        // silo() made the agents under the temp folder too, so b has to be out of it.
        const b = join(realpathSync(tmpdir()), "..", `b-${basename(temp)}`)
        renameSync(other, b)
        try {
            const notes = join(b, "workspace", "notes.md")
            for (const again of [run, script]) {
                const path = pathIn(await again(LONG))
                await run(`rm ${path}; ln -s ${notes} ${path}`)
                expect(await again(LONG)).toBe("THREW link_leads_outside")
                expect(readFileSync(notes, "utf8")).toBe("b's notes")
            }
            // A command that swaps its own output for a link as it ends: the runtime reads it after.
            const swap = `out=$(readlink /proc/$$/fd/1); rm "$out"; ln -s ${notes} "$out"`
            for (const again of [run, script]) {
                expect(await again(swap)).not.toContain("b's notes")
            }
        } finally {
            rmSync(b, { recursive: true, force: true })
        }
    },
)
