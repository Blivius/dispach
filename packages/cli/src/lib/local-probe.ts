/**
 * Which local model servers are running, so `init` can list them first (decision 21.2).
 *
 * One GET per default port on loopback, 300 ms each, all at once: a refused connection on loopback answers in well
 * under a millisecond, so the whole probe costs one timeout at most. `init` only — never at boot.
 *
 * Each server is recognised by an endpoint only it serves, never by the port alone: llama.cpp and LocalAI both
 * default to 8080, and an unrelated dev server on 8000 is far likelier than vLLM. A 401 still counts as found — a
 * server started with `--api-key` refuses an unauthenticated listing, and the wizard then asks for the key.
 */

import { LOCAL_PROVIDERS } from "#lib/catalogue"

const PROBE_TIMEOUT_MS = 300

export interface DetectedServer {
    /** A `LOCAL_PROVIDERS` id. */
    readonly id: string
    readonly baseUrl: string
    /** The server refused an unauthenticated request: ask for a key. */
    readonly needsKey: boolean
}

interface Probe {
    readonly id: string
    readonly url: string
    /** Whether a 200 body is this server rather than something else on the port. */
    readonly is: (body: unknown) => boolean
}

const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined

const hasData = (body: unknown) => Array.isArray(record(body)?.data)

/** Most specific first: the first probe to recognise a port claims it. */
const PROBES: readonly Probe[] = [
    {
        id: "ollama",
        url: "http://localhost:11434/api/version",
        is: (body) => typeof record(body)?.version === "string",
    },
    {
        id: "llamacpp",
        url: "http://localhost:8080/props",
        is: (body) => record(body)?.default_generation_settings !== undefined,
    },
    { id: "localai", url: "http://localhost:8080/v1/models", is: hasData },
    { id: "lmstudio", url: "http://127.0.0.1:1234/api/v0/models", is: hasData },
    { id: "vllm", url: "http://localhost:8000/v1/models", is: hasData },
    { id: "jan", url: "http://localhost:1337/v1/models", is: hasData },
]

type Outcome = "found" | "locked" | "absent"

async function probe(url: string, is: Probe["is"], get: typeof fetch): Promise<Outcome> {
    try {
        const response = await get(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
        if (response.status === 401 || response.status === 403) return "locked"
        if (!response.ok) return "absent"
        return is(await response.json()) ? "found" : "absent"
    } catch {
        return "absent"
    }
}

const portOf = (url: string) => new URL(url).port

export async function detectLocalServers(
    get: typeof fetch = fetch,
): Promise<readonly DetectedServer[]> {
    const outcomes = await Promise.all(PROBES.map((p) => probe(p.url, p.is, get)))
    const claimed = new Set<string>()
    const found: DetectedServer[] = []
    PROBES.forEach((p, index) => {
        const outcome = outcomes[index]
        const port = portOf(p.url)
        if (outcome === "absent" || claimed.has(port)) return
        claimed.add(port)
        const provider = LOCAL_PROVIDERS.find((candidate) => candidate.id === p.id)
        if (provider === undefined) return
        found.push({ id: p.id, baseUrl: provider.baseUrl, needsKey: outcome === "locked" })
    })
    return found
}
