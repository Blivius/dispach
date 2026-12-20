/**
 * The parts of a browser sign-in that are not one provider's: where the browser comes back to, and
 * what to do when it cannot come back at all (decision 21.6).
 *
 * A loopback callback cannot work over SSH, in a container or on a box with no display: the browser
 * runs on another machine and `127.0.0.1` there is not this one (Codex #2798). So a sign-in is
 * **pasted** there. OpenAI has no device flow (its discovery document lists none, read 2026-12-11), so
 * the person pastes the address the browser failed to open; OpenRouter, asked without a callback,
 * shows a code to paste. A loopback listener still runs in paste mode where the provider redirects,
 * so a browser that *can* reach it finishes on its own.
 *
 * And OpenRouter's PKCE, which turns a sign-in into an API key on the person's own account. It is not
 * OAuth (no token endpoint, no refresh), so it needs no library: one challenge, one POST.
 */

import { existsSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { createInterface } from "node:readline"
import { BRAND, type FetchLike, pkcePair, randomToken } from "@dispach/core"
import { UsageError } from "#lib/args"

type Env = Readonly<Record<string, string | undefined>>

/**
 * Whether a browser on this machine can reach a loopback callback. False over SSH, in a container,
 * and on Linux with no display. `--device` forces the paste path whatever this says.
 */
export function canUseLoopback(
    env: Env = process.env,
    platform: string = process.platform,
    inContainer: () => boolean = () =>
        existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
): boolean {
    if (env.SSH_CONNECTION !== undefined || env.SSH_TTY !== undefined) return false
    if (env.container !== undefined || inContainer()) return false
    if (platform === "linux" && env.DISPLAY === undefined && env.WAYLAND_DISPLAY === undefined)
        return false
    return true
}

/** A loopback listener that resolves with the query of the first request to `path`. */
export interface Callback {
    readonly port: number
    /** The query the browser came back with. */
    readonly query: Promise<URLSearchParams>
    close(): void
}

const PAGE = (title: string) =>
    `<!doctype html><meta charset="utf-8"><title>${BRAND.name}</title><body style="font-family:system-ui;padding:3rem">` +
    `<h1>${title}</h1><p>You can close this tab and return to the terminal.</p></body>`

/**
 * Listen on `127.0.0.1` for the browser's return. Tries `preferred` first, because OpenAI's example
 * uses 1455, then any free port. Started before the browser opens, as OpenAI's docs require.
 */
export async function listenForCallback(path: string, preferred = 0): Promise<Callback> {
    let finish: (query: URLSearchParams) => void = () => {}
    const query = new Promise<URLSearchParams>((resolve) => {
        finish = resolve
    })
    const server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1")
        if (url.pathname !== path) {
            response.writeHead(404).end()
            return
        }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        response.end(PAGE(url.searchParams.has("error") ? "Sign-in not completed" : "Signed in"))
        finish(url.searchParams)
    })
    const port = await listen(server, preferred)
    return { port, query, close: () => server.close() }
}

function listen(server: Server, preferred: number): Promise<number> {
    return new Promise((resolve, reject) => {
        const tryPort = (port: number) => {
            server.once("error", (error: NodeJS.ErrnoException) => {
                if (port !== 0 && error.code === "EADDRINUSE") tryPort(0)
                else reject(error)
            })
            server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port))
        }
        tryPort(preferred)
    })
}

/** One visible line from the terminal: a code or an address, both single-use and bound to this attempt. */
export async function askLine(
    question: string,
    input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
): Promise<string | undefined> {
    if (input.isTTY !== true) return undefined
    const rl = createInterface({ input, output })
    try {
        const answer = await new Promise<string>((resolve) => rl.question(`${question} `, resolve))
        return answer.trim() === "" ? undefined : answer.trim()
    } finally {
        rl.close()
    }
}

/**
 * The query of a pasted redirect: a whole address, or only its `?…` part. Returns `undefined` for
 * anything else, so a stray paste is refused rather than read as an empty sign-in.
 */
