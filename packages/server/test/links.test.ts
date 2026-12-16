/**
 * Links a confined command could plant in its agent's directory, met by the routes that open a file
 * there. Each answers 400 with the rule's own code and hint, never 500, and the other agent's file stays
 * as it was. Without `confine` the same link is followed, as it always was.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { type AgentFiles, manifestFiles } from "@dispach/core"
import type { ChannelAdmin, Provisioner, SecretAdmin } from "../src/handler.ts"
import { cleanupWorkspaces, harness, MANIFEST } from "./harness.ts"

afterAll(cleanupWorkspaces)

const PLAIN = `${MANIFEST}context:
  workspace: ./workspace
  static:
    - SOUL.md
`
const confined = (scope: string) => `${PLAIN}tools:
  providers:
    system:
      confine: ${scope}
`
const SOUL = "---\ntier: static\n---\nI am the assistant.\n"
const THEIRS = "---\ntier: static\n---\ntheir secret\n"
const FILE = "/v1/agents/assistant/workspace/SOUL.md"

/** An agent that is running, and another agent's folder beside it. */
async function setup(manifest: string, extra: Parameters<typeof harness>[0] = {}) {
    const made = await harness({ manifest, files: { "workspace/SOUL.md": SOUL }, ...extra })
    const other = mkdtempSync(join(tmpdir(), "server-links-"))
    const secret = join(other, "SOUL.md")
    writeFileSync(secret, THEIRS)
    const plant = (target: string, name: string) => {
        const at = join(made.dir, name)
        rmSync(at, { recursive: true, force: true })
        mkdirSync(dirname(at), { recursive: true })
        symlinkSync(target, at)
    }
    return { ...made, other, secret, plant }
}

async function expectRefused(response: Response): Promise<void> {
    expect(response.status).toBe(400)
    const { error } = (await response.json()) as { error: { code: string; hint: string } }
    expect(error.code).toBe("link_leads_outside")
    expect(error.hint).not.toBe("")
}

describe("workspace files", () => {
    for (const scope of ["agent", "workspace"]) {
        test(`confine: ${scope} — a listing, a read and a write all refuse the link`, async () => {
            const { call, plant, secret, runtime } = await setup(confined(scope))
            plant(secret, "workspace/SOUL.md")
            await expectRefused(await call("GET", "/v1/agents/assistant/workspace"))
            await expectRefused(await call("GET", FILE))
            await expectRefused(await call("PUT", FILE, { body: { content: "mine" } }))
            expect(readFileSync(secret, "utf8")).toBe(THEIRS)
            await runtime.stop()
        })
    }

    test("a folder or a socket a command put there is a 400 with a hint, not a 500", async () => {
        const { call, dir, runtime } = await setup(confined("agent"))
        const at = join(dir, "workspace", "SOUL.md")
        rmSync(at)
        mkdirSync(at)
        for (const response of [
            await call("GET", FILE),
            await call("PUT", FILE, { body: { content: SOUL } }),
        ]) {
            expect(response.status).toBe(400)
            const { error } = (await response.json()) as { error: { code: string; hint: string } }
            expect(error).toMatchObject({ code: "file_link_unresolved" })
        }
        rmSync(at, { recursive: true })
        const socket = Bun.listen({ unix: at, socket: { data() {} } })
        try {
            expect((await call("PUT", FILE, { body: { content: SOUL } })).status).toBe(400)
        } finally {
            socket.stop(true)
        }
        await runtime.stop()
    })

    test("a link to nothing creates nothing at its target", async () => {
        const { call, plant, other, runtime } = await setup(confined("agent"))
        plant(join(other, "new.md"), "workspace/SOUL.md")
        await expectRefused(await call("PUT", FILE, { body: { content: SOUL } }))
        expect(() => readFileSync(join(other, "new.md"))).toThrow()
        await runtime.stop()
    })

    test("an agent that is not running answers the same", async () => {
        let file = ""
        const { call, plant, secret, runtime, dir } = await setup(confined("agent"), {
            resolveAgent: (id) => (id === "assistant" ? file : undefined),
        })
        file = join(dir, "agent.yaml")
        await runtime.dispose("assistant")
        plant(secret, "workspace/SOUL.md")
        await expectRefused(await call("GET", FILE))
        await expectRefused(await call("PUT", FILE, { body: { content: SOUL } }))
        expect(readFileSync(secret, "utf8")).toBe(THEIRS)
        await runtime.stop()
    })

    test("a running agent keeps the rule it loaded with, whatever its manifest says now", async () => {
        const { call, plant, secret, runtime, dir } = await setup(confined("agent"))
        plant(secret, "workspace/SOUL.md")
        writeFileSync(join(dir, "agent.yaml"), PLAIN)
        await expectRefused(await call("GET", FILE))
        await runtime.stop()
    })

    test("without confine the link is followed", async () => {
        const { call, plant, secret, runtime } = await setup(PLAIN)
        plant(secret, "workspace/SOUL.md")
        expect((await (await call("GET", FILE)).json()) as object).toMatchObject({
            content: THEIRS,
        })
        expect((await call("PUT", FILE, { body: { content: SOUL } })).status).toBe(200)
        expect(readFileSync(secret, "utf8")).toBe(SOUL)
        await runtime.stop()
    })
})

