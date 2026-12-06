/**
 * `mcp-config <agent>`: how to connect an MCP client to this agent, with every path filled in.
 *
 * `mcp` is the bridge a client launches and owns stdin while it runs, so it cannot be typed into a
 * session; this is the half a person reads. Its main job is the paths. A desktop client starts its
 * servers from launchd's PATH, which holds no `node` and usually not this CLI, so a configuration
 * naming the bare command works from a terminal and fails in the app. The interpreter, the
 * CLI script and the manifest are printed absolute, resolved the way `daemon install` resolves them.
 * The stdio form carries no secret: `mcp` finds the token on this machine.
 */

import { resolve } from "node:path"
import { BRAND } from "@dispach/core"
import { browsableHost } from "@dispach/server"
import { selfInvocation } from "#lib/binary"
import { EXIT_OK } from "#lib/const"
import { agentIdFor, liveHostOf } from "#lib/lifecycle"
import { keyValue, section, shellQuote } from "#lib/render"
import { agentRefOf } from "#lib/sandbox"

export interface McpConfigOptions {
    readonly manifestPath: string
    readonly store?: string
    readonly json?: boolean
}

export interface McpConfigFacts {
    readonly agentId: string
    readonly ref: string
    readonly manifestPath: string
    /** The agent's MCP URL when it is served now. */
    readonly endpoint?: string
    readonly execPath: string
    readonly scriptPath: string
}

export function mcpConfig(facts: McpConfigFacts) {
    const name = BRAND.slug
    const args = [facts.scriptPath, "mcp", facts.manifestPath]
    const line = [facts.execPath, ...args].map(shellQuote).join(" ")
    const tokenVar = `${BRAND.envPrefix}TOKEN`
    return {
        agentId: facts.agentId,
        served: facts.endpoint !== undefined,
        endpoint: facts.endpoint ?? null,
        stdio: { command: facts.execPath, args },
        claude: `claude mcp add ${name} -- ${line}`,
        codex: `codex mcp add ${name} -- ${line}`,
        mcpServers: { [name]: { command: facts.execPath, args } },
        credential: `${BRAND.slug} credential create --label mcp --agents ${shellQuote(facts.agentId)} --can read,chat`,
        codexUrl: `codex mcp add ${name} --url ${facts.endpoint ?? "<endpoint>"} --bearer-token-env-var ${tokenVar}`,
        tokenVar,
    }
}

export function renderMcpConfig(facts: McpConfigFacts): string {
    const config = mcpConfig(facts)
    const status =
        facts.endpoint === undefined
            ? `not served now. The command below still works once it is: \`${BRAND.slug} serve ${shellQuote(facts.ref)}\``
            : facts.endpoint
    return [
        section(`MCP for ${facts.agentId}`, true),
        keyValue([{ label: "endpoint", value: status }]),
        section(
            "A client that launches a command (Claude Desktop, a desktop plugin). No secret needed:",
        ),
        keyValue([
            { label: "Claude Code", value: config.claude },
            { label: "Codex", value: config.codex },
        ]),
        "",
        "  Anything else that takes mcpServers JSON:",
        JSON.stringify({ mcpServers: config.mcpServers }, null, 2)
            .split("\n")
            .map((row) => `  ${row}`)
            .join("\n"),
        "",
        "  Paths are absolute because a desktop app does not start from your shell's PATH.",
        "  Run this again after moving the CLI or changing Node versions.",
        section("A client that calls a URL. Use a scoped key, printed once:"),
        keyValue([
            { label: "key", value: config.credential },
            { label: "Codex", value: config.codexUrl },
        ]),
        `  with the key in ${config.tokenVar}.`,
    ].join("\n")
}

export async function mcpConfigCommand(options: McpConfigOptions): Promise<number> {
    const manifestPath = resolve(options.manifestPath)
    const agentId = agentIdFor(manifestPath)
    const host = await liveHostOf(agentId, options.store)
    let endpoint: string | undefined
    if (host?.baseUrl !== undefined) {
        const url = new URL(host.baseUrl)
        // The lease holds what was bound; inside a container that is 0.0.0.0, which nothing can call.
        url.hostname = browsableHost(url.hostname)
        url.pathname = `/v1/agents/${encodeURIComponent(agentId)}/mcp`
        endpoint = url.toString()
    }
    const facts: McpConfigFacts = {
        agentId,
        ref: agentRefOf(manifestPath),
        manifestPath,
        ...(endpoint === undefined ? {} : { endpoint }),
        ...selfInvocation(),
    }
    process.stdout.write(
        `${options.json === true ? JSON.stringify(mcpConfig(facts), null, 2) : renderMcpConfig(facts)}\n`,
    )
    return EXIT_OK
}
