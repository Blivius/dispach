/**
 * `auth` and the machine's saved keys (decisions 21.3–21.7).
 *
 * Every test points the sandbox at a temp directory through `<PREFIX>HOME`, so nothing here reads or
 * writes the real credentials directory. The network is a stub that records what it was sent.
 */

import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND, planCredentials, writePlanFile } from "@dispach/core"
import { authCommand } from "../src/auth.ts"
import {
    canonicalName,
    credentialPath,
    listSaved,
    readSavedKey,
    removeKey,
    savedKeySource,
    saveKey,
} from "../src/lib/saved-keys.ts"
import { openRouterSignIn, providersRoutes } from "../src/lib/serve-auth.ts"
import {
    beginOpenRouter,
    canUseLoopback,
    exchangeOpenRouter,
    openRouterCode,
    pastedQuery,
} from "../src/lib/sign-in.ts"

function sandbox(): Record<string, string> {
    return { [`${BRAND.envPrefix}HOME`]: mkdtempSync(join(tmpdir(), "auth-")) }
}

const KEY = "sk-or-v1-0123456789abcdef"

function run(
    args: readonly string[],
    env: Record<string, string>,
    extra: Record<string, unknown> = {},
) {
    let out = ""
    return authCommand({ args, env, write: (text) => (out += text), ...extra }).then((code) => ({
        code,
        out,
    }))
}

describe("saved keys", () => {
    test("a key is saved private, read back by name, listed by its ending, and forgotten", async () => {
        const env = sandbox()
        const path = await saveKey(
            "openrouter@work",
            { key: KEY, keyEnv: "OPENROUTER_API_KEY" },
            env,
        )
        expect(path).toEndWith(join("credentials", "openrouter@work.json"))
        expect(statSync(path).mode & 0o777).toBe(0o600)
        expect(readSavedKey("openrouter@work", env)).toEqual({
            key: KEY,
            keyEnv: "OPENROUTER_API_KEY",
        })
        expect(savedKeySource(env)("openrouter@work")?.key).toBe(KEY)
        expect(savedKeySource(env)("openrouter")).toBeUndefined()
        const listed = listSaved(env)
        expect(listed.map((entry) => [entry.name, entry.keyEnding])).toEqual([
            ["openrouter@work", "…cdef"],
        ])
        expect(JSON.stringify(listed)).not.toContain(KEY)
        expect(await removeKey("openrouter@work", env)).toBe(true)
        expect(existsSync(path)).toBe(false)
        expect(await removeKey("openrouter@work", env)).toBe(false)
    })

    test("a name that is not one never reaches a path", () => {
        expect(() => credentialPath("../../etc/passwd", sandbox())).toThrow("not a credential name")
        expect(savedKeySource(sandbox())("../x")).toBeUndefined()
    })

    test("chatgpt is openai and bedrock is amazon-bedrock", () => {
        expect(canonicalName("chatgpt")).toBe("openai")
        expect(canonicalName("bedrock@prod")).toBe("amazon-bedrock@prod")
        expect(canonicalName("openrouter")).toBe("openrouter")
    })

    test("the openai key and the ChatGPT sign-in share one file, and neither removes the other", async () => {
        const env = sandbox()
        await saveKey("openai", { key: "sk-openai-0123456789", keyEnv: "OPENAI_API_KEY" }, env)
        const path = credentialPath("openai", env)
        expect(path).toEndWith(join("credentials", "openai.json"))
        // A sign-in arriving after the key, the way completePlanSignIn writes one.
        const file = JSON.parse(readFileSync(path, "utf8"))
        writePlanFile(path, {
            ...file,
            active: "user-1",
            accounts: {
                "user-1": {
                    sub: "user-1",
                    email: "a@example.com",
                    clientId: "oaiapp_1",
                    accessToken: "t",
                    refreshToken: "r",
                    expiresAt: Date.now() + 3_600_000,
                    scopes: ["chatgpt.tokens.use.direct"],
                    idToken: "",
                    signedInAt: "2026-12-11T00:00:00.000Z",
                },
            },
        })
        expect(readSavedKey("openai", env)?.key).toBe("sk-openai-0123456789")
        expect(listSaved(env)).toEqual([
            expect.objectContaining({
                name: "openai",
                keyEnding: "…6789",
                accounts: [{ account: "a@example.com", active: true, plan: true }],
            }),
        ])
        // The plan still reads its token from the same file.
        expect((await planCredentials(path).token()).accessToken).toBe("t")
        await removeKey("openai", env)
        expect(readSavedKey("openai", env)).toBeUndefined()
        expect(JSON.parse(readFileSync(path, "utf8")).accounts["user-1"].email).toBe(
            "a@example.com",
        )
    })

    test("a chatgpt.json already on disk is where openai lives, and is never renamed", async () => {
        const env = sandbox()
        const dir = join(env[`${BRAND.envPrefix}HOME`] as string, "credentials")
        mkdirSync(dir, { recursive: true })
        writeFileSync(
            join(dir, "chatgpt.json"),
            JSON.stringify({ hostId: "urn:uuid:1", accounts: {} }),
        )
        await saveKey("chatgpt", { key: "sk-openai-0123456789", keyEnv: "OPENAI_API_KEY" }, env)
        expect(credentialPath("openai", env)).toBe(join(dir, "chatgpt.json"))
        expect(existsSync(join(dir, "openai.json"))).toBe(false)
        expect(JSON.parse(readFileSync(join(dir, "chatgpt.json"), "utf8")).key).toBe(
            "sk-openai-0123456789",
        )
    })
})

