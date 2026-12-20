/**
 * `openai-responses`: OpenAI's Responses API over hand-rolled `fetch` (decision 18.3).
 *
 * It exists for Sign in with ChatGPT: a person's ChatGPT plan pays for Responses calls, and only those
 * (`options.auth: openai`, formerly `chatgpt`). With an API key (`options.auth` absent, `apiKeyEnv`, default
 * `OPENAI_API_KEY`) it is an ordinary OpenAI transport, so a role can fall back from the plan to a key
 * on the same protocol.
 *
 * **Stateless on purpose.** The plan refuses `store: true` and `previous_response_id` over HTTP, so
 * every request carries the whole prompt as `input`, the way every other transport here does. Leading
 * system messages become `instructions`; a later one becomes a `developer` message, since an explicit
 * `system` item is refused. Measured against the plan on 2026-11-28: plain `function` tools work, the
 * call and its `function_call_output` round-trip without replaying reasoning, `max_output_tokens` is
 * honoured, and `temperature` is a 400 (`Unsupported parameter`).
 *
 * The rest follows `anthropic-messages`: retries only before the first chunk, 403 never retried, and
 * every failure a `ModelError` carrying its status. A plan refusal — not signed in, not the owner's
 * turn, the plan's limit, an ineligible account — is `model_plan_unavailable`, which the fallback chain
 * moves on from (`fallback.ts`): OpenAI never switches billing silently, and a fallback the person wrote
 * into the manifest is not silent.
 */

import { z } from "zod"
import { BRAND } from "../brand.ts"
import {
    apiKeyMissing,
    ModelError,
    modelStreamInterrupted,
    modelStreamMalformed,
    modelUnreachable,
} from "../errors.ts"
import { trimTrailingSlashes } from "../text.ts"
import {
    backoffMs,
    DEFAULT_RETRY,
    RETRYABLE_STATUS,
    retryAfterMs,
    sleep,
} from "./chat-completions.ts"
import { CHATGPT_AUTH, planUnavailable } from "./chatgpt-plan.ts"
import type { ChatChunk, ChatMessage, ChatRequest, ModelProvider } from "./provider.ts"
import { parseSSE, type SSEEvent } from "./sse.ts"
import type { ModelTransport } from "./transport.ts"

export const OPENAI_RESPONSES_API = "openai-responses"

const DEFAULT_BASE_URL = "https://api.openai.com/v1"
const DEFAULT_KEY_ENV = "OPENAI_API_KEY"

export const OpenAIResponsesOptionsSchema = z
    .object({
        /**
         * `openai`: the signed-in person's ChatGPT plan pays (`chatgpt` is the older name and still
         * works, decision 21.7). Absent: the key in `apiKeyEnv`.
         */
        auth: z.enum(["openai", "chatgpt", "api-key"]).optional(),
        /** Which signed-in account, by email; absent is the active one (`auth openai status`). */
        account: z.string().min(1).optional(),
    })
    .strict()

/** Whether a role's `options` spend the signed-in plan: `auth: openai`, or its older name `chatgpt`. */
export function usesPlan(options: unknown): boolean {
    const auth = (options as { auth?: unknown } | undefined)?.auth
    return auth === "openai" || auth === "chatgpt"
}

type Item = Record<string, unknown>

// ─── Request ────────────────────────────────────────────────────────────────────────────

function itemsOf(message: ChatMessage): Item[] {
    if (message.role === "tool")
        return [
            {
                type: "function_call_output",
                call_id: message.toolCallId ?? "",
                output: message.content === "" ? "(no output)" : message.content,
            },
        ]
    if (message.role === "assistant") {
        const items: Item[] = []
        if (message.content !== "")
            items.push({
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: message.content }],
            })
        for (const call of message.toolCalls ?? [])
            items.push({
                type: "function_call",
                call_id: call.id,
                name: call.name,
                arguments: call.arguments,
            })
        return items
    }
    const content: Item[] =
        message.content === "" ? [] : [{ type: "input_text", text: message.content }]
    for (const image of message.images ?? [])
        content.push({
            type: "input_image",
            image_url: `data:${image.mediaType};base64,${image.data}`,
        })
    if (content.length === 0) return []
    // A system message after the conversation started (the reminder, recalled memory) is a developer
    // message: the Responses API refuses an explicit `system` item on the plan.
    return [{ type: "message", role: message.role === "system" ? "developer" : "user", content }]
}

