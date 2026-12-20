/**
 * Commands that work on one agent's directory, when a confined command of that agent swapped one of its
 * files for a link to another agent's. Nothing is read from the other agent, shown, or changed there.
 * Without `confine` a link is followed, as it always was.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { BRAND, isLinkRefusal, loadManifest, SqliteStore } from "@dispach/core"
import { configCommand } from "#config"
import { daemonCommand } from "#daemon"
import { secretStatus, writeSecrets } from "#lib/agent-secrets"
import { rerenderFromTemplate, templateRecordOf } from "#lib/agent-template"
import {
    addChannel,
    channelsOf,
    setChannelCredential,
    setChannelEnabled,
    unpairChannel,
} from "#lib/channel-actions"
import { applyAllow, applySecret } from "#lib/config-apply"
import { agentEnv } from "#lib/config-env"
import { currentValues, editorRowsFor } from "#lib/config-rows"
import { pairWhatsApp } from "#lib/init-whatsapp"
import { agentIdFor } from "#lib/lifecycle"
import { headerOf } from "#lib/manifest-header"
import { claimManifest } from "#lib/owner"
import { listAgents } from "#lib/sandbox"
import { embeddedSource } from "#lib/source"
import { pluginsCommand } from "#plugins"
import { removeCommand } from "#remove"
import { type SkillsOptions, skillsCommand } from "#skills"
import { soulCommand } from "#soul"
import { startCommand } from "#start"
import { stopCommand } from "#stop"
import { toolsCommand } from "#tools"
import { validateCommand } from "#validate"

const HOME = `${BRAND.envPrefix}HOME`
let root = ""
let own = ""
let other = ""
let home: string | undefined
let written = ""
let restore = () => {}

const manifest = (id: string, rest = "") => `apiVersion: ${BRAND.apiVersion}
id: ${id}
name: ${id}
model:
  main:
    id: gpt-4o-mini
    baseUrl: https://api.example.com/v1
    apiKeyEnv: LINKS_KEY
channels:
  - type: telegram
    id: tg
    tokenEnv: LINKS_TG
    allowFrom: []
  - type: whatsapp
    id: wa
    authDir: ./.whatsapp
    allowFrom: []
${rest}`
const confine = (scope = "agent") => `tools:
  providers:
    system:
      confine: ${scope}
`

/** `own`, which is confined unless the test rewrites it, and `other`, whose files are not `own`'s to touch. */
beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cli-links-"))
    own = join(root, "agents", "own")
    other = join(root, "agents", "other")
    for (const dir of [own, other]) {
        mkdirSync(join(dir, "workspace"), { recursive: true })
        mkdirSync(join(dir, ".whatsapp"))
        writeFileSync(join(dir, ".env"), `LINKS_KEY=${dir === own ? "mine" : "theirs"}\n`, {
            mode: 0o640,
        })
        writeFileSync(join(dir, ".whatsapp", "creds.json"), '{"registered":true}')
    }
    writeFileSync(join(own, "agent.yaml"), manifest("own", confine()))
    writeFileSync(join(other, "agent.yaml"), manifest("other", confine()))
    home = process.env[HOME]
    process.env[HOME] = root
    written = ""
    const original = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: string) => {
        written += String(chunk)
        return true
    }) as typeof process.stdout.write
    restore = () => {
        process.stdout.write = original
    }
})
afterEach(() => {
    restore()
    if (home === undefined) delete process.env[HOME]
    else process.env[HOME] = home
    rmSync(root, { recursive: true, force: true })
})

const path = () => join(own, "agent.yaml")
const unconfined = () => writeFileSync(path(), manifest("own"))
const theirs = (name: string) => readFileSync(join(other, name), "utf8")

function plant(target: string, name: string): void {
    const at = join(own, name)
    rmSync(at, { recursive: true, force: true })
    mkdirSync(dirname(at), { recursive: true })
    symlinkSync(target, at)
}

async function refused(act: () => unknown): Promise<boolean> {
    try {
        await act()
    } catch (error) {
        if (isLinkRefusal(error)) return true
        throw error
    }
    return false
}

