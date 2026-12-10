/**
 * Sign in with ChatGPT (decision 18.3): a person's ChatGPT plan pays for their own agent's OpenAI calls.
 *
 * OpenAI documents this for open-source and locally hosted apps (developers.openai.com/siwc). The app
 * registers itself on first sign-in (`client_id=dynamic_agent_client` returns an `oaiapp_…` id that is
 * saved and reused), identifies its machine with a stable opaque host id, and calls the public Responses
 * API with the access token. No client secret exists; nothing here is a key a person typed.
 *
 * **Why a file and not an env var.** Hard rule 10 keeps secrets out of the manifest as env var *names*,
 * which assumes a value that does not change. These tokens rotate: every refresh returns a new refresh
 * token and the old one stops working. So they live in one file in the sandbox at 0600, written
 * atomically, and every refresh holds a lock — two processes racing a rotating token would sign the
 * person out. The manifest names the mechanism (`options.auth: openai`, formerly `chatgpt`) and never holds a value.
 *
 * Core reads and writes the file but never chooses its path, and never touches the network before a
 * model call: the CLI and the server pass the path, and only the first call reads it.
 */

import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto"
import {
    chmodSync,
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from "node:fs"
import { dirname } from "node:path"
import { BRAND } from "../brand.ts"
import { ConfigError, ModelError } from "../errors.ts"
import type { FetchLike } from "./provider.ts"

export const CHATGPT_AUTH = {
    issuer: "https://auth.openai.com",
    authorize: "https://auth.openai.com/api/accounts/authorize",
    token: "https://auth.openai.com/api/accounts/oauth/token",
    discovery: "https://auth.openai.com/.well-known/openid-configuration",
    resource: "https://api.openai.com/v1",
    scopes: [
        "openid",
        "profile",
        "email",
        "offline_access",
        "resource.invoke",
        "chatgpt.tokens.use.direct",
    ],
    dynamicClient: "dynamic_agent_client",
    /** Without this scope a sign-in identifies the person and pays for nothing. */
    planScope: "chatgpt.tokens.use.direct",
    usageUrl: "https://chatgpt.com/settings/usage",
    /** The loopback path OpenAI matches exactly; `/callback` and `localhost` do not match. */
    callbackPath: "/auth/callback",
} as const

/** One signed-in ChatGPT account. Keyed by `sub`: an email is not an identity, per OpenAI's docs. */
export interface PlanAccount {
    readonly sub: string
    readonly email?: string
    /** The issued `oaiapp_…` id, bound to this account and workspace. Never `dynamic_agent_client`. */
    readonly clientId: string
    readonly accessToken: string
    readonly refreshToken: string
    /** Epoch milliseconds. */
    readonly expiresAt: number
    readonly scopes: readonly string[]
    /** Kept for a later sign-in's `id_token_hint`; it may be expired, which is allowed there. */
    readonly idToken: string
    readonly signedInAt: string
    /** OpenAI's guideline: say "You're using your ChatGPT plan" once, at the first plan-backed sign-in. */
    readonly acknowledged?: boolean
}

export interface PlanCredentialFile {
    /**
     * An OpenAI API key saved beside the sign-in (`auth add openai`, decision 21.5). The plan's code
     * never reads it; every writer here spreads the file so that none of them drops it.
     */
    readonly key?: string
    readonly keyEnv?: string
    readonly keySavedAt?: string
    /** `urn:uuid:…`, generated once per sandbox and never derived from anything about the person. */
    readonly hostId: string
    /** The `sub` calls use when a role names no account. */
    readonly active?: string
    readonly accounts: Readonly<Record<string, PlanAccount>>
}

export interface TokenResponse {
    readonly access_token: string
    readonly refresh_token?: string
    readonly id_token?: string
    readonly expires_in?: number
    readonly scope?: string
}

// ─── The file ───────────────────────────────────────────────────────────────────────────

export function readPlanFile(path: string): PlanCredentialFile | undefined {
    if (!existsSync(path)) return undefined
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8")) as PlanCredentialFile
        return typeof parsed.hostId === "string" && typeof parsed.accounts === "object"
            ? parsed
            : undefined
    } catch {
        return undefined
    }
}

/** Atomic and private: a reader never sees half a file, and nobody else can read a whole one. */
export function writePrivateJson(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    chmodSync(temporary, 0o600)
    renameSync(temporary, path)
}

export function writePlanFile(path: string, file: PlanCredentialFile): void {
    writePrivateJson(path, file)
}