/** The request body for one call. Pure, so the mapping is tested without a network. */
export function responsesBody(request: ChatRequest, plan: boolean): Record<string, unknown> {
    const instructions: string[] = []
    const input: Item[] = []
    let leading = true
    for (const message of request.messages) {
        if (leading && message.role === "system") {
            if (message.content !== "") instructions.push(message.content)
            continue
        }
        leading = false
        input.push(...itemsOf(message))
    }
    return {
        model: request.model,
        ...(instructions.length === 0 ? {} : { instructions: instructions.join("\n\n") }),
        input,
        // The plan requires both on every request; with a key they are what this transport wants anyway.
        store: false,
        stream: true,
        ...(request.tools === undefined || request.tools.length === 0
            ? {}
            : {
                  tools: request.tools.map((tool) => ({
                      type: "function",
                      name: tool.name,
                      description: tool.description,
                      parameters: tool.parameters,
                      strict: false,
                  })),
              }),
        ...(request.maxTokens === undefined ? {} : { max_output_tokens: request.maxTokens }),
        ...(request.reasoningEffort === undefined
            ? {}
            : { reasoning: { effort: request.reasoningEffort } }),
        // Refused on the plan (measured: 400 "Unsupported parameter: temperature"); `warnings` says so.
        ...(!plan && request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(!plan && request.topP !== undefined ? { top_p: request.topP } : {}),
    }
}

// ─── Stream ─────────────────────────────────────────────────────────────────────────────

/** A `response.failed` or `error` event inside a stream that had otherwise started. */
export class ResponsesStreamFailure extends Error {
    readonly code: string
    readonly detail: string

    constructor(code: string, detail: string) {
        super(`${code}: ${detail}`)
        this.code = code
        this.detail = detail
    }
}

function num(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function usageChunk(raw: unknown): ChatChunk | undefined {
    if (typeof raw !== "object" || raw === null) return undefined
    const usage = raw as Record<string, unknown>
    const details = (usage.input_tokens_details ?? {}) as Record<string, unknown>
    const cached = num(details.cached_tokens)
    const written = num(details.cache_write_tokens)
    return {
        type: "usage",
        // OpenAI's input figure already includes the cached part, which is what fills the window.
        promptTokens: num(usage.input_tokens) ?? 0,
        completionTokens: num(usage.output_tokens) ?? 0,
        ...(cached === undefined
            ? {}
            : { cachedPromptTokens: cached, cacheSource: "input_tokens_details.cached_tokens" }),
        ...(written === undefined ? {} : { cacheWriteTokens: written }),
    }
}

const INCOMPLETE: Record<string, string> = {
    max_output_tokens: "length",
    content_filter: "content_filter",
}

/**
 * Responses API events as `ChatChunk`s. A tool call is emitted whole, at its `output_item.done`.
 *
 * One reply can arrive as several text parts — separate `message` items, or separate content and
 * summary parts — and a delta does not carry the break between them. Concatenated bare, a sentence
 * and the NLT block after it became `…the notes.ACTION: read_file`: `ACTION:` mid-line, refused,
 * repaired into the same shape, and a model that called correctly every time scored 44/125. So a
 * new part opens with a paragraph break, per stream, once something has already been written to it.
 */
export async function* responsesChunks(events: AsyncIterable<SSEEvent>): AsyncIterable<ChatChunk> {
    let called = false
    const lastPart: Record<"text" | "reasoning", string | undefined> = {
        text: undefined,
        reasoning: undefined,
    }
    const separated = (
        stream: "text" | "reasoning",
        payload: Record<string, unknown>,
        delta: string,
    ) => {
        const part = `${String(payload.item_id ?? payload.output_index ?? "")}:${String(payload.content_index ?? payload.summary_index ?? "")}`
        const previous = lastPart[stream]
        lastPart[stream] = part
        return previous !== undefined && previous !== part ? `\n\n${delta}` : delta
    }
    for await (const event of events) {
        const data = event.data.trim()
        if (data === "" || data === "[DONE]") continue
        let payload: Record<string, unknown>
        try {
            payload = JSON.parse(data) as Record<string, unknown>
        } catch (cause) {
            throw modelStreamMalformed(data, cause)
        }
        switch (payload.type) {
            case "response.output_text.delta":
                if (typeof payload.delta === "string" && payload.delta !== "")
                    yield { type: "text", delta: separated("text", payload, payload.delta) }
                break
            case "response.reasoning_summary_text.delta":
            case "response.reasoning_text.delta":
                if (typeof payload.delta === "string" && payload.delta !== "")
                    yield {
                        type: "reasoning",
                        delta: separated("reasoning", payload, payload.delta),
                    }
                break
            case "response.output_item.done": {
                const item = (payload.item ?? {}) as Record<string, unknown>
                if (item.type === "function_call") {
                    called = true
                    yield {
                        type: "tool_call",
                        call: {
                            id: String(item.call_id ?? item.id ?? ""),
                            name: String(item.name ?? ""),
                            arguments: typeof item.arguments === "string" ? item.arguments : "{}",
                        },
                    }
                }
                break
            }
            case "response.completed":
            case "response.incomplete": {
                const response = (payload.response ?? {}) as Record<string, unknown>
                const usage = usageChunk(response.usage)
                if (usage !== undefined) yield usage
                const reason = ((response.incomplete_details ?? {}) as { reason?: unknown }).reason
                yield {
                    type: "finish",
                    reason:
                        payload.type === "response.incomplete"
                            ? (INCOMPLETE[String(reason)] ?? String(reason ?? "length"))
                            : called
                              ? "tool_calls"
                              : "stop",
                }
                return
            }
            case "response.failed": {
                const error = (((payload.response ?? {}) as Record<string, unknown>).error ??
                    {}) as Record<string, unknown>
                throw new ResponsesStreamFailure(
                    String(error.code ?? "server_error"),
                    String(error.message ?? ""),
                )
            }
            case "error": {
                // The code is nested (`{type: "error", error: {code, message}}`); read flat, the plan's
                // usage limit arrived as `server_error`, a 500 no fallback recognised.
                const error = (payload.error ?? payload) as Record<string, unknown>
                throw new ResponsesStreamFailure(
                    String(error.code ?? "server_error"),
                    String(error.message ?? ""),
                )
            }
            default:
                // Lifecycle events (`created`, `in_progress`, `metadata`, item and part bookkeeping).
                break
        }
    }
}

// ─── Errors ─────────────────────────────────────────────────────────────────────────────

/** The plan's own refusal codes, from OpenAI's errors-and-recovery page. */
const PLAN_CODES: Record<string, { retry: boolean; hint: string }> = {
    subscription_sharing_usage_limit_exceeded: {
        retry: false,
        hint: `The ChatGPT plan's usage limit is reached; OpenAI does not say when it resets. See ${CHATGPT_AUTH.usageUrl}. A fallback on an API key takes over if the role lists one.`,
    },
    subscription_sharing_user_not_eligible: {
        retry: false,
        hint: "This ChatGPT account, workspace or region cannot use its plan in other apps. Use an API key instead.",
    },
    subscription_sharing_invalid_user: {
        retry: false,
        hint: `OpenAI did not accept the sign-in. Run \`${BRAND.slug} auth openai login\` again.`,
    },
    chatpass_v2_scope_not_authorized: {
        retry: false,
        hint: `The sign-in lacks plan permission. Run \`${BRAND.slug} auth openai login\` and allow plan usage.`,
    },
    chatpass_v2_invalid_authorization_context: {
        retry: false,
        hint: `The sign-in is not valid for plan usage. Run \`${BRAND.slug} auth openai login\` again.`,
    },
    subscription_sharing_usage_unavailable: {
        retry: true,
        hint: "OpenAI could not check plan usage just now. Retried; try again shortly.",
    },
    subscription_sharing_user_unavailable: {
        retry: true,
        hint: "OpenAI could not load this account's plan just now. Retried; try again shortly.",
    },
}

function errorCode(body: string): { code?: string; param?: string } {
    try {
        const parsed = JSON.parse(body) as { error?: { code?: unknown; param?: unknown } }
        return {
            ...(typeof parsed.error?.code === "string" ? { code: parsed.error.code } : {}),
            ...(typeof parsed.error?.param === "string" ? { param: parsed.error.param } : {}),
        }
    } catch {
        return {}
    }
}

function hintFor(status: number, field: string, plan: boolean, keyEnv: string): string {
    if (status === 401)
        return plan
            ? `The ChatGPT sign-in was refused. Run \`${BRAND.slug} auth openai login\` again.`
            : `Check the key in ${keyEnv} (${field}.apiKeyEnv).`
    if (status === 403)
        return "Not permitted for this account or model. Not retried: an embedder may use a 403 as its budget stop."
    if (status === 404)
        return plan
            ? `The model is not on this ChatGPT plan. \`${BRAND.slug} auth openai status\` does not list models; OpenAI's /v1/models does, for the signed-in account.`
            : `The model id is not served here. Check ${field}.id.`
    if (status === 400) return "OpenAI refused the request as sent. The body above names the field."
    return "Retried already where the failure allowed it. A fallback role can take over."
}

// ─── Transport ──────────────────────────────────────────────────────────────────────────

/**
 * Where plan calls go: OpenAI, unless the **process** environment says otherwise.
 *
 * Never `baseUrl` and never the agent's `.env`: the agent can edit its own model settings
 * (`config_set`), and a manifest that could move this would send the person's ChatGPT token to any
 * host it named. The process environment is the operator's — whoever sets it can already read the
 * sign-in file — so this opens nothing new. It exists for the benchmark, which records every call
 * through a local proxy that forwards to OpenAI.
 */
export const PLAN_BASE_URL_ENV = `${BRAND.envPrefix}PLAN_BASE_URL`

function planBaseUrl(): string {
    const override = process.env[PLAN_BASE_URL_ENV]
    return override === undefined || override === "" ? CHATGPT_AUTH.resource : override
}

export const OPENAI_RESPONSES_TRANSPORT: ModelTransport = {
    optionsSchema: OpenAIResponsesOptionsSchema,
    warnings: (config, field) => {
        const plan = usesPlan(config.options)
        const ignored = plan
            ? (["temperature", "topP"] as const).filter((key) => config[key] !== undefined)
            : []
        return ignored.map((key) => ({
            code: "model_param_unsupported",
            message: `${field}.${key} is not sent: the ChatGPT plan refuses it.`,
            hint: `Remove ${field}.${key}, or use an API key (drop options.auth) to send it.`,
            field: `${field}.${key}`,
        }))
    },
    create(context): ModelProvider {
        const { config, field } = context
        const options = (context.options ?? {}) as z.infer<typeof OpenAIResponsesOptionsSchema>
        const plan = usesPlan(options)
        const url = `${trimTrailingSlashes(plan ? planBaseUrl() : (config.baseUrl ?? DEFAULT_BASE_URL))}/responses`
        const policy = context.retry ?? DEFAULT_RETRY
        const doFetch = context.fetch ?? globalThis.fetch
        const keyEnv = config.apiKeyEnv ?? DEFAULT_KEY_ENV

        async function bearer(request: ChatRequest): Promise<string> {
            if (!plan) {
                const key = (context.env ?? process.env)[keyEnv]
                if (key === undefined || key === "")
                    throw apiKeyMissing(keyEnv, `${field}.apiKeyEnv`)
                return key
            }
            if (request.forOwner === false)
                throw planUnavailable(
                    "This turn is not the owner's, and a ChatGPT plan pays only for its owner's own turns.",
                    "A channel peer, a teammate or a stranger needs a role on an API key: add one to this role's fallbacks.",
                    403,
                )
            if (context.planCredentials === undefined)
                throw planUnavailable(
                    "The ChatGPT plan is not available to this host.",
                    `It is offered only to a local host: \`${BRAND.slug} run\`, or \`serve\` bound to 127.0.0.1. Sign in with \`${BRAND.slug} auth openai login\`, or give the role an API-key fallback.`,
                    403,
                )
            return (await context.planCredentials.token(options.account)).accessToken
        }

        function fail(
            status: number,
            body: string,
            code: string | undefined,
            param?: string,
        ): ModelError {
            const known = code === undefined ? undefined : PLAN_CODES[code]
            const trimmed = body.length > 500 ? `${body.slice(0, 500)}…` : body
            if (known !== undefined && !known.retry)
                return planUnavailable(`OpenAI refused plan usage (${code}).`, known.hint, status)
            return new ModelError({
                status,
                code: "model_http_error",
                message: `OpenAI returned ${status}${code === undefined ? "" : ` (${code})`} for ${url}: ${trimmed}`,
                hint:
                    code === "subscription_sharing_unsupported_capability"
                        ? `The plan does not support ${param ?? "a field in this request"}. Remove it from ${field}.`
                        : (known?.hint ?? hintFor(status, field, plan, keyEnv)),
            })
        }

        async function* chat(request: ChatRequest, signal: AbortSignal): AsyncIterable<ChatChunk> {
            const token = await bearer(request)
            const body = JSON.stringify(responsesBody(request, plan))
            for (let attempt = 1; ; attempt += 1) {
                if (signal.aborted) return
                let status = 0
                let detail = ""
                let code: string | undefined
                let param: string | undefined
                let retryAfter: number | undefined
                let started = false
                try {
                    const response = await doFetch(url, {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            accept: "text/event-stream",
                            authorization: `Bearer ${token}`,
                            ...(config.headers ?? {}),
                        },
                        body,
                        signal,
                    })
                    if (!response.ok) {
                        status = response.status
                        detail = await response.text().catch(() => "")
                        retryAfter = retryAfterMs(response.headers.get("retry-after"))
                        ;({ code, param } = errorCode(detail))
                    } else {
                        if (response.body === null) throw modelStreamMalformed("", undefined)
                        for await (const chunk of responsesChunks(
                            parseSSE(iterate(response.body)),
                        )) {
                            if (signal.aborted) return
                            started = true
                            yield chunk
                        }
                        return
                    }
                } catch (error) {
                    if (signal.aborted) return
                    if (error instanceof ResponsesStreamFailure) {
                        code = error.code
                        detail = error.detail
                        status =
                            code.includes("rate_limit") || code.endsWith("limit_exceeded")
                                ? 429
                                : 500
                    } else if (error instanceof ModelError) {
                        throw error
                    } else {
                        // A connection that broke mid-reply is an interrupted stream, not an unreachable endpoint.
                        if (started) throw modelStreamInterrupted(url, error)
                        if (started || attempt >= policy.attempts)
                            throw modelUnreachable(url, error)
                        const delayMs = backoffMs(policy, attempt)
                        context.onRetry?.({ status: 0, attempt, delayMs })
                        await sleep(delayMs, signal)
                        continue
                    }
                }
                const known = code === undefined ? undefined : PLAN_CODES[code]
                const retry =
                    status !== 403 &&
                    (known?.retry ?? (known === undefined && RETRYABLE_STATUS.has(status)))
                if (started || !retry || attempt >= policy.attempts)
                    throw fail(status, detail, code, param)
                const delayMs = retryAfter ?? backoffMs(policy, attempt)
                context.onRetry?.({ status, attempt, delayMs })
                await sleep(delayMs, signal)
            }
        }

        return { id: context.id, chat }
    },
}

async function* iterate(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
    const reader = body.getReader()
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) return
            if (value !== undefined) yield value
        }
    } finally {
        reader.releaseLock()
    }
}
