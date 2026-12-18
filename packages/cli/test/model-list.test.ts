import { describe, expect, test } from "bun:test"
import { type CatalogueProvider, LOCAL_PROVIDERS } from "#lib/catalogue"
import { detectLocalServers } from "#lib/local-probe"
import { listModels } from "#lib/model-list"

/** A fake endpoint: path (and query) → JSON body, or a status. Records each request. */
function server(routes: Record<string, unknown>) {
    const requests: { url: string; init?: RequestInit }[] = []
    const fake = (async (input: string, init?: RequestInit) => {
        requests.push({ url: input, ...(init === undefined ? {} : { init }) })
        const path = input.replace(/^https?:\/\/[^/]+/, "")
        const route = routes[input] ?? routes[path] ?? routes[path.split("?")[0] ?? ""]
        if (route === undefined) throw new TypeError("fetch failed: ECONNREFUSED")
        if (typeof route === "number") return new Response("{}", { status: route })
        return Response.json(route)
    }) as unknown as typeof fetch
    return { fetch: fake, requests }
}

const cloud = (over: Partial<CatalogueProvider> = {}): CatalogueProvider => ({
    id: "acme",
    name: "Acme",
    group: "cloud",
    transport: "chat-completions",
    baseUrl: "https://api.acme.test/v1",
    keyless: false,
    lister: "openai",
    models: [{ id: "acme-chat", context: 128000, reasoning: false }],
    ...over,
})
const localProvider = (id: string) => {
    const found = LOCAL_PROVIDERS.find((p) => p.id === id)
    if (found === undefined) throw new Error(id)
    return found
}

describe("listModels — OpenAI-compatible", () => {
    test("filters what is not a chat model, keeps unknown new ones, and counts what it hid", async () => {
        const { fetch, requests } = server({
            "/v1/models": {
                data: [
                    { id: "acme-chat" },
                    { id: "acme-brand-new" },
                    { id: "text-embedding-3-large" },
                    { id: "whisper-1" },
                    { id: "acme-chat" },
                ],
            },
        })
        const listing = await listModels({
            provider: cloud(),
            baseUrl: "https://api.acme.test/v1",
            apiKey: "k",
            fetch,
        })
        expect(listing.ok && listing.models.map((m) => m.id)).toEqual([
            "acme-brand-new",
            "acme-chat",
        ])
        expect(listing.ok && listing.hidden).toBe(2)
        // models.dev's figures annotate the id it knows; the unknown one claims nothing.
        expect(listing.ok && listing.models[1]).toEqual({
            id: "acme-chat",
            context: 128000,
            reasoning: false,
            tools: true,
        })
        expect(listing.ok && listing.models[0]).toEqual({ id: "acme-brand-new" })
        expect(requests[0]?.init?.headers).toEqual({ authorization: "Bearer k" })
    })

    test("a bare array and OpenRouter's supported_parameters are read", async () => {
        const { fetch } = server({
            "/v1/models": [
                { id: "a/tools", context_length: 1000, supported_parameters: ["tools"] },
                { id: "a/none", supported_parameters: ["temperature"] },
            ],
        })
        const listing = await listModels({
            provider: cloud({ models: [] }),
            baseUrl: "https://x/v1",
            fetch,
        })
        expect(listing.ok && listing.models).toEqual([
            { id: "a/tools", context: 1000, tools: true },
        ])
    })

    test("401 asks for a key; nothing listening says so; 404 points at the path", async () => {
        const base = { provider: cloud(), baseUrl: "https://api.acme.test/v1" }
        const refused = await listModels({ ...base, fetch: server({ "/v1/models": 401 }).fetch })
        expect(refused.ok === false && refused.kind).toBe("unauthorized")
        const absent = await listModels({ ...base, fetch: server({}).fetch })
        expect(absent.ok === false && absent.kind).toBe("unreachable")
        expect(absent.ok === false && absent.reason).toContain("ECONNREFUSED")
        const wrong = await listModels({ ...base, fetch: server({ "/v1/models": 404 }).fetch })
        expect(wrong.ok === false && wrong.hint).toContain("/v1")
    })
})

