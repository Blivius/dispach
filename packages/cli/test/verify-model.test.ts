import { describe, expect, test } from "bun:test"
import { verifyModel } from "#lib/verify-model"

const sse = (...events: unknown[]) =>
    new Response(
        `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
    )

function recording(respond: () => Response) {
    const bodies: Record<string, unknown>[] = []
    const headers: Headers[] = []
    const fake = (async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        headers.push(new Headers(init?.headers))
        return respond()
    }) as unknown as typeof fetch
    return { fetch: fake, bodies, headers }
}

const role = { id: "acme-chat", baseUrl: "https://api.acme.test/v1", apiKeyEnv: "ACME_API_KEY" }

describe("verifyModel", () => {
    test("a native tool call is reported, and the request is the one run would send", async () => {
        const { fetch, bodies, headers } = recording(() =>
            sse(
                {
                    choices: [
                        {
                            delta: {
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: "c1",
                                        type: "function",
                                        function: { name: "clock", arguments: "{}" },
                                    },
                                ],
                            },
                        },
                    ],
                },
                { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
            ),
        )
        const outcome = await verifyModel({ role, env: { ACME_API_KEY: "secret" }, fetch })
        expect(outcome).toMatchObject({ ok: true, toolCall: true })
        // The far end: the key reached the header and the tool reached the body.
        expect(headers[0]?.get("authorization")).toBe("Bearer secret")
        expect(bodies[0]?.model).toBe("acme-chat")
        const tools = bodies[0]?.tools as { function: { name: string } }[]
        expect(tools.map((t) => t.function.name)).toEqual(["clock"])
    })

    test("a reply in prose is ok and says no tool was called", async () => {
        const { fetch } = recording(() =>
            sse({ choices: [{ delta: { content: "It is noon." }, finish_reason: "stop" }] }),
        )
        expect(await verifyModel({ role, env: { ACME_API_KEY: "k" }, fetch })).toMatchObject({
            ok: true,
            toolCall: false,
        })
    })

    test("a refusal is a failure with the transport's hint, after one attempt", async () => {
        let calls = 0
        const refusing = (async () => {
            calls += 1
            return new Response(JSON.stringify({ error: { message: "overloaded" } }), {
                status: 503,
            })
        }) as unknown as typeof fetch
        const outcome = await verifyModel({ role, env: { ACME_API_KEY: "k" }, fetch: refusing })
        expect(outcome.ok).toBe(false)
        expect(outcome.error?.message).toContain("503")
        expect(outcome.error?.hint).toBeDefined()
        expect(calls).toBe(1)
    })

    test("a role the schema refuses is a failure, never a throw", async () => {
        const outcome = await verifyModel({ role: { id: "x", baseUrl: "not a url" } })
        expect(outcome.ok).toBe(false)
    })
})
