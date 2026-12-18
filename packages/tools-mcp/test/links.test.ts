/** The cache of a server's tools, when a confined command swapped it for another agent's. */

import { beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { agentFiles, commandReach, isLinkRefusal } from "@dispach/core"
import { cachePath, readCache, writeCache } from "../src/cache.ts"
import { McpProvider, mcpFromConfig } from "../src/index.ts"

const THEIRS = { theirs: { url: "http://x", tools: [], fetchedAt: "2026-01-01T00:00:00.000Z" } }
let own = ""
let other = ""

beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "mcp-links-"))
    own = join(root, "own")
    other = join(root, "other")
    for (const dir of [own, other]) mkdirSync(dir)
    writeCache(other, THEIRS as never)
})

const confined = () => agentFiles(commandReach({ confine: "agent" }, own))

function refused(act: () => unknown): boolean {
    try {
        act()
    } catch (error) {
        if (isLinkRefusal(error)) return true
        throw error
    }
    return false
}

test("another agent's cache is not read, by the provider either", () => {
    mkdirSync(dirname(cachePath(own)), { recursive: true })
    symlinkSync(cachePath(other), cachePath(own))
    expect(refused(() => readCache(own, confined()))).toBe(true)
    const config = { servers: { theirs: { url: "http://x" } } }
    expect(
        refused(() => mcpFromConfig({ dir: own, env: {}, config, files: confined() } as never)),
    ).toBe(true)
    // Without confine the link is followed, as it always was.
    expect(Object.keys(readCache(own))).toEqual(["theirs"])
    expect(mcpFromConfig({ dir: own, env: {}, config } as never)).toBeInstanceOf(McpProvider)
})

test("a warm does not write into another agent's folder", () => {
    symlinkSync(dirname(cachePath(other)), dirname(cachePath(own)))
    const before = readFileSync(cachePath(other), "utf8")
    expect(refused(() => writeCache(own, {}, confined()))).toBe(true)
    expect(readFileSync(cachePath(other), "utf8")).toBe(before)
})