describe("auth add", () => {
    test("a key the provider accepts is saved; a refused one is not", async () => {
        for (const [status, saved] of [
            [200, true],
            [401, false],
        ] as const) {
            const env = sandbox()
            const sent: (string | null)[] = []
            const result = await run(["add", "openrouter"], env, {
                label: "work",
                askKey: async () => KEY,
                fetch: async (_url: unknown, init?: RequestInit) => {
                    sent.push(new Headers(init?.headers).get("authorization"))
                    return new Response(
                        JSON.stringify(
                            status === 200
                                ? { data: [{ id: "deepseek/deepseek-v4" }] }
                                : { error: "no" },
                        ),
                        { status },
                    )
                },
            })
            expect(sent[0]).toBe(`Bearer ${KEY}`)
            expect(result.code).toBe(saved ? 0 : 1)
            expect(readSavedKey("openrouter@work", env)?.key).toBe(saved ? KEY : undefined)
            if (saved) expect(result.out).toContain("credential: openrouter@work")
            else expect(result.out).toStartWith("Not saved:")
        }
    })

    test("no terminal means nothing is saved, and the reason names the alternative", async () => {
        const env = sandbox()
        const result = await run(["add", "deepseek"], env, { askKey: async () => undefined })
        expect(result.code).toBe(1)
        expect(result.out).toContain("DEEPSEEK_API_KEY")
        expect(listSaved(env)).toEqual([])
    })

    test("an unknown provider is refused rather than guessed", async () => {
        await expect(run(["add", "nobody-sells-this"], sandbox())).rejects.toThrow(
            "No provider called",
        )
    })

    test("a Bedrock key is saved under the variable the SDK reads, checked against the region", async () => {
        const env = sandbox()
        const asked: unknown[] = []
        const result = await run(["bedrock"], env, {
            apiKey: true,
            region: "eu-west-2",
            askKey: async () => "bedrock-api-key-0123",
            listBedrock: async (options: unknown) => {
                asked.push(options)
                return [{ id: "amazon.nova-lite-v1:0", profile: false }]
            },
        })
        expect(result.code).toBe(0)
        expect(asked).toEqual([{ region: "eu-west-2", bearerToken: "bedrock-api-key-0123" }])
        expect(readSavedKey("amazon-bedrock", env)).toEqual({
            key: "bedrock-api-key-0123",
            keyEnv: "AWS_BEARER_TOKEN_BEDROCK",
        })
    })
})