describe(".env", () => {
    test("every command that reads or writes it refuses another agent's", async () => {
        plant(join(other, ".env"), ".env")
        const before = theirs(".env")
        for (const act of [
            () => agentEnv(path()),
            () => applySecret(path(), "LINKS_KEY", "x"),
            () => secretStatus(path()),
            () => writeSecrets(path(), { LINKS_KEY: "x" }),
            () => channelsOf(path()),
            () => setChannelCredential(path(), "tg", "123:abc"),
            () => editorRowsFor(path()),
            () =>
                configCommand({
                    action: "set",
                    ref: path(),
                    name: "limits.maxSteps",
                    value: "9",
                }),
        ])
            expect(await refused(act)).toBe(true)
        expect(theirs(".env")).toBe(before)
        expect(statSync(join(other, ".env")).mode & 0o777).toBe(0o640)
    })

    test("without confine it is followed, read and written", () => {
        unconfined()
        plant(join(other, ".env"), ".env")
        expect(agentEnv(path()).LINKS_KEY).toBe("theirs")
        applySecret(path(), "LINKS_KEY", "x")
        expect(theirs(".env")).toBe("LINKS_KEY=x\n")
    })
})

describe("agent.yaml", () => {
    beforeEach(() => plant(join(other, "agent.yaml"), "agent.yaml"))

    test("nothing is read from or written to another agent's", async () => {
        const before = theirs("agent.yaml")
        const store = await SqliteStore.open({ path: join(root, "claims.db") })
        for (const act of [
            () => applyAllow(path(), "tg", ["ada_lovelace"]),
            () => setChannelEnabled(path(), "tg", false),
            () => addChannel(path(), "whatsapp", {}),
            () => currentValues(path()),
            () => headerOf(path()),
            () => agentIdFor(path()),
            () => claimManifest(store, path(), join(root, "agents")),
            () => configCommand({ action: "list", ref: path() }),
            () => configCommand({ action: "get", ref: path(), name: "limits.maxSteps" }),
        ])
            expect(await refused(act)).toBe(true)
        await store.close()
        expect(theirs("agent.yaml")).toBe(before)
    })

    test("stop, start, daemon and plugins do not act on the agent it names", async () => {
        const store = join(root, "switch.db")
        const common = { manifestPath: path(), store }
        for (const act of [
            () => stopCommand({ ...common, platform: "none" }),
            () => startCommand(common),
            () => daemonCommand({ action: "logs", manifestPath: path(), platform: "darwin" }),
            () => pluginsCommand({ action: "remove", manifestPath: path(), rest: ["nope"] }),
        ])
            expect(await refused(act)).toBe(true)
        const open = await SqliteStore.open({ path: store })
        expect(await open.agentState.list()).toEqual([])
        await open.close()
    })

    test("validate reports the link, not the other agent's settings", async () => {
        const code = await validateCommand({ manifestPath: path(), json: true })
        expect(code).not.toBe(0)
        expect(written).toContain("link_leads_outside")
    })

    test("removing it removes its own folder, never the other agent's rows", async () => {
        const listed = listAgents()
        expect(listed.find((agent) => agent.ref === "other")?.problem).toBeUndefined()
        expect(listed.find((agent) => agent.ref === "own")?.id).toBeUndefined()

        const store = join(root, "store.db")
        const open = await SqliteStore.open({ path: store })
        await open.agentState.disable("other", new Date(0).toISOString())
        await open.close()
        const code = await removeCommand({
            ref: "own",
            yes: true,
            store,
            platform: "none",
        })
        expect(code).toBe(0)
        expect(existsSync(own)).toBe(false)
        expect(existsSync(join(other, "agent.yaml"))).toBe(true)
        const after = await SqliteStore.open({ path: store })
        expect(await after.agentState.disabledAmong(["other"])).toEqual(["other"])
        await after.close()
    })
})

test("a running agent's rule holds after its manifest drops confine", async () => {
    const { files } = loadManifest(path())
    unconfined()
    plant(join(other, ".env"), ".env")
    for (const act of [
        () => secretStatus(path(), files),
        () => writeSecrets(path(), { LINKS_KEY: "x" }, files),
        () => channelsOf(path(), {}, files),
        () => setChannelCredential(path(), "tg", "123:abc", files),
    ])
        expect(await refused(act)).toBe(true)
    // `other` has no confine, so reading the rule from the file on disk would follow the link.
    writeFileSync(join(other, "agent.yaml"), manifest("other"))
    plant(join(other, "agent.yaml"), "agent.yaml")
    const before = theirs("agent.yaml")
    expect(await refused(() => setChannelEnabled(path(), "tg", false, files))).toBe(true)
    const source = embeddedSource({
        agent: {
            id: "own",
            files,
            describe: () => ({ dialect: "nlt", catalogueTokens: 1 }),
            tools: { specs: () => [] },
        },
        manifestPath: path(),
    } as unknown as Parameters<typeof embeddedSource>[0])
    expect(await refused(() => source.allowAlways(["exec(ls)"]))).toBe(true)
    expect(theirs("agent.yaml")).toBe(before)
})

