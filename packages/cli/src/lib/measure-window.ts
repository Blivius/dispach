/**
 * The context window an endpoint publishes for a model, asked once by `init` (decision 14.124).
 *
 * The capability registry knows windows by model id, and a window is a fact about the endpoint: qwen3.5 is
 * 32,768 on a local Ollama and 262,144 on DeepInfra, and the registry's one row cut a hosted qwen's files to
 * 8,000 characters. So `init` asks the endpoint and writes what it says into `context.window`, where the
 * person can see and change it. This runs at setup, never at boot: a runtime that needed the network to
 * learn its own window would be the boot-time network call this project exists to avoid.
 *
 * Five answers are read, asked together with a short timeout, and anything else is "unknown", leaving the registry
 * in charge. What a local server loaded the model with comes first: llama.cpp's `/props`, LM Studio's
 * `/api/v0/models` and Ollama's `/api/ps`, which lists a model only while it is loaded, so the wizard asks right
 * after its check (decision 21.8) and keeps the answer. Then OpenRouter's `/models/{id}/endpoints`, taking the smallest window, since unpinned routing
 * can land on any of them, and an OpenAI-style `/models` listing that carries `context_length` (OpenRouter,
 * several hosts) or `max_model_len` (vLLM).
 *
 * **A model's maximum is never read here.** Ollama's `/api/show` and LM Studio's `max_context_length` say what the
 * model was trained for, not what is loaded, and a window larger than the loaded one makes the server cut the prompt
 * without an error. Those stay unknown, and `init` sizes the reserve from the registry's window instead.
 */

import type { ErrorDetail } from "@dispach/core"
import { type CatalogueProvider, LOCAL_PROVIDERS } from "#lib/catalogue"
import { CUSTOM_PROVIDER } from "#lib/init-flow"
import { llamacppLoaded, lmstudioLoaded, ollamaLoaded, rootOf } from "#lib/model-list"

const TIMEOUT_MS = 3000

/**
 * The window this endpoint serves the model with, safe to write to `context.window`. Not the `context` of a
 * `ListedModel`, which may be the model's maximum.
 */
export interface MeasuredWindow {
    readonly tokens: number
    /** Where the number came from, written beside it in the manifest. */
    readonly source: string
    /** The local server that answered, when only that server has the route that did. A `LOCAL_PROVIDERS` id. */
    readonly server?: "llamacpp" | "lmstudio" | "ollama"
}

type Json = Record<string, unknown>

const positive = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined

const rowsOf = (body: Json | undefined): Json[] =>
    Array.isArray(body?.data) ? (body.data as Json[]) : []

