import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    buildCatalogue,
    type CatalogueSnapshot,
    keyEnvOf,
    providerById,
    stripModelsDev,
} from "#lib/catalogue"
import { loadCatalogue } from "#lib/catalogue-store"

/** A models.dev document in the shape the API serves, small enough to read. */
const RAW = {
    acme: {
        id: "acme",
        name: "Acme",
        api: "https://api.acme.test/v1/",
        env: ["ACME_API_KEY"],
        npm: "@ai-sdk/openai-compatible",
        models: {
            "acme-chat": {
                tool_call: true,
                reasoning: true,
                limit: { context: 128000, output: 8192 },
                cost: { input: 0.5, output: 1.5 },
                modalities: { input: ["text"], output: ["text"] },
            },
            "acme-old": { tool_call: true, status: "deprecated", limit: { context: 4096 } },
            "acme-notools": { tool_call: false, limit: { context: 4096 } },
            "acme-image": { tool_call: true, modalities: { output: ["image"] } },
        },
    },
    anthropic: {
        name: "Anthropic",
        env: ["ANTHROPIC_API_KEY"],
        npm: "@ai-sdk/anthropic",
        models: { "claude-x": { tool_call: true, limit: { context: 200000, output: 64000 } } },
    },
    azure: {
        name: "Azure",
        env: ["AZURE_RESOURCE_NAME", "AZURE_API_KEY"],
        npm: "@ai-sdk/azure",
        models: {},
    },
    "google-vertex": { name: "Vertex", env: ["GOOGLE_VERTEX_PROJECT"], models: {} },
    nowhere: { name: "Nowhere", npm: "@ai-sdk/openai-compatible", models: {} },
    lmstudio: {
        name: "LMStudio",
        api: "http://127.0.0.1:1234/v1",
        models: { "qwen-local": { tool_call: true, limit: { context: 32768 } } },
    },
}

const snapshot = (fetchedAt = "2026-12-10T00:00:00.000Z"): CatalogueSnapshot =>
    stripModelsDev(RAW, { fetchedAt, etag: 'W/"1"' })

describe("stripModelsDev", () => {
    test("keeps tool-calling text models that are not deprecated, as tuples", () => {
        const acme = snapshot().providers.acme
        expect(Object.keys(acme?.models ?? {})).toEqual(["acme-chat"])
        expect(acme?.models["acme-chat"]).toEqual([128000, 8192, 0.5, 1.5, 1])
    })
})