describe("channels", () => {
    test("a pairing that is another agent's is not read, and not deleted", async () => {
        plant(join(other, ".whatsapp", "creds.json"), ".whatsapp/creds.json")
        expect(await refused(() => channelsOf(path()))).toBe(true)
        unpairChannel(path(), "wa")
        expect(existsSync(join(own, ".whatsapp"))).toBe(false)
        expect(theirs(".whatsapp/creds.json")).toContain("registered")
    })

    test("unpair refuses a session folder reached through a link", async () => {
        const at = (dir: string) => manifest(dir, confine()).replace("./.whatsapp", "./state/wa")
        writeFileSync(path(), at("own"))
        mkdirSync(join(other, "state", "wa"), { recursive: true })
        writeFileSync(join(other, "state", "wa", "creds.json"), "theirs")
        plant(join(other, "state"), "state")
        expect(await refused(() => unpairChannel(path(), "wa"))).toBe(true)
        expect(theirs("state/wa/creds.json")).toBe("theirs")

        writeFileSync(path(), at("own").replace(confine(), ""))
        unpairChannel(path(), "wa")
        expect(existsSync(join(other, "state", "wa"))).toBe(false)
    })

    test("adding WhatsApp does not append to another agent's .gitignore", async () => {
        writeFileSync(
            path(),
            manifest("own", confine()).replace(/ {2}- type: whatsapp[\s\S]*?allowFrom: \[\]\n/, ""),
        )
        writeFileSync(join(other, ".gitignore"), "theirs\n")
        plant(join(other, ".gitignore"), ".gitignore")
        expect(await refused(() => addChannel(path(), "whatsapp", {}))).toBe(true)
        expect(theirs(".gitignore")).toBe("theirs\n")
    })

    test("pairing gives the channel the agent's files", async () => {
        let reach: unknown
        const outcome = await pairWhatsApp({
            manifestPath: path(),
            dir: own,
            number: "8801711223344",
            channelId: "wa",
            factory: (context) => {
                reach = context.files?.reach
                throw new Error("enough")
            },
        })
        expect(outcome).toBe("unavailable")
        expect(reach).toBeDefined()
    })
})

describe("an agent made from a template", () => {
    const RECORD = {
        version: 1,
        template: "t",
        name: "Own",
        vars: { who: "theirs" },
        files: {},
    }
    const rerender = () =>
        rerenderFromTemplate({
            templatesDir: join(root, "templates"),
            agentDir: own,
            vars: { who: "Ada" },
        })

    beforeEach(() => {
        mkdirSync(join(root, "templates", "t", "workspace"), { recursive: true })
        writeFileSync(join(root, "templates", "t", "template.yaml"), "vars:\n  who: {}\n")
        writeFileSync(join(root, "templates", "t", "agent.yaml"), manifest("own", confine()))
        writeFileSync(join(root, "templates", "t", "workspace", "NEW.md"), "Hi {{vars.who}}\n")
        writeFileSync(join(own, ".template.json"), JSON.stringify(RECORD))
        writeFileSync(join(other, ".template.json"), JSON.stringify(RECORD))
    })

    test("its record is not read from another agent's", async () => {
        plant(join(other, ".template.json"), ".template.json")
        expect(await refused(() => templateRecordOf(own))).toBe(true)
        expect(await refused(rerender)).toBe(true)
        expect(existsSync(join(own, "workspace", "NEW.md"))).toBe(false)
        unconfined()
        expect(templateRecordOf(own)?.vars).toEqual({ who: "theirs" })
    })

    test("a re-render writes no file into another agent's folder", async () => {
        plant(join(other, "workspace"), "workspace")
        // The folder itself is refused when the rule is read; one below it, when the file is written.
        expect(await refused(rerender)).toBe(true)
        expect(existsSync(join(other, "workspace", "NEW.md"))).toBe(false)

        rmSync(join(own, "workspace"))
        plant(join(other, "workspace", "NEW.md"), "workspace/NEW.md")
        expect(await refused(rerender)).toBe(true)
        expect(existsSync(join(other, "workspace", "NEW.md"))).toBe(false)
    })
})

