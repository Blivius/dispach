#!/usr/bin/env bun
/**
 * The recording proxy every harness in the head-to-head talks to. It is the only instrument that
 * sees exactly what each harness sends, so prompt overhead is read off the wire, never off a README.
 *
 *   bun --env-file=.env scripts/bench/proxy.ts --label openclaw --model gpt-6.1-sol --log run.jsonl
 *   bun scripts/bench/proxy.ts --label openclaw --mock --latency 200 --log run.jsonl
 *
 * Harnesses are configured with a dummy key and the roster model's real id: a harness reads the id to
 * size its window and pick its prompt style, so a placeholder would handicap it (Dispach refuses to
 * start on an unknown id's 8k default). The proxy swaps in the real key and enforces the roster's id
 * and pinned provider whatever is sent, so harness configs never hold a credential. `--mock` answers "OK" after a fixed latency instead, which
 * is how harness overhead is measured without model noise.
 */
import { appendFileSync } from "node:fs"
import { loadRoster, pinnedFetch, type RosterModel } from "../lib/roster.ts"

export interface ProxyOptions {
    readonly label: string
    /** Upstream model; absent means mock mode. */
    readonly model?: RosterModel
    readonly apiKey?: string
    /** Mock mode: milliseconds before the reply starts. */
    readonly latencyMs?: number
    /** Mock mode: the reply text. */
    readonly reply?: string
    readonly record: (entry: ProxyRecord) => void
    readonly fetch?: typeof fetch
    readonly now?: () => number
}

export interface ProxyRecord {
    readonly ts: string
    readonly label: string
    readonly mode: "upstream" | "mock"
    readonly seq: number
    readonly stream: boolean
    readonly modelRequested: unknown
    readonly modelSent: string
    readonly provider?: string
    /** Bytes of the request as a harness sent it, and of the parts that are pure overhead. */
    readonly bytes: { readonly request: number; readonly system: number; readonly tools: number }
    readonly counts: { readonly messages: number; readonly tools: number }
    readonly status: number
    readonly firstByteMs?: number
    readonly durationMs: number
    readonly usage?: {
        readonly prompt?: number
        readonly completion?: number
        readonly cached?: number
        readonly reasoning?: number
        /** Prompt tokens written to the cache, where the endpoint reports it (Anthropic). */
        readonly cacheWrite?: number
        readonly cost?: number
    }
    readonly servedBy?: string
    readonly generationId?: string
    /** The last 16 KB of the response as sent, so what the model wrote can be read back, not inferred. */
    readonly responseTail?: string
    /** The request as received, so anyone can recount the overhead from the raw log. */
    readonly body: unknown
}

const USAGE_TAIL = 16_384

function systemText(messages: unknown): string {
    if (!Array.isArray(messages)) return ""
    return messages
        .filter(
            (m) =>
                typeof m === "object" &&
                m !== null &&
                ["system", "developer"].includes((m as { role?: string }).role ?? ""),
        )
        .map((m) => {
            const content = (m as { content?: unknown }).content
            return typeof content === "string" ? content : JSON.stringify(content ?? "")
        })
        .join("\n")
}

/** The last `usage`, `provider` and `id` in a response or a stream's final chunks. */
function readTail(tail: string): Pick<ProxyRecord, "usage" | "servedBy" | "generationId"> {
    const pick = (re: RegExp): string | undefined => [...tail.matchAll(re)].at(-1)?.[1]
    const num = (re: RegExp): number | undefined => {
        const value = pick(re)
        return value === undefined ? undefined : Number(value)
    }
    const prompt = num(/"prompt_tokens"\s*:\s*(\d+)/g)
    const usage = {
        ...(prompt === undefined ? {} : { prompt }),
        ...optional("completion", num(/"completion_tokens"\s*:\s*(\d+)/g)),
        ...optional("cached", num(/"cached_tokens"\s*:\s*(\d+)/g)),
        ...optional("reasoning", num(/"reasoning_tokens"\s*:\s*(\d+)/g)),
        ...optional("cost", num(/"cost"\s*:\s*([\d.eE-]+)/g)),
    }
    return {
        ...(Object.keys(usage).length === 0 ? {} : { usage }),
        ...optional("servedBy", pick(/"provider"\s*:\s*"([^"]+)"/g)),
        ...optional("generationId", pick(/"id"\s*:\s*"(gen-[^"]+)"/g)),
    }
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
    return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }
}

