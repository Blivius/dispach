/**
 * The manifest and its `.env`, opened by the link rule, and the same files object handed to everything
 * that opens a file after them. The rule itself is `agent-files.test.ts`.
 */

import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { AgentFiles } from "../src/files/agent-files.ts"
import {
    Agent,
    agentFiles,
    BRAND,
    type ChannelFactory,
    type ChatChunk,
    commandReach,
    EventBus,
    editManifest,
    editManifestChanges,
    editManifestSync,
    isLinkRefusal,
    loadManifest,
    loadManifestFromObject,
    localProvider,
    type ModelTransport,
    manifestFiles,
    openMemoryStore,
    type Plugin,
    plainFiles,
    Runtime,
    type ToolProviderFactory,
    toolContext,
} from "../src/index.ts"
import { afterEach, beforeEach, describe, expect, test } from "./_harness.ts"

let root = ""
let own = ""
let other = ""

const CONFINED = "tools:\n  providers:\n    system:\n      confine: agent\n"
const WORKSPACE = CONFINED.replace("confine: agent", "confine: workspace")

const manifest = (id: string, rest = "") => `apiVersion: ${BRAND.apiVersion}
id: ${id}
model:
  main:
    id: gpt-4o-mini
    baseUrl: https://api.example.com/v1
    apiKeyEnv: KEY
${rest}`

/** `own/agent.yaml` with `rest`, beside an agent of the same shape whose key is not `own`'s to read. */
function agent(rest: string): string {
    writeFileSync(join(own, "agent.yaml"), manifest("own", rest))
    return join(own, "agent.yaml")
}

beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "link-manifest-")))
    own = join(root, "own")
    other = join(root, "other")
    for (const dir of [own, other]) {
        mkdirSync(join(dir, "workspace"), { recursive: true })
        writeFileSync(join(dir, ".env"), `KEY=${dir === own ? "mine" : "theirs"}\n`)
    }
    writeFileSync(join(other, "agent.yaml"), manifest("other", CONFINED))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function plant(target: string, name: string): void {
    rmSync(join(own, name), { recursive: true, force: true })
    symlinkSync(target, join(own, name))
}

function refusal(act: () => unknown) {
    try {
        act()
    } catch (error) {
        if (isLinkRefusal(error)) return error
        throw error
    }
    throw new Error("it was not refused")
}

async function refusalOf(act: Promise<unknown>) {
    const error = await act.then(
        () => undefined,
        (cause: unknown) => cause,
    )
    if (isLinkRefusal(error)) return error
    throw error ?? new Error("it was not refused")
}

const load = (path: string, env: Record<string, string> = {}) => loadManifest(path, { env })