describe("auth status, list and the old names", () => {
    test("auth chatgpt status still answers, under the new command's words", async () => {
        const result = await run(["chatgpt", "status"], sandbox())
        expect(result.code).toBe(0)
        expect(result.out).toBe(`Not signed in. Run \`${BRAND.slug} auth openai login\`.\n`)
    })

    test("a provider with no sign-in says to save a key", async () => {
        await expect(run(["anthropic", "login"], sandbox())).rejects.toThrow("has no sign-in")
    })

    test("auth with no arguments lists what is saved", async () => {
        const env = sandbox()
        expect((await run([], env)).out).toContain("Nothing saved")
        await saveKey("deepseek", { key: "sk-deepseek-012345", keyEnv: "DEEPSEEK_API_KEY" }, env)
        expect((await run([], env)).out).toContain("deepseek  key …2345 (DEEPSEEK_API_KEY)")
    })

    test("bedrock without a region asks for one, and an empty variable is no region", async () => {
        await expect(run(["bedrock"], sandbox())).rejects.toThrow("needs a region")
        await expect(run(["bedrock"], { ...sandbox(), AWS_REGION: "" })).rejects.toThrow(
            "needs a region",
        )
    })
})

describe("sign-in plumbing", () => {
    test("a pasted redirect is read whole or as its query, and anything else is refused", () => {
        expect(
            pastedQuery("http://127.0.0.1:1455/auth/callback?code=c&state=s")?.get("state"),
        ).toBe("s")
        expect(pastedQuery("?code=c&state=s")?.get("code")).toBe("c")
        expect(pastedQuery("hello")).toBeUndefined()
        expect(pastedQuery("http://127.0.0.1:1455/auth/callback")).toBeUndefined()
    })

    test("SSH, a container and a display-less Linux cannot take a loopback callback", () => {
        const no = () => false
        expect(canUseLoopback({}, "darwin", no)).toBe(true)
        expect(canUseLoopback({ SSH_CONNECTION: "1 2 3 4" }, "darwin", no)).toBe(false)
        expect(canUseLoopback({}, "darwin", () => true)).toBe(false)
        expect(canUseLoopback({}, "linux", no)).toBe(false)
        expect(canUseLoopback({ DISPLAY: ":0" }, "linux", no)).toBe(true)
    })

    test("OpenRouter: the callback carries state, paste mode has none, and the exchange sends the verifier", async () => {
        const withCallback = beginOpenRouter("http://localhost:3000/callback", "work")
        const url = new URL(withCallback.url)
        expect(url.searchParams.get("callback_url")).toBe("http://localhost:3000/callback")
        expect(url.searchParams.get("code_challenge_method")).toBe("S256")
        expect(url.searchParams.get("state")).toBe(withCallback.state as string)
        expect(url.searchParams.get("key_label")).toBe(`${BRAND.name} (work)`)
        expect(() =>
            openRouterCode(withCallback, new URLSearchParams({ code: "c", state: "x" })),
        ).toThrow("did not match")
        const pasted = beginOpenRouter(undefined)
        expect(new URL(pasted.url).searchParams.has("callback_url")).toBe(false)
        expect(openRouterCode(pasted, new URLSearchParams({ code: "c" }))).toBe("c")

        const bodies: unknown[] = []
        const key = await exchangeOpenRouter("c", pasted, async (_url, init) => {
            bodies.push(JSON.parse(String(init?.body)))
            return new Response(JSON.stringify({ key: KEY }))
        })
        expect(key).toBe(KEY)
        expect(bodies).toEqual([
            { code: "c", code_verifier: pasted.verifier, code_challenge_method: "S256" },
        ])
        await expect(
            exchangeOpenRouter(
                "c",
                pasted,
                async () => new Response('{"error":"expired"}', { status: 400 }),
            ),
        ).rejects.toThrow("did not issue a key")
    })
})