describe("listModels — native listings", () => {
    test("Anthropic paginates with after_id and sends its own headers", async () => {
        const { fetch, requests } = server({
            "/v1/models?limit=1000": {
                data: [{ id: "claude-a" }],
                has_more: true,
                last_id: "claude-a",
            },
            "/v1/models?limit=1000&after_id=claude-a": {
                data: [{ id: "claude-b" }],
                has_more: false,
            },
        })
        const listing = await listModels({
            provider: cloud({ lister: "anthropic", models: [] }),
            baseUrl: "https://api.anthropic.com/v1",
            apiKey: "sk",
            fetch,
        })
        expect(listing.ok && listing.models.map((m) => m.id)).toEqual(["claude-a", "claude-b"])
        expect(requests[0]?.init?.headers).toEqual({
            "x-api-key": "sk",
            "anthropic-version": "2023-06-01",
        })
    })

    test("Gemini keeps generateContent models from the native listing, not the OpenAI path", async () => {
        const { fetch, requests } = server({
            "/v1beta/models": {
                models: [
                    {
                        name: "models/gemini-x",
                        supportedGenerationMethods: ["generateContent"],
                        inputTokenLimit: 1048576,
                        outputTokenLimit: 65536,
                    },
                    { name: "models/embedding-001", supportedGenerationMethods: ["embedContent"] },
                ],
            },
        })
        const listing = await listModels({
            provider: cloud({ lister: "gemini", models: [] }),
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            apiKey: "g",
            fetch,
        })
        expect(listing.ok && listing.models).toEqual([
            { id: "gemini-x", context: 1048576, output: 65536 },
        ])
        expect(
            requests[0]?.url.startsWith("https://generativelanguage.googleapis.com/v1beta/models?"),
        ).toBe(true)
    })

    test("Ollama drops a model whose template does not call tools and reads its context", async () => {
        const { fetch } = server({
            "/api/tags": { models: [{ name: "qwen3:8b" }, { name: "gemma:2b" }] },
            "/api/show": {},
        })
        // /api/show is a POST naming the model; answer per body.
        const show = (async (input: string, init?: RequestInit) => {
            if (!input.endsWith("/api/show")) return fetch(input, init)
            const model = JSON.parse(String(init?.body)).model
            return Response.json(
                model === "qwen3:8b"
                    ? {
                          capabilities: ["completion", "tools"],
                          model_info: { "qwen3.context_length": 40960 },
                      }
                    : { capabilities: ["completion"] },
            )
        }) as unknown as typeof fetch
        const listing = await listModels({
            provider: localProvider("ollama"),
            baseUrl: "http://localhost:11434/v1",
            fetch: show,
        })
        expect(listing.ok && listing.models).toEqual([
            { id: "qwen3:8b", context: 40960, tools: true },
        ])
        expect(listing.ok && listing.hidden).toBe(1)
    })

    test("llama.cpp takes the context the server was started with from /props", async () => {
        const { fetch } = server({
            "/v1/models": { data: [{ id: "model.gguf" }] },
            "/props": { default_generation_settings: { n_ctx: 16384 } },
        })
        const listing = await listModels({
            provider: localProvider("llamacpp"),
            baseUrl: "http://localhost:8080/v1",
            fetch,
        })
        expect(listing.ok && listing.models).toEqual([{ id: "model.gguf", context: 16384 }])
    })

    test("LM Studio skips embeddings and prefers the loaded context", async () => {
        const { fetch } = server({
            "/api/v0/models": {
                data: [
                    {
                        id: "qwen",
                        type: "llm",
                        loaded_context_length: 8192,
                        max_context_length: 32768,
                    },
                    { id: "nomic", type: "embeddings" },
                ],
            },
        })
        const listing = await listModels({
            provider: { ...localProvider("lmstudio"), models: [] },
            baseUrl: "http://127.0.0.1:1234/v1",
            fetch,
        })
        expect(listing.ok && listing.models).toEqual([{ id: "qwen", context: 8192 }])
    })

    test("a keyless server that refuses says the server was started with a key", async () => {
        const listing = await listModels({
            provider: localProvider("vllm"),
            baseUrl: "http://localhost:8000/v1",
            fetch: server({ "/v1/models": 401 }).fetch,
        })
        expect(listing.ok === false && listing.hint).toContain("started with an API key")
    })
})

describe("detectLocalServers", () => {
    test("llama.cpp and LocalAI share 8080 and are told apart by /props", async () => {
        const llama = await detectLocalServers(
            server({
                "http://localhost:8080/props": { default_generation_settings: {} },
                "http://localhost:8080/v1/models": { data: [] },
            }).fetch,
        )
        expect(llama.map((s) => s.id)).toEqual(["llamacpp"])
        const localai = await detectLocalServers(
            server({ "http://localhost:8080/v1/models": { data: [] } }).fetch,
        )
        expect(localai.map((s) => s.id)).toEqual(["localai"])
    })

    test("a port answering something else is not a model server; a 401 is, and needs a key", async () => {
        const found = await detectLocalServers(
            server({ "/api/version": { version: "0.9.0" }, "/v1/models": 401, "/props": 404 })
                .fetch,
        )
        expect(found).toContainEqual({
            id: "ollama",
            baseUrl: "http://localhost:11434/v1",
            needsKey: false,
        })
        expect(found).toContainEqual({
            id: "vllm",
            baseUrl: "http://localhost:8000/v1",
            needsKey: true,
        })
        const nothing = await detectLocalServers(server({ "/v1/models": { hello: "world" } }).fetch)
        expect(nothing).toEqual([])
    })
})
