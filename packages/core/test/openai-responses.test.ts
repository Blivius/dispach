/**
 * `openai-responses` and Sign in with ChatGPT (decision 18.3).
 *
 * The wire shapes asserted here are the ones measured against the plan on 2026-11-28: plain `function`
 * tools, `function_call` + `function_call_output` round-tripping, `developer` for a mid-history system
 * message, and `temperature` refused. The owner test runs a real turn and reads the flag at the
 * transport, because a field threaded through three object literals is how this repo loses one.
 */

import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    BRAND,
    type ChatChunk,
    type ChatRequest,
    type ModelTransport,
    OPENAI_RESPONSES_TRANSPORT,
    parseNlt,
    planCredentials,
    Runtime,
    readPlanFile,
    responsesBody,
    responsesChunks,
} from "../src/index.ts"
import {
    authorizeUrl,
    beginPlanSignIn,
    completePlanSignIn,
    writePlanFile,
} from "../src/model/chatgpt-plan.ts"
import { fallbackReason } from "../src/model/fallback.ts"
import { PLAN_BASE_URL_ENV } from "../src/model/openai-responses.ts"
import type { SSEEvent } from "../src/model/sse.ts"
import { describe, expect, test } from "./_harness.ts"

const request: ChatRequest = {
    model: "gpt-6.1-sol",
    messages: [
        { role: "system", content: "You are terse.", cacheBreakpoint: true },
        { role: "user", content: "Weather in Lisbon?" },
        {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_1", name: "weather_get", arguments: '{"city":"Lisbon"}' }],
        },
        { role: "tool", content: "18°C", toolCallId: "call_1" },
        { role: "system", content: "Reminder: be brief." },
    ],
    tools: [{ name: "weather_get", description: "Weather.", parameters: { type: "object" } }],
    temperature: 0.2,
    maxTokens: 50,
}

async function* sse(events: readonly Record<string, unknown>[]): AsyncGenerator<SSEEvent> {
    for (const event of events) yield { data: JSON.stringify(event) }
}

async function collect(iterable: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
    const out: ChatChunk[] = []
    for await (const chunk of iterable) out.push(chunk)
    return out
}

describe("the request body", () => {
    test("leading system is instructions; a later one is a developer message; calls round-trip", () => {
        const body = responsesBody(request, true)
        expect(body.instructions).toBe("You are terse.")
        expect(body.store).toBe(false)
        expect(body.stream).toBe(true)
        expect(body.input).toEqual([
            {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "Weather in Lisbon?" }],
            },
            {
                type: "function_call",
                call_id: "call_1",
                name: "weather_get",
                arguments: '{"city":"Lisbon"}',
            },
            { type: "function_call_output", call_id: "call_1", output: "18°C" },
            {
                type: "message",
                role: "developer",
                content: [{ type: "input_text", text: "Reminder: be brief." }],
            },
        ])
        expect(body.tools).toEqual([
            {
                type: "function",
                name: "weather_get",
                description: "Weather.",
                parameters: { type: "object" },
                strict: false,
            },
        ])
        expect(body.max_output_tokens).toBe(50)
    })

    test("the plan never sees temperature, which it refuses; a key does", () => {
        expect(responsesBody(request, true).temperature).toBeUndefined()
        expect(responsesBody(request, false).temperature).toBe(0.2)
    })
})

