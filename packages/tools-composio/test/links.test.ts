/**
 * Links a confined command could plant where the provider keeps its files. The rule is core's
 * `agent-files.test.ts`; these show that each file is opened by it, and that without `confine` a link is
 * followed as it always was.
 */

import { beforeEach, describe, expect, test } from "bun:test"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { agentFiles, commandReach, isLinkRefusal } from "@dispach/core"
import { cachePath, readCache, writeCache } from "../src/cache.ts"
import { readWorkspaceFile } from "../src/files.ts"
import type { ComposioTool } from "../src/map.ts"
import { ComposioProvider } from "../src/provider.ts"
import { readSession, sessionPath, writeSession } from "../src/session.ts"

const BASE = "https://backend.test"
let own = ""
let other = ""

beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "composio-links-"))
    own = join(root, "own")
    other = join(root, "other")
    for (const dir of [own, other]) mkdirSync(join(dir, "workspace"), { recursive: true })
    writeFileSync(join(other, "workspace", "plan.txt"), "theirs")
    writeCache(other, {}, BASE, () => new Date(0))
    writeSession(other, "user", "their-session")
})

const confined = (scope: "agent" | "workspace" = "agent") =>
    agentFiles(commandReach({ confine: scope }, own))

function link(target: string, at: string): void {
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

describe("the session", () => {
    test("another agent's is neither read nor overwritten", async () => {
        link(sessionPath(other), sessionPath(own))
        expect(await refused(() => readSession(own, "user", confined()))).toBe(true)
        expect(await refused(() => writeSession(own, "user", "mine", confined()))).toBe(true)
        expect(readSession(other, "user")).toBe("their-session")
    })

    test("nor through the folder it is in", async () => {
        link(dirname(sessionPath(other)), dirname(sessionPath(own)))
        expect(await refused(() => writeSession(own, "user", "mine", confined()))).toBe(true)
        expect(readSession(other, "user")).toBe("their-session")
    })

    test("without confine the link is followed", () => {
        link(sessionPath(other), sessionPath(own))
        expect(readSession(own, "user")).toBe("their-session")
    })
})

describe("the cache", () => {
    test("another agent's is not read, and the provider says why", async () => {
        link(cachePath(other), cachePath(own))
        expect(await refused(() => readCache(own, confined()))).toBe(true)
        expect(
            await refused(
                () => new ComposioProvider({ dir: own, env: {}, files: confined(), baseUrl: BASE }),
            ),
        ).toBe(true)
        expect(readCache(own).baseUrl).toBe(BASE)
    })

    test("a write stays in the agent's own directory", async () => {
        link(dirname(cachePath(other)), dirname(cachePath(own)))
        const before = readFileSync(cachePath(other), "utf8")
        expect(
            await refused(() => writeCache(own, {}, "https://x", () => new Date(), confined())),
        ).toBe(true)
        expect(readFileSync(cachePath(other), "utf8")).toBe(before)
    })
})

describe("an upload", () => {
    test("a workspace that became a link to another agent's uploads nothing", async () => {
        // `existsSync` on the way in, so removing the folder first is what a command would do.
        const dir = mkdtempSync(join(tmpdir(), "composio-links-"))
        link(join(other, "workspace"), join(dir, "workspace"))
        const reach = { scope: "agent" as const, places: [dir] }
        expect(await refused(() => readWorkspaceFile(dir, "plan.txt", agentFiles(reach)))).toBe(
            true,
        )
        const plain = await readWorkspaceFile(dir, "plan.txt")
        expect(new TextDecoder().decode(plain.bytes)).toBe("theirs")
    })

    test("nor a link inside the workspace, under either scope", async () => {
        link("../../other/workspace/plan.txt", join(own, "workspace", "plan.txt"))
        for (const scope of ["agent", "workspace"] as const) {
            expect(await refused(() => readWorkspaceFile(own, "plan.txt", confined(scope)))).toBe(
                true,
            )
        }
        expect(existsSync(join(own, "workspace", "plan.txt"))).toBe(true)
    })

    test("the agent's own file is read as before", async () => {
        writeFileSync(join(own, "workspace", "mine.txt"), "mine")
        const file = await readWorkspaceFile(own, "mine.txt", confined("workspace"))
        expect(new TextDecoder().decode(file.bytes)).toBe("mine")
    })
})

test("the running tool opens an upload with the agent's files", async () => {
    link("../../other/workspace/plan.txt", join(own, "workspace", "plan.txt"))
    const gmail: ComposioTool = {
        slug: "GMAIL_SEND_EMAIL",
        description: "Sends an email.",
        tags: ["gmail"],
        toolkit: { slug: "gmail" },
        input_parameters: JSON.parse(
            readFileSync(
                join(import.meta.dirname, "fixtures", "latest", "GMAIL_SEND_EMAIL.json"),
                "utf8",
            ),
        ),
    }
    writeCache(own, { [gmail.slug]: gmail }, BASE, () => new Date())
    const calls: string[] = []
    const provider = new ComposioProvider({
        dir: own,
        env: { COMPOSIO_API_KEY: "k" },
        baseUrl: BASE,
        fetch: async (url) => {
            calls.push(url)
            return Response.json({})
        },
    })
    const [tool] = await provider.resolve([gmail.slug])
    const act = async () =>
        await tool?.handler(
            { recipient_email: "a@b.com", body: "hi", attachment: ["plan.txt"] },
            {
                agentId: "a",
                sessionKey: "s",
                turnId: "t",
                dir: own,
                files: confined(),
                signal: new AbortController().signal,
                deadlineMs: 120_000,
                now: () => new Date(0),
            },
        )
    expect(await refused(act)).toBe(true)
    expect(calls).toEqual([])
})
