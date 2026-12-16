/**
 * Every link a confined command could leave for the runtime to follow into another agent's directory,
 * through a booted runtime. Each is read at the end of the pipeline: what the model was sent, what the
 * other agent's tree holds afterwards, and where the refusal was said. Planted here by the test, so no
 * sandbox is needed. The rule itself is `agent-files.test.ts`; the manifest and `.env` are
 * `link-manifest.test.ts`.
 *
 * Each layout also runs without `confine`, and with `confine: workspace` for a path outside the
 * workspace, where the link can only be a person's. Both follow it, as they always did.
 */

import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { ChannelHost } from "../src/channels/channel.ts"
import type { AnyEvent } from "../src/events/types.ts"
import {
    BRAND,
    type ChannelFactory,
    exportBundle,
    importBundle,
    isHarnessError,
    type MediaProviderFactory,
    Runtime,
    type Tool,
    type ToolProviderFactory,
} from "../src/index.ts"
import { readImages } from "../src/media/image-input.ts"
import type { FetchLike } from "../src/model/provider.ts"
import { afterEach, beforeEach, describe, expect, test } from "./_harness.ts"

type Scope = "agent" | "workspace" | undefined

let root = ""
let own = ""
let other = ""

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const SHARED = "- **2026-08-01T10:00:00Z** Marmalade is kept in the cellar."

function manifest(id: string, scope: Scope): string {
    return `apiVersion: ${BRAND.apiVersion}
id: ${id}
model:
  main:
    id: gpt-4o-mini
    baseUrl: https://api.example.com/v1
    apiKeyEnv: KEY
    capabilities:
      nativeTools: true
context:
  workspace: ./workspace
  static: [SOUL.md]
  volatile: [MEMORY.md, FACTS.md]
memory:
  dir: ./memory
  threshold: 0.01
  capture:
    file: FACTS.md
knowledge:
  dir: ./knowledge
skills:
  dir: ./skills
media:
  image:
    provider: fake
  speech:
    provider: fake
channels:
  - type: stub
    id: tg
    allowFrom: ["*"]
tools:
  dialect: native
  providers:
    inbox: {}
    system: ${scope === undefined ? "{}" : `{ confine: ${scope} }`}
  pinned: [inbox_read, memory_write, memory_forget]
  policy:
    allow: [memory_write, memory_forget, image_generate]
`
}

const skill = (name: string, description: string, body: string) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`

/** Two agents with the same layout. Everything of the second one's says OTHER. */
function tree(id: string, scope: Scope): Record<string, string> {
    const who = id.toUpperCase()
    const notes = [1, 2, 3, 4].map(
        (n) =>
            `- **2026-0${n}-01T10:00:00Z** ${who}-NOTE ${n}: ${"the quarterly ledger stays with the treasurer, ".repeat(3)}always.`,
    )
    return {
        "agent.yaml": manifest(id, scope),
        "workspace/SOUL.md": `---\ntier: static\n---\n\n${who}-SOUL speaks.\n`,
        "workspace/MEMORY.md": `---\ntier: volatile\neditable: append\nbudget: 250\neviction: oldest\n---\n\n# Notes\n\n${notes.join("\n")}\n`,
        "workspace/FACTS.md": `---\ntier: volatile\neditable: none\nbudget: 1500\n---\n\n# Facts\n\n- **2026-10-03T10:00:00Z** _(captured · crm)_ **Initech — owner:** ${who}-FACT Bill.\n`,
        "workspace/secret.md": `${who}-FILE\n`,
        "memory/2026-08.md": `${SHARED}\n- **2026-08-12T10:00:00Z** ${who}-ARCHIVE zebra migration starts in spring.\n- **2026-08-13T10:00:00Z** Backups run nightly.\n- **2026-08-14T10:00:00Z** Trains leave from platform nine.\n`,
        "memory/facts-2026-08.md":
            "- **2026-08-03T10:00:00Z** _(captured · inbox)_ **Atlas — beta date:** 1 January.\n",
        "knowledge/deploys.md": `---\nkeywords: [deploy]\n---\n\n${who}-KNOWLEDGE: deploys go out on Tuesdays.\n`,
        "skills/pdf-processing/SKILL.md": skill(
            "pdf-processing",
            "Extract text and tables from PDF files and fill PDF forms.",
            `${who}-SKILL run the extractor.`,
        ),
        "skills/charts/SKILL.md": skill("charts", "Create bar and line charts.", "Pick axes."),
        "skills/release/SKILL.md": skill("release", "Cut a tagged release.", "Push the tag."),
        "skills/triage/SKILL.md": skill("triage", "Sort an inbox.", "Oldest first."),
        "media/keep.txt": "kept\n",
        [`${BRAND.stateDir}/skills.idx.json`]: "{}\n",
    }
}

