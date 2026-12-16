/**
 * The tools each MCP server listed, on disk beside the agent, so boot resolves pinned tools with no
 * network call. Keyed by server name **and URL**: pointing a server entry at a different URL makes
 * its cached tools unknown rather than silently serving the old server's schemas.
 */

import { dirname, join, resolve } from "node:path"
import { type AgentFiles, BRAND, isLinkRefusal, plainFiles } from "@dispach/core"
import type { McpTool } from "./client.ts"

const CACHE_VERSION = 1

export interface CachedServer {
    readonly url: string
    readonly fetchedAt: string
    readonly tools: readonly McpTool[]
}

export type McpCache = Readonly<Record<string, CachedServer>>

export function cachePath(dir: string): string {
    return join(resolve(dir), BRAND.stateDir, "mcp.cache.json")
}

/**
 * An unreadable or older-format cache reads as empty: the next warm rewrites it. One reached through a
 * link a command planted throws instead (`AgentFiles`).
 */
export function readCache(dir: string, files: AgentFiles = plainFiles): McpCache {
    try {
        const parsed = JSON.parse(files.readFileSync(cachePath(dir), "utf8")) as {
            version?: number
            servers?: Record<string, CachedServer>
        }
        if (parsed.version !== CACHE_VERSION || typeof parsed.servers !== "object") return {}
        const out: Record<string, CachedServer> = {}
        for (const [name, entry] of Object.entries(parsed.servers ?? {})) {
            if (typeof entry?.url === "string" && Array.isArray(entry.tools)) out[name] = entry
        }
        return out
    } catch (error) {
        if (isLinkRefusal(error)) throw error
        return {}
    }
}

/** Written to a temporary file and renamed, so a crash mid-write leaves the previous cache. */
export function writeCache(dir: string, servers: McpCache, files: AgentFiles = plainFiles): string {
    const path = cachePath(dir)
    files.mkdirSync(dirname(path))
    files.replaceSync(path, `${JSON.stringify({ version: CACHE_VERSION, servers }, null, 2)}\n`)
    return path
}
