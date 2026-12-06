/**
 * `mcp <agent>`: stdio lines relayed to the agent's HTTP MCP endpoint.
 *
 * The host is found through a real lease in a real store; only `fetch` is replaced, so these assert
 * what the bridge sends (path, token, the body unchanged) and what it writes back, including the
 * refusals that happen before MCP runs at all.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { BRAND, SqliteStore } from "@dispach/core"
import { createRelay, mcpCommand, relay } from "#mcp"

const BASE = "http://127.0.0.1:59999"
const TOKEN_ENV = `${BRAND.envPrefix}API_TOKEN`
const dirs: string[] = []
const HOME_ENV = `${BRAND.envPrefix}HOME`
const saved = { [TOKEN_ENV]: process.env[TOKEN_ENV], [HOME_ENV]: process.env[HOME_ENV] }

afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true })
    for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
    }
})

/** An agent `milo` and a store; `serving` leases it to a live process that is not this one. */
async function fixture(serving: boolean): Promise<{ manifestPath: string; store: string }> {
    const dir = mkdtempSync(join(tmpdir(), "mcp-bridge-"))
    dirs.push(dir)
    const manifestPath = join(dir, "agent.yaml")
    // A header is all the bridge reads; a manifest that does not fully load falls back to the
    // exported token, the path `hostToken` documents.
    writeFileSync(manifestPath, `apiVersion: ${BRAND.slug}/v1\nid: milo\n`)
    const store = join(dir, "store.db")
    const db = await SqliteStore.open({ path: store })
    if (serving) {
        // `process.ppid` is alive by construction and excluded from the own-pid filter.
        await db.leases.claim({
            agentId: "milo",
            runtimeId: "rt_other",
            pid: process.ppid,
            mode: "daemon",
            now: new Date().toISOString(),
        })
        await db.leases.publish("rt_other", BASE)
    }
    await db.close()
    return { manifestPath, store }
}

interface Seen {
    url: string
    auth: string | null
    body: string
}

function fakeFetch(answer: () => Response, seen: Seen[]): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        seen.push({
            url: String(input),
            auth: headers.get("authorization"),
            body: String(init?.body),
        })
        return answer()
    }) as typeof fetch
}

const TOOLS_LIST = '{"jsonrpc":"2.0","id":7,"method":"tools/list"}'