export function pastedQuery(text: string): URLSearchParams | undefined {
    const trimmed = text.trim()
    try {
        const url = new URL(trimmed)
        return url.search === "" ? undefined : url.searchParams
    } catch {
        return trimmed.startsWith("?") || trimmed.includes("code=")
            ? new URLSearchParams(trimmed.replace(/^[^?]*\?/, ""))
            : undefined
    }
}

/** No sign-in arrives forever: five minutes, then a refusal that names the command to run again. */
export function signInTimeout(command: string, ms = 5 * 60_000): Promise<never> {
    return new Promise<never>((_, reject) =>
        setTimeout(
            () =>
                reject(
                    new UsageError({
                        code: "auth_sign_in_timeout",
                        message: "No sign-in arrived within five minutes.",
                        hint: `Run \`${BRAND.slug} ${command}\` again and finish the sign-in in the browser.`,
                    }),
                ),
            ms,
        ).unref(),
    )
}

// ─── OpenRouter ─────────────────────────────────────────────────────────────────────────

export const OPENROUTER_AUTH = {
    authorize: "https://openrouter.ai/auth",
    exchange: "https://openrouter.ai/api/v1/auth/keys",
    keyEnv: "OPENROUTER_API_KEY",
    keysPage: "https://openrouter.ai/settings/keys",
    callbackPath: "/callback",
} as const

export interface PendingOpenRouter {
    readonly url: string
    readonly verifier: string
    /** Absent in paste mode: OpenRouter returns no `state` when it shows the code instead. */
    readonly state?: string
}

/**
 * Start a sign-in. With a callback, OpenRouter redirects there with `code` and `state`; without one
 * (paste mode) it shows the code on the page. Any localhost port is accepted (their docs, 2026-12).
 */
export function beginOpenRouter(
    callbackUrl: string | undefined,
    label?: string,
): PendingOpenRouter {
    const { verifier, challenge } = pkcePair()
    const query = new URLSearchParams({
        code_challenge: challenge,
        code_challenge_method: "S256",
        key_label: label === undefined ? BRAND.name : `${BRAND.name} (${label})`,
    })
    if (callbackUrl === undefined) return { url: `${OPENROUTER_AUTH.authorize}?${query}`, verifier }
    const state = randomToken()
    query.set("callback_url", callbackUrl)
    query.set("state", state)
    return { url: `${OPENROUTER_AUTH.authorize}?${query}`, verifier, state }
}

/** The code a callback carried, after checking it belongs to this attempt. */
export function openRouterCode(pending: PendingOpenRouter, query: URLSearchParams): string {
    if (pending.state !== undefined && query.get("state") !== pending.state)
        throw new UsageError({
            code: "auth_sign_in_mismatch",
            message: "The sign-in callback did not match this attempt.",
            hint: `Start it again with \`${BRAND.slug} auth openrouter login\`.`,
        })
    const code = query.get("code")
    if (code === null || code === "")
        throw new UsageError({
            code: "auth_sign_in_incomplete",
            message: `OpenRouter did not return a code${query.has("error") ? ` (${query.get("error")})` : ""}.`,
            hint: "Nothing was saved. Start the sign-in again and approve it on OpenRouter.",
        })
    return code
}

/** Trade the code for a key on the person's account. The verifier is what makes a stolen code useless. */
export async function exchangeOpenRouter(
    code: string,
    pending: PendingOpenRouter,
    fetch: FetchLike = globalThis.fetch,
): Promise<string> {
    const response = await fetch(OPENROUTER_AUTH.exchange, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            code,
            code_verifier: pending.verifier,
            code_challenge_method: "S256",
        }),
    })
    const text = await response.text().catch(() => "")
    let key: unknown
    try {
        key = (JSON.parse(text) as { key?: unknown }).key
    } catch {
        key = undefined
    }
    if (!response.ok || typeof key !== "string" || key === "")
        throw new UsageError({
            code: "auth_exchange_refused",
            message: `OpenRouter did not issue a key (${response.status}): ${text.slice(0, 200)}`,
            hint: "A code works once and for ten minutes. Start the sign-in again; nothing was saved.",
        })
    return key
}