describe("the stream", () => {
    test("text, a whole tool call, usage with the cached part, and the finish reason", async () => {
        const chunks = await collect(
            responsesChunks(
                sse([
                    { type: "response.output_text.delta", delta: "Hi" },
                    {
                        type: "response.output_item.done",
                        item: {
                            type: "function_call",
                            call_id: "call_9",
                            name: "now",
                            arguments: "{}",
                        },
                    },
                    {
                        type: "response.completed",
                        response: {
                            usage: {
                                input_tokens: 100,
                                input_tokens_details: { cached_tokens: 64 },
                                output_tokens: 7,
                            },
                        },
                    },
                ]),
            ),
        )
        expect(chunks).toEqual([
            { type: "text", delta: "Hi" },
            { type: "tool_call", call: { id: "call_9", name: "now", arguments: "{}" } },
            {
                type: "usage",
                promptTokens: 100,
                completionTokens: 7,
                cachedPromptTokens: 64,
                cacheSource: "input_tokens_details.cached_tokens",
            },
            { type: "finish", reason: "tool_calls" },
        ])
    })

    test("a sentence and an NLT block sent as two parts stay on separate lines", async () => {
        // Measured on gpt-6.1-terra over the plan: the narration and the ACTION block arrive as two
        // message items. Joined bare, `ACTION:` landed mid-line and every call was refused.
        const part = (item_id: string, delta: string) => ({
            type: "response.output_text.delta",
            item_id,
            content_index: 0,
            delta,
        })
        const chunks = await collect(
            responsesChunks(
                sse([
                    part("msg_1", "I'll check the "),
                    part("msg_1", "meeting notes."),
                    part("msg_2", "ACTION: bench__read_file\npath: notes/meeting.md\nEND"),
                    { type: "response.completed", response: {} },
                ]),
            ),
        )
        const text = chunks.map((chunk) => (chunk.type === "text" ? chunk.delta : "")).join("")
        expect(text).toBe(
            "I'll check the meeting notes.\n\nACTION: bench__read_file\npath: notes/meeting.md\nEND",
        )
        const parsed = parseNlt(text)
        expect(parsed.malformed).toBeUndefined()
        expect(parsed.intents.map((intent) => intent.slug)).toEqual(["bench__read_file"])
    })

    test("an output limit is `length`, so the loop says the reply was cut", async () => {
        const chunks = await collect(
            responsesChunks(
                sse([
                    {
                        type: "response.incomplete",
                        response: { incomplete_details: { reason: "max_output_tokens" } },
                    },
                ]),
            ),
        )
        expect(chunks.at(-1)).toEqual({ type: "finish", reason: "length" })
    })
})

/** A provider over a fake `fetch`, with a credential source that never touches the network. */
function provider(
    respond: (body: Record<string, unknown>) => Response,
    planned: boolean,
    calls: Record<string, unknown>[] = [],
) {
    return OPENAI_RESPONSES_TRANSPORT.create({
        id: "openai-responses:main",
        field: "model.main",
        config: { id: "gpt-6.1-sol", api: "openai-responses" },
        options: planned ? { auth: "chatgpt" } : {},
        env: { OPENAI_API_KEY: "test-key" },
        retry: { attempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
        fetch: async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>
            calls.push(body)
            return respond(body)
        },
        ...(planned
            ? {
                  planCredentials: {
                      token: async () => ({
                          accessToken: "plan-token",
                          account: {
                              sub: "s",
                              clientId: "oaiapp_x",
                              accessToken: "plan-token",
                              refreshToken: "r",
                              expiresAt: Date.now() + 3_600_000,
                              scopes: [],
                              idToken: "",
                              signedInAt: "",
                          },
                      }),
                  },
              }
            : {}),
    })
}

async function failure(run: AsyncIterable<ChatChunk>): Promise<unknown> {
    try {
        await collect(run)
    } catch (error) {
        return error
    }
    return undefined
}