describe("images on POST /messages", () => {
    // Inside the agent's directory, so only the link rule, not the older containment check, can see it.
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7])
    const send = (call: Awaited<ReturnType<typeof setup>>["call"]) =>
        call("POST", "/v1/agents/assistant/messages", {
            body: { text: "what is this?", images: [{ path: "workspace/x.png" }] },
        })

    test("confine: workspace refuses a workspace link to the agent's private files", async () => {
        const { call, plant, dir, runtime } = await setup(confined("workspace"))
        writeFileSync(join(dir, "private.png"), PNG)
        plant(join(dir, "private.png"), "workspace/x.png")
        await expectRefused(await send(call))
        await runtime.stop()
    })

    test("without confine the link is followed", async () => {
        const { call, plant, dir, runtime } = await setup(PLAIN)
        writeFileSync(join(dir, "private.png"), PNG)
        plant(join(dir, "private.png"), "workspace/x.png")
        expect((await send(call)).status).toBe(202)
        await runtime.stop()
    })
})

describe("the manifest", () => {
    test("one swapped for another agent's is neither shown nor edited", async () => {
        const { call, plant, other, runtime } = await setup(confined("agent"))
        const theirs = join(other, "agent.yaml")
        writeFileSync(theirs, PLAIN)
        plant(theirs, "agent.yaml")
        await expectRefused(await call("GET", "/v1/agents/assistant/config"))
        const edit = { body: { path: "limits.maxSteps", value: "9" } }
        await expectRefused(await call("PATCH", "/v1/agents/assistant/config", edit))
        expect(readFileSync(theirs, "utf8")).toBe(PLAIN)
        await runtime.stop()
    })
})

test("a backup leaves a link out, and reads the rest", async () => {
    const { call, plant, secret, runtime } = await setup(confined("agent"))
    plant(secret, "workspace/stolen.md")
    const response = await call("GET", "/v1/backup")
    expect(response.status).toBe(200)
    const tar = new TextDecoder().decode(Bun.gunzipSync(await response.arrayBuffer()))
    expect(tar).toContain("I am the assistant.")
    expect(tar).not.toContain("their secret")
    await runtime.stop()
})

/** What the CLI injects opens the files itself, so it is handed the running agent's. */
describe("the injected writers", () => {
    const CHANNEL = "/v1/agents/assistant/channels/tg"
    const seen: (AgentFiles | undefined)[] = []
    const take = (files: AgentFiles | undefined, dir: string): never => {
        seen.push(files)
        // As the CLI's do, for an agent whose `.env` is a link out.
        ;(files ?? manifestFiles(join(dir, "agent.yaml"))).readFileSync(join(dir, ".env"))
        throw new Error("the link was followed")
    }
    const admins = (dir: () => string) => ({
        secrets: {
            status: (_path, files) => take(files, dir()),
            write: (_path, _values, files) => take(files, dir()),
        } satisfies SecretAdmin,
        channels: {
            setEnabled: async (_path, _id, _enabled, files) => take(files, dir()),
            setCredential: (_path, _id, _value, files) => take(files, dir()),
            unpair: (_path, _id, files) => take(files, dir()),
        } satisfies ChannelAdmin,
        provision: {
            steps: () => [],
            create: () => take(undefined, dir()),
            templates: () => [],
            createFromTemplate: () => take(undefined, dir()),
            rerender: ({ files }) => take(files, dir()),
            templateOf: (_dir, files) => take(files, dir()),
        } satisfies Provisioner,
    })

    test("each gets them, and a refusal from each is a 400", async () => {
        let at = ""
        const { call, plant, secret, runtime, dir } = await setup(
            `${confined("agent")}channels:\n  - type: telegram\n    id: tg\n    tokenEnv: T\n    allowFrom: []\n`,
            { ...admins(() => at), token: "t" },
        )
        at = dir
        plant(secret, ".env")
        const running = runtime.agent("assistant").files
        const calls: [string, string, unknown?][] = [
            ["GET", "/v1/agents/assistant/secrets"],
            ["PUT", "/v1/agents/assistant/secrets", { values: { MODEL_API_KEY: "x" } }],
            ["GET", "/v1/agents/assistant/vars"],
            ["PATCH", "/v1/agents/assistant/vars", { vars: { a: "b" } }],
            ["PATCH", CHANNEL, { enabled: false }],
            ["PATCH", CHANNEL, { credential: "x" }],
            ["POST", `${CHANNEL}/unpair`],
        ]
        for (const [method, path, body] of calls) {
            await expectRefused(await call(method, path, body === undefined ? {} : { body }))
        }
        expect(seen).toHaveLength(calls.length)
        for (const files of seen) expect(files).toBe(running)
        await runtime.stop()
    })
})