function mockResponse(body: Record<string, unknown>, reply: string): Response {
    const id = `chatcmpl-mock-${Date.now()}`
    const model = String(body.model ?? "mock")
    const usage = { prompt_tokens: 0, completion_tokens: 1, total_tokens: 1 }
    if (body.stream !== true)
        return Response.json({
            id,
            object: "chat.completion",
            model,
            choices: [
                { index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" },
            ],
            usage,
        })
    const chunk = (delta: Record<string, unknown>, finish: string | null, extra = {}) =>
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`
    const text =
        chunk({ role: "assistant", content: reply }, null) +
        chunk({}, "stop", { usage }) +
        "data: [DONE]\n\n"
    return new Response(text, { headers: { "content-type": "text/event-stream" } })
}

export function createProxy(options: ProxyOptions): (req: Request) => Promise<Response> {
    const now = options.now ?? Date.now
    const upstreamFetch =
        options.model === undefined ? undefined : pinnedFetch(options.model, options.fetch ?? fetch)
    let seq = 0

    return async (req) => {
        const path = new URL(req.url).pathname.replace(/^\/v1/, "")
        if (req.method === "GET" && path === "/models")
            return Response.json({
                object: "list",
                data: [{ id: options.model?.id ?? "mock", object: "model" }],
            })
        // A model on the ChatGPT plan speaks the Responses API, and the bearer is the plan itself.
        if (
            options.model?.api === "openai-responses" &&
            req.method === "POST" &&
            path === "/responses"
        )
            return relayResponses(req, options, ++seq, now)
        // The same plan through another harness's own Codex sign-in: its client speaks to the Codex
        // backend, which wants that client's own headers (account id, originator) as well as its bearer.
        if (
            options.model?.api === "openai-responses" &&
            req.method === "POST" &&
            path === CODEX_PATH
        )
            return relayResponses(req, options, ++seq, now, {
                url: `${CODEX_ORIGIN}${CODEX_PATH}`,
                headers: passThrough(req.headers),
            })
        // Claude on its own API: the proxy holds the key, as it does OpenRouter's.
        if (
            options.model?.api === "anthropic-messages" &&
            req.method === "POST" &&
            path === "/messages"
        )
            return relayResponses(req, options, ++seq, now)
        if (req.method !== "POST" || path !== "/chat/completions")
            return Response.json(
                {
                    error: {
                        message: `The bench proxy serves POST /v1/chat/completions, not ${req.method} ${path}.`,
                    },
                },
                { status: 404 },
            )

        const raw = await req.text()
        const started = now()
        let body: Record<string, unknown>
        try {
            body = JSON.parse(raw) as Record<string, unknown>
        } catch {
            return Response.json(
                { error: { message: "The request body is not JSON." } },
                { status: 400 },
            )
        }
        const messages = Array.isArray(body.messages) ? body.messages : []
        const tools = Array.isArray(body.tools) ? body.tools : []
        const base = {
            ts: new Date(started).toISOString(),
            label: options.label,
            seq: ++seq,
            stream: body.stream === true,
            modelRequested: body.model,
            bytes: {
                request: Buffer.byteLength(raw),
                system: Buffer.byteLength(systemText(messages)),
                tools: tools.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(tools)),
            },
            counts: { messages: messages.length, tools: tools.length },
            body,
        }

        if (options.model === undefined || upstreamFetch === undefined) {
            await new Promise((resolve) => setTimeout(resolve, options.latencyMs ?? 0))
            options.record({
                ...base,
                mode: "mock",
                modelSent: "mock",
                status: 200,
                durationMs: now() - started,
            })
            return mockResponse(body, options.reply ?? "OK")
        }

        const sent: Record<string, unknown> = { ...body, model: options.model.id }
        if (sent.stream === true) sent.stream_options = { include_usage: true }
        // An upstream that cannot be reached is the network's noise, like a 429: recorded as status 0
        // so the runner re-runs the attempt instead of scoring it. Unrecorded, a host-side network blip
        // on 2026-10-22 was scored as 11 harness errors across two arms.
        const reached = await upstreamFetch(`${options.model.baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...(options.apiKey === undefined
                    ? {}
                    : { authorization: `Bearer ${options.apiKey}` }),
            },
            body: JSON.stringify(sent),
        }).catch((cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))))
        if (reached instanceof Error) {
            options.record({
                ...base,
                mode: "upstream",
                modelSent: options.model.id,
                ...optional("provider", options.model.provider),
                status: 0,
                durationMs: now() - started,
                responseTail: `upstream unreachable: ${reached.message}`,
            })
            return Response.json(
                { error: { message: `bench proxy: upstream unreachable: ${reached.message}` } },
                { status: 502 },
            )
        }
        const upstream = reached
        const model = options.model
        const reader = upstream.body?.getReader()
        let tail = ""
        let firstByteMs: number | undefined
        const decoder = new TextDecoder()
        // Once, for the same reason as `relayResponses`.
        let recorded = false
        const finish = () => {
            if (recorded) return
            recorded = true
            options.record({
                ...base,
                mode: "upstream",
                modelSent: model.id,
                ...optional("provider", model.provider),
                status: upstream.status,
                ...optional("firstByteMs", firstByteMs),
                durationMs: now() - started,
                ...readTail(tail),
                responseTail: tail,
            })
        }
        const relay = new ReadableStream<Uint8Array>({
            async pull(controller) {
                const chunk = await reader?.read()
                if (chunk === undefined || chunk.done) {
                    finish()
                    controller.close()
                    return
                }
                firstByteMs ??= now() - started
                tail = (tail + decoder.decode(chunk.value, { stream: true })).slice(-USAGE_TAIL)
                controller.enqueue(chunk.value)
            },
            cancel() {
                finish()
                return reader?.cancel()
            },
        })
        return new Response(relay, {
            status: upstream.status,
            headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
        })
    }
}

