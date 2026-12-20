/**
 * The models a provider serves, asked live at `init` (decision 21.1) — never at boot.
 *
 * One listing per wire shape, because there is no common one: an OpenAI-compatible `{data}` (or a bare array, which
 * several gateways return), Anthropic's paginated `/v1/models`, Gemini's native listing (the only one that says which
 * models generate text), and three local servers whose OpenAI listing omits what their native API knows — Ollama's
 * `/api/show` says whether a model calls tools, LM Studio's `/api/v0/models` and llama.cpp's `/props` give the
 * loaded context. Bedrock is listed by the model-bedrock package, whose SDK this module must not import.
 *
 * **A listing is not a recommendation.** OpenAI's lists `whisper-1`, `dall-e-3` and a dozen embedding models beside
 * the chat ones. A listed id that models.dev knows is kept (the snapshot holds only tool-calling text models); an
 * unknown one is kept unless its name says it is not a chat model, because a model released this morning is unknown
 * to every catalogue. The count of what was set aside is returned, so the picker can say "40 of 112".
 *
 * Failure is a value with a hint, not a throw: the wizard shows it and offers to retry or type an id.
 */

import type { CatalogueModel, CatalogueProvider, ListerKind } from "#lib/catalogue"

const TIMEOUT_MS = 8000

export interface ListedModel {
    readonly id: string
    /**
     * What to show in a picker, and often the model's *maximum* (Ollama's `/api/show`, models.dev). Never written to a
     * manifest: the number a server actually loaded the model with is a `MeasuredWindow`, read by `measuredWindow`.
     */
    readonly context?: number
    readonly output?: number
    readonly cost?: CatalogueModel["cost"]
    readonly reasoning?: boolean
    /** `true` when the server or models.dev says the model calls tools; absent when nothing says either way. */
    readonly tools?: boolean
    /** Bedrock's listing: the display name, the model's maker, and whether the id is a cross-region profile. */
    readonly name?: string
    readonly provider?: string
    readonly profile?: boolean
}

export type ModelListing =
    | {
          readonly ok: true
          readonly models: readonly ListedModel[]
          /** Ids the endpoint listed and the filter set aside. */
          readonly hidden: number
      }
    | {
          readonly ok: false
          readonly reason: string
          readonly hint: string
          /** `unauthorized` asks the wizard for a key — a local server can be started with `--api-key`. */
          readonly kind: "unauthorized" | "unreachable" | "refused" | "unsupported"
      }

export interface ListOptions {
    readonly provider: CatalogueProvider
    /** The endpoint the person confirmed, which may differ from the catalogue's. */
    readonly baseUrl: string
    readonly apiKey?: string
    readonly fetch?: typeof fetch
}

/** Names that are never an agent's model. Applied to ids models.dev does not know; a known id is kept as listed. */
const NOT_CHAT =
    /embed|whisper|tts|transcri|dall-e|image|imagen|moderation|realtime|rerank|audio|speech|davinci|babbage|search-preview|sora|veo/i

type Json = Record<string, unknown>

class ListFailure extends Error {
    readonly result: Extract<ModelListing, { ok: false }>
    constructor(result: Extract<ModelListing, { ok: false }>) {
        super(result.reason)
        this.result = result
    }
}

const record = (value: unknown): Json | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Json)
        : undefined
const positive = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined

/** The root a native API hangs off: `http://localhost:11434/v1` → `http://localhost:11434`. */
export function rootOf(baseUrl: string): string {
    return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")
}

function httpFailure(status: number, url: string, provider: CatalogueProvider): ListFailure {
    if (status === 401 || status === 403) {
        return new ListFailure({
            ok: false,
            kind: "unauthorized",
            reason: `${provider.name} refused the key (${status}).`,
            hint: provider.keyless
                ? "This server was started with an API key. Enter the key it was given."
                : "Check the key, and that it belongs to this provider and has not been revoked.",
        })
    }
    return new ListFailure({
        ok: false,
        kind: "refused",
        reason: `${url} answered ${status}.`,
        hint:
            status === 404
                ? "The base URL probably needs a different path. Most end at /v1."
                : "Retry, or type the model id instead.",
    })
}

