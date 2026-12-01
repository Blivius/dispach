/**
 * Sign in with ChatGPT over the wire (decision 18.3): the routes answer only on a loopback bind, and
 * the browser's return completes only the sign-in this server started.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cleanupWorkspaces, harness, TOKEN } from "./harness.ts"

afterAll(cleanupWorkspaces)

const signInFile = () => ({ path: join(mkdtempSync(join(tmpdir(), "plan-")), "chatgpt.json") })
const at = (host: string) => ({ headers: { host } })

describe("Sign in with ChatGPT", () => {
    test("a loopback server starts a sign-in that returns to its own socket", async () => {
        const { runtime, call } = await harness({
            token: TOKEN,
            origin: { host: "127.0.0.1" },
            chatgptPlan: signInFile(),
        })
        const status = (await (
            await call("GET", "/v1/auth/chatgpt", at("127.0.0.1:7420"))
        ).json()) as {
            available: boolean
            accounts: unknown[]
        }
        expect(status.available).toBe(true)
        expect(status.accounts).toEqual([])
        const started = (await (
            await call("POST", "/v1/auth/chatgpt/login", at("127.0.0.1:7420"))
        ).json()) as { url: string }
        const query = new URL(started.url).searchParams
        expect(query.get("redirect_uri")).toBe("http://127.0.0.1:7420/auth/callback")
        expect(query.get("client_id")).toBe("dynamic_agent_client")
        // A return that is not this sign-in's completes nothing.
        const forged = await call("GET", "/auth/callback?state=forged&code=x", {
            ...at("127.0.0.1:7420"),
            token: null,
        })
        expect(forged.status).toBe(400)
        expect(await forged.text()).toContain("did not match")
        await runtime.stop()
    })

    test("a public bind refuses, and says why", async () => {
        const { runtime, call } = await harness({
            token: TOKEN,
            origin: { host: "0.0.0.0" },
            chatgptPlan: signInFile(),
        })
        const refused = await call("POST", "/v1/auth/chatgpt/login", at("example.com"))
        expect(refused.status).toBe(403)
        expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
            "chatgpt_plan_not_local",
        )
        await runtime.stop()
    })

    test("a host that offered no sign-in file answers 501", async () => {
        const { runtime, call } = await harness({ token: TOKEN, origin: { host: "127.0.0.1" } })
        const refused = await call("POST", "/v1/auth/chatgpt/login", at("127.0.0.1:7420"))
        expect(refused.status).toBe(501)
        await runtime.stop()
    })
})
