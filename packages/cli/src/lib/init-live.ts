/**
 * What `init` does over the network and on disk around its pure flow (decisions 21.1, 21.8, 21.20).
 *
 * `init-flow.ts` decides the questions and may not fetch, read a file or look at the environment, so everything here is
 * what feeds it: the catalogue and what is saved on this machine before the first question, a model listing and a
 * one-turn check while the wizard is open, and the typed keys saved to the machine store after the person confirms.
 * Nothing here runs at boot, and a scripted `init --yes` reaches none of the network.
 */

import { BRAND, CHATGPT_AUTH, planCredentials } from "@dispach/core"
import { bedrockTransport } from "@dispach/model-bedrock"
import { loadCatalogue } from "#lib/catalogue-store"
import {
    CUSTOM_PROVIDER,
    providerFor,
    type QuestionDefaults,
    type RoleAnswer,
    validateAnswer,
} from "#lib/init-flow"
import { detectLocalServers } from "#lib/local-probe"
import { type MeasuredWindow, measuredWindow } from "#lib/measure-window"
import { listModels, type ModelListing } from "#lib/model-list"
import { planCredentialsPath } from "#lib/plan"
import { canonicalName, listSaved, readSavedKey, savedKeySource, saveKey } from "#lib/saved-keys"
import { keyFor, listProvider } from "#lib/serve-auth"
import { type VerifyOutcome, verifyModel } from "#lib/verify-model"

type Env = Readonly<Record<string, string | undefined>>

/**
 * What the pure flow may know about an environment: which names are set, never a value, and the AWS region.
 *
 * Shared by `init` and `serve`'s provisioner, so both name the key variable and the region the process really has.
 */
export function environmentDefaults(env: Env): Pick<QuestionDefaults, "envKeys" | "awsRegion"> {
    const region = [env.AWS_REGION, env.AWS_DEFAULT_REGION].find(
        (value) => value !== undefined && value !== "",
    )
    return {
        envKeys: new Set(
            Object.entries(env)
                .filter(([, value]) => value !== undefined && value !== "")
                .map(([name]) => name),
        ),
        // Checked here because it becomes a question's default, and a default that fails its own question never ends
        // the scripted walk.
        ...(region !== undefined && validateAnswer("region", region).ok
            ? { awsRegion: region.trim() }
            : {}),
    }
}

/**
 * The catalogue and what this machine already has. `live` is a person at a terminal: only then is models.dev asked
 * for a newer catalogue and are the local ports probed. A scripted run reads the vendored snapshot from disk.
 */
export async function initDefaults(
    agentDirBase: string,
    env: Env,
    live: boolean,
): Promise<QuestionDefaults> {
    const [loaded, detected] = await Promise.all([
        loadCatalogue({ refresh: live }),
        live ? detectLocalServers() : Promise.resolve([]),
    ])
    const saved = listSaved(env)
    return {
        agentDirBase,
        catalogue: loaded.catalogue,
        detected,
        saved: new Set(
            saved.filter((entry) => entry.keyEnding !== undefined).map((entry) => entry.name),
        ),
        planSignedIn: saved.some((entry) => entry.accounts.some((account) => account.plan)),
        ...environmentDefaults(env),
    }
}

/** The key a listing or a check sends for a role whose key is not saved: typed, or already in the environment. */
function keyOf(role: RoleAnswer, env: Env): string | undefined {
    if (role.apiKey !== undefined) return role.apiKey
    return role.apiKeyEnv === undefined ? undefined : env[role.apiKeyEnv]
}

/**
 * The key `init` asks the endpoint's window with: the listing's own rule (`keyFor`), so a window the listing could
 * read is one the probe can, and a saved key still goes only to its provider's own endpoint.
 */
export function probeKey(
    role: RoleAnswer,
    defaults: QuestionDefaults,
    env: Env,
): string | undefined {
    const provider = providerFor(role.provider, defaults)
    if (provider === undefined) return undefined
    const key = keyFor(
        provider,
        {
            baseUrl: role.baseUrl,
            apiKey: keyOf(role, env) || undefined,
            credential: role.credential,
        },
        env,
    )
    return typeof key === "string" && key !== "" ? key : undefined
}

/**
 * What a role's *local* server loaded its model with, or undefined for a hosted provider, which is not contacted. A
 * custom endpoint may be either, so it is asked, and answers only when a local server's own route did.
 *
 * The wizard and `POST /v1/provision/verify` ask right after the check loaded the model. Asked later, Ollama may have unloaded it to make room for
 * the fallback, and the answer would be unknown.
 */
export async function localWindow(
    role: RoleAnswer,
    defaults: QuestionDefaults,
    env: Env,
): Promise<MeasuredWindow | undefined> {
    const custom = role.provider === CUSTOM_PROVIDER.id
    if (
        role.baseUrl === undefined ||
        (!custom && providerFor(role.provider, defaults)?.group !== "local")
    )
        return undefined
    const apiKey = probeKey(role, defaults, env)
    const window = await measuredWindow(
        role.baseUrl,
        role.id,
        apiKey === undefined ? {} : { apiKey },
    )
    return custom && window?.server === undefined ? undefined : window
}

