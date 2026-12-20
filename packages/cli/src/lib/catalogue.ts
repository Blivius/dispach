/**
 * The provider catalogue `init` offers: models.dev, stripped, plus what models.dev does not carry (decision 21.2).
 *
 * models.dev (MIT) lists 329 providers and about 10,000 models and moves several times a day, so a hand-written
 * table of ten presets cannot keep up — Hermes's curated lists draw an issue each time a model ships. This module
 * is the pure half: the snapshot's shape, how a raw `api.json` is stripped into it, and how a provider maps onto a
 * transport. Reading the snapshot, the init-time refresh and the cache are `catalogue-store.ts`, because
 * this file is on the PURE list and the web console may one day render the same table.
 *
 * **Two kinds of fact live here and only one of them comes from models.dev.** About 25 providers are listed with no
 * `api` URL, because the AI SDK package they name knows its own endpoint — OpenAI, Anthropic, Google, Groq, xAI,
 * Mistral, Bedrock among them, which is most of what anybody picks first. `OVERRIDES` supplies those. And models.dev
 * lists only `lmstudio` and `ollama-cloud` for local use, so the local group (Ollama, llama.cpp, vLLM, LocalAI, Jan)
 * is ours: `LOCAL_PROVIDERS`.
 */

/** The transports a catalogue provider can map onto. Bedrock's comes from the model-bedrock plugin. */
export type CatalogueTransport =
    | "chat-completions"
    | "anthropic-messages"
    | "openai-responses"
    | "bedrock-converse"

/** How a provider's models are listed live. `none`: it has no usable listing (Azure lists models, not deployments). */
export type ListerKind =
    | "openai"
    | "anthropic"
    | "gemini"
    | "ollama"
    | "lmstudio"
    | "llamacpp"
    | "bedrock"
    | "none"

/** Where the wizard puts a provider. */
export type ProviderGroup = "cloud" | "local" | "bedrock"

/** One model, as the snapshot keeps it: enough to annotate a picker row, nothing more. */
export interface CatalogueModel {
    readonly id: string
    readonly context?: number
    readonly output?: number
    /** USD per million tokens, input then output, as models.dev publishes it. */
    readonly cost?: { readonly input: number; readonly output: number }
    readonly reasoning: boolean
}

export interface CatalogueProvider {
    readonly id: string
    readonly name: string
    readonly group: ProviderGroup
    readonly transport: CatalogueTransport
    /** Ends at the version segment. Empty when the person must supply it (Azure, a custom endpoint). */
    readonly baseUrl: string
    /** The provider's own key variable, when it names one: `OPENAI_API_KEY`. */
    readonly keyEnv?: string
    /** Other names the provider reads the same key from (`GEMINI_API_KEY` beside `GOOGLE_API_KEY`). See `keyEnvFor`. */
    readonly otherKeyEnvs?: readonly string[]
    /** A local server that takes no key unless it was started with one. */
    readonly keyless: boolean
    readonly lister: ListerKind
    readonly doc?: string
    readonly models: readonly CatalogueModel[]
}

/** A provider models.dev lists that no transport here can reach, kept so the picker can say why it is absent. */
export interface UnsupportedProvider {
    readonly id: string
    readonly name: string
    readonly reason: string
}

/**
 * The stripped snapshot. A model is a tuple, `[context, output, costIn, costOut, reasoning]`, because 9,000 objects
 * with five named keys is most of the file: measured 2026-12-10, the tuple form is 455 KB raw and 79 KB gzipped
 * against 881 KB and 139 KB for the same data as objects with names.
 */
export interface CatalogueSnapshot {
    readonly source: string
    readonly fetchedAt: string
    readonly etag?: string
    readonly providers: Readonly<Record<string, SnapshotProvider>>
}

export interface SnapshotProvider {
    readonly name: string
    readonly api?: string
    readonly env?: readonly string[]
    readonly npm?: string
    readonly doc?: string
    readonly models: Readonly<Record<string, SnapshotModel>>
}

/** `[context, output, costIn | null, costOut | null, reasoning ? 1 : 0]`; 0 means not published. */
export type SnapshotModel = readonly [number, number, number | null, number | null, 0 | 1]

export const MODELS_DEV_URL = "https://models.dev/api.json"