async function getJson(
    url: string,
    provider: CatalogueProvider,
    get: typeof fetch,
    headers: Record<string, string>,
): Promise<unknown> {
    let response: Response
    try {
        response = await get(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new ListFailure({
            ok: false,
            kind: "unreachable",
            reason: `Nothing answered at ${url} (${message}).`,
            hint:
                provider.group === "local"
                    ? `Start ${provider.name}, or correct the address.`
                    : "Check the base URL and your connection.",
        })
    }
    if (!response.ok) throw httpFailure(response.status, url, provider)
    try {
        return await response.json()
    } catch {
        throw new ListFailure({
            ok: false,
            kind: "refused",
            reason: `${url} did not answer with JSON.`,
            hint: "The base URL probably points at a web page rather than the API. Most end at /v1.",
        })
    }
}

function bearer(apiKey: string | undefined): Record<string, string> {
    return apiKey === undefined || apiKey === "" ? {} : { authorization: `Bearer ${apiKey}` }
}

type Lister = (options: ListOptions, get: typeof fetch) => Promise<ListedModel[]>

/** `{data: [...]}` or a bare array; `context_length` (OpenRouter and others) and `max_model_len` (vLLM) when present. */
const openai: Lister = async (options, get) => {
    const base = options.baseUrl.replace(/\/+$/, "")
    const body = await getJson(`${base}/models`, options.provider, get, bearer(options.apiKey))
    const rows = Array.isArray(body) ? body : record(body)?.data
    if (!Array.isArray(rows)) return []
    return rows.flatMap((row): ListedModel[] => {
        const entry = record(row)
        const id = typeof entry?.id === "string" ? entry.id : undefined
        if (id === undefined) return []
        const context = positive(entry?.context_length) ?? positive(entry?.max_model_len)
        const params = record(entry)?.supported_parameters
        const tools = Array.isArray(params) ? params.includes("tools") : undefined
        return [
            {
                id,
                ...(context === undefined ? {} : { context }),
                ...(tools === undefined ? {} : { tools }),
            },
        ]
    })
}

const anthropic: Lister = async (options, get) => {
    const base = options.baseUrl.replace(/\/+$/, "")
    const headers = {
        "x-api-key": options.apiKey ?? "",
        "anthropic-version": "2023-06-01",
    }
    const out: ListedModel[] = []
    let after: string | undefined
    for (let page = 0; page < 20; page += 1) {
        const query = `limit=1000${after === undefined ? "" : `&after_id=${encodeURIComponent(after)}`}`
        const body = record(
            await getJson(`${base}/models?${query}`, options.provider, get, headers),
        )
        for (const row of Array.isArray(body?.data) ? body.data : []) {
            const id = record(row)?.id
            if (typeof id === "string") out.push({ id })
        }
        if (body?.has_more !== true || typeof body.last_id !== "string") break
        after = body.last_id
    }
    return out
}

/** Gemini's native listing: `models/gemini-2.5-pro`, kept when it supports `generateContent`. */
const gemini: Lister = async (options, get) => {
    const root = options.baseUrl.replace(/\/+$/, "").replace(/\/openai$/, "")
    const headers = { "x-goog-api-key": options.apiKey ?? "" }
    const out: ListedModel[] = []
    let token: string | undefined
    for (let page = 0; page < 20; page += 1) {
        const query = `pageSize=1000${token === undefined ? "" : `&pageToken=${encodeURIComponent(token)}`}`
        const body = record(
            await getJson(`${root}/models?${query}`, options.provider, get, headers),
        )
        for (const row of Array.isArray(body?.models) ? body.models : []) {
            const entry = record(row)
            const methods = entry?.supportedGenerationMethods
            if (typeof entry?.name !== "string") continue
            if (Array.isArray(methods) && !methods.includes("generateContent")) continue
            const context = positive(entry.inputTokenLimit)
            const output = positive(entry.outputTokenLimit)
            out.push({
                id: entry.name.replace(/^models\//, ""),
                ...(context === undefined ? {} : { context }),
                ...(output === undefined ? {} : { output }),
            })
        }
        if (typeof body?.nextPageToken !== "string" || body.nextPageToken === "") break
        token = body.nextPageToken
    }
    return out
}

/** `/api/tags` for the names, `/api/show` per model for `tools` and the trained context length. */
const ollama: Lister = async (options, get) => {
    const root = rootOf(options.baseUrl)
    const headers = bearer(options.apiKey)
    const body = record(await getJson(`${root}/api/tags`, options.provider, get, headers))
    const names = (Array.isArray(body?.models) ? body.models : [])
        .map((row) => record(row)?.name)
        .filter((name): name is string => typeof name === "string")
    return Promise.all(
        names.map(async (id): Promise<ListedModel> => {
            try {
                const response = await get(`${root}/api/show`, {
                    method: "POST",
                    headers: { ...headers, "content-type": "application/json" },
                    body: JSON.stringify({ model: id }),
                    signal: AbortSignal.timeout(TIMEOUT_MS),
                })
                const show = record(response.ok ? await response.json() : undefined)
                const capabilities = show?.capabilities
                const info = record(show?.model_info) ?? {}
                const contextKey = Object.keys(info).find((key) => key.endsWith(".context_length"))
                const context = contextKey === undefined ? undefined : positive(info[contextKey])
                return {
                    id,
                    ...(Array.isArray(capabilities)
                        ? { tools: capabilities.includes("tools") }
                        : {}),
                    ...(context === undefined ? {} : { context }),
                }
            } catch {
                return { id }
            }
        }),
    )
}

/** The context LM Studio loaded this model with; absent until it is loaded, when only the maximum is known. */
export function lmstudioLoaded(row: Json): number | undefined {
    return positive(row.loaded_context_length)
}

/** The context llama-server was started with, from its `/props`. */
export function llamacppLoaded(props: Json | undefined): number | undefined {
    return positive(record(props?.default_generation_settings)?.n_ctx)
}

/**
 * The context Ollama loaded this model with, from its `/api/ps`; absent while the model is not loaded. Ollama accepts
 * a name in any case, without its tag (`:latest`) and with its default host and namespace, and lists the short one.
 */
export function ollamaLoaded(ps: Json | undefined, model: string): number | undefined {
    const full = (name: string) => {
        const short = name.toLowerCase().replace(/^(registry\.ollama\.ai\/)?(library\/)?/, "")
        return /:[^/]*$/.test(short) ? short : `${short}:latest`
    }
    const row = (Array.isArray(ps?.models) ? ps.models : [])
        .map(record)
        .find((entry) => typeof entry?.name === "string" && full(entry.name) === full(model))
    return positive(row?.context_length)
}

/** LM Studio's richer listing: type (`llm`, `vlm`, `embeddings`) and the loaded or maximum context. */
const lmstudio: Lister = async (options, get) => {
    const root = rootOf(options.baseUrl)
    const body = record(
        await getJson(`${root}/api/v0/models`, options.provider, get, bearer(options.apiKey)),
    )
    return (Array.isArray(body?.data) ? body.data : []).flatMap((row): ListedModel[] => {
        const entry = record(row)
        if (typeof entry?.id !== "string" || entry.type === "embeddings") return []
        const context = lmstudioLoaded(entry) ?? positive(entry.max_context_length)
        const capabilities = entry.capabilities
        return [
            {
                id: entry.id,
                ...(context === undefined ? {} : { context }),
                ...(Array.isArray(capabilities)
                    ? { tools: capabilities.includes("tool_use") }
                    : {}),
            },
        ]
    })
}

/** llama-server serves one model; `/props` says the context it was started with, which is the one that binds. */
const llamacpp: Lister = async (options, get) => {
    const listed = await openai(options, get)
    try {
        const props = record(
            await getJson(
                `${rootOf(options.baseUrl)}/props`,
                options.provider,
                get,
                bearer(options.apiKey),
            ),
        )
        const context = llamacppLoaded(props)
        return context === undefined ? listed : listed.map((model) => ({ ...model, context }))
    } catch {
        return listed
    }
}

const LISTERS: Readonly<Record<Exclude<ListerKind, "bedrock" | "none">, Lister>> = {
    openai,
    anthropic,
    gemini,
    ollama,
    lmstudio,
    llamacpp,
}

/**
 * Keep what an agent can use, annotated from models.dev where it knows the id.
 *
 * A server's own word about tools wins over the catalogue's, because it is about the model actually loaded: an
 * Ollama tag without a tools template does not call tools whatever the family does elsewhere.
 */
export function filterListed(
    listed: readonly ListedModel[],
    known: readonly CatalogueModel[],
): { readonly models: ListedModel[]; readonly hidden: number } {
    const byId = new Map(known.map((model) => [model.id, model]))
    const seen = new Set<string>()
    const models: ListedModel[] = []
    for (const model of listed) {
        if (seen.has(model.id)) continue
        seen.add(model.id)
        if (model.tools === false) continue
        const entry = byId.get(model.id)
        if (entry === undefined && NOT_CHAT.test(model.id)) continue
        const context = model.context ?? entry?.context
        const output = model.output ?? entry?.output
        models.push({
            ...model,
            ...(context === undefined ? {} : { context }),
            ...(output === undefined ? {} : { output }),
            ...(entry?.cost === undefined ? {} : { cost: entry.cost }),
            ...(entry === undefined ? {} : { reasoning: entry.reasoning }),
            ...(model.tools === true || entry !== undefined ? { tools: true } : {}),
        })
    }
    models.sort((a, b) => a.id.localeCompare(b.id))
    return { models, hidden: seen.size - models.length }
}

export async function listModels(options: ListOptions): Promise<ModelListing> {
    const { provider } = options
    if (provider.lister === "none" || provider.lister === "bedrock") {
        return {
            ok: false,
            kind: "unsupported",
            reason:
                provider.lister === "bedrock"
                    ? "Bedrock is listed through the AWS SDK, not over HTTP."
                    : `${provider.name} has no model listing that can be read.`,
            hint:
                provider.lister === "bedrock"
                    ? "Use the Bedrock lister from the model-bedrock package."
                    : "Type the model or deployment name.",
        }
    }
    try {
        const listed = await LISTERS[provider.lister](options, options.fetch ?? fetch)
        return { ok: true, ...filterListed(listed, provider.models) }
    } catch (error) {
        if (error instanceof ListFailure) return error.result
        throw error
    }
}