describe("skills", () => {
    const SKILL = (name: string) =>
        `---\nname: ${name}\ndescription: Does ${name} things when asked.\n---\nBody.\n`
    const run = (action: string, name?: string) =>
        skillsCommand({
            manifestPath: path(),
            action,
            ...(name === undefined ? {} : { name }),
        } as SkillsOptions)
    const withSkills = (rest = confine()) =>
        writeFileSync(path(), manifest("own", `${rest}skills:\n  dir: ./skills\n`))

    beforeEach(() => {
        mkdirSync(join(other, "skills", "mine"), { recursive: true })
        writeFileSync(join(other, "skills", "mine", "SKILL.md"), SKILL("mine"))
        writeFileSync(join(other, "skills", ".origins.json"), '{"version":1,"origins":{"x":{}}}')
        withSkills()
    })

    test("new, install and remove do nothing in another agent's skills", async () => {
        const source = join(root, "source", "pdf")
        mkdirSync(source, { recursive: true })
        writeFileSync(join(source, "SKILL.md"), SKILL("pdf"))
        plant(join(other, "skills"), "skills")
        expect(await refused(() => run("new", "fresh"))).toBe(true)
        expect(await refused(() => run("install", source))).toBe(true)
        expect(await refused(() => run("remove", "mine"))).toBe(true)
        expect(existsSync(join(other, "skills", "mine", "SKILL.md"))).toBe(true)
        expect(existsSync(join(other, "skills", "pdf"))).toBe(false)
        expect(existsSync(join(other, "skills", "fresh"))).toBe(false)

        withSkills("")
        expect(run("remove", "mine")).toBe(0)
        expect(existsSync(join(other, "skills", "mine"))).toBe(false)
    })

    test("list leaves out a skill that is another agent's and says so; validate fails", () => {
        mkdirSync(join(own, "skills", "kept"), { recursive: true })
        writeFileSync(join(own, "skills", "kept", "SKILL.md"), SKILL("kept"))
        plant(join(other, "skills", "mine", "SKILL.md"), "skills/mine/SKILL.md")
        let warned = ""
        const original = process.stderr.write
        process.stderr.write = ((chunk: string) => {
            warned += String(chunk)
            return true
        }) as typeof process.stderr.write
        try {
            expect(run("list")).toBe(0)
        } finally {
            process.stderr.write = original
        }
        expect(written).toContain("kept")
        expect(written).not.toContain("Does mine things")
        expect(warned).toContain("link")
        expect(() => run("validate")).toThrow("link")
    })

    test("where a skill came from is not read from another agent's record", async () => {
        mkdirSync(join(own, "skills", "mine"), { recursive: true })
        writeFileSync(join(own, "skills", "mine", "SKILL.md"), SKILL("mine"))
        plant(join(other, "skills", ".origins.json"), "skills/.origins.json")
        expect(await refused(() => run("list"))).toBe(true)
        expect(await refused(() => run("remove", "mine"))).toBe(true)
        expect(theirs("skills/.origins.json")).toContain('"x"')
    })

    test("an install into a confined agent keeps modes, and skips a skill holding a link", () => {
        mkdirSync(join(own, "skills"))
        const source = join(root, "source")
        for (const name of ["pdf", "linked"]) {
            mkdirSync(join(source, name, "scripts"), { recursive: true })
            writeFileSync(join(source, name, "SKILL.md"), SKILL(name))
            writeFileSync(join(source, name, "scripts", "go.sh"), "#!/bin/sh\n", { mode: 0o755 })
        }
        symlinkSync(join(other, ".env"), join(source, "linked", "notes.txt"))
        expect(run("install", source)).toBe(0)
        const script = join(own, "skills", "pdf", "scripts", "go.sh")
        expect(readFileSync(script, "utf8")).toBe("#!/bin/sh\n")
        expect(statSync(script).mode & 0o777).toBe(0o755)
        expect(existsSync(join(own, "skills", "linked"))).toBe(false)
        expect(written).toContain("not a plain file")

        // Without confine the link is copied with the rest.
        withSkills("")
        expect(run("install", join(source, "linked"))).toBe(0)
        expect(lstatSync(join(own, "skills", "linked", "notes.txt")).isSymbolicLink()).toBe(true)
    })
})

