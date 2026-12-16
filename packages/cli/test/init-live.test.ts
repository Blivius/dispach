/**
 * What `init` does around its pure flow: a typed key goes to the machine store and the role names it (21.20).
 * Every test points the sandbox at a temp directory; none reads this machine's real credentials.
 */

import { describe, expect, test } from "bun:test"
import { mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "@dispach/core"
import { listingKey, nextQuestion, type PartialAnswers, roleFor } from "#lib/init-flow"
import { environmentDefaults, initDefaults, saveTypedKey } from "#lib/init-live"
import { complete, fillDefaults } from "#lib/provision"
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

/** The real catalogue, a chosen environment, and the walk `--yes` takes. */
describe("what the environment answers", () => {
    const WHO = { user: "Moeen", name: "Milo", purpose: "x", model: "m" }
    const scripted = async (given: PartialAnswers, vars: Record<string, string> = {}) => {
        const defaults = await initDefaults("/tmp/agents", { ...sandbox(), ...vars }, false)
        const partial: PartialAnswers = { ...WHO, ...given }
        fillDefaults(partial, "this is a test", defaults)
        return { defaults, roles: complete(partial, defaults).roles }
    }

    test("the variable that is set is the one named, for the main model and the fallback", async () => {
        const google = { preset: "google" }
        const gemini = { GEMINI_API_KEY: "g" }
        expect((await scripted(google, gemini)).roles?.main.apiKeyEnv).toBe("GEMINI_API_KEY")
        // The provider's first name whenever it is set, or when none is; and a flag beats both.
        const both = { ...gemini, GOOGLE_API_KEY: "g" }
        expect((await scripted(google, both)).roles?.main.apiKeyEnv).toBe("GOOGLE_API_KEY")
        expect((await scripted(google)).roles?.main.apiKeyEnv).toBe("GOOGLE_API_KEY")
        const flagged = await scripted({ ...google, apiKeyEnv: "MY_KEY" }, gemini)
        expect(flagged.roles?.main.apiKeyEnv).toBe("MY_KEY")
        const fallback = { preset: "deepseek", fallback: "google", fallbackModel: "g" }
        expect((await scripted(fallback, gemini)).roles?.fallback?.apiKeyEnv).toBe("GEMINI_API_KEY")
        // A typed key under a name the environment also sets would lose to it at run time.
        const typed = await scripted({ ...google, apiKey: "sk-typed" }, gemini)
        expect(typed.roles?.main.apiKeyEnv).toBe("GOOGLE_API_KEY")
    })

    test("the key question says which variable it found", async () => {
        const { defaults } = await scripted({ preset: "google" }, { GEMINI_API_KEY: "g" })
        const asked = nextQuestion(
            { ...WHO, preset: "google", baseUrl: "https://x.example/v1" },
            defaults,
        )
        expect(asked?.step).toBe("apiKey")
        expect(asked?.prompt).toContain("GEMINI_API_KEY is set here")
    })

    test("a name that is not a key is never picked", async () => {
        const azure = { preset: "azure", baseUrl: "https://me.example/v1" }
        expect((await scripted(azure, { AZURE_RESOURCE_NAME: "me" })).roles?.main.apiKeyEnv).toBe(
            "AZURE_API_KEY",
        )
        const bedrock = { preset: "amazon-bedrock", auth: "key" }
        const chain = { AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "s" }
        expect((await scripted(bedrock, chain)).roles?.main.apiKeyEnv).toBe(
            "AWS_BEARER_TOKEN_BEDROCK",
        )
    })

    test("the AWS region is the environment's, and the suggested profile can be called there", async () => {
        const { model: _, ...who } = WHO
        const bedrock = async (vars: Record<string, string>) => {
            const defaults = await initDefaults("/tmp/agents", { ...sandbox(), ...vars }, false)
            const partial: PartialAnswers = { ...who, preset: "amazon-bedrock" }
            fillDefaults(partial, "this is a test", defaults)
            return [partial.region, partial.model]
        }
        expect(
            await bedrock({ AWS_REGION: "us-east-1", AWS_DEFAULT_REGION: "eu-north-1" }),
        ).toEqual(["us-east-1", "us.anthropic.claude-sonnet-4-6"])
        expect(await bedrock({ AWS_REGION: "", AWS_DEFAULT_REGION: "eu-north-1" })).toEqual([
            "eu-north-1",
            "eu.anthropic.claude-sonnet-4-6",
        ])
        expect((await bedrock({ AWS_REGION: "ap-southeast-2" }))[1]).toBe(
            "global.anthropic.claude-sonnet-4-6",
        )
        expect(await bedrock({})).toEqual(["eu-west-1", "eu.anthropic.claude-sonnet-4-6"])
        // A default its own question refuses would never end the scripted walk.
        expect(environmentDefaults({ AWS_REGION: "not a region" }).awsRegion).toBeUndefined()

        const fallback = await scripted(
            { preset: "deepseek", fallback: "amazon-bedrock" },
            { AWS_REGION: "us-west-2" },
        )
        expect(fallback.roles?.fallback?.region).toBe("us-west-2")
        expect(fallback.roles?.fallback?.id).toBe("us.anthropic.claude-sonnet-4-6")
    })

    test("a local fallback is asked its address, and the answer is the role listed and checked", async () => {
        const { defaults } = await scripted({})
        const upTo = { ...WHO, preset: "deepseek", baseUrl: "https://x.example/v1", apiKey: "" }
        const asked = nextQuestion({ ...upTo, fallback: "llamacpp" }, defaults)
        expect([asked?.step, asked?.fallback]).toEqual([
            "fallbackBaseUrl",
            "http://localhost:8080/v1",
        ])
        const answered = {
            ...upTo,
            fallback: "llamacpp",
            fallbackBaseUrl: "http://host.docker.internal:8080/v1",
        }
        expect(nextQuestion(answered, defaults)?.step).toBe("fallbackModel")
        const role = roleFor(answered, defaults, "fallback")
        expect(role?.baseUrl).toBe("http://host.docker.internal:8080/v1")
        // The listing and the check are both keyed and sent by this role.
        expect(role === undefined ? "" : listingKey(role)).toContain("host.docker.internal")

        // A cloud fallback's endpoint is the catalogue's, and one on the main provider keeps the main's.
        expect(nextQuestion({ ...upTo, fallback: "groq" }, defaults)?.step).toBe("fallbackApiKey")
        const same = {
            ...WHO,
            preset: "llamacpp",
            baseUrl: "http://gpu:8080/v1",
            fallback: "llamacpp",
        }
        expect(nextQuestion(same, defaults)?.step).toBe("fallbackModel")
        expect(roleFor(same, defaults, "fallback")?.baseUrl).toBe("http://gpu:8080/v1")

        // Started with `--api-key` on a host the probe never asks: the refused listing is what opens the key question.
        if (role === undefined) throw new Error("no fallback role")
        const refused = {
            ...defaults,
            listings: {
                [listingKey(role)]: {
                    ok: false as const,
                    kind: "unauthorized" as const,
                    reason: "refused (401).",
                    hint: "Enter the key it was given.",
                },
            },
        }
        expect(nextQuestion(answered, refused)?.step).toBe("fallbackApiKey")
        const keyed = { ...answered, fallbackApiKey: "sk-local" }
        expect(nextQuestion(keyed, refused)?.step).toBe("fallbackModel")
        const locked = roleFor(keyed, refused, "fallback")
        expect(locked).toMatchObject({ apiKey: "sk-local", apiKeyEnv: "MODEL_API_KEY" })
        // Listed again with the key, and with a blank answer too, which may mean the variable is exported.
        for (const fallbackApiKey of ["sk-local", ""]) {
            const again = roleFor({ ...answered, fallbackApiKey }, refused, "fallback")
            expect(again === undefined || listingKey(again) in refused.listings).toBe(false)
        }
        // The main model's question opens the same way, and a server at another address is not assumed locked.
        const asMain = { ...WHO, preset: "llamacpp", baseUrl: answered.fallbackBaseUrl }
        const { model: _, ...unpicked } = asMain
        expect(nextQuestion(unpicked, refused)?.step).toBe("apiKey")
        const elsewhere = { ...unpicked, baseUrl: "http://gpu:8080/v1" }
        expect(nextQuestion(elsewhere, refused)?.step).toBe("model")

        // --yes takes the catalogue's, and the flag still wins.
        const yes = { preset: "deepseek", fallback: "llamacpp", fallbackModel: "m" }
        expect((await scripted(yes)).roles?.fallback?.baseUrl).toBe("http://localhost:8080/v1")
        const flagged = await scripted({ ...yes, fallbackBaseUrl: "http://gpu:8080/v1" })
        expect(flagged.roles?.fallback?.baseUrl).toBe("http://gpu:8080/v1")
    })
})