describe("relay", () => {
    test("forwards a request unchanged with the machine's token, and returns the answer", async () => {
        process.env[TOKEN_ENV] = "local-secret"
        const { manifestPath, store } = await fixture(true)
        const seen: Seen[] = []
        const reply = { jsonrpc: "2.0", id: 7, result: { tools: [] } }
        const answer = await relay(TOOLS_LIST, {
            manifestPath,
            store,
            fetch: fakeFetch(() => Response.json(reply), seen),
        })
        expect(seen).toEqual([
            { url: `${BASE}/v1/agents/milo/mcp`, auth: "Bearer local-secret", body: TOOLS_LIST },
        ])
        expect(JSON.parse(answer as string)).toEqual(reply)
    })

    test("a notification is forwarded and answered with nothing", async () => {
        const { manifestPath, store } = await fixture(true)
        const seen: Seen[] = []
        const answer = await relay('{"jsonrpc":"2.0","method":"notifications/initialized"}', {
            manifestPath,
            store,
            fetch: fakeFetch(() => new Response(null, { status: 202 }), seen),
        })
        expect(seen).toHaveLength(1)
        expect(answer).toBeUndefined()
    })

    test("an agent nobody serves is a JSON-RPC error naming the command that starts it", async () => {
        const { manifestPath, store } = await fixture(false)
        const seen: Seen[] = []
        const answer = JSON.parse(
            (await relay(TOOLS_LIST, {
                manifestPath,
                store,
                fetch: fakeFetch(() => Response.json({}), seen),
            })) as string,
        )
        expect(seen).toHaveLength(0)
        expect(answer.id).toBe(7)
        expect(answer.error.data.code).toBe("mcp_agent_not_serving")
        // Outside the sandbox the agent has no bare name, so the hint names its path.
        expect(answer.error.data.hint).toContain(`${BRAND.slug} serve ${manifestPath}`)
    })

    test("a refusal before MCP runs keeps the server's own code and hint", async () => {
        const { manifestPath, store } = await fixture(true)
        const envelope = { error: { code: "unauthorized", message: "No.", hint: "Set the token." } }
        const answer = JSON.parse(
            (await relay(TOOLS_LIST, {
                manifestPath,
                store,
                fetch: fakeFetch(() => Response.json(envelope, { status: 401 }), []),
            })) as string,
        )
        expect(answer).toEqual({
            jsonrpc: "2.0",
            id: 7,
            error: {
                code: -32603,
                message: "No.",
                data: { code: "unauthorized", hint: "Set the token." },
            },
        })
    })

    test("a line that is not JSON is a parse error, and nothing is sent", async () => {
        const { manifestPath, store } = await fixture(true)
        const seen: Seen[] = []
        const answer = JSON.parse(
            (await relay("{not json", {
                manifestPath,
                store,
                fetch: fakeFetch(() => Response.json({}), seen),
            })) as string,
        )
        expect(seen).toHaveLength(0)
        expect(answer.error.code).toBe(-32700)
        expect(answer.error.data.code).toBe("mcp_line_not_json")
    })

    test("a batch or a bare value is refused locally rather than read as a notification", async () => {
        const { manifestPath, store } = await fixture(true)
        const seen: Seen[] = []
        for (const line of [`[${TOOLS_LIST}]`, "42", "null"]) {
            const answer = await relay(line, {
                manifestPath,
                store,
                fetch: fakeFetch(() => Response.json({}), seen),
            })
            expect(answer).toBeDefined()
            const parsed = JSON.parse(answer as string)
            expect(parsed.id).toBeNull()
            expect(parsed.error.code).toBe(-32600)
            expect(parsed.error.data.code).toBe("mcp_line_not_message")
        }
        expect(seen).toHaveLength(0)
    })

    test("anything that throws while relaying is an answer, never a rejection", async () => {
        const { manifestPath, store } = await fixture(true)
        const broken = (async () =>
            ({
                status: 200,
                text: () => Promise.reject(new Error("socket hang up")),
            }) as unknown as Response) as unknown as typeof fetch
        const answer = JSON.parse(
            (await relay(TOOLS_LIST, { manifestPath, store, fetch: broken })) as string,
        )
        expect(answer.id).toBe(7)
        expect(answer.error.data.code).toBe("mcp_relay_failed")
        expect(answer.error.message).toContain("socket hang up")
    })

    test("a notification that cannot be delivered is reported on stderr, not dropped", async () => {
        const { manifestPath, store } = await fixture(false)
        const warned: string[] = []
        const answer = await relay('{"jsonrpc":"2.0","method":"notifications/initialized"}', {
            manifestPath,
            store,
            warn: (line) => warned.push(line),
            fetch: fakeFetch(() => Response.json({}), []),
        })
        expect(answer).toBeUndefined()
        expect(warned).toHaveLength(1)
        expect(warned[0]).toContain("not being served")
    })
})

