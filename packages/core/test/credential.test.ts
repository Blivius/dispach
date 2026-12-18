/**
 * `credential:` on a model role, `options.auth: openai`, and the shared OpenAI credential file
 * (decisions 21.5, 21.7).
 *
 * The runtime test reads the `authorization` header of the request a real turn sends, because the
 * credential source is threaded through three object literals (`RuntimeOptions` → the agent's create
 * options → `resolveRoles`) and a conditional spread drops a field without a type error.
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "../src/brand.ts"
import { AgentManifestSchema } from "../src/manifest/schema.ts"
import { signOutPlan, writePlanFile } from "../src/model/chatgpt-plan.ts"
import { OPENAI_RESPONSES_TRANSPORT, usesPlan } from "../src/model/openai-responses.ts"
import { type CredentialSource, resolveRoles } from "../src/model/roles.ts"
import { Runtime } from "../src/runtime/runtime.ts"
import { describe, expect, test } from "./_harness.ts"

const source: CredentialSource = (name) =>
    name === "openrouter@work" ? { key: "sk-saved", keyEnv: "OPENROUTER_API_KEY" } : undefined

function sse(frames: string[]): Response {
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            const encoder = new TextEncoder()
            for (const frame of frames) controller.enqueue(encoder.encode(frame))
            controller.close()
        },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream" } })
}

const reply = () =>
    sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
        "data: [DONE]\n\n",
    ])

function manifest(main: Record<string, unknown>) {
    return AgentManifestSchema.parse({ apiVersion: BRAND.apiVersion, id: "t", model: { main } })
}

describe("credential: on a model role", () => {
    test("the schema takes a name, refuses a path, and refuses it beside apiKeyEnv", () => {
        const base = { id: "m", baseUrl: "https://openrouter.ai/api/v1" }
        expect(() => manifest({ ...base, credential: "openrouter@work" })).not.toThrow()
        expect(() => manifest({ ...base, credential: "../../etc/passwd" })).toThrow()
        expect(() =>
            manifest({ ...base, credential: "openrouter", apiKeyEnv: "OPENROUTER_API_KEY" }),
        ).toThrow("keep one")
    })

    test("a missing one refuses the load, names the command, and says when nothing reads saved keys", () => {
        const loaded = manifest({ id: "m", baseUrl: "https://x/v1", credential: "openrouter@home" })
        const missing = (() => {
            try {
                resolveRoles(loaded, { credentials: source })
            } catch (error) {
                return error as { code?: string; hint?: string }
            }
            return undefined
        })()
        expect(missing?.code).toBe("model_credential_missing")
        expect(missing?.hint).toContain("auth add openrouter --label home")
        expect(() => resolveRoles(loaded)).toThrow("names openrouter@home")
    })

    test("a real turn sends the saved key, on the primary and on a fallback", async () => {
        const dir = mkdtempSync(join(tmpdir(), "credential-"))
        writeFileSync(
            join(dir, "agent.yaml"),
            `apiVersion: ${BRAND.apiVersion}
id: t
model:
  main:
    id: m
    baseUrl: https://primary.example/v1
    credential: openrouter@work
    fallbacks:
      - id: m2
        baseUrl: https://fallback.example/v1
        credential: openrouter@work
`,
        )
        const seen: string[] = []
        const runtime = await Runtime.create({
            env: {},
            agents: [join(dir, "agent.yaml")],
            credentials: source,
            fetch: async (url, init) => {
                seen.push(
                    `${new URL(String(url)).host} ${new Headers(init?.headers).get("authorization")}`,
                )
                return String(url).includes("primary")
                    ? new Response("down", { status: 503 })
                    : reply()
            },
        })
        expect((await runtime.agent("t").send("hi")).reason).toBe("final")
        // The primary is retried before the fallback takes over; every attempt carries the key.
        expect([...new Set(seen)]).toEqual([
            "primary.example Bearer sk-saved",
            "fallback.example Bearer sk-saved",
        ])
        await runtime.stop()
    })
})

describe("options.auth: openai", () => {
    test("is the plan, as chatgpt was; api-key and absence are not", () => {
        expect(usesPlan({ auth: "openai" })).toBe(true)
        expect(usesPlan({ auth: "chatgpt" })).toBe(true)
        expect(usesPlan({ auth: "api-key" })).toBe(false)
        expect(usesPlan(undefined)).toBe(false)
    })

    test("a call on it spends the plan's token, not a key", async () => {
        const headers: (string | null)[] = []
        const provider = OPENAI_RESPONSES_TRANSPORT.create({
            id: "x",
            field: "model.main",
            config: { id: "gpt-6.1-sol", api: "openai-responses" },
            options: { auth: "openai" },
            env: { OPENAI_API_KEY: "a-key" },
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
            fetch: async (_url, init) => {
                headers.push(new Headers(init?.headers).get("authorization"))
                return new Response("nope", { status: 400 })
            },
        })
        await (async () => {
            for await (const _ of provider.chat(
                { model: "gpt-6.1-sol", messages: [{ role: "user", content: "hi" }] },
                new AbortController().signal,
            ));
        })().catch(() => undefined)
        expect(headers).toEqual(["Bearer plan-token"])
    })
})

describe("the OpenAI credential file", () => {
    test("signing out of the plan keeps an API key saved beside it", async () => {
        const path = join(mkdtempSync(join(tmpdir(), "plan-")), "openai.json")
        writePlanFile(path, {
            hostId: "urn:uuid:1",
            active: "user-1",
            key: "sk-kept",
            keyEnv: "OPENAI_API_KEY",
            accounts: {
                "user-1": {
                    sub: "user-1",
                    clientId: "oaiapp_1",
                    accessToken: "a",
                    refreshToken: "r",
                    expiresAt: 0,
                    scopes: [],
                    idToken: "",
                    signedInAt: "",
                },
            },
        })
        await signOutPlan(path, "user-1", async () => new Response("{}"))
        const file = JSON.parse(readFileSync(path, "utf8"))
        expect(file.accounts).toEqual({})
        expect(file.active).toBeUndefined()
        expect(file.key).toBe("sk-kept")
    })
})
