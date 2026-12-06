/**
 * `mcp-config <agent>`: the paste-ready client configuration, rendered from facts.
 *
 * The load-bearing property is that every path a desktop client would launch is absolute and
 * survives a shell: a bare `dispach` or `node` fails under launchd's PATH, and a path with a space
 * split by a shell is two arguments.
 */

import { describe, expect, test } from "bun:test"
import { BRAND } from "@dispach/core"
import { shellQuote } from "#lib/render"
import { mcpConfig, renderMcpConfig } from "#mcp-config"

const FACTS = {
    agentId: "milo",
    ref: "milo",
    manifestPath: "/Users/Some Name/.dispach/agents/milo/agent.yaml",
    execPath: "/opt/homebrew/Cellar/node/26.13.0/bin/node",
    scriptPath: "/opt/homebrew/lib/node_modules/dispach/dist/index.js",
}

describe("shellQuote", () => {
    test("leaves a plain path alone and quotes what a shell would split or expand", () => {
        expect(shellQuote("/usr/bin/node")).toBe("/usr/bin/node")
        expect(shellQuote("/Users/Some Name/a")).toBe("'/Users/Some Name/a'")
        expect(shellQuote("it's $HOME")).toBe("'it'\\''s $HOME'")
    })
})

describe("mcpConfig", () => {
    test("the stdio command is the absolute interpreter, script and manifest, with no secret", () => {
        const config = mcpConfig(FACTS)
        expect(config.stdio).toEqual({
            command: FACTS.execPath,
            args: [FACTS.scriptPath, "mcp", FACTS.manifestPath],
        })
        expect(config.mcpServers).toEqual({ [BRAND.slug]: config.stdio })
        expect(JSON.stringify(config.mcpServers)).not.toContain("TOKEN")
    })

    test("the install lines quote a path with a space as one argument", () => {
        const config = mcpConfig(FACTS)
        const tail = `-- ${FACTS.execPath} ${FACTS.scriptPath} mcp '${FACTS.manifestPath}'`
        expect(config.claude).toBe(`claude mcp add ${BRAND.slug} ${tail}`)
        expect(config.codex).toBe(`codex mcp add ${BRAND.slug} ${tail}`)
    })

    test("served, the URL route names the endpoint; not served, it says so", () => {
        const endpoint = "http://127.0.0.1:7420/v1/agents/milo/mcp"
        const served = mcpConfig({ ...FACTS, endpoint })
        expect(served.served).toBe(true)
        expect(served.codexUrl).toContain(`--url ${endpoint}`)
        const idle = mcpConfig(FACTS)
        expect(idle.served).toBe(false)
        expect(idle.endpoint).toBeNull()
        expect(renderMcpConfig(FACTS)).toContain(`${BRAND.slug} serve milo`)
        // A ref a shell would split is quoted, or the hint starts the wrong agent.
        expect(renderMcpConfig({ ...FACTS, ref: "milo copy" })).toContain(
            `${BRAND.slug} serve 'milo copy'`,
        )
    })

    test("the rendered JSON block parses back to the same servers", () => {
        const text = renderMcpConfig(FACTS)
        const start = text.indexOf("{")
        const end = text.lastIndexOf("}")
        expect(JSON.parse(text.slice(start, end + 1))).toEqual({
            mcpServers: mcpConfig(FACTS).mcpServers,
        })
    })
})