export async function measuredWindow(
    baseUrl: string,
    model: string,
    options: { readonly apiKey?: string; readonly fetch?: typeof fetch } = {},
): Promise<MeasuredWindow | undefined> {
    const get = options.fetch ?? fetch
    const base = baseUrl.replace(/\/+$/, "")
    const headers: Record<string, string> =
        options.apiKey === undefined ? {} : { authorization: `Bearer ${options.apiKey}` }
    const read = async (url: string): Promise<Json | undefined> => {
        try {
            const response = await get(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
            if (!response.ok) return undefined
            const body: unknown = await response.json()
            return body !== null && typeof body === "object" ? (body as Json) : undefined
        } catch {
            return undefined
        }
    }

    const root = rootOf(base)
    const [endpoints, models, props, lmstudio, ollama] = await Promise.all([
        read(`${base}/models/${model}/endpoints`),
        read(`${base}/models`),
        read(`${root}/props`),
        read(`${root}/api/v0/models`),
        read(`${root}/api/ps`),
    ])

    const started = llamacppLoaded(props)
    if (started !== undefined)
        return { tokens: started, source: `${root}/props`, server: "llamacpp" }
    const row = rowsOf(lmstudio).find((entry) => entry.id === model)
    const loaded = row === undefined ? undefined : lmstudioLoaded(row)
    if (loaded !== undefined)
        return { tokens: loaded, source: `${root}/api/v0/models`, server: "lmstudio" }
    const running = ollamaLoaded(ollama, model)
    if (running !== undefined)
        return { tokens: running, source: `${root}/api/ps`, server: "ollama" }

    const listed = ((endpoints?.data as Json | undefined)?.endpoints ?? []) as Json[]
    const windows = listed
        .map((entry) => positive(entry.context_length))
        .filter((n) => n !== undefined)
    if (windows.length > 0)
        return {
            tokens: Math.min(...windows),
            source: `the smallest of ${windows.length} published endpoint${windows.length === 1 ? "" : "s"} at ${base}`,
        }

    const entry = rowsOf(models).find((m) => m.id === model)
    const tokens = positive(entry?.context_length) ?? positive(entry?.max_model_len)
    return tokens === undefined ? undefined : { tokens, source: `${base}/models` }
}

/**
 * Below this, `init` warns about a local server. A new agent's prompt is about 4,300 tokens before anybody speaks
 * (measured on the default `init` agent), so 16,384 leaves room for a reply, a few tool results and some history.
 * Ollama's default is 4,096 on a machine with under 24 GiB of VRAM.
 */
export const SMALL_WINDOW = 16_384

/** How to load a model with more room, per local server. Finishes "Load it with a context of 32768 or more: …". */
const RAISE: Readonly<Record<string, string>> = {
    ollama: "set OLLAMA_CONTEXT_LENGTH=32768 for the Ollama server and restart it, or raise the context length in the Ollama app's settings",
    // Measured: `-c 8192 -np 4` gives each slot 2,048, and that is the `n_ctx` /props reports.
    llamacpp:
        "llama-server -c 32768, multiplied by --parallel if you set it, since its slots share -c",
    lmstudio:
        "lms load --context-length 32768, or the context length setting when loading it in the app",
    vllm: "--max-model-len 32768",
}

/**
 * What each server does with a prompt longer than it loaded. Measured for Ollama and llama.cpp (`400
 * exceed_context_size_error`); vLLM documents a 400. LM Studio has an overflow setting, and the rest are unmeasured.
 */
const TOO_LONG: Readonly<Record<string, string>> = {
    ollama: "cuts a longer prompt with no error, so answers can be wrong and nothing says why",
    llamacpp: "refuses a longer prompt with an error",
    vllm: "refuses a longer prompt with an error",
}

/**
 * The warning for a local server that loaded its model with too little room for an agent, or undefined.
 *
 * Never for a hosted provider: its window is the provider's, and nobody reading this can raise it. A custom endpoint
 * is local when the route that answered is a local server's own. A warning and not a refusal, because the agent may
 * be meant for short answers.
 *
 * The hint says to raise `context.window` with the server, because the written one stays what was found and is not
 * harmless: at 4,096 the tool schemas take most of it, so the agent drops the earlier conversation on every turn. It
 * is written all the same, since the runtime reports that (`prompt_over_window`) and nothing reports Ollama's cut.
 */
export function smallWindowWarning(
    provider: CatalogueProvider | undefined,
    model: string,
    window: MeasuredWindow | undefined,
    slot: "main" | "fallback" = "main",
): ErrorDetail | undefined {
    if (window === undefined || window.tokens >= SMALL_WINDOW) return undefined
    const server =
        provider?.id === CUSTOM_PROVIDER.id
            ? LOCAL_PROVIDERS.find((local) => local.id === window.server)
            : provider
    if (server?.group !== "local") return undefined
    const tooLong =
        TOO_LONG[server.id] ?? "refuses or cuts a longer prompt, depending on its settings"
    const raise = RAISE[server.id] ?? `see ${server.name}'s settings`
    const written =
        slot === "main"
            ? " An agent already written keeps the size found here, and drops earlier messages to fit it, until you set context.window in its agent.yaml to the new one."
            : ""
    return {
        code: "model_window_small",
        message: `${server.name} loaded ${model} with a context of ${window.tokens.toLocaleString("en-US")} tokens. The agent's instructions alone take about 4,300, and ${server.name} ${tooLong}.`,
        hint: `Load it with a context of 32768 or more: ${raise}.${written}`,
        ...(slot === "main" ? { field: "context.window" } : {}),
    }
}