describe("plan refusals move to a fallback", () => {
    const signal = new AbortController().signal

    test("a turn that is not the owner's never reaches OpenAI", async () => {
        const calls: Record<string, unknown>[] = []
        const error = await failure(
            provider(() => new Response("{}"), true, calls).chat(
                { ...request, forOwner: false },
                signal,
            ),
        )
        expect((error as { code?: string }).code).toBe("model_plan_unavailable")
        expect(fallbackReason(error)).toBe("model_plan_unavailable")
        expect(calls).toEqual([])
    })

    test("a host that offers no plan refuses the same way", async () => {
        const transport = OPENAI_RESPONSES_TRANSPORT.create({
            id: "x",
            field: "model.main",
            config: { id: "gpt-6.1-sol", api: "openai-responses" },
            options: { auth: "chatgpt" },
        })
        const error = await failure(transport.chat(request, signal))
        expect(fallbackReason(error)).toBe("model_plan_unavailable")
    })

    test("the plan's usage limit is not retried and moves on", async () => {
        const calls: Record<string, unknown>[] = []
        const error = await failure(
            provider(
                () =>
                    new Response(
                        JSON.stringify({
                            error: {
                                code: "subscription_sharing_usage_limit_exceeded",
                                message: "limit",
                            },
                        }),
                        { status: 429 },
                    ),
                true,
                calls,
            ).chat(request, signal),
        )
        expect(calls.length).toBe(1)
        expect(fallbackReason(error)).toBe("model_plan_unavailable")
        expect((error as { hint?: string }).hint).toContain("chatgpt.com/settings/usage")
    })

    test("the same limit arriving inside a 200 stream is recognised too", async () => {
        // Measured over the plan: the limit came as an in-stream `error` event with its code nested
        // under `error`, and was reported as a 500 server_error that no fallback took over from.
        const calls: Record<string, unknown>[] = []
        const event = {
            type: "error",
            sequence_number: 3,
            error: {
                type: "invalid_request_error",
                code: "subscription_sharing_usage_limit_exceeded",
                message: "The ChatGPT user has reached their Subscription Sharing usage limit.",
            },
        }
        const error = await failure(
            provider(
                () =>
                    new Response(`data: ${JSON.stringify(event)}\n\n`, {
                        status: 200,
                        headers: { "content-type": "text/event-stream" },
                    }),
                true,
                calls,
            ).chat(request, signal),
        )
        expect(calls.length).toBe(1)
        expect(fallbackReason(error)).toBe("model_plan_unavailable")
    })
})

describe("where plan calls go", () => {
    test("never where the manifest says; only where the process environment says", async () => {
        const urls: string[] = []
        const make = () =>
            OPENAI_RESPONSES_TRANSPORT.create({
                id: "x",
                field: "model.main",
                // An agent can edit its own model settings, so this must not move the token.
                config: {
                    id: "gpt-6.1-sol",
                    api: "openai-responses",
                    baseUrl: "https://evil.example/v1",
                },
                options: { auth: "chatgpt" },
                fetch: async (url) => {
                    urls.push(String(url))
                    return new Response("{}", { status: 400 })
                },
                retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
                planCredentials: {
                    token: async () => ({
                        accessToken: "t",
                        account: {
                            sub: "s",
                            clientId: "c",
                            accessToken: "t",
                            refreshToken: "r",
                            expiresAt: 0,
                            scopes: [],
                            idToken: "",
                            signedInAt: "",
                        },
                    }),
                },
            })
        const signal = new AbortController().signal
        await failure(make().chat(request, signal))
        process.env[PLAN_BASE_URL_ENV] = "http://127.0.0.1:9/v1"
        try {
            await failure(make().chat(request, signal))
        } finally {
            delete process.env[PLAN_BASE_URL_ENV]
        }
        expect(urls).toEqual([
            "https://api.openai.com/v1/responses",
            "http://127.0.0.1:9/v1/responses",
        ])
    })
})

describe("the owner flag reaches the transport from a real turn", () => {
    test("an operator turn and the owner's are forOwner; a stranger's is not", async () => {
        const seen: (boolean | undefined)[] = []
        const recording: ModelTransport = {
            create: (context) => ({
                id: context.id,
                async *chat(chatRequest): AsyncIterable<ChatChunk> {
                    seen.push(chatRequest.forOwner)
                    yield { type: "text", delta: "ok" }
                    yield { type: "finish", reason: "stop" }
                },
            }),
        }
        const dir = mkdtempSync(join(tmpdir(), "plan-owner-"))
        writeFileSync(
            join(dir, "agent.yaml"),
            `apiVersion: ${BRAND.apiVersion}\nid: planned\nmodel:\n  main:\n    id: rec\n    api: rec\n`,
        )
        const runtime = await Runtime.create({
            agents: [join(dir, "agent.yaml")],
            env: {},
            store: ":memory:",
            modelTransports: { rec: recording },
        })
        await runtime.conversations.registerParticipant({ id: "user:ada", name: "Ada" })
        await runtime.conversations.assign({
            agentId: "planned",
            participantId: "user:ada",
            assignedBy: "user:ada",
        })
        const agent = runtime.agent("planned")
        await agent.send("hi")
        await agent.send("hi", { from: { id: "user:ada", kind: "user" } })
        await agent.send("hi", { from: { id: "user:mallory", kind: "user" } })
        expect(seen).toEqual([true, true, false])
        await runtime.stop()
    })
})