/** The file, created with its host id when absent. The host id must exist before the first sign-in. */
export function planFile(path: string): PlanCredentialFile {
    const existing = readPlanFile(path)
    if (existing !== undefined) return existing
    const created: PlanCredentialFile = { hostId: `urn:uuid:${randomUUID()}`, accounts: {} }
    writePlanFile(path, created)
    return created
}

/**
 * Run `work` holding the file's lock. A lock older than 30 s is a process that died holding it, and
 * is broken rather than waited on forever.
 */
export async function withPlanLock<T>(path: string, work: () => Promise<T>): Promise<T> {
    const lock = `${path}.lock`
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const deadline = Date.now() + 15_000
    for (;;) {
        try {
            closeSync(openSync(lock, "wx", 0o600))
            break
        } catch {
            try {
                if (Date.now() - statSync(lock).mtimeMs > 30_000) unlinkSync(lock)
            } catch {
                // Released between the two calls: try again.
            }
            if (Date.now() > deadline)
                throw new ConfigError({
                    code: "plan_credentials_locked",
                    message: `The credential file is locked by another process (${lock}).`,
                    hint: "Another process is refreshing a sign-in or saving a key. If none is running, delete the .lock file beside it.",
                })
            await new Promise((resolve) => setTimeout(resolve, 100))
        }
    }
    try {
        return await work()
    } finally {
        try {
            unlinkSync(lock)
        } catch {
            // Already broken as stale by someone else.
        }
    }
}

// ─── OAuth ──────────────────────────────────────────────────────────────────────────────

function base64url(bytes: Buffer): string {
    return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** A fresh PKCE pair: the verifier stays here, the S256 challenge goes to the browser. */
export function pkcePair(): { readonly verifier: string; readonly challenge: string } {
    const verifier = base64url(randomBytes(32))
    return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) }
}

export function randomToken(): string {
    return base64url(randomBytes(16))
}

export interface AuthorizeParams {
    /** The saved `oaiapp_…` id for a returning account, otherwise `dynamic_agent_client`. */
    readonly clientId: string
    readonly hostId: string
    readonly redirectUri: string
    readonly state: string
    readonly nonce: string
    readonly challenge: string
    /** First registration only: the name the person sees and may edit. */
    readonly agentName?: string
    /** Reauthorization only: the account's last ID token, which may be expired. */
    readonly idTokenHint?: string
    readonly loginHint?: string
}

export function authorizeUrl(params: AuthorizeParams): string {
    const query = new URLSearchParams({
        client_id: params.clientId,
        ext_agent_host_id: params.hostId,
        response_type: "code",
        redirect_uri: params.redirectUri,
        scope: CHATGPT_AUTH.scopes.join(" "),
        resource: CHATGPT_AUTH.resource,
        state: params.state,
        nonce: params.nonce,
        code_challenge: params.challenge,
        code_challenge_method: "S256",
    })
    if (params.agentName !== undefined) query.set("agent_name_hint", params.agentName)
    if (params.idTokenHint !== undefined) query.set("id_token_hint", params.idTokenHint)
    if (params.loginHint !== undefined) query.set("login_hint", params.loginHint)
    return `${CHATGPT_AUTH.authorize}?${query.toString()}`
}

async function tokenRequest(
    form: Record<string, string>,
    fetch: FetchLike,
): Promise<TokenResponse> {
    const response = await fetch(CHATGPT_AUTH.token, {
        method: "POST",
        headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
        },
        body: new URLSearchParams(form).toString(),
    })
    const text = await response.text().catch(() => "")
    if (!response.ok) {
        throw new ModelError({
            status: response.status,
            code: "plan_token_refused",
            message: `OpenAI's sign-in refused the token request (${response.status}): ${text.slice(0, 300)}`,
            hint: `Sign in again with \`${BRAND.slug} auth openai login\`. If it keeps failing, OpenAI's sign-in may be unavailable for this account.`,
            ...(oauthError(text) === undefined ? {} : { detail: oauthError(text) as string }),
        })
    }
    return JSON.parse(text) as TokenResponse
}

function oauthError(body: string): string | undefined {
    try {
        const parsed = JSON.parse(body) as { error?: unknown }
        return typeof parsed.error === "string" ? parsed.error : undefined
    } catch {
        return undefined
    }
}

export function exchangeCode(
    params: {
        readonly clientId: string
        readonly code: string
        readonly verifier: string
        readonly redirectUri: string
    },
    fetch: FetchLike,
): Promise<TokenResponse> {
    return tokenRequest(
        {
            grant_type: "authorization_code",
            client_id: params.clientId,
            code: params.code,
            code_verifier: params.verifier,
            redirect_uri: params.redirectUri,
            resource: CHATGPT_AUTH.resource,
        },
        fetch,
    )
}