describe("loading", () => {
    test(".env swapped for another agent's fails the load, in every way confine is written", () => {
        plant("../other/.env", ".env")
        for (const rest of [
            CONFINED,
            "tools:\n  provider: system\n  providerConfig:\n    confine: agent\n",
            // Known only once expanded, and from a variable this very file would have to supply.
            CONFINED.replace("agent", `"\${SCOPE}"`),
            `${CONFINED}      writeRoots: ["\${ROOT}"]\n`,
            `tools:\n  provider: "\${P}"\n  providerConfig:\n    confine: agent\n`,
            "shared:\n  system:\n    confine: agent\ntools:\n  providers:\n    $ref: shared\n",
        ]) {
            const error = refusal(() => load(agent(rest)))
            expect(error.message).toContain(join(own, ".env"))
            expect(error.message).toContain(join(other, ".env"))
            expect(error.message.includes("theirs")).toBe(false)
        }
    })

    test("confine from a base manifest counts", () => {
        writeFileSync(join(own, "base.yaml"), CONFINED)
        plant("../other/.env", ".env")
        refusal(() => load(agent("extends: base.yaml\n")))
    })

    test("without confine the same link is followed, as before", () => {
        plant("../other/.env", ".env")
        const loaded = load(agent(""))
        expect(loaded.env.KEY).toBe("theirs")
        expect(loaded.files).toBe(plainFiles)
    })

    test("under workspace a person's .env link is trusted, a mounted secret say", () => {
        plant("../other/.env", ".env")
        const loaded = load(agent(WORKSPACE))
        expect(loaded.env.KEY).toBe("theirs")
        expect(loaded.files.reach?.scope).toBe("workspace")
    })

    test("confine behind a $ref counts before the manifest has loaded", () => {
        const path = agent(
            "shared:\n  system:\n    confine: agent\ntools:\n  providers:\n    $ref: shared\n",
        )
        expect(manifestFiles(path).reach?.places).toEqual([own])
    })

    test("a write root named in .env is known by the time anything else is opened", () => {
        mkdirSync(join(root, "drive"))
        writeFileSync(join(own, ".env"), `KEY=mine\nROOT=${join(root, "drive")}\n`)
        const loaded = load(agent(`${CONFINED}      writeRoots: ["\${ROOT}"]\n`))
        expect(loaded.files.reach?.places).toEqual([own, join(root, "drive")])
        expect(manifestFiles(join(own, "agent.yaml"), { env: {} }).reach?.places).toEqual([
            own,
            join(root, "drive"),
        ])
    })

    test("no .env is still the normal case", () => {
        rmSync(join(own, ".env"))
        expect(load(agent(CONFINED), { KEY: "real" }).env.KEY).toBe("real")
    })

    test("agent.yaml, or its base, swapped for another agent's fails the load", () => {
        const path = agent(CONFINED)
        renameSync(path, join(own, "kept.yaml"))
        symlinkSync("../other/agent.yaml", path)
        expect(refusal(() => load(path)).message).toContain(path)

        rmSync(path)
        symlinkSync("../other/agent.yaml", join(own, "base.yaml"))
        const error = refusal(() => load(agent("extends: base.yaml\n")))
        expect(error.message).toContain(join(own, "base.yaml"))
    })

    test("a base a person keeps elsewhere is left alone", () => {
        writeFileSync(join(root, "base.yaml"), CONFINED)
        expect(load(agent("extends: ../base.yaml\n")).files.reach?.places).toEqual([own])
    })

    test("a Kubernetes ConfigMap loads, and so does an agent behind a link", () => {
        mkdirSync(join(own, "..2026"))
        renameSync(agent(CONFINED), join(own, "..2026", "agent.yaml"))
        symlinkSync("..2026", join(own, "..data"))
        symlinkSync("..data/agent.yaml", join(own, "agent.yaml"))
        symlinkSync(own, join(root, "alias"))
        expect(load(join(own, "agent.yaml")).manifest.id).toBe("own")
        const loaded = load(join(root, "alias", "agent.yaml"))
        expect([loaded.dir, loaded.files.reach?.places]).toEqual([join(root, "alias"), [own]])
    })

    test("a write root or a workspace swapped for a link fails the load", () => {
        symlinkSync(other, join(own, "out"))
        const path = agent(`${CONFINED}      writeRoots: [out]\n`)
        expect(refusal(() => load(path)).hint).toContain(other)
        rmSync(join(own, "out"))
        expect(load(path).files.reach?.places).toEqual([own])
        plant("../other/workspace", "workspace")
        refusal(() => load(path))
    })

    test("an object manifest is held the same way", () => {
        plant("../other/.env", ".env")
        const raw = {
            apiVersion: BRAND.apiVersion,
            id: "own",
            model: { main: { id: "m", baseUrl: "https://api.example.com/v1" } },
            tools: { providers: { system: { confine: "agent" } } },
        }
        refusal(() => loadManifestFromObject(raw, { dir: own, env: {} }))
        const files = loadManifestFromObject(raw, { dir: own, env: {}, skipEnvFile: true }).files
        expect(files.reach).toEqual({ scope: "agent", places: [own] })
    })

    test("an embedder's object without files gets them from its manifest, never plain ones", async () => {
        const raw = {
            apiVersion: BRAND.apiVersion,
            id: "own",
            model: { main: { id: "m", baseUrl: "https://api.example.com/v1" } },
            tools: { providers: { system: { confine: "agent" } } },
        }
        const { files: _, ...loaded } = loadManifestFromObject(raw, { dir: own, env: {} })
        const store = await openMemoryStore()
        const made = Agent.create(loaded, new EventBus({ runtimeId: "rt" }), store)
        expect(made.files.reach).toEqual({ scope: "agent", places: [own] })
        await store.close()
    })
})