type Json = Record<string, unknown>

const record = (value: unknown): Json | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Json)
        : undefined
const text = (value: unknown): string | undefined =>
    typeof value === "string" && value !== "" ? value : undefined
const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
const price = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null

/**
 * A raw models.dev document, stripped to what the picker uses.
 *
 * A model is kept when it calls tools, writes text, and is not marked deprecated: an agent's model must call tools,
 * a model that only writes images is not one, and offering a deprecated id at setup is offering a model that will
 * stop answering. Shared by `scripts/catalogue.ts` (the vendored snapshot) and the init-time refresh, so the two
 * cannot strip differently.
 */
export function stripModelsDev(
    raw: unknown,
    meta: { readonly fetchedAt: string; readonly etag?: string },
): CatalogueSnapshot {
    const providers: Record<string, SnapshotProvider> = {}
    for (const [id, value] of Object.entries(record(raw) ?? {})) {
        const provider = record(value)
        if (provider === undefined) continue
        const models: Record<string, SnapshotModel> = {}
        for (const [modelId, modelValue] of Object.entries(record(provider.models) ?? {})) {
            const model = record(modelValue)
            if (model === undefined || model.tool_call !== true) continue
            if (model.status === "deprecated") continue
            const output = record(model.modalities)?.output
            if (Array.isArray(output) && !output.includes("text")) continue
            const limit = record(model.limit)
            const cost = record(model.cost)
            models[modelId] = [
                count(limit?.context),
                count(limit?.output),
                price(cost?.input),
                price(cost?.output),
                model.reasoning === true ? 1 : 0,
            ]
        }
        const env = Array.isArray(provider.env)
            ? provider.env.filter((name): name is string => typeof name === "string")
            : undefined
        const api = text(provider.api)
        const npm = text(provider.npm)
        const doc = text(provider.doc)
        providers[id] = {
            name: text(provider.name) ?? id,
            ...(api === undefined ? {} : { api }),
            ...(env === undefined || env.length === 0 ? {} : { env }),
            ...(npm === undefined ? {} : { npm }),
            ...(doc === undefined ? {} : { doc }),
            models,
        }
    }
    return {
        source: MODELS_DEV_URL,
        fetchedAt: meta.fetchedAt,
        ...(meta.etag === undefined ? {} : { etag: meta.etag }),
        providers,
    }
}

interface Override {
    readonly baseUrl: string
    readonly transport?: CatalogueTransport
    readonly lister?: ListerKind
    readonly group?: ProviderGroup
    /** Where models.dev's variable list does not name the one key a person would paste. */
    readonly keyEnv?: string
}

/**
 * Base URLs for the providers models.dev lists without one, from each provider's own API reference.
 *
 * Every URL ends at the version segment, because the chat-completions transport appends `/chat/completions`
 * itself. Anthropic gets its native transport (decision 17.1) rather than the compatible endpoint, because only
 * the native one caches the prompt. Google gets the OpenAI-compatible endpoint for chat and its native listing,
 * which is the one that says which models generate text.
 */
export const OVERRIDES: Readonly<Record<string, Override>> = {
    openai: { baseUrl: "https://api.openai.com/v1" },
    anthropic: {
        baseUrl: "https://api.anthropic.com/v1",
        transport: "anthropic-messages",
        lister: "anthropic",
    },
    google: {
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        lister: "gemini",
    },
    groq: { baseUrl: "https://api.groq.com/openai/v1" },
    xai: { baseUrl: "https://api.x.ai/v1" },
    mistral: { baseUrl: "https://api.mistral.ai/v1" },
    cerebras: { baseUrl: "https://api.cerebras.ai/v1" },
    togetherai: { baseUrl: "https://api.together.xyz/v1" },
    deepinfra: { baseUrl: "https://api.deepinfra.com/v1/openai" },
    perplexity: { baseUrl: "https://api.perplexity.ai" },
    cohere: { baseUrl: "https://api.cohere.ai/compatibility/v1" },
    venice: { baseUrl: "https://api.venice.ai/api/v1" },
    aihubmix: { baseUrl: "https://aihubmix.com/v1" },
    vercel: { baseUrl: "https://ai-gateway.vercel.sh/v1" },
    "amazon-bedrock": {
        baseUrl: "",
        transport: "bedrock-converse",
        lister: "bedrock",
        group: "bedrock",
        // models.dev lists the access-key pair; the one key a person pastes is a Bedrock API key.
        keyEnv: "AWS_BEARER_TOKEN_BEDROCK",
    },
    // A resource URL only the person knows, and a deployment name rather than a model id.
    azure: { baseUrl: "", lister: "none" },
}

