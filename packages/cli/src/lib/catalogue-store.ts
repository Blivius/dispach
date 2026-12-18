/**
 * Where the provider catalogue comes from at `init`: the vendored snapshot, or a fresher copy refreshed into the
 * sandbox cache (decision 21.2).
 *
 * **Never at boot.** Only `init`, `auth` and the provisioning routes ask, and the snapshot is imported dynamically so
 * its 475 KB chunk is parsed by those and nothing else — `bench:boot` and every other command never load it.
 *
 * The refresh is a conditional GET with the cached ETag: models.dev answers `max-age=0`, so every refresh asks, and
 * a 304 costs a few hundred bytes. A failed refresh is not an error. The snapshot that ships with the binary is a
 * complete catalogue from the day it was built, which is a better answer than a setup that stops because a website
 * is down; the caller is told which one it got (`source`), and says so.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
    buildCatalogue,
    type Catalogue,
    type CatalogueSnapshot,
    MODELS_DEV_URL,
    stripModelsDev,
} from "#lib/catalogue"
import { sandboxRoot } from "#lib/sandbox"

const REFRESH_TIMEOUT_MS = 5000

export function catalogueCachePath(
    env: Readonly<Record<string, string | undefined>> = process.env,
): string {
    return join(sandboxRoot(env), "cache", "models-dev.json")
}

/** Which copy answered: the vendored snapshot, the cache, or a refresh made just now. */
export type CatalogueSource = "snapshot" | "cache" | "refreshed"

export interface LoadedCatalogue {
    readonly catalogue: Catalogue
    readonly source: CatalogueSource
    /** Set when a refresh was attempted and failed; the catalogue is then the older copy, and init says so. */
    readonly refreshError?: string
}

async function vendored(): Promise<CatalogueSnapshot> {
    // Dynamic, and only ever dynamic: a static import anywhere puts the chunk on every command's path, and a module
    // imported both ways produces a bundle that will not parse (packages/cli/CLAUDE.md).
    const { SNAPSHOT } = await import("../generated/catalogue.ts")
    return SNAPSHOT
}

function readCache(path: string): CatalogueSnapshot | undefined {
    try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
        const snapshot = parsed as CatalogueSnapshot
        return typeof snapshot.fetchedAt === "string" && typeof snapshot.providers === "object"
            ? snapshot
            : undefined
    } catch {
        return undefined
    }
}

function writeCache(path: string, snapshot: CatalogueSnapshot): void {
    mkdirSync(dirname(path), { recursive: true })
    const partial = `${path}.partial`
    writeFileSync(partial, JSON.stringify(snapshot))
    renameSync(partial, path)
}

/** The newer of two snapshots by `fetchedAt`; an ISO timestamp compares correctly as text. */
function newer(a: CatalogueSnapshot, b: CatalogueSnapshot | undefined): CatalogueSnapshot {
    return b !== undefined && b.fetchedAt > a.fetchedAt ? b : a
}

export interface LoadOptions {
    /** Ask models.dev for a newer copy. `init --yes` and every non-interactive path pass false: no network. */
    readonly refresh: boolean
    readonly cachePath?: string
    readonly fetch?: typeof fetch
    readonly now?: () => Date
}

export async function loadCatalogue(options: LoadOptions): Promise<LoadedCatalogue> {
    const cachePath = options.cachePath ?? catalogueCachePath()
    const snapshot = await vendored()
    const cached = readCache(cachePath)
    const best = newer(snapshot, cached)
    const settled = (refreshError?: string): LoadedCatalogue => ({
        catalogue: buildCatalogue(best),
        source: best === snapshot ? "snapshot" : "cache",
        ...(refreshError === undefined ? {} : { refreshError }),
    })
    if (!options.refresh) return settled()

    const get = options.fetch ?? fetch
    try {
        const response = await get(MODELS_DEV_URL, {
            headers: best.etag === undefined ? {} : { "if-none-match": best.etag },
            signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
        })
        if (response.status === 304) return settled()
        if (!response.ok) return settled(`models.dev answered ${response.status}`)
        const etag = response.headers.get("etag") ?? undefined
        const fresh = stripModelsDev(await response.json(), {
            fetchedAt: (options.now?.() ?? new Date()).toISOString(),
            ...(etag === undefined ? {} : { etag }),
        })
        writeCache(cachePath, fresh)
        return { catalogue: buildCatalogue(fresh), source: "refreshed" }
    } catch (error) {
        return settled(error instanceof Error ? error.message : String(error))
    }
}