describe("changing the manifest", () => {
    const edit = { path: ["description"], value: "by own" }

    test("another agent's manifest is neither read nor written, whichever way it is asked", async () => {
        const path = agent(CONFINED)
        const files = load(path).files
        plant("../other/agent.yaml", "agent.yaml")
        const before = readFileSync(join(other, "agent.yaml"), "utf8")
        for (const given of [{}, { files }]) {
            await refusalOf(editManifest({ file: path, ...edit, ...given }))
            refusal(() => editManifestSync({ file: path, ...edit, ...given }))
        }
        await refusalOf(editManifestChanges(path, [edit]))
        expect(readFileSync(join(other, "agent.yaml"), "utf8")).toBe(before)
    })

    test("with the loaded agent's files, an unconfined neighbour's manifest is safe too", async () => {
        const path = agent(CONFINED)
        const files = load(path).files
        writeFileSync(join(other, "agent.yaml"), manifest("other"))
        plant("../other/agent.yaml", "agent.yaml")
        await refusalOf(editManifest({ file: path, ...edit, files }))
        await refusalOf(editManifestChanges(path, [edit], files))
        expect(readFileSync(join(other, "agent.yaml"), "utf8")).toBe(manifest("other"))
    })

    test("a link that stays inside is written through, and one without confine as before", async () => {
        const path = agent(CONFINED)
        renameSync(path, join(own, "real.yaml"))
        symlinkSync("real.yaml", path)
        await editManifest({ file: path, ...edit })
        expect(readFileSync(join(own, "real.yaml"), "utf8")).toContain("by own")

        writeFileSync(join(other, "agent.yaml"), manifest("other"))
        plant("../other/agent.yaml", "agent.yaml")
        editManifestSync({ file: path, ...edit })
        expect(readFileSync(join(other, "agent.yaml"), "utf8")).toContain("by own")
    })

    test("a manifest that is missing or broken is reported as it was", async () => {
        const gone = await editManifest({ file: join(own, "absent.yaml"), ...edit }).catch(
            (error: { code?: string }) => error.code,
        )
        expect(gone).toBe("manifest_edit_unreadable")
        writeFileSync(join(own, "agent.yaml"), "tools: [confine\n")
        const broken = await editManifest({ file: join(own, "agent.yaml"), ...edit }).catch(
            (error: Error) => error.message,
        )
        expect(broken).toBe("Document with errors cannot be stringified")
        // It says confine, so it is held.
        expect(manifestFiles(join(own, "agent.yaml")).reach?.places).toEqual([own])
    })
})