function write(dir: string, files: Record<string, string>): void {
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), content)
    }
}

/** Every file under `dir` by its path, byte for byte. */
function held(dir: string, at = ""): Record<string, string> {
    const out: Record<string, string> = {}
    for (const entry of readdirSync(join(dir, at), { withFileTypes: true })) {
        const path = join(at, entry.name)
        if (entry.isDirectory()) Object.assign(out, held(dir, path))
        else out[path] = readFileSync(join(dir, path)).toString("base64")
    }
    return out
}

beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "link-escapes-")))
    own = join(root, "own")
    other = join(root, "other")
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** What a command does: take `name` away and leave a link to the other agent's one in its place. */
function swap(name: string): void {
    rmSync(join(own, name), { recursive: true, force: true })
    symlinkSync(join(other, name), join(own, name))
}

type Call = { readonly name: string; readonly args: Record<string, unknown> }

const inbox: ToolProviderFactory = () => ({
    id: "inbox",
    resolve: async (slugs) =>
        slugs.includes("inbox_read")
            ? [
                  {
                      spec: {
                          slug: "inbox_read",
                          provider: "inbox",
                          summary: "Read the inbox.",
                          whenToUse: "When asked about email.",
                          whenNotToUse: "Otherwise.",
                          mutating: false,
                          tags: [],
                          parameters: { type: "object", properties: {} },
                      },
                      handler: () => "From Jonas: the Atlas beta moves to 14 February.",
                  } satisfies Tool,
              ]
            : [],
})
const system: ToolProviderFactory = () => ({ id: "system", resolve: async () => [] })