/**
 * The wizard's sign-in: `auth <provider> login`, with its lines and its paste prompt routed into the wizard's own
 * frame. Imported here, lazily, because `index.ts` imports `#auth` lazily and a module imported both ways produces a
 * bundle that will not parse.
 */
export async function signIn(
    provider: string,
    io: {
        readonly write: (text: string) => void
        readonly ask: (question: string) => Promise<string | undefined>
    },
    env: Env,
): Promise<number> {
    const { authCommand } = await import("#auth")
    return authCommand({ args: [provider, "login"], env, write: io.write, ask: io.ask })
}

/** The models a role's provider serves, read with the role's own key. Never throws: a failure is a listing. */
export async function listRole(role: RoleAnswer, env: Env): Promise<ModelListing> {
    try {
        return await listing(role, env)
    } catch (error) {
        return {
            ok: false,
            kind: "unreachable",
            reason: error instanceof Error ? error.message : String(error),
            hint: "Type the model id; the check after it says whether it answers.",
        }
    }
}

async function listing(role: RoleAnswer, env: Env): Promise<ModelListing> {
    if (role.plan === true) {
        try {
            const { accessToken } = await planCredentials(planCredentialsPath(env)).token()
            const openai = (await loadCatalogue({ refresh: false })).catalogue.providers.find(
                (provider) => provider.id === "openai",
            )
            return await listModels({
                provider: openai ?? CUSTOM_PROVIDER,
                baseUrl: CHATGPT_AUTH.resource,
                apiKey: accessToken,
            })
        } catch (error) {
            return {
                ok: false,
                kind: "unauthorized",
                reason: error instanceof Error ? error.message : String(error),
                hint: `Sign in again with \`${BRAND.slug} auth openai login\`, or type the model id.`,
            }
        }
    }
    const apiKey = keyOf(role, env)
    if (role.provider === CUSTOM_PROVIDER.id) {
        return listModels({
            provider: CUSTOM_PROVIDER,
            baseUrl: role.baseUrl ?? "",
            ...(apiKey === undefined || apiKey === "" ? {} : { apiKey }),
        })
    }
    const listing = await listProvider(
        role.provider,
        {
            baseUrl: role.baseUrl,
            apiKey: apiKey === "" ? undefined : apiKey,
            credential: role.credential,
            region: role.region,
            profile: role.profile,
        },
        env,
    )
    return (
        listing ?? {
            ok: false,
            kind: "unsupported",
            reason: `${role.provider} is not in the catalogue.`,
            hint: "Type the model id.",
        }
    )
}

/** One short turn with a tool, through the transport `run` would use (21.8). */
export async function verifyRole(role: RoleAnswer, env: Env): Promise<VerifyOutcome> {
    const apiKey = keyOf(role, env)
    return verifyModel({
        role: {
            id: role.id,
            ...(role.api === undefined ? {} : { api: role.api }),
            ...(role.baseUrl === undefined ? {} : { baseUrl: role.baseUrl }),
            ...(role.apiKeyEnv === undefined ? {} : { apiKeyEnv: role.apiKeyEnv }),
            ...(role.credential === undefined ? {} : { credential: role.credential }),
            ...(role.plan === true
                ? { options: { auth: "openai" } }
                : role.region === undefined
                  ? {}
                  : {
                        options: {
                            region: role.region,
                            ...(role.profile === undefined ? {} : { profile: role.profile }),
                        },
                    }),
        },
        env: Object.fromEntries(
            Object.entries({
                ...env,
                ...(role.apiKeyEnv === undefined || apiKey === undefined
                    ? {}
                    : { [role.apiKeyEnv]: apiKey }),
            }).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        transports: { "bedrock-converse": bedrockTransport() },
        credentials: savedKeySource(env),
        ...(role.plan === true
            ? { planCredentials: planCredentials(planCredentialsPath(env)) }
            : {}),
    })
}

/**
 * Save a role's typed key to the machine store and name it in the role instead (21.20).
 *
 * Saved under the provider's id, unless a *different* key is already saved there: replacing it would change the key
 * every other agent on this machine uses, so the new one is saved as `<provider>@<agent>`. The same key again reuses
 * the name it already has.
 */
export async function saveTypedKey(role: RoleAnswer, agent: string, env: Env): Promise<RoleAnswer> {
    if (role.apiKey === undefined || role.apiKeyEnv === undefined) return role
    const base = canonicalName(role.provider)
    const existing = readSavedKey(base, env)
    const name = existing === undefined || existing.key === role.apiKey ? base : `${base}@${agent}`
    if (existing?.key !== role.apiKey)
        await saveKey(name, { key: role.apiKey, keyEnv: role.apiKeyEnv }, env)
    const { apiKey: _key, apiKeyEnv: _env, ...rest } = role
    return { ...rest, credential: name }
}
