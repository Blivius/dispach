/**
 * What `init` does around its pure flow: a typed key goes to the machine store and the role names it (21.20).
 * Every test points the sandbox at a temp directory; none reads this machine's real credentials.
 */

import { describe, expect, test } from "bun:test"
import { mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "@dispach/core"
import { initDefaults, saveTypedKey } from "#lib/init-live"
import { credentialPath, readSavedKey, saveKey } from "#lib/saved-keys"

function sandbox(): Record<string, string> {
    return { [`${BRAND.envPrefix}HOME`]: mkdtempSync(join(tmpdir(), "init-live-")) }
}

const TYPED = {
    provider: "deepseek",
    id: "deepseek-v4-flash",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    apiKey: "sk-typed-0000000001",
}

describe("saveTypedKey", () => {
    test("saves under the provider's id and names it in the role instead of the variable", async () => {
        const env = sandbox()
        const role = await saveTypedKey(TYPED, "milo", env)
        expect(role).toEqual({
            provider: "deepseek",
            id: "deepseek-v4-flash",
            credential: "deepseek",
        })
        expect(readSavedKey("deepseek", env)?.key).toBe(TYPED.apiKey)
        expect(statSync(credentialPath("deepseek", env)).mode & 0o777).toBe(0o600)
    })

    test("a different key already saved is left alone, and the new one is saved for this agent", async () => {
        const env = sandbox()
        await saveKey("deepseek", { key: "sk-other-0000000002", keyEnv: "DEEPSEEK_API_KEY" }, env)
        const role = await saveTypedKey(TYPED, "milo", env)
        expect(role.credential).toBe("deepseek@milo")
        expect(readSavedKey("deepseek", env)?.key).toBe("sk-other-0000000002")
        expect(readSavedKey("deepseek@milo", env)?.key).toBe(TYPED.apiKey)
    })

    test("the same key again reuses the name it has", async () => {
        const env = sandbox()
        await saveKey("deepseek", { key: TYPED.apiKey, keyEnv: "DEEPSEEK_API_KEY" }, env)
        expect((await saveTypedKey(TYPED, "milo", env)).credential).toBe("deepseek")
    })

    test("a role with no typed key is returned unchanged and nothing is saved", async () => {
        const env = sandbox()
        const { apiKey: _key, ...untyped } = TYPED
        expect(await saveTypedKey(untyped, "milo", env)).toEqual(untyped)
        expect(readSavedKey("deepseek", env)).toBeUndefined()
    })
})

describe("initDefaults", () => {
    /** 21.8: a scripted run reaches no network. The probe and the models.dev refresh are what would. */
    test("not at a terminal, nothing is fetched", async () => {
        const original = globalThis.fetch
        let calls = 0
        globalThis.fetch = (async () => {
            calls += 1
            throw new Error("no network in this test")
        }) as unknown as typeof fetch
        try {
            const defaults = await initDefaults("/tmp/agents", sandbox(), false)
            expect(calls).toBe(0)
            expect(defaults.detected).toEqual([])
            expect(defaults.catalogue?.providers.length).toBeGreaterThan(100)
            expect(defaults.saved?.size).toBe(0)
        } finally {
            globalThis.fetch = original
        }
    })
})