describe("relay with no agent named", () => {
    /** A store with these agents leased to a live process that is not this one. */
    async function served(...agentIds: string[]): Promise<string> {
        const dir = mkdtempSync(join(tmpdir(), "mcp-bridge-"))
        dirs.push(dir)
        const store = join(dir, "store.db")
        const db = await SqliteStore.open({ path: store })
        for (const agentId of agentIds) {
            await db.leases.claim({
                agentId,
                runtimeId: `rt_${agentId}`,
                pid: process.ppid,
                mode: "daemon",
                now: new Date().toISOString(),
            })
            await db.leases.publish(`rt_${agentId}`, BASE)
        }
        await db.close()
        return store
    }

    test("uses the one agent served here, ignoring a host's own lease", async () => {
        const store = await served("~host", "milo")
        const seen: Seen[] = []
        await relay(TOOLS_LIST, {
            store,
            fetch: fakeFetch(() => Response.json({ jsonrpc: "2.0", id: 7, result: {} }), seen),
        })
        expect(seen.map((s) => s.url)).toEqual([`${BASE}/v1/agents/milo/mcp`])
    })

    test("a 401 for an agent found by lease alone says to name its manifest", async () => {
        const store = await served("milo")
        const envelope = { error: { code: "unauthorized", message: "No.", hint: "Set the token." } }
        const answer = JSON.parse(
            (await relay(TOOLS_LIST, {
                store,
                fetch: fakeFetch(() => Response.json(envelope, { status: 401 }), []),
            })) as string,
        )
        expect(answer.error.data.code).toBe("unauthorized")
        expect(answer.error.data.hint).toContain(`${BRAND.slug} mcp path/to/agent.yaml`)
    })

    test("with nothing served, says how to start one and sends nothing", async () => {
        const store = await served("~host")
        const seen: Seen[] = []
        const answer = JSON.parse(
            (await relay(TOOLS_LIST, {
                store,
                fetch: fakeFetch(() => Response.json({}), seen),
            })) as string,
        )
        expect(seen).toHaveLength(0)
        expect(answer.error.data.code).toBe("mcp_agent_not_serving")
    })

    test("keeps the agent it found, so a second one served later does not move the client", async () => {
        const store = await served("milo")
        const seen: Seen[] = []
        const send = createRelay({
            store,
            fetch: fakeFetch(() => Response.json({ jsonrpc: "2.0", id: 7, result: {} }), seen),
        })
        await send(TOOLS_LIST)
        const db = await SqliteStore.open({ path: store })
        await db.leases.claim({
            agentId: "ada",
            runtimeId: "rt_ada",
            pid: process.ppid,
            mode: "daemon",
            now: new Date().toISOString(),
        })
        await db.leases.publish("rt_ada", BASE)
        await db.close()
        const second = JSON.parse((await send(TOOLS_LIST)) as string)
        expect(second.error).toBeUndefined()
        expect(seen.map((s) => s.url)).toEqual([
            `${BASE}/v1/agents/milo/mcp`,
            `${BASE}/v1/agents/milo/mcp`,
        ])
    })

    test("with several served, the hint names what to type, not the manifest id", async () => {
        const home = mkdtempSync(join(tmpdir(), "mcp-home-"))
        dirs.push(home)
        process.env[HOME_ENV] = home
        // A hand-copied directory: its name and its id differ, and only the name resolves.
        const agentDir = join(home, "agents", "ada-copy")
        mkdirSync(agentDir, { recursive: true })
        writeFileSync(join(agentDir, "agent.yaml"), `apiVersion: ${BRAND.slug}/v1\nid: ada\n`)
        const store = await served("milo", "ada")
        const answer = JSON.parse(
            (await relay(TOOLS_LIST, {
                store,
                fetch: fakeFetch(() => Response.json({}), []),
            })) as string,
        )
        expect(answer.error.data.hint).toContain(`${BRAND.slug} mcp ada-copy`)
    })

    test("with several served, names them and never guesses", async () => {
        const store = await served("milo", "ada")
        const seen: Seen[] = []
        const answer = JSON.parse(
            (await relay(TOOLS_LIST, {
                store,
                fetch: fakeFetch(() => Response.json({}), seen),
            })) as string,
        )
        expect(seen).toHaveLength(0)
        expect(answer.error.data.code).toBe("mcp_agent_ambiguous")
        expect(answer.error.message).toContain("ada, milo")
        expect(answer.error.data.hint).toContain(`${BRAND.slug} mcp ada`)
    })
})

describe("mcpCommand", () => {
    test("answers every request line on stdout, skips blank lines, and exits 0 at end of input", async () => {
        const { manifestPath, store } = await fixture(true)
        const written: string[] = []
        const input = Readable.from([
            `${TOOLS_LIST}\n\n`,
            '{"jsonrpc":"2.0","id":8,"method":"ping"}\n',
        ])
        const code = await mcpCommand({
            manifestPath,
            store,
            input,
            write: (line) => written.push(line),
            fetch: fakeFetch(() => Response.json({ jsonrpc: "2.0", id: 0, result: {} }), []),
        })
        expect(code).toBe(0)
        expect(written).toHaveLength(2)
        for (const line of written) expect(JSON.parse(line).jsonrpc).toBe("2.0")
    })
})