/** Claims of a JWT, unverified. Only `verifyIdToken` may turn these into an identity. */
export function jwtClaims(token: string): Record<string, unknown> {
    const payload = token.split(".")[1] ?? ""
    try {
        return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<
            string,
            unknown
        >
    } catch {
        return {}
    }
}

/**
 * Verify an ID token as OpenAI's docs require before using it: signature against the published keys,
 * then issuer, audience, expiry and the nonce this attempt sent.
 */
export async function verifyIdToken(
    idToken: string,
    expected: { readonly clientId: string; readonly nonce: string },
    fetch: FetchLike,
): Promise<Record<string, unknown>> {
    const refuse = (why: string) =>
        new ConfigError({
            code: "plan_id_token_invalid",
            message: `The ChatGPT sign-in returned an ID token that did not verify: ${why}.`,
            hint: `Sign in again with \`${BRAND.slug} auth openai login\`. Nothing was saved.`,
        })
    const [head, body, signature] = idToken.split(".")
    if (head === undefined || body === undefined || signature === undefined)
        throw refuse("not a JWT")
    const header = JSON.parse(Buffer.from(head, "base64url").toString("utf8")) as {
        kid?: string
        alg?: string
    }
    if (header.alg !== "RS256") throw refuse(`unexpected algorithm ${header.alg}`)
    const discovery = (await (await fetch(CHATGPT_AUTH.discovery)).json()) as { jwks_uri?: string }
    if (discovery.jwks_uri === undefined) throw refuse("no jwks_uri in OpenAI's discovery document")
    const jwks = (await (await fetch(discovery.jwks_uri)).json()) as {
        keys?: (Record<string, unknown> & { kid?: string })[]
    }
    const jwk = jwks.keys?.find((key) => key.kid === header.kid)
    if (jwk === undefined) throw refuse(`no published key with kid ${header.kid}`)
    const key = createPublicKey({ key: jwk as never, format: "jwk" })
    const valid = verify(
        "RSA-SHA256",
        Buffer.from(`${head}.${body}`),
        key,
        Buffer.from(signature, "base64url"),
    )
    if (!valid) throw refuse("bad signature")
    const claims = jwtClaims(idToken)
    if (claims.iss !== CHATGPT_AUTH.issuer) throw refuse(`issuer ${String(claims.iss)}`)
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!audience.includes(expected.clientId)) throw refuse("audience is not this app's client id")
    if (typeof claims.exp !== "number" || claims.exp * 1000 < Date.now()) throw refuse("expired")
    if (claims.nonce !== expected.nonce) throw refuse("nonce does not match this sign-in")
    if (typeof claims.sub !== "string") throw refuse("no subject")
    return claims
}

/** The account a verified sign-in produced. */
export function accountFrom(
    tokens: TokenResponse,
    claims: Record<string, unknown>,
    clientId: string,
    now = Date.now(),
): PlanAccount {
    if (tokens.refresh_token === undefined)
        throw new ConfigError({
            code: "plan_refresh_token_missing",
            message:
                "The ChatGPT sign-in returned no refresh token, so it would stop working within an hour.",
            hint: `Sign in again with \`${BRAND.slug} auth openai login\` and allow offline access.`,
        })
    return {
        sub: String(claims.sub),
        ...(typeof claims.email === "string" ? { email: claims.email } : {}),
        clientId,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: now + (tokens.expires_in ?? 3600) * 1000,
        scopes: (tokens.scope ?? "").split(" ").filter(Boolean),
        idToken: tokens.id_token ?? "",
        signedInAt: new Date(now).toISOString(),
    }
}

/** OpenAI's terminal refresh errors: the sign-in is gone and only a new one helps. */
const SIGNED_OUT = new Set([
    "invalid_grant",
    "invalid_refresh_token",
    "token_expired",
    "refresh_token_expired",
    "refresh_token_invalidated",
    "refresh_token_reused",
])

/** Refresh margin: a call never starts on a token that expires mid-stream. */
const REFRESH_SKEW_MS = 5 * 60_000

export function planUnavailable(message: string, hint: string, status = 401): ModelError {
    return new ModelError({ status, code: "model_plan_unavailable", message, hint })
}

/** What a transport asks for: a current access token, refreshed and saved when it was close to expiry. */
export interface PlanCredentials {
    token(
        account?: string,
    ): Promise<{ readonly accessToken: string; readonly account: PlanAccount }>
}