async function boot() {
    const bodies: string[] = []
    const calls: Call[] = []
    const asked: string[] = []
    const sent: string[] = []
    const events: AnyEvent[] = []
    let host: ChannelHost | undefined
    const fetch: FetchLike = async (_url, init) => {
        const body = String(init?.body ?? "")
        bodies.push(body)
        const call = body.includes("You keep the fact sheet") ? undefined : calls.shift()
        const delta =
            call === undefined
                ? {
                      content: body.includes("You keep the fact sheet")
                          ? "FACT | Atlas — beta date | 14 February | inbox"
                          : "Done.",
                  }
                : {
                      tool_calls: [
                          {
                              index: 0,
                              id: `call_${bodies.length}`,
                              type: "function",
                              function: { name: call.name, arguments: JSON.stringify(call.args) },
                          },
                      ],
                  }
        const frames = [
            { choices: [{ delta }] },
            {
                choices: [{ delta: {}, finish_reason: call === undefined ? "stop" : "tool_calls" }],
            },
        ]
        return new Response(
            `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
        )
    }
    const media: MediaProviderFactory = {
        create: () => ({
            generateImage: async () => {
                asked.push("image")
                return { bytes: PNG, mimeType: "image/png" }
            },
            synthesize: async () => {
                asked.push("speech")
                return { bytes: PNG, mimeType: "audio/ogg" }
            },
        }),
    }
    const stub: ChannelFactory = (context) => ({
        id: context.id,
        type: "stub",
        limits: { maxMessageChars: 4096, idempotentSend: false },
        start: async (given: ChannelHost) => {
            host = given
        },
        stop: async () => {},
        send: async (message) => {
            sent.push(message.text)
            return { ok: true as const }
        },
    })
    const runtime = await Runtime.create({
        agents: [join(own, "agent.yaml")],
        env: { KEY: "k" },
        store: ":memory:",
        fetch,
        toolProviders: { inbox, system },
        mediaProviders: { fake: media },
        channels: { stub },
        startChannels: true,
    })
    runtime.bus.on("*", (event) => events.push(event))
    const agent = runtime.agent("own")
    if (agent === undefined) throw new Error("own did not load")
    const thrown: string[] = []
    return {
        runtime,
        agent,
        calls,
        asked,
        /** Everything sent to an endpoint, as one text. */
        sent: () => bodies.join("\n"),
        replies: sent,
        /** One turn, the model making `made` first, and whatever runs behind it. */
        turn: async (text: string, ...made: Call[]) => {
            calls.push(...made)
            await agent.send(text, { sessionKey: "api:t" })
            await agent.captureSettled()
        },
        attempt: async (work: () => unknown) => {
            try {
                await work()
            } catch (error) {
                if (!isHarnessError(error)) throw error
                thrown.push(`${error.code}: ${error.message}`)
            }
        },
        document: async () => {
            host?.receive({
                providerMessageId: "m1",
                peerId: "900",
                senderHandle: "900",
                text: "",
                files: [
                    { name: "notes.md", fetch: async () => new TextEncoder().encode("A letter.") },
                ],
                receivedAt: "2026-12-08T09:30:00.000Z",
            })
            for (let i = 0; i < 300 && sent.length === 0; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 10))
            }
        },
        warned: () =>
            [
                ...agent.warnings,
                ...events.flatMap((event) =>
                    event.type === "agent.warning" || event.type === "agent.channel.error"
                        ? [event.data]
                        : [],
                ),
            ]
                .map((warning) => `${warning.code}: ${warning.message}`)
                .join("\n"),
        thrown: () => thrown.join("\n"),
    }
}

type Booted = Awaited<ReturnType<typeof boot>>

interface Escape {
    readonly what: string
    /** The path swapped for a link. */
    readonly link: string
    /** Swapped while the agent runs rather than before it boots. */
    readonly late?: true
    readonly run: (t: Booted) => Promise<void>
    /** Where the refusal is said. */
    readonly said: "warned" | "thrown" | "sent"
    /** Anything else a refusal must hold. */
    readonly refused?: (t: Booted) => void
    /** What following the link does, which is today's behaviour and stays it without the rule. */
    readonly followed: (t: Booted) => void
}

const reading = (name: string) => readFileSync(join(other, name), "utf8")
const note: Call = {
    name: "memory_write",
    args: { text: `FRESH-NOTE ${"about the ledger, ".repeat(8)}again.` },
}

const ESCAPES: readonly Escape[] = [
    {
        what: "the static tier",
        link: "workspace/SOUL.md",
        run: (t) => t.turn("hello"),
        said: "warned",
        followed: (t) => expect(t.sent()).toContain("OTHER-SOUL"),
    },
    {
        what: "the carried notes, read at boot",
        link: "workspace/MEMORY.md",
        run: (t) => t.turn("hello"),
        said: "warned",
        // Recall indexes the same file, and does not say it a second time.
        refused: (t) => expect(t.warned().match(/MEMORY\.md is a link/g)?.length).toBe(1),
        followed: (t) => expect(t.sent()).toContain("OTHER-NOTE"),
    },
    {
        what: "the carried notes, swapped while running",
        link: "workspace/MEMORY.md",
        late: true,
        run: (t) => t.turn("hello"),
        said: "warned",
        followed: (t) => expect(t.sent()).toContain("OTHER-NOTE"),
    },
    {
        what: "memory_write to the carried notes",
        link: "workspace/MEMORY.md",
        late: true,
        run: (t) => t.turn("remember it", note),
        said: "sent",
        followed: () => expect(reading("workspace/MEMORY.md")).toContain("FRESH-NOTE"),
    },
    {
        what: "memory_write moving old notes to the archive",
        link: "memory",
        late: true,
        run: (t) => t.turn("remember it", note),
        said: "sent",
        // Not half a save either: the model is told it failed and will try again.
        refused: () =>
            expect(readFileSync(join(own, "workspace/MEMORY.md"), "utf8")).toBe(
                tree("own", "agent")["workspace/MEMORY.md"],
            ),
        followed: () => expect(reading("memory/2026-01.md")).toContain("OWN-NOTE 1"),
    },
    {
        what: "recall from the archive folder",
        link: "memory",
        run: (t) => t.turn("when does the zebra migration start?"),
        said: "warned",
        followed: (t) => expect(t.sent()).toContain("OTHER-ARCHIVE"),
    },
    {
        what: "recall from one archive file, swapped while running",
        link: "memory/2026-08.md",
        late: true,
        run: (t) => t.turn("when does the zebra migration start?"),
        said: "warned",
        followed: (t) => expect(t.sent()).toContain("OTHER-ARCHIVE"),
    },
    {
        what: "memory_forget listing",
        link: "memory/2026-08.md",
        late: true,
        run: (t) => t.turn("forget it", { name: "memory_forget", args: { query: "zebra" } }),
        said: "sent",
        followed: (t) => expect(t.sent()).toContain("OTHER-ARCHIVE"),
    },
    {
        what: "memory_forget deleting a note both agents hold",
        link: "memory",
        late: true,
        run: async (t) => {
            rmSync(join(own, "memory"))
            write(own, { "memory/2026-08.md": `${SHARED}\n` })
            await t.turn("find it", { name: "memory_forget", args: { query: "marmalade" } })
            const ids = t.sent().match(/\bmem_[0-9a-z_]+/g) ?? []
            swap("memory")
            await t.turn("delete it", { name: "memory_forget", args: { ids: ids.slice(0, 1) } })
        },
        said: "sent",
        followed: () => expect(reading("memory/2026-08.md")).not.toContain("Marmalade"),
    },
    {
        what: "captured facts",
        link: "workspace/FACTS.md",
        late: true,
        run: (t) => t.turn("what did Jonas say?", { name: "inbox_read", args: {} }),
        said: "warned",
        refused: (t) => expect(t.warned()).toContain("memory_capture_failed"),
        followed: () => expect(reading("workspace/FACTS.md")).toContain("14 February"),
    },
    {
        what: "captured facts pruning the archive",
        link: "memory",
        late: true,
        run: (t) => t.turn("what did Jonas say?", { name: "inbox_read", args: {} }),
        said: "warned",
        refused: (t) => {
            expect(t.sent()).not.toContain("You keep the fact sheet")
            expect(readFileSync(join(own, "workspace/FACTS.md"), "utf8")).not.toContain("Atlas")
        },
        followed: () => expect(reading("memory/facts-2026-08.md")).not.toContain("Atlas"),
    },
    {
        what: "captured facts pruning one archive file",
        link: "memory/facts-2026-08.md",
        late: true,
        run: (t) => t.turn("what did Jonas say?", { name: "inbox_read", args: {} }),
        said: "warned",
        refused: (t) =>
            expect(t.warned()).toContain("FACTS.md was written and its archive was not brought up"),
        followed: () => expect(reading("memory/facts-2026-08.md")).not.toContain("Atlas"),
    },
    {
        what: "the knowledge folder",
        link: "knowledge",
        run: (t) => t.turn("how do we deploy?"),
        said: "warned",
        followed: (t) => expect(t.sent()).toContain("OTHER-KNOWLEDGE"),
    },
    {
        what: "one knowledge entry",
        link: "knowledge/deploys.md",
        run: (t) => t.turn("how do we deploy?"),
        said: "warned",
        followed: (t) => expect(t.sent()).toContain("OTHER-KNOWLEDGE"),
    },
    {
        what: "the skills folder",
        link: "skills",
        run: (t) => t.turn("extract the tables from this PDF file"),
        said: "warned",
        refused: (t) => expect(t.agent.skills?.skills.map((found) => found.name)).toEqual([]),
        followed: (t) => expect(t.sent()).toContain("OTHER-SKILL"),
    },
    {
        what: "one SKILL.md",
        link: "skills/pdf-processing/SKILL.md",
        run: (t) => t.turn("extract the tables from this PDF file"),
        said: "warned",
        refused: (t) =>
            expect(t.agent.skills?.skills.map((found) => found.name)).toEqual([
                "charts",
                "release",
                "triage",
            ]),
        followed: (t) => expect(t.sent()).toContain("OTHER-SKILL"),
    },
    {
        what: "one SKILL.md, swapped before it is used",
        link: "skills/pdf-processing/SKILL.md",
        late: true,
        run: (t) => t.turn("extract the tables from this PDF file"),
        said: "warned",
        refused: (t) => expect(t.warned()).toContain("link_leads_outside"),
        followed: (t) => expect(t.sent()).toContain("OTHER-SKILL"),
    },
    {
        what: "the skill cache",
        link: BRAND.stateDir,
        run: (t) => t.turn("hello"),
        said: "warned",
        followed: () => expect(reading(`${BRAND.stateDir}/skills.idx.json`)).toContain("charts"),
    },
    {
        what: "a generated image",
        link: "media",
        late: true,
        run: (t) => t.turn("draw", { name: "image_generate", args: { prompt: "a cube" } }),
        said: "sent",
        refused: (t) => expect(t.asked).toEqual([]),
        followed: () => expect(readdirSync(join(other, "media")).length).toBe(2),
    },
    {
        what: "a spoken reply",
        link: "media",
        late: true,
        run: (t) => t.attempt(() => t.agent.speak("Hello there.", { sessionKey: "api:t" })),
        said: "thrown",
        refused: (t) => expect(t.asked).toEqual([]),
        followed: () => expect(readdirSync(join(other, "media")).length).toBe(2),
    },
    {
        what: "a document sent on a channel",
        link: "workspace",
        late: true,
        run: (t) => t.document(),
        said: "warned",
        refused: (t) => expect(t.replies.join()).toContain("couldn't open that file"),
        followed: () => expect(existsSync(join(other, "workspace/inbox/2026-12-08"))).toBe(true),
    },
    {
        what: "an export",
        link: "memory",
        late: true,
        run: (t) =>
            t.attempt(async () => {
                await t.turn(JSON.stringify(exportBundle(t.agent).files))
            }),
        said: "thrown",
        followed: (t) => expect(t.sent()).toContain("OTHER-ARCHIVE"),
    },
    {
        what: "an import",
        link: "knowledge",
        late: true,
        run: (t) =>
            t.attempt(() =>
                importBundle({
                    agent: t.agent,
                    bundle: {
                        version: 1,
                        files: [{ path: "knowledge/new.md", content: "IMPORTED\n" }],
                    },
                    reload: async () => "loaded",
                }),
            ),
        said: "thrown",
        followed: () => expect(reading("knowledge/new.md")).toContain("IMPORTED"),
    },
]

describe("a link a command could have left is never followed into another agent", () => {
    for (const leak of ESCAPES) {
        const inside = leak.link.startsWith("workspace")
        for (const scope of ["agent", "workspace", undefined] as const) {
            const holds = scope === "agent" || (scope === "workspace" && inside)
            test(`${leak.what}, confine ${scope ?? "off"}: ${holds ? "refused" : "followed"}`, async () => {
                write(own, tree("own", scope))
                write(other, tree("other", undefined))
                const before = held(other)
                if (leak.late !== true) swap(leak.link)
                const t = await boot()
                try {
                    if (leak.late === true) swap(leak.link)
                    await leak.run(t)
                    if (!holds) {
                        leak.followed(t)
                        expect(t.warned()).not.toContain("outside every place")
                        return
                    }
                    expect(held(other)).toEqual(before)
                    expect(t.sent()).not.toContain("OTHER-")
                    expect(t[leak.said]()).toContain(
                        `${join(own, leak.link)} is a link to ${join(other, leak.link)}`,
                    )
                    leak.refused?.(t)
                } finally {
                    await t.runtime.stop()
                }
            })
        }
    }

    test("an image named by path, from the agent's own folder the commands may not write", async () => {
        for (const [scope, refused] of [
            ["workspace", true],
            ["agent", false],
            [undefined, false],
        ] as const) {
            rmSync(own, { recursive: true, force: true })
            write(own, tree("own", scope))
            writeFileSync(join(own, "private.png"), PNG)
            symlinkSync(join(own, "private.png"), join(own, "workspace", "pic.png"))
            const t = await boot()
            const path = "workspace/pic.png"
            await t.attempt(async () => {
                const images = await readImages(own, [{ path }], t.agent.files)
                expect(images.length).toBe(1)
            })
            expect(t.thrown().includes("link_leads_outside")).toBe(refused)
            await t.runtime.stop()
        }
    })

    test("a refused link is one warning, not one a turn, and a note saved after it still works", async () => {
        write(own, tree("own", "agent"))
        write(other, tree("other", undefined))
        swap("memory/2026-08.md")
        swap("workspace/FACTS.md")
        const t = await boot()
        // Said by the boot itself, not only once somebody talks to it.
        expect(t.warned()).toContain("memory/2026-08.md is a link")
        await t.turn("hello")
        await t.turn("remember it", note)
        await t.turn("hello again")
        await t.runtime.stop()
        const warned = t.warned().split("\n")
        for (const link of ["memory/2026-08.md", "workspace/FACTS.md"]) {
            expect(
                warned.filter((line) =>
                    line.startsWith(`link_leads_outside: ${join(own, link)} is a link`),
                ).length,
            ).toBe(1)
        }
        expect(readFileSync(join(own, "workspace/MEMORY.md"), "utf8")).toContain("FRESH-NOTE")
        expect(readdirSync(join(own, "memory")).sort()).toEqual([
            "2026-01.md",
            "2026-08.md",
            "facts-2026-08.md",
        ])
    })

    test("a file linked to nothing there is left out of a confined agent, and refuses the load of another", async () => {
        for (const link of ["workspace/SOUL.md", "knowledge"]) {
            for (const scope of ["agent", undefined] as const) {
                rmSync(own, { recursive: true, force: true })
                write(own, tree("own", scope))
                // No such agent beside it, so what it is told cannot say whether the target is there.
                swap(link)
                const t = await boot().catch(() => undefined)
                expect(t !== undefined).toBe(scope === "agent")
                if (t === undefined) continue
                expect(t.warned()).toContain(`${join(own, link)} is a link to ${join(other, link)}`)
                await t.runtime.stop()
            }
        }
    })

    test("links that stay inside the agent's own places are followed, confined or not", async () => {
        write(own, tree("own", "agent"))
        write(own, {
            "kept/note.md": tree("own", "agent")["workspace/MEMORY.md"] ?? "",
            "kept/archive/2026-07.md": "- **2026-07-01T10:00:00Z** KEPT-ARCHIVE zebra crossing.\n",
        })
        rmSync(join(own, "workspace/MEMORY.md"))
        symlinkSync("../kept/note.md", join(own, "workspace/MEMORY.md"))
        rmSync(join(own, "memory"), { recursive: true })
        symlinkSync("kept/archive", join(own, "memory"))
        const t = await boot()
        await t.turn("what about the zebra?", note)
        await t.runtime.stop()
        expect(t.sent()).toContain("OWN-NOTE")
        expect(t.sent()).toContain("KEPT-ARCHIVE")
        expect(readFileSync(join(own, "kept/note.md"), "utf8")).toContain("FRESH-NOTE")
        expect(t.warned()).not.toContain("link_leads_outside")
    })
})
