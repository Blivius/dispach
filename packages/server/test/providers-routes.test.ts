/**
 * The onboarding routes (decisions 21.2, 21.3, 21.7): `openai` answers where `chatgpt` did, OpenRouter's
 * sign-in completes only what this server started, and the provider routes hand the request to the host.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { KeySignInOption, ProvidersOption } from "../src/handler.ts"
import { cleanupWorkspaces, harness, TOKEN } from "./harness.ts"

afterAll(cleanupWorkspaces)

const at = (host: string) => ({ headers: { host } })
const local = { token: TOKEN, origin: { host: "127.0.0.1" } }

describe("the openai routes are the chatgpt routes", () => {
    test("both spellings answer, and start the same sign-in", async () => {
        const path = join(mkdtempSync(join(tmpdir(), "plan-")), "openai.json")
        const { runtime, call } = await harness({ ...local, chatgptPlan: { path } })
        for (const name of ["openai", "chatgpt"]) {
            const status = await call("GET", `/v1/auth/${name}`, at("127.0.0.1:7420"))
            expect(((await status.json()) as { available: boolean }).available).toBe(true)
            const started = (await (
                await call("POST", `/v1/auth/${name}/login`, at("127.0.0.1:7420"))
            ).json()) as { url: string }
            expect(new URL(started.url).searchParams.get("redirect_uri")).toBe(
                "http://127.0.0.1:7420/auth/callback",
            )
        }
        await runtime.stop()
    })
})

describe("OpenRouter sign-in over the wire", () => {
    function fake() {
        const seen: { callback?: string; query?: string } = {}
        let saved = false
        const option: KeySignInOption = {
            begin: (callbackUrl) => {
                seen.callback = callbackUrl
                return {
                    url: `https://openrouter.ai/auth?callback_url=${encodeURIComponent(callbackUrl)}`,
                    complete: async (query) => {
                        seen.query = query.toString()
                        if (query.get("code") !== "good")
                            throw new Error("OpenRouter did not issue a key")
                        saved = true
                        return { saved: "openrouter" }
                    },
                }
            },
            status: () => (saved ? { saved: true, keyEnding: "…cdef" } : { saved: false }),
            logout: async () => {
                const was = saved
                saved = false
                return was
            },
        }
        return { option, seen }
    }

    test("the callback saves the key of the sign-in this server started, once", async () => {
        const { option, seen } = fake()
        const { runtime, call } = await harness({ ...local, openrouterSignIn: option })
        const open = { ...at("127.0.0.1:7420"), token: null }
        expect((await call("GET", "/auth/openrouter/callback?code=good", open)).status).toBe(400)
        await call("POST", "/v1/auth/openrouter/login", at("127.0.0.1:7420"))
        expect(seen.callback).toBe("http://localhost:7420/auth/openrouter/callback")
        const done = await call("GET", "/auth/openrouter/callback?code=good", open)
        expect(done.status).toBe(200)
        expect(await done.text()).toContain("OpenRouter key saved")
        // Spent: a replayed return completes nothing.
        expect((await call("GET", "/auth/openrouter/callback?code=good", open)).status).toBe(400)
        const status = await call("GET", "/v1/auth/openrouter", at("127.0.0.1:7420"))
        expect(await status.json()).toEqual({ available: true, saved: true, keyEnding: "…cdef" })
        expect(
            await (await call("POST", "/v1/auth/openrouter/logout", at("127.0.0.1:7420"))).json(),
        ).toEqual({ signedOut: true })
        await runtime.stop()
    })

    test("a public bind refuses and a host with none answers 501", async () => {
        const remote = await harness({
            token: TOKEN,
            origin: { host: "0.0.0.0" },
            openrouterSignIn: fake().option,
        })
        const refused = await remote.call("POST", "/v1/auth/openrouter/login", at("example.com"))
        expect(refused.status).toBe(403)
        expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
            "sign_in_not_local",
        )
        await remote.runtime.stop()
        const bare = await harness(local)
        expect(
            (await bare.call("POST", "/v1/auth/openrouter/login", at("127.0.0.1:7420"))).status,
        ).toBe(501)
        await bare.runtime.stop()
    })
})

describe("providers", () => {
    test("the catalogue and a listing come from the host, and the body reaches it", async () => {
        const asked: unknown[] = []
        const providers: ProvidersOption = {
            list: async () => [
                {
                    id: "openrouter",
                    name: "OpenRouter",
                    group: "cloud",
                    transport: "chat-completions",
                    baseUrl: "https://openrouter.ai/api/v1",
                    keyEnv: "OPENROUTER_API_KEY",
                    keyless: false,
                    signIn: "openrouter",
                },
            ],
            models: async (id, request) => {
                asked.push({ id, ...request })
                return id === "openrouter"
                    ? { ok: true, models: [{ id: "deepseek/deepseek-v4" }], hidden: 2 }
                    : undefined
            },
        }
        const { runtime, call } = await harness({ ...local, providers })
        const list = (await (await call("GET", "/v1/providers", at("127.0.0.1:7420"))).json()) as {
            providers: { id: string }[]
        }
        expect(list.providers.map((row) => row.id)).toEqual(["openrouter"])
        const listing = await call("POST", "/v1/providers/openrouter/models", {
            ...at("127.0.0.1:7420"),
            body: { credential: "openrouter@work" },
        })
        expect(await listing.json()).toEqual({
            ok: true,
            models: [{ id: "deepseek/deepseek-v4" }],
            hidden: 2,
        })
        expect(asked).toEqual([{ id: "openrouter", credential: "openrouter@work" }])
        const missing = await call("POST", "/v1/providers/nobody/models", {
            ...at("127.0.0.1:7420"),
            body: {},
        })
        expect(missing.status).toBe(404)
        const bad = await call("POST", "/v1/providers/openrouter/models", {
            ...at("127.0.0.1:7420"),
            body: { baseUrl: "nope" },
        })
        expect(((await bad.json()) as { error: { code: string } }).error.code).toBe(
            "provider_base_url_invalid",
        )
        await runtime.stop()
    })

    test("a host that serves no catalogue answers 501", async () => {
        const { runtime, call } = await harness(local)
        expect((await call("GET", "/v1/providers", at("127.0.0.1:7420"))).status).toBe(501)
        await runtime.stop()
    })
})
