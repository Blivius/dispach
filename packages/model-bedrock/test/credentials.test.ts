/**
 * The container-credentials endpoint read by Dispach (pilot.9): a refusal keeps its own code all the
 * way to the turn's error, where the SDK's own provider reduced it to "credentials missing".
 */

import { describe, expect, test } from "bun:test"
import { bearerAuth, containerCredentials } from "../src/credentials.ts"
import { classify } from "../src/errors.ts"

const URI = "http://169.254.170.23/v1/credentials"

function endpoint(status: number, body: unknown) {
    const calls: { auth: string | null }[] = []
    const fetchLike = (async (_url: unknown, init?: RequestInit) => {
        calls.push({ auth: new Headers(init?.headers).get("authorization") })
        return new Response(JSON.stringify(body), { status })
    }) as unknown as typeof fetch
    return { calls, fetchLike }
}

describe("container credentials", () => {
    test("a refusal's own code is the turn's error code, and stays terminal", async () => {
        const { fetchLike, calls } = endpoint(403, {
            code: "credit_exhausted",
            message: "No credit left.",
        })
        const read = containerCredentials(
            { AWS_CONTAINER_CREDENTIALS_FULL_URI: URI, AWS_CONTAINER_AUTHORIZATION_TOKEN: "tok" },
            fetchLike,
        )
        let thrown: unknown
        try {
            await read?.()
        } catch (error) {
            thrown = error
        }
        expect(calls[0]?.auth).toBe("tok")
        const classified = classify(thrown, "amazon.nova-micro-v1:0", "eu-west-2", "model.main")
        expect(classified.retryable).toBe(false)
        expect(classified.status).toBe(403)
        expect(classified.error.code).toBe("credit_exhausted")
        expect(classified.error.message).toContain("No credit left.")
    })

    test("a 5xx is unavailable rather than refused: its own code, or a distinct one, and retryable (pilot.10)", async () => {
        const classifiedFor = async (body: unknown) => {
            const { fetchLike } = endpoint(503, body)
            const read = containerCredentials(
                {
                    AWS_CONTAINER_CREDENTIALS_FULL_URI: URI,
                    AWS_CONTAINER_AUTHORIZATION_TOKEN: "tok",
                },
                fetchLike,
            )
            let thrown: unknown
            try {
                await read?.()
            } catch (error) {
                thrown = error
            }
            return classify(thrown, "amazon.nova-micro-v1:0", "eu-west-2", "model.main")
        }
        const own = await classifiedFor({ code: "credentials_unavailable" })
        expect(own.retryable).toBe(true)
        expect(own.status).toBe(503)
        expect(own.error.code).toBe("credentials_unavailable")
        expect((await classifiedFor({})).error.code).toBe("bedrock_credentials_unavailable")
    })

    test("credentials are read once and reused until near their expiry", async () => {
        const later = new Date(Date.now() + 60 * 60_000).toISOString()
        const { fetchLike, calls } = endpoint(200, {
            AccessKeyId: "AK",
            SecretAccessKey: "SK",
            Token: "ST",
            Expiration: later,
        })
        const read = containerCredentials({ AWS_CONTAINER_CREDENTIALS_FULL_URI: URI }, fetchLike)
        const first = await read?.()
        await read?.()
        expect(first).toMatchObject({
            accessKeyId: "AK",
            secretAccessKey: "SK",
            sessionToken: "ST",
        })
        expect(calls.length).toBe(1)
    })

    test("a URI the SDK would not accept stays with the SDK's own chain", () => {
        expect(
            containerCredentials({ AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://example.com/c" }),
        ).toBeUndefined()
        expect(containerCredentials({})).toBeUndefined()
    })
})

describe("a Bedrock API key (decision 21.4)", () => {
    test("reaches the sender when the role names one, and the chain is untouched when it does not", async () => {
        const { bedrockTransport } = await import("../src/transport.ts")
        const { resolveRoles, AgentManifestSchema, BRAND } = await import("@dispach/core")
        const seen: (string | undefined)[] = []
        const transport = bedrockTransport(async (options) => {
            seen.push(options.bearerToken)
            return async () => {
                throw new Error("stop")
            }
        })
        for (const credential of ["amazon-bedrock", undefined]) {
            const manifest = AgentManifestSchema.parse({
                apiVersion: BRAND.apiVersion,
                id: "b",
                model: {
                    main: {
                        id: "amazon.nova-lite-v1:0",
                        api: "bedrock-converse",
                        options: { region: "eu-west-2" },
                        ...(credential === undefined ? {} : { credential }),
                    },
                },
            })
            const { main } = resolveRoles(manifest, {
                env: {},
                transports: new Map([["bedrock-converse", transport]]),
                credentials: () => ({ key: "bedrock-key", keyEnv: "AWS_BEARER_TOKEN_BEDROCK" }),
                retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
            })
            try {
                for await (const _ of main.provider.chat(
                    { model: "amazon.nova-lite-v1:0", messages: [] },
                    new AbortController().signal,
                ));
            } catch {
                // The sender refuses on purpose: only what it was built with matters here.
            }
        }
        expect(seen).toEqual(["bedrock-key", undefined])
    })

    test("the SDK settings prefer bearer auth only when there is a key", () => {
        expect(bearerAuth("k")).toEqual({
            token: { token: "k" },
            authSchemePreference: ["httpBearerAuth"],
        })
        expect(bearerAuth(undefined)).toEqual({})
        expect(bearerAuth("")).toEqual({})
    })
})