test("validate leaves another agent's knowledge out, and says so", async () => {
    writeFileSync(path(), manifest("own", `${confine()}knowledge:\n  dir: ./knowledge\n`))
    for (const dir of [own, other]) mkdirSync(join(dir, "knowledge"))
    const entry = (word: string) => `---\nkeywords: [${word}]\n---\nText.\n`
    writeFileSync(join(own, "knowledge", "mine.md"), entry("mine"))
    writeFileSync(join(other, "knowledge", "stolen.md"), entry("stolen"))
    plant(join(other, "knowledge", "stolen.md"), "knowledge/stolen.md")
    process.env.LINKS_TG = "1:x"
    try {
        await validateCommand({ manifestPath: path(), json: true })
        const report = JSON.parse(written)
        expect(report.knowledge.map((entry: { name: string }) => entry.name)).toEqual(["mine.md"])
        expect(report.warnings.map((warning: { code: string }) => warning.code)).toContain(
            "link_leads_outside",
        )
    } finally {
        delete process.env.LINKS_TG
    }
})

describe("soul distill", () => {
    const distill = () =>
        soulCommand({ action: "distill", file: join(own, "workspace", "SOUL.md") })

    test("another agent's soul is not scaffolded, and nothing is written beside it", async () => {
        writeFileSync(join(other, "workspace", "SOUL.md"), "# Theirs\n")
        plant(join(other, "workspace", "SOUL.md"), "workspace/SOUL.md")
        expect(await refused(distill)).toBe(true)
        expect(existsSync(join(own, "workspace", "SOUL.compact.md"))).toBe(false)

        rmSync(join(own, "workspace", "SOUL.md"))
        writeFileSync(join(own, "workspace", "SOUL.md"), "# Mine\n")
        plant(join(other, "workspace", "new.md"), "workspace/SOUL.compact.md")
        expect(await refused(distill)).toBe(true)
        expect(existsSync(join(other, "workspace", "new.md"))).toBe(false)
    })

    test("confine: workspace also refuses a link to the agent's own .env", async () => {
        writeFileSync(path(), manifest("own", confine("workspace")))
        plant("../.env", "workspace/SOUL.md")
        expect(await refused(distill)).toBe(true)
        writeFileSync(path(), manifest("own", confine("agent")))
        expect(distill()).toBe(0)
    })

    test("without confine, and outside any agent, it works as before", () => {
        unconfined()
        writeFileSync(join(other, "workspace", "SOUL.md"), "# Theirs\n")
        plant(join(other, "workspace", "SOUL.md"), "workspace/SOUL.md")
        expect(distill()).toBe(0)
        expect(readFileSync(join(own, "workspace", "SOUL.compact.md"), "utf8")).toContain(
            "# Theirs",
        )
        const loose = join(root, "loose.md")
        writeFileSync(loose, "# Loose\n")
        expect(soulCommand({ action: "distill", file: loose })).toBe(0)
    })
})

test("tools --warm does not fill another agent's cache", async () => {
    writeFileSync(
        path(),
        manifest(
            "own",
            `${confine()}    mcp:\n      servers:\n        t:\n          url: http://127.0.0.1:9/mcp\n  pinned: [t__x]\n`,
        ),
    )
    const state = join(other, BRAND.stateDir)
    mkdirSync(join(state, "tools"), { recursive: true })
    plant(state, BRAND.stateDir)
    await toolsCommand({ manifestPath: path(), warm: true })
    expect(written).toContain("outside every place this agent's commands can write")
})

// A command can also put a pipe where agent.yaml was. Waiting on it would hang the listing, so the
// listing runs in a child that is killed when it does.
test.if(spawnSync("mkfifo", ["--help"]).error === undefined)(
    "a listing names a pipe at agent.yaml as a problem, and a pipe at a .env is skipped, never waited on",
    () => {
        const home = mkdtempSync(join(tmpdir(), "links-pipe-"))
        mkdirSync(join(home, "agents", "own"), { recursive: true })
        spawnSync("mkfifo", [join(home, "agents", "own", "agent.yaml"), join(home, ".env")])
        const script = join(home, "list.ts")
        writeFileSync(
            script,
            `import { listAgents } from ${JSON.stringify(join(import.meta.dir, "../src/lib/sandbox.ts"))}
import { readDotEnv } from ${JSON.stringify(join(import.meta.dir, "../src/lib/ambient.ts"))}
console.log(listAgents().map((agent) => agent.problem).join(), JSON.stringify(readDotEnv(${JSON.stringify(home)})))\n`,
        )
        const ran = spawnSync(process.execPath, [script], {
            env: { ...process.env, [`${BRAND.envPrefix}HOME`]: home },
            timeout: 4000,
            encoding: "utf8",
        })
        expect(ran.error).toBeUndefined()
        expect(ran.stdout).toContain("it is not a file")
        expect(ran.stdout).toContain("{}")
    },
)