test("a plugin, a tool provider, a channel and a tool call are all handed the agent's files", async () => {
    agent(
        `plugins: ["@fixture/p"]
tools:
  dialect: native
  providers:
    system: { confine: agent }
    rec: {}
  pinned: [probe]
channels:
  - { id: c, type: stub }
`,
    )
    writeFileSync(
        join(own, "agent.yaml"),
        readFileSync(join(own, "agent.yaml"), "utf8").replace(
            "    id: gpt-4o-mini\n",
            "    id: scripted\n    api: scripted\n    capabilities: { nativeTools: true }\n",
        ),
    )
    const seen: Record<string, AgentFiles | undefined> = {}
    const provider: ToolProviderFactory = (context) => {
        seen.provider = context.files
        return {
            id: "rec",
            resolve: async (slugs) =>
                slugs.includes("probe")
                    ? [
                          {
                              spec: {
                                  slug: "probe",
                                  provider: "rec",
                                  summary: "Looks.",
                                  whenToUse: "Always.",
                                  mutating: false,
                                  tags: [],
                                  parameters: { type: "object", properties: {} },
                              },
                              handler: async (_args, call) => {
                                  seen.tool = call.files
                                  return "ok"
                              },
                          },
                      ]
                    : [],
        }
    }
    const stub: ChannelFactory = (context) => {
        seen.channel = context.files
        return {
            id: context.id,
            type: "stub",
            limits: { maxMessageChars: 4096, idempotentSend: false },
            start: async () => {},
            stop: async () => {},
            send: async () => ({ ok: true as const, providerMessageId: "1" }),
        }
    }
    const plugin: Plugin = {
        name: "p",
        version: "1.0.0",
        dispachApi: "*",
        setup: (context) => {
            seen.plugin = context.files
        },
    }
    let calls = 0
    const scripted: ModelTransport = {
        create: (context) => ({
            id: context.id,
            async *chat(): AsyncIterable<ChatChunk> {
                calls += 1
                if (calls === 1) {
                    yield { type: "tool_call", call: { id: "c1", name: "probe", arguments: "{}" } }
                    yield { type: "finish", reason: "tool_calls" }
                    return
                }
                yield { type: "text", delta: "done" }
                yield { type: "finish", reason: "stop" }
            },
        }),
    }
    const options = {
        env: {},
        store: ":memory:",
        builtInPlugins: { "@fixture/p": plugin },
        modelTransports: { scripted },
        toolProviders: { rec: provider },
        channels: { stub },
        startChannels: false,
    }
    const runtime = await Runtime.create({ agents: [join(own, "agent.yaml")], ...options })
    await runtime.agent("own").send("look")
    for (const who of ["plugin", "provider", "channel", "tool"]) {
        expect(`${who} ${seen[who]?.reach?.places}`).toBe(`${who} ${own}`)
    }
    expect(runtime.agent("own").files.reach?.places).toEqual([own])
    await runtime.stop()

    // The plugin phase reads `.env` before the load does, so it refuses first.
    seen.plugin = undefined
    plant("../other/.env", ".env")
    await refusalOf(Runtime.create({ agents: [join(own, "agent.yaml")], ...options }))
    expect(seen.plugin).toBe(undefined)
    expect(existsSync(join(other, ".env"))).toBe(true)
})

// The two ways memory_write saves without eviction: appending to the carried file, and the default
// notes file when the workspace names none. Both open through the agent's files.
test("memory_write without eviction does not append through a link to another agent's notes", async () => {
    const [tool] = await localProvider().resolve(["memory_write"])
    const files = agentFiles(commandReach({ confine: "agent" }, own))
    const theirs = (link: string) => join(other, link === "memory" ? "memory/notes.md" : link)
    for (const [link, writeTarget] of [
        [
            "workspace/MEMORY.md",
            { path: join(own, "workspace/MEMORY.md"), name: "MEMORY.md", mode: "append" },
        ],
        ["memory", undefined],
    ] as const) {
        mkdirSync(dirname(theirs(link)), { recursive: true })
        writeFileSync(theirs(link), "theirs\n")
        mkdirSync(dirname(join(own, link)), { recursive: true })
        symlinkSync(join(other, link), join(own, link))
        const context = toolContext({ dir: own, files, ...(writeTarget ? { writeTarget } : {}) })
        const refused = await (async () => tool?.handler({ text: "MINE" }, context))().then(
            () => undefined,
            (error: unknown) => error,
        )
        expect(isLinkRefusal(refused)).toBe(true)
        expect(readFileSync(theirs(link), "utf8")).toBe("theirs\n")
    }
})
