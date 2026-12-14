/**
 * `confine: agent` (0.2.6): commands run inside the agent's own directory under sandhold or Landlock.
 * The kernel half runs only where one of them can confine (sandhold found through DISPACH_SANDHOLD, the
 * package or PATH; or Linux 5.13+ with python3); elsewhere a confined command is refused, never run
 * unconfined, and that half is what runs here.
 */

import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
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
import { confinementFor } from "../src/provider.ts"
import { resolveRoots } from "../src/root.ts"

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
    const [exec] = (await provider?.resolve(["exec"])) ?? []
    const run = async (command: string) => {
        try {
            return String(await exec?.handler({ command }, toolContext({ agentId: "a", dir })))
        } catch (error) {
            return `THREW ${(error as { code?: string }).code}`
        }
    }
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
    return { root, dir, other, run, script }
}

const home = process.env.HOME
const named = process.env.DISPACH_SANDHOLD
afterEach(() => {
    process.env.HOME = home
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
    expect(c.readable?.map(at)).toEqual([join(real, "skills")])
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
        read: ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt", "/proc", "/sys"],
        write: [real],
        allowGitConfig: true,
        network: "any",
    })
    // The agent's own folder is a write root, so it is not denied as well: a tie would go to the deny.
    expect(sandholdSettings(agent, "darwin", "/Users/u").denyRead).toEqual([
        "/Users/u",
        resolve(dir, ".."),
    ])
    const workspace = confinementFor(dir, resolveRoots(dir, [], true), "workspace", "none", {
        wallSeconds: 60,
    })
    const mac = sandholdSettings(workspace, "darwin", "/Users/u")
    expect(mac.denyRead).toEqual(["/Users/u", resolve(dir, ".."), real])
    expect(mac.read).toEqual([join(real, "skills")])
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