/** Where a harness's own Codex sign-in sends its turns, and the path a container uses to reach it here. */
export const CODEX_ORIGIN = "https://chatgpt.com"
export const CODEX_PATH = "/backend-api/codex/responses"

/** A request's headers minus the ones that describe this hop rather than the call. */
function passThrough(headers: Headers): Record<string, string> {
    const hop = new Set([
        "host",
        "connection",
        "content-length",
        "accept-encoding",
        "transfer-encoding",
    ])
    return Object.fromEntries([...headers].filter(([name]) => !hop.has(name.toLowerCase())))
}

/**
 * `POST /v1/responses` on the ChatGPT plan (decision 18.3): forwarded to OpenAI with the caller's own
 * bearer, which is the plan, and recorded from the terminal event. The Responses usage block is
 * followed by a per-item `attribution` breakdown that repeats every field name, so the chat-completions
 * "last match in the tail" reading would report one item's figures as the call's; this parses the
 * `response.completed` (or `incomplete`) event whole instead.
 */
async function relayResponses(
    req: Request,
    options: ProxyOptions,
    seq: number,
    now: () => number,
    target?: { readonly url: string; readonly headers: Record<string, string> },
): Promise<Response> {
    const model = options.model as RosterModel
    const raw = await req.text()
    const started = now()
    const body = JSON.parse(raw) as Record<string, unknown>
    const input = Array.isArray(body.input) ? body.input : []
    const tools = Array.isArray(body.tools) ? body.tools : []
    const base = {
        ts: new Date(started).toISOString(),
        label: options.label,
        seq,
        stream: body.stream === true,
        modelRequested: body.model,
        bytes: {
            request: Buffer.byteLength(raw),
            system: Buffer.byteLength(
                typeof body.instructions === "string" ? body.instructions : "",
            ),
            tools: tools.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(tools)),
        },
        counts: { messages: input.length, tools: tools.length },
        body,
    }
    const claude = model.api === "anthropic-messages"
    const reached = await (options.fetch ?? fetch)(
        target?.url ?? `${model.baseUrl}/${claude ? "messages" : "responses"}`,
        {
            method: "POST",
            headers: target
                ? { ...target.headers, "content-type": "application/json" }
                : claude
                  ? {
                        "content-type": "application/json",
                        "x-api-key": options.apiKey ?? "",
                        "anthropic-version": req.headers.get("anthropic-version") ?? "2023-06-01",
                    }
                  : {
                        "content-type": "application/json",
                        authorization: req.headers.get("authorization") ?? "",
                    },
            body: JSON.stringify({ ...body, model: model.id }),
        },
    ).catch((cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))))
    if (reached instanceof Error) {
        options.record({
            ...base,
            mode: "upstream",
            modelSent: model.id,
            status: 0,
            durationMs: now() - started,
            responseTail: `upstream unreachable: ${reached.message}`,
        })
        return Response.json(
            { error: { message: `bench proxy: upstream unreachable: ${reached.message}` } },
            { status: 502 },
        )
    }
    const upstream = reached
    const reader = upstream.body?.getReader()
    const decoder = new TextDecoder()
    let pending = ""
    let tail = ""
    let usage: ProxyRecord["usage"]
    let firstByteMs: number | undefined
    const n = (v: unknown) => (typeof v === "number" ? v : undefined)
    const take = (line: string) => {
        if (!line.startsWith("data:")) return
        try {
            const event = JSON.parse(line.slice(5)) as {
                type?: string
                response?: { usage?: Record<string, unknown> }
                message?: { usage?: Record<string, unknown> }
                usage?: Record<string, unknown>
            }
            if (claude) {
                // `message_start` carries the prompt and its cache split; `message_delta` the output.
                // The runtime's prompt is input + cache read + cache write, so the record's is too.
                if (event.type === "message_start") {
                    const u = event.message?.usage ?? {}
                    const read = n(u.cache_read_input_tokens) ?? 0
                    const write = n(u.cache_creation_input_tokens) ?? 0
                    usage = {
                        ...usage,
                        prompt: (n(u.input_tokens) ?? 0) + read + write,
                        cached: read,
                        cacheWrite: write,
                    }
                } else if (event.type === "message_delta") {
                    usage = { ...usage, ...optional("completion", n(event.usage?.output_tokens)) }
                }
                return
            }
            if (event.type !== "response.completed" && event.type !== "response.incomplete") return
            const u = event.response?.usage ?? {}
            const details = (u.input_tokens_details ?? {}) as Record<string, unknown>
            const out = (u.output_tokens_details ?? {}) as Record<string, unknown>
            usage = {
                ...optional("prompt", n(u.input_tokens)),
                ...optional("completion", n(u.output_tokens)),
                ...optional("cached", n(details.cached_tokens)),
                ...optional("reasoning", n(out.reasoning_tokens)),
            }
        } catch {
            // A partial line, or an event this does not read.
        }
    }
    // Once: the stream ends *and* is cancelled when the client stops reading at the terminal event.
    let recorded = false
    const finish = () => {
        if (recorded) return
        recorded = true
        options.record({
            ...base,
            mode: "upstream",
            modelSent: model.id,
            status: upstream.status,
            ...optional("firstByteMs", firstByteMs),
            durationMs: now() - started,
            ...(usage === undefined ? {} : { usage }),
            responseTail: tail,
        })
    }
    const relay = new ReadableStream<Uint8Array>({
        async pull(controller) {
            const chunk = await reader?.read()
            if (chunk === undefined || chunk.done) {
                take(pending)
                finish()
                controller.close()
                return
            }
            firstByteMs ??= now() - started
            const text = decoder.decode(chunk.value, { stream: true })
            tail = (tail + text).slice(-USAGE_TAIL)
            const lines = (pending + text).split("\n")
            pending = lines.pop() ?? ""
            for (const line of lines) take(line)
            controller.enqueue(chunk.value)
        },
        cancel() {
            finish()
            return reader?.cancel()
        },
    })
    return new Response(relay, {
        status: upstream.status,
        headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
    })
}

