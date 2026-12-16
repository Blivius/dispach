/**
 * `confine: agent` (0.2.6): commands run inside the agent's own directory under sandhold or Landlock.
 * The kernel half runs only where one of them can confine (sandhold found through DISPACH_SANDHOLD, the
 * package or PATH; or Linux 5.13+ with python3); elsewhere a confined command is refused, never run
 * unconfined, and that half is what runs here.
 */

import { afterEach, expect, test } from "bun:test"
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    statSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import {
    type PluginContext,
    type ScriptRunner,
    type ToolProviderFactory,
    toolContext,
} from "@dispach/core"
import { configSetHandler } from "../src/config.ts"
import {
    confineUnsupported,
    findSandhold,
    resetConfineSupport,
    sandholdSettings,
} from "../src/confine.ts"
import plugin from "../src/index.ts"
import { spillDir } from "../src/paths.ts"
import { confinementFor } from "../src/provider.ts"
import { outputDir, resolveRoots } from "../src/root.ts"
import { reapBackgrounded } from "../src/run.ts"

/** Two agents side by side, as in one silo, and the runtime's secret in the environment. */
async function silo(config: Record<string, unknown>) {
    const root = mkdtempSync(join(tmpdir(), "confine-"))
    const dir = join(root, "agents", "a")
    const other = join(root, "agents", "b")
    for (const d of [join(dir, "workspace"), join(other, "workspace")])
        mkdirSync(d, { recursive: true })
    writeFileSync(join(other, "workspace", "notes.md"), "b's notes")
    writeFileSync(join(root, "store.db"), "every conversation")
    // On macOS sandhold closes the home folder, where the runtime's state lives; the silo stands in.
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
const named = process.env.DISPACH_SANDHOLD
afterEach(() => {
    process.env.HOME = home
    if (temp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = temp
    if (named === undefined) delete process.env.DISPACH_SANDHOLD
    else process.env.DISPACH_SANDHOLD = named
    resetConfineSupport()
})

const sandhold = findSandhold().path !== undefined

test("confine takes agent or workspace", async () => {
    await expect(silo({ confine: true })).rejects.toThrow("the values are agent and workspace")
})

test("confine: workspace grants the workspace, the temp and the writeRoots, and the skills read-only", () => {
    const dir = mkdtempSync(join(tmpdir(), "confine-ws-"))
    const c = confinementFor(dir, resolveRoots(dir, ["/data/shared"], true), "workspace")
    const real = realpathSync(dir)
    const at = (p: string) => p.replace(dir, real)
    expect(c.writable.map(at)).toEqual([
        join(real, "workspace"),
        join(real, ".tmp"),
        "/data/shared",
    ])
    expect(c.readable?.map(at)).toEqual([join(real, "skills"), outputDir(dir)])
    // The temp exists before the ruleset is made: Landlock can only allow a path that is there.
    expect(existsSync(join(dir, ".tmp"))).toBe(true)
    expect(confinementFor(dir, resolveRoots(dir, [], true)).writable).toEqual([resolve(dir)])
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

test("sandhold reads on Linux what the launcher lets it read, and on macOS loses the home folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "confine-settings-"))
    const agent = confinementFor(dir, resolveRoots(dir, [], true))
    const real = resolve(dir)
    expect(sandholdSettings(agent, "linux", "/home/u")).toEqual({
        denyRead: ["/"],
        read: [
            ...["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt", "/proc", "/sys"],
            outputDir(dir),
        ],
        write: [real],
        // Deeper than a writeRoot that covers the temp directory, so it wins there.
        denyWrite: [spillDir()],
        allowGitConfig: true,
        network: "any",
    })
    // The agent's own folder is a write root, so it is not denied as well: a tie would go to the deny.
    const own = sandholdSettings(agent, "darwin", "/Users/u")
    // macOS reads the temp directory by default, where every agent's command output is kept.
    expect(own.denyRead).toEqual(["/Users/u", resolve(dir, ".."), spillDir()])
    expect(own.read).toEqual([outputDir(dir)])
    const workspace = confinementFor(dir, resolveRoots(dir, [], true), "workspace", "none", {
        wallSeconds: 60,
    })
    const mac = sandholdSettings(workspace, "darwin", "/Users/u")
    expect(mac.denyRead).toEqual(["/Users/u", resolve(dir, ".."), spillDir(), real])
    expect(mac.read).toEqual([join(real, "skills"), outputDir(dir)])
    expect(mac.network).toBe("none")
    expect(mac.limits).toEqual({ wallSeconds: 60 })
    const listed = confinementFor(dir, resolveRoots(dir, [], true), "agent", {
        allow: ["github.com"],
        deny: ["gist.github.com"],
    })
    expect(sandholdSettings(listed, "linux").network).toEqual({
        allowedDomains: ["github.com"],
        deniedDomains: ["gist.github.com"],
    })
})

test("network and limits need confine, and are checked before anything runs", async () => {
    const cases: [Record<string, unknown>, string][] = [
        [{ network: "none" }, "without confine"],
        [{ limits: { memoryMb: 512 } }, "without confine"],
        [{ confine: "agent", network: "any" }, "network is"],
        [{ confine: "agent", network: { deny: ["x.com"] } }, "has no allow list"],
        [{ confine: "agent", network: { allow: "github.com" } }, "must be a list"],
        [{ confine: "agent", network: { allow: [], other: 1 } }, "takes only allow and deny"],
        [{ confine: "agent", limits: { memoryMb: 0 } }, "memoryMb is 0"],
        [{ confine: "agent", limits: { memoryMb: 1.5 } }, "memoryMb is 1.5"],
        [{ confine: "agent", limits: { ram: 1 } }, "ram, which is not a limit"],
    ]
    for (const [config, said] of cases) await expect(silo(config)).rejects.toThrow(said)
    await silo({ confine: "agent", network: { allow: ["github.com"] }, limits: { processes: 64 } })
})

test("the agent cannot widen the sandbox's network or limits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "confine-net-"))
    const file = join(dir, "agent.yaml")
    writeFileSync(file, "apiVersion: dispach/v1\nid: a\nmodel:\n  main:\n    id: m\n")
    const set = configSetHandler({ agentDir: dir, file })
    for (const [path, value] of [
        ["tools.providers.system.network", "none"],
        ["tools.providers.system.network.allow", '["evil.example"]'],
        ["tools.providers.system.limits.memoryMb", "99999"],
        ["tools.providers", '{"system": {"limits": {}}}'],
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

test("DISPACH_SANDHOLD names the binary, and empty turns sandhold off", () => {
    process.env.DISPACH_SANDHOLD = ""
    resetConfineSupport()
    expect(findSandhold().path).toBeUndefined()
    expect(confineUnsupported({ agentDir: "/a", writable: ["/a"], network: "none" })).toContain(
        "turns sandhold off",
    )
    process.env.DISPACH_SANDHOLD = "/no/such/sandhold"
    resetConfineSupport()
    expect(findSandhold().why).toContain("which is not a program")
})

test("without sandhold, network or limits refuse rather than run unheld", async () => {
    process.env.DISPACH_SANDHOLD = ""
    resetConfineSupport()
    const { run, script } = await silo({ confine: "agent", limits: { wallSeconds: 5 } })
    expect(await run("echo ran")).toBe("THREW exec_confine_unavailable")
    expect(await script("echo ran")).toBe("THREW exec_confine_unavailable")
})

test.if(sandhold)(
    "under sandhold a blocked domain and a limit each name their setting",
    async () => {
        const { run } = await silo({
            confine: "agent",
            network: { allow: ["github.com"] },
            limits: { wallSeconds: 1 },
        })
        // Refused by the proxy before any name is looked up, so this needs no network.
        const blocked = await run(
            "python3 -c \"import urllib.request; urllib.request.urlopen('http://example.org')\"",
        )
        expect(blocked).toContain("sandhold: blocked example.org:80")
        expect(blocked).toContain("tools.providers.system.network")
        const stopped = await run("sleep 5")
        expect(stopped).toContain("its time limit of 1 s")
        expect(stopped).toContain("tools.providers.system.limits")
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
            // Seatbelt allows a command no terminal of its own, so under sandhold macOS has only the first.
            for (const pty of process.platform === "darwin" ? [false] : [false, true]) {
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

test.if(sandhold)(
    "a writeRoot that covers the temp directory does not open the runtime's output folders",
    async () => {
        // A temp directory of its own: sandhold looks through a whole write root before it starts.
        const temp = mkdtempSync(join(tmpdir(), "confine-temp-"))
        process.env.TMPDIR = temp
        const { dir, other, run } = await silo({ confine: "agent", writeRoots: [temp] })
        expect(dirname(spillDir())).toBe(temp)
        const own = outputDir(dir)
        const said = await run(
            `rmdir ${own}; mv ${own} ${dir}/moved; ln -s ${other} ${own}; echo x`,
        )
        // Held by a mount where the system has user namespaces, else sandhold runs nothing at all.
        expect(said).toMatch(
            /Nothing ran\. tools\.providers\.system\.writeRoots|denied|not permitted|Read-only/,
        )
        expect(lstatSync(own).isDirectory()).toBe(true)
    },
)