describe("what serve injects", () => {
    test("the console's OpenRouter sign-in saves where auth does, and checks the return", async () => {
        const env = sandbox()
        const signIn = openRouterSignIn(env, async () => new Response(JSON.stringify({ key: KEY })))
        const started = signIn.begin("http://localhost:7420/auth/openrouter/callback")
        const state = new URL(started.url).searchParams.get("state") as string
        await expect(
            started.complete(new URLSearchParams({ code: "c", state: "x" })),
        ).rejects.toThrow("did not match")
        expect(signIn.status()).toEqual({ saved: false })
        expect(await started.complete(new URLSearchParams({ code: "c", state }))).toEqual({
            saved: "openrouter",
        })
        expect(readSavedKey("openrouter", env)?.key).toBe(KEY)
        expect(signIn.status()).toEqual({ saved: true, keyEnding: "…cdef" })
        expect(await signIn.logout()).toBe(true)
    })

    test("a listing reads the provider's key from whichever of its variables is set", async () => {
        const sent: (string | null)[] = []
        const routes = providersRoutes({ ...sandbox(), GEMINI_API_KEY: KEY }, (async (
            _url: unknown,
            init?: RequestInit,
        ) => {
            sent.push(new Headers(init?.headers).get("x-goog-api-key"))
            return Response.json({ models: [] })
        }) as typeof fetch)
        expect((await routes.models("google", {}))?.ok).toBe(true)
        expect(sent).toEqual([KEY])
    })

    /** Over a fake control plane, so the whole path runs: the SDK's two listings, then the picker's filter. */
    test("a Bedrock listing hides what is not a chat model, and counts it", async () => {
        const server = Bun.serve({
            port: 0,
            fetch: (request) =>
                new URL(request.url).pathname === "/foundation-models"
                    ? Response.json({ modelSummaries: [] })
                    : Response.json({
                          inferenceProfileSummaries: [
                              "eu.cohere.embed-v4:0",
                              "eu.anthropic.claude-released-today",
                          ].map((inferenceProfileId) => ({
                              inferenceProfileId,
                              inferenceProfileName: inferenceProfileId,
                              status: "ACTIVE",
                          })),
                      }),
        })
        const before = process.env.AWS_ENDPOINT_URL_BEDROCK
        process.env.AWS_ENDPOINT_URL_BEDROCK = `http://127.0.0.1:${server.port}`
        try {
            const listed = await providersRoutes(sandbox()).models("amazon-bedrock", {
                region: "eu-west-1",
                apiKey: "fake-bearer",
            })
            expect(listed).toEqual({
                ok: true,
                hidden: 1,
                models: [
                    {
                        id: "eu.anthropic.claude-released-today",
                        name: "eu.anthropic.claude-released-today",
                        profile: true,
                    },
                ],
            })
        } finally {
            if (before === undefined) delete process.env.AWS_ENDPOINT_URL_BEDROCK
            else process.env.AWS_ENDPOINT_URL_BEDROCK = before
            await server.stop(true)
        }
    })

    test("a listing uses the named credential, refuses a missing one, and knows no stranger", async () => {
        const env = sandbox()
        await saveKey("openrouter@work", { key: KEY, keyEnv: "OPENROUTER_API_KEY" }, env)
        const sent: (string | null)[] = []
        const routes = providersRoutes(env, (async (_url: unknown, init?: RequestInit) => {
            sent.push(new Headers(init?.headers).get("authorization"))
            return new Response(JSON.stringify({ data: [{ id: "deepseek/deepseek-v4" }] }))
        }) as typeof fetch)
        const rows = await routes.list()
        expect(rows.find((row) => row.id === "openrouter")?.signIn).toBe("openrouter")
        const listed = await routes.models("openrouter", { credential: "openrouter@work" })
        expect(listed?.ok).toBe(true)
        expect(sent).toEqual([`Bearer ${KEY}`])
        expect(await routes.models("openrouter", { credential: "openrouter@home" })).toEqual(
            expect.objectContaining({ ok: false, kind: "refused" }),
        )
        expect(await routes.models("nobody-sells-this", {})).toBeUndefined()
        // A saved key never follows a caller's endpoint, named or not.
        expect(
            await routes.models("openrouter", {
                baseUrl: "https://elsewhere.example/v1",
                credential: "openrouter@work",
            }),
        ).toEqual(expect.objectContaining({ ok: false, kind: "refused" }))
        await saveKey("openrouter", { key: KEY, keyEnv: "OPENROUTER_API_KEY" }, env)
        await routes.models("openrouter", { baseUrl: "https://elsewhere.example/v1" })
        expect(sent).toEqual([`Bearer ${KEY}`, null])
    })
})