if (import.meta.main) {
    const args = process.argv.slice(2)
    const flag = (name: string) => {
        const at = args.indexOf(`--${name}`)
        return at === -1 ? undefined : args[at + 1]
    }
    const label = flag("label")
    const log = flag("log")
    if (label === undefined || log === undefined) {
        console.error(
            "usage: proxy.ts --label <harness> --log <file.jsonl> (--model <roster key> | --mock [--latency ms])",
        )
        process.exit(1)
    }
    const mock = args.includes("--mock")
    const modelKey = flag("model")
    if (!mock && modelKey === undefined) {
        console.error(
            "Pass --model <roster key> to forward upstream, or --mock to answer locally.\n  hint: keys are in evals/models.json.",
        )
        process.exit(1)
    }
    const model = mock || modelKey === undefined ? undefined : loadRoster([modelKey])[0]
    const apiKey = model?.apiKeyEnv === undefined ? undefined : process.env[model.apiKeyEnv]
    if (model?.apiKeyEnv !== undefined && (apiKey === undefined || apiKey === "")) {
        console.error(`${model.apiKeyEnv} is not set.\n  hint: run with bun --env-file=.env.`)
        process.exit(1)
    }
    const port = Number(flag("port") ?? 8787)
    const handler = createProxy({
        label,
        ...optional("model", model),
        ...optional("apiKey", apiKey),
        latencyMs: Number(flag("latency") ?? 0),
        record: (entry) => appendFileSync(log, `${JSON.stringify(entry)}\n`),
    })
    // A turn can stream for minutes; Bun's 10 s default idle timeout would cut it mid-answer.
    Bun.serve({ port, hostname: flag("host") ?? "127.0.0.1", idleTimeout: 0, fetch: handler })
    console.log(
        `bench proxy · ${label} · ${model === undefined ? "mock" : `${model.id} @ ${model.provider ?? "local"}`} · :${port} → ${log}`,
    )
}