/** Providers no transport here reaches, and the sentence the picker shows for them. */
export const UNSUPPORTED: Readonly<Record<string, string>> = {
    "google-vertex": "needs Google Cloud OAuth, which is not supported; use Google AI Studio",
    "google-vertex-anthropic": "needs Google Cloud OAuth; use Anthropic directly",
    "sap-ai-core": "needs SAP's service-key OAuth",
    watsonx: "needs IBM Cloud IAM tokens",
    gitlab: "needs a GitLab Duo session",
    "cloudflare-ai-gateway": "needs an account-specific gateway URL; add it as a custom endpoint",
    "azure-cognitive-services": "use the Azure OpenAI entry",
    "salad-cloud": "no OpenAI-compatible endpoint published",
    qvac: "runs inside its own SDK, not over HTTP",
}

/**
 * Local servers, which models.dev does not list (it has `lmstudio` and `ollama-cloud` only).
 *
 * Default ports from each project's documentation. llama.cpp and LocalAI both default to 8080, so the probe tells
 * them apart by asking `/props`, which only llama.cpp serves (`local-probe.ts`). All keyless: a key is asked for
 * only when a server answers 401, because llama.cpp and vLLM can be started with `--api-key`.
 */
export const LOCAL_PROVIDERS: readonly CatalogueProvider[] = [
    local("ollama", "Ollama", "http://localhost:11434/v1", "ollama"),
    local("llamacpp", "llama.cpp (llama-server)", "http://localhost:8080/v1", "llamacpp"),
    local("lmstudio", "LM Studio", "http://127.0.0.1:1234/v1", "lmstudio"),
    local("vllm", "vLLM", "http://localhost:8000/v1", "openai"),
    local("localai", "LocalAI", "http://localhost:8080/v1", "openai"),
    local("jan", "Jan", "http://localhost:1337/v1", "openai"),
]

function local(id: string, name: string, baseUrl: string, lister: ListerKind): CatalogueProvider {
    return {
        id,
        name,
        group: "local",
        transport: "chat-completions",
        baseUrl,
        keyless: true,
        lister,
        models: [],
    }
}

/** The AI SDK package a provider names, mapped onto the transport that speaks its wire. */
function transportOf(npm: string | undefined): CatalogueTransport {
    switch (npm) {
        case undefined:
        case "@ai-sdk/openai-compatible":
        case "@ai-sdk/openai":
        case "@openrouter/ai-sdk-provider":
            return "chat-completions"
        case "@ai-sdk/anthropic":
            return "anthropic-messages"
        case "@ai-sdk/amazon-bedrock":
            return "bedrock-converse"
        default:
            // The rest are OpenAI-compatible gateways with a package of their own (venice, aihubmix,
            // deepinfra, groq…). A provider whose package speaks something else is in UNSUPPORTED by name.
            return "chat-completions"
    }
}

/**
 * The variable that holds the key. models.dev lists every variable a provider reads, and the first is not always the
 * secret: Azure's is `AZURE_RESOURCE_NAME`, Bedrock's `AWS_ACCESS_KEY_ID` (which init never asks for — Bedrock uses
 * the AWS chain). Prefer a name that says key or token.
 */
export function keyEnvOf(env: readonly string[] | undefined): string | undefined {
    const name = env?.find((candidate) => KEY_NAME.test(candidate)) ?? env?.[0]
    return name === undefined ? undefined : exportable(name)
}

/** A variable whose value is the secret, by its name: never `AZURE_RESOURCE_NAME` or `GOOGLE_CLOUD_PROJECT`. */
const KEY_NAME = /(_API_KEY|_TOKEN|_KEY)$/

/**
 * A name that starts with a digit cannot be exported by any shell (`302AI_API_KEY`), so it gets a leading
 * underscore, which keeps it recognisable and valid (decision 21.19).
 */