export function planCredentials(
    path: string,
    fetch: FetchLike = globalThis.fetch,
): PlanCredentials {
    const signIn = `\`${BRAND.slug} auth openai login\``
    const pick = (file: PlanCredentialFile | undefined, wanted?: string): PlanAccount => {
        const accounts = Object.values(file?.accounts ?? {})
        const account =
            wanted === undefined
                ? (file?.accounts[file.active ?? ""] ??
                  (accounts.length === 1 ? accounts[0] : undefined))
                : accounts.find((a) => a.sub === wanted || a.email === wanted)
        if (account === undefined)
            throw planUnavailable(
                wanted === undefined
                    ? "No ChatGPT account is signed in on this machine."
                    : `No signed-in ChatGPT account matches "${wanted}".`,
                `Run ${signIn}. Until then a role on the ChatGPT plan fails over to its fallbacks, if it has any.`,
            )
        if (!account.scopes.includes(CHATGPT_AUTH.planScope))
            throw planUnavailable(
                `ChatGPT plan usage was not granted when ${account.email ?? account.sub} signed in.`,
                `Run ${signIn} again and allow plan usage.`,
                403,
            )
        return account
    }
    return {
        async token(wanted) {
            const current = pick(readPlanFile(path), wanted)
            if (current.expiresAt - Date.now() > REFRESH_SKEW_MS)
                return { accessToken: current.accessToken, account: current }
            return withPlanLock(path, async () => {
                // Another process may have refreshed while this one waited for the lock.
                const file = readPlanFile(path) ?? planFile(path)
                const latest = pick(file, wanted)
                if (latest.expiresAt - Date.now() > REFRESH_SKEW_MS)
                    return { accessToken: latest.accessToken, account: latest }
                let tokens: TokenResponse
                try {
                    tokens = await tokenRequest(
                        {
                            grant_type: "refresh_token",
                            client_id: latest.clientId,
                            refresh_token: latest.refreshToken,
                            resource: CHATGPT_AUTH.resource,
                        },
                        fetch,
                    )
                } catch (error) {
                    const code = error instanceof ModelError ? error.detail : undefined
                    if (code !== undefined && SIGNED_OUT.has(code)) {
                        const { [latest.sub]: _gone, ...rest } = file.accounts
                        writePlanFile(path, { ...file, accounts: rest })
                        throw planUnavailable(
                            `The ChatGPT sign-in for ${latest.email ?? latest.sub} has ended (${code}).`,
                            `Run ${signIn} again.`,
                        )
                    }
                    throw error
                }
                const refreshed: PlanAccount = {
                    ...latest,
                    accessToken: tokens.access_token,
                    // Rotation: the replacement is the only one that works from now on.
                    refreshToken: tokens.refresh_token ?? latest.refreshToken,
                    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
                    ...(tokens.scope === undefined
                        ? {}
                        : { scopes: tokens.scope.split(" ").filter(Boolean) }),
                    ...(tokens.id_token === undefined ? {} : { idToken: tokens.id_token }),
                }
                writePlanFile(path, {
                    ...file,
                    accounts: { ...file.accounts, [latest.sub]: refreshed },
                })
                return { accessToken: refreshed.accessToken, account: refreshed }
            })
        },
    }
}

/** Revoke a refresh token remotely. `false` when revocation was not confirmed; the caller says so. */
export async function revokePlanAccount(account: PlanAccount, fetch: FetchLike): Promise<boolean> {
    try {
        const discovery = (await (await fetch(CHATGPT_AUTH.discovery)).json()) as {
            revocation_endpoint?: string
        }
        if (discovery.revocation_endpoint === undefined) return false
        const response = await fetch(discovery.revocation_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                token: account.refreshToken,
                token_type_hint: "refresh_token",
                client_id: account.clientId,
            }).toString(),
        })
        return response.ok
    } catch {
        return false
    }
}

// ─── One sign-in, start to finish ───────────────────────────────────────────────────────

/** What a sign-in in progress must remember between opening the browser and the callback. */
export interface PendingPlanSignIn {
    readonly url: string
    readonly state: string
    readonly nonce: string
    readonly verifier: string
    readonly redirectUri: string
    /** The client id the authorize URL carried: an issued one for a returning account. */
    readonly clientId: string
}

/**
 * Start a sign-in. `redirectUri` is `http://127.0.0.1:<port>/auth/callback` on a listener the caller
 * has already started — OpenAI says to listen before opening the browser. A returning account (the
 * active one) reauthorizes with its issued client id; a first sign-in registers this app by name.
 */