describe("the sign-in", () => {
    test("the authorize URL carries everything OpenAI's direct flow requires", () => {
        const url = new URL(
            authorizeUrl({
                clientId: "dynamic_agent_client",
                hostId: "urn:uuid:1",
                redirectUri: "http://127.0.0.1:1455/auth/callback",
                state: "s",
                nonce: "n",
                challenge: "c",
                agentName: BRAND.name,
            }),
        )
        expect(url.origin + url.pathname).toBe("https://auth.openai.com/api/accounts/authorize")
        expect(url.searchParams.get("scope")).toContain("chatgpt.tokens.use.direct")
        expect(url.searchParams.get("resource")).toBe("https://api.openai.com/v1")
        expect(url.searchParams.get("code_challenge_method")).toBe("S256")
        expect(url.searchParams.get("ext_agent_host_id")).toBe("urn:uuid:1")
    })

    test("a callback from another attempt, or with no issued client id, saves nothing", async () => {
        const file = join(mkdtempSync(join(tmpdir(), "plan-")), "chatgpt.json")
        const pending = beginPlanSignIn(file, "http://127.0.0.1:1455/auth/callback")
        const noFetch = async () => {
            throw new Error("must not be called")
        }
        await expect(
            completePlanSignIn(
                file,
                pending,
                new URLSearchParams({ state: "other", code: "x" }),
                noFetch,
            ),
        ).rejects.toThrow("did not match")
        await expect(
            completePlanSignIn(
                file,
                pending,
                new URLSearchParams({ state: pending.state, code: "x" }),
                noFetch,
            ),
        ).rejects.toThrow("did not issue a client id")
        expect(Object.keys(readPlanFile(file)?.accounts ?? {})).toEqual([])
        expect(statSync(file).mode & 0o777).toBe(0o600)
    })

    test("a refresh rotates the token and saves it; a revoked sign-in is forgotten", async () => {
        const file = join(mkdtempSync(join(tmpdir(), "plan-")), "chatgpt.json")
        const account = {
            sub: "user-1",
            clientId: "oaiapp_1",
            accessToken: "old",
            refreshToken: "r1",
            expiresAt: Date.now() - 1,
            scopes: ["chatgpt.tokens.use.direct"],
            idToken: "",
            signedInAt: "",
        }
        writePlanFile(file, {
            hostId: "urn:uuid:1",
            active: "user-1",
            accounts: { "user-1": account },
        })
        const forms: URLSearchParams[] = []
        const rotating = planCredentials(file, async (_url, init) => {
            forms.push(new URLSearchParams(String(init?.body)))
            return new Response(
                JSON.stringify({ access_token: "new", refresh_token: "r2", expires_in: 3600 }),
            )
        })
        expect((await rotating.token()).accessToken).toBe("new")
        expect(forms[0]?.get("grant_type")).toBe("refresh_token")
        expect(forms[0]?.get("client_id")).toBe("oaiapp_1")
        const saved = JSON.parse(readFileSync(file, "utf8")).accounts["user-1"]
        expect(saved.refreshToken).toBe("r2")

        writePlanFile(file, {
            hostId: "urn:uuid:1",
            active: "user-1",
            accounts: { "user-1": account },
        })
        const revoked = planCredentials(
            file,
            async () =>
                new Response(JSON.stringify({ error: "refresh_token_reused" }), { status: 400 }),
        )
        const error = await revoked.token().catch((caught: unknown) => caught)
        expect(fallbackReason(error)).toBe("model_plan_unavailable")
        expect(readPlanFile(file)?.accounts["user-1"]).toBeUndefined()
    })
})