describe("buildCatalogue", () => {
    const catalogue = buildCatalogue(snapshot())

    test("a listed provider keeps its API URL, without a trailing slash", () => {
        const acme = providerById(catalogue, "acme")
        expect(acme?.baseUrl).toBe("https://api.acme.test/v1")
        expect(acme?.transport).toBe("chat-completions")
        expect(acme?.models[0]).toEqual({
            id: "acme-chat",
            context: 128000,
            output: 8192,
            cost: { input: 0.5, output: 1.5 },
            reasoning: true,
        })
    })

    test("a provider models.dev lists without a URL gets the override, and Anthropic its native transport", () => {
        const anthropic = providerById(catalogue, "anthropic")
        expect(anthropic?.baseUrl).toBe("https://api.anthropic.com/v1")
        expect(anthropic?.transport).toBe("anthropic-messages")
        expect(anthropic?.lister).toBe("anthropic")
    })

    test("the key variable is the one that holds a key, not the first listed", () => {
        expect(providerById(catalogue, "azure")?.keyEnv).toBe("AZURE_API_KEY")
        expect(keyEnvOf(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"])).toBe(
            "AWS_SECRET_ACCESS_KEY",
        )
        expect(keyEnvOf(["ONLY_NAME"])).toBe("ONLY_NAME")
    })

    test("a key variable no shell can export gets a leading underscore (21.19)", () => {
        expect(keyEnvOf(["302AI_API_KEY"])).toBe("_302AI_API_KEY")
        for (const provider of catalogue.providers) {
            if (provider.keyEnv !== undefined) expect(provider.keyEnv).toMatch(/^[A-Z_][A-Z0-9_]*$/)
        }
    })

    test("an unreachable provider is set aside with its reason, never silently dropped", () => {
        expect(providerById(catalogue, "google-vertex")).toBeUndefined()
        expect(providerById(catalogue, "nowhere")).toBeUndefined()
        const reasons = Object.fromEntries(catalogue.unsupported.map((u) => [u.id, u.reason]))
        expect(reasons["google-vertex"]).toContain("Google AI Studio")
        expect(reasons.nowhere).toBe("models.dev lists no endpoint")
    })

    test("the local group is ours and LM Studio carries models.dev's models", () => {
        const local = catalogue.providers.filter((p) => p.group === "local").map((p) => p.id)
        expect(local).toEqual(["ollama", "llamacpp", "lmstudio", "vllm", "localai", "jan"])
        const lmstudio = providerById(catalogue, "lmstudio")
        expect(lmstudio?.keyless).toBe(true)
        expect(lmstudio?.models.map((m) => m.id)).toEqual(["qwen-local"])
        expect(catalogue.providers.filter((p) => p.id === "lmstudio")).toHaveLength(1)
    })
})

describe("loadCatalogue", () => {
    const dir = () => mkdtempSync(join(tmpdir(), "catalogue-"))
    const answering = (status: number, body?: unknown, etag?: string): typeof fetch => {
        const calls: RequestInit[] = []
        const fake = (async (_url: string, init: RequestInit) => {
            calls.push(init)
            return new Response(body === undefined ? null : JSON.stringify(body), {
                status,
                headers: etag === undefined ? {} : { etag },
            })
        }) as unknown as typeof fetch
        return Object.assign(fake, { calls })
    }

    test("no refresh reaches no network and answers from the vendored snapshot", async () => {
        const get = answering(500)
        const loaded = await loadCatalogue({
            refresh: false,
            cachePath: join(dir(), "c.json"),
            fetch: get,
        })
        expect(loaded.source).toBe("snapshot")
        expect((get as unknown as { calls: unknown[] }).calls).toHaveLength(0)
        expect(providerById(loaded.catalogue, "openai")?.baseUrl).toBe("https://api.openai.com/v1")
    })

    test("a refresh writes the cache, and the next load prefers it", async () => {
        const cachePath = join(dir(), "c.json")
        const fresh = await loadCatalogue({
            refresh: true,
            cachePath,
            fetch: answering(200, RAW, 'W/"2"'),
            now: () => new Date("2099-01-01T00:00:00Z"),
        })
        expect(fresh.source).toBe("refreshed")
        expect(JSON.parse(readFileSync(cachePath, "utf8")).etag).toBe('W/"2"')
        const again = await loadCatalogue({ refresh: false, cachePath })
        expect(again.source).toBe("cache")
        expect(providerById(again.catalogue, "acme")).toBeDefined()
    })

    test("a refresh sends the cached ETag, and a 304 keeps the cache", async () => {
        const cachePath = join(dir(), "c.json")
        writeFileSync(cachePath, JSON.stringify(snapshot("2099-01-01T00:00:00.000Z")))
        const get = answering(304)
        const loaded = await loadCatalogue({ refresh: true, cachePath, fetch: get })
        expect(loaded.source).toBe("cache")
        expect(loaded.refreshError).toBeUndefined()
        const sent = (get as unknown as { calls: RequestInit[] }).calls[0]?.headers
        expect(sent).toEqual({ "if-none-match": 'W/"1"' })
    })

    test("a failed refresh still answers, and says why", async () => {
        const loaded = await loadCatalogue({
            refresh: true,
            cachePath: join(dir(), "c.json"),
            fetch: answering(503),
        })
        expect(loaded.source).toBe("snapshot")
        expect(loaded.refreshError).toBe("models.dev answered 503")
    })
})