export function beginPlanSignIn(path: string, redirectUri: string): PendingPlanSignIn {
    const file = planFile(path)
    const returning = file.active === undefined ? undefined : file.accounts[file.active]
    const { verifier, challenge } = pkcePair()
    const state = randomToken()
    const nonce = randomToken()
    const clientId = returning?.clientId ?? CHATGPT_AUTH.dynamicClient
    const url = authorizeUrl({
        clientId,
        hostId: file.hostId,
        redirectUri,
        state,
        nonce,
        challenge,
        ...(returning === undefined
            ? { agentName: BRAND.name }
            : {
                  ...(returning.idToken === "" ? {} : { idTokenHint: returning.idToken }),
                  ...(returning.email === undefined ? {} : { loginHint: returning.email }),
              }),
    })
    return { url, state, nonce, verifier, redirectUri, clientId }
}

/**
 * Finish a sign-in from the callback's query: check `state`, exchange the code, verify the ID token,
 * and save the account as the active one. Throws, saving nothing, on any mismatch.
 */
export async function completePlanSignIn(
    path: string,
    pending: PendingPlanSignIn,
    query: URLSearchParams,
    fetch: FetchLike = globalThis.fetch,
): Promise<PlanAccount> {
    const refuse = (message: string, hint: string) =>
        new ConfigError({ code: "plan_sign_in_failed", message, hint })
    if (query.get("state") !== pending.state)
        throw refuse("The sign-in callback did not match this attempt.", "Start the sign-in again.")
    const denied = query.get("error")
    if (denied !== null)
        throw refuse(
            `ChatGPT sign-in was not completed (${denied}).`,
            "Nothing was saved. Start the sign-in again to connect an account.",
        )
    const code = query.get("code")
    if (code === null)
        throw refuse("The sign-in callback carried no code.", "Start the sign-in again.")
    // A new registration names the issued client id in the callback; a returning one keeps its own,
    // and a callback naming a different one is refused, as OpenAI's docs say.
    const issued = query.get("client_id")
    let clientId = pending.clientId
    if (pending.clientId === CHATGPT_AUTH.dynamicClient) {
        if (issued === null || issued === CHATGPT_AUTH.dynamicClient)
            throw refuse(
                "OpenAI did not issue a client id for this app, so the registration is incomplete.",
                "Start the sign-in again.",
            )
        clientId = issued
    } else if (issued !== null && issued !== pending.clientId) {
        throw refuse(
            "The sign-in callback named a different app registration than the one that started it.",
            "Start the sign-in again.",
        )
    }
    const tokens = await exchangeCode(
        { clientId, code, verifier: pending.verifier, redirectUri: pending.redirectUri },
        fetch,
    )
    if (tokens.id_token === undefined)
        throw refuse("The sign-in returned no ID token.", "Start the sign-in again.")
    const claims = await verifyIdToken(tokens.id_token, { clientId, nonce: pending.nonce }, fetch)
    const account = accountFrom(tokens, claims, clientId)
    return withPlanLock(path, async () => {
        const file = planFile(path)
        const previous = file.accounts[account.sub]
        const saved: PlanAccount =
            previous?.acknowledged === true ? { ...account, acknowledged: true } : account
        writePlanFile(path, {
            ...file,
            active: saved.sub,
            accounts: { ...file.accounts, [saved.sub]: saved },
        })
        return saved
    })
}

/** Mark the first-use notice as shown for an account. */
export function acknowledgePlan(path: string, sub: string): void {
    const file = readPlanFile(path)
    const account = file?.accounts[sub]
    if (file === undefined || account === undefined) return
    writePlanFile(path, {
        ...file,
        accounts: { ...file.accounts, [sub]: { ...account, acknowledged: true } },
    })
}

/** Remove an account locally, after trying to revoke it remotely. Returns whether revocation was confirmed. */
export async function signOutPlan(
    path: string,
    sub: string,
    fetch: FetchLike = globalThis.fetch,
): Promise<boolean | undefined> {
    const account = readPlanFile(path)?.accounts[sub]
    if (account === undefined) return undefined
    const revoked = await revokePlanAccount(account, fetch)
    await withPlanLock(path, async () => {
        // Spread, not rebuilt: the file may also hold an API key (`auth add openai`, decision 21.5),
        // and signing out of the plan must not forget it.
        const { active, ...file } = planFile(path)
        const { [sub]: _gone, ...rest } = file.accounts
        const remaining = Object.keys(rest)
        writePlanFile(path, {
            ...file,
            accounts: rest,
            ...(active === sub
                ? remaining[0] === undefined
                    ? {}
                    : { active: remaining[0] }
                : active === undefined
                  ? {}
                  : { active }),
        })
    })
    return revoked
}