const exportable = (name: string): string => (/^[0-9]/.test(name) ? `_${name}` : name)

/**
 * The variable to read a provider's key from: its own, unless only another of its names is set.
 *
 * models.dev lists three for Google and the first is not the one most people export, so a `GEMINI_API_KEY` already in
 * the environment was ignored and the agent was written naming a variable nobody had set.
 */
export function keyEnvFor(
    provider: CatalogueProvider,
    isSet: (name: string) => boolean,
): string | undefined {
    if (provider.keyEnv === undefined || isSet(provider.keyEnv)) return provider.keyEnv
    return provider.otherKeyEnvs?.find(isSet) ?? provider.keyEnv
}

function modelsOf(provider: SnapshotProvider): CatalogueModel[] {
    return Object.entries(provider.models).map(([id, [context, output, costIn, costOut, r]]) => ({
        id,
        ...(context > 0 ? { context } : {}),
        ...(output > 0 ? { output } : {}),
        ...(costIn === null || costOut === null
            ? {}
            : { cost: { input: costIn, output: costOut } }),
        reasoning: r === 1,
    }))
}

export interface Catalogue {
    /** Cloud providers sorted by name, then the local group, then Bedrock. */
    readonly providers: readonly CatalogueProvider[]
    readonly unsupported: readonly UnsupportedProvider[]
    readonly fetchedAt: string
}

/** The snapshot as the wizard reads it: overrides applied, the local group added, the unreachable set aside. */
export function buildCatalogue(snapshot: CatalogueSnapshot): Catalogue {
    const cloud: CatalogueProvider[] = []
    const bedrock: CatalogueProvider[] = []
    const unsupported: UnsupportedProvider[] = []
    const localIds = new Set(LOCAL_PROVIDERS.map((provider) => provider.id))
    for (const [id, provider] of Object.entries(snapshot.providers)) {
        const reason = UNSUPPORTED[id]
        if (reason !== undefined) {
            unsupported.push({ id, name: provider.name, reason })
            continue
        }
        // LM Studio is in models.dev and in the local group; the local row wins, it knows the richer listing.
        if (localIds.has(id)) continue
        const override = OVERRIDES[id]
        const baseUrl = override?.baseUrl ?? provider.api
        if (baseUrl === undefined) {
            unsupported.push({ id, name: provider.name, reason: "models.dev lists no endpoint" })
            continue
        }
        const transport = override?.transport ?? transportOf(provider.npm)
        const keyEnv = override?.keyEnv ?? keyEnvOf(provider.env)
        // None where an override names the key: Bedrock's other names are the AWS chain's, not a key to paste.
        const otherKeyEnvs =
            override?.keyEnv !== undefined
                ? []
                : (provider.env ?? [])
                      .filter((name) => KEY_NAME.test(name))
                      .map(exportable)
                      .filter((name) => name !== keyEnv)
        const entry: CatalogueProvider = {
            id,
            name: provider.name,
            group: override?.group ?? "cloud",
            transport,
            baseUrl: baseUrl.replace(/\/+$/, ""),
            ...(keyEnv === undefined ? {} : { keyEnv }),
            ...(otherKeyEnvs.length === 0 ? {} : { otherKeyEnvs }),
            keyless: false,
            lister:
                override?.lister ?? (transport === "anthropic-messages" ? "anthropic" : "openai"),
            ...(provider.doc === undefined ? {} : { doc: provider.doc }),
            models: modelsOf(provider),
        }
        ;(entry.group === "bedrock" ? bedrock : cloud).push(entry)
    }
    cloud.sort((a, b) => a.name.localeCompare(b.name))
    const lmstudio = snapshot.providers.lmstudio
    const locals = LOCAL_PROVIDERS.map((provider) =>
        provider.id === "lmstudio" && lmstudio !== undefined
            ? { ...provider, models: modelsOf(lmstudio) }
            : provider,
    )
    return {
        providers: [...cloud, ...locals, ...bedrock],
        unsupported,
        fetchedAt: snapshot.fetchedAt,
    }
}

export function providerById(catalogue: Catalogue, id: string): CatalogueProvider | undefined {
    return catalogue.providers.find((provider) => provider.id === id)
}
