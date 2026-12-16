/**
 * What `serve` injects for the onboarding routes (decisions 21.2, 21.3): the provider catalogue, a
 * live model listing, and the OpenRouter sign-in. The server owns the routes and their loopback gate;
 * this module owns where keys live, so the console and `auth` save to the same file.
 */

import type { FetchLike } from "@dispach/core"
import { listBedrockModels } from "@dispach/model-bedrock"
import type { KeySignInOption, ModelListingWire, ProvidersOption } from "@dispach/server"
import { type CatalogueProvider, keyEnvFor, providerById } from "#lib/catalogue"
import { loadCatalogue } from "#lib/catalogue-store"
import { filterListed, listModels, type ModelListing } from "#lib/model-list"
import { keyEnding, readSavedKey, removeKey, saveKey } from "#lib/saved-keys"
import { beginOpenRouter, exchangeOpenRouter, OPENROUTER_AUTH, openRouterCode } from "#lib/sign-in"

type Env = Readonly<Record<string, string | undefined>>

/** The sign-in the console starts; the key is saved as `openrouter`, where `auth openrouter login` saves it. */
export function openRouterSignIn(env: Env, fetch?: FetchLike): KeySignInOption {
    return {
        begin(callbackUrl) {
            const pending = beginOpenRouter(callbackUrl)
            return {
                url: pending.url,
                async complete(query) {
                    const key = await exchangeOpenRouter(
                        openRouterCode(pending, query),
                        pending,
                        fetch,
                    )
                    await saveKey("openrouter", { key, keyEnv: OPENROUTER_AUTH.keyEnv }, env)
                    return { saved: "openrouter" }
                },
            }
        },
        status() {
            const saved = readSavedKey("openrouter", env)
            return saved === undefined
                ? { saved: false }
                : { saved: true, keyEnding: keyEnding(saved.key) }
        },
        logout: () => removeKey("openrouter", env),
    }
}

const SIGN_IN: Readonly<Record<string, "openai" | "openrouter">> = {
    openai: "openai",
    openrouter: "openrouter",
}

export function providersRoutes(env: Env, fetch?: typeof globalThis.fetch): ProvidersOption {
    return {
        async list() {
            const { catalogue } = await loadCatalogue({ refresh: false })
            return catalogue.providers.map((provider) => ({
                id: provider.id,
                name: provider.name,
                group: provider.group,
                transport: provider.transport,
                baseUrl: provider.baseUrl,
                ...(provider.keyEnv === undefined ? {} : { keyEnv: provider.keyEnv }),
                keyless: provider.keyless,
                ...(SIGN_IN[provider.id] === undefined ? {} : { signIn: SIGN_IN[provider.id] }),
                ...(provider.doc === undefined ? {} : { doc: provider.doc }),
            }))
        },
        async models(id, request) {
            const listing = await listProvider(id, request, env, fetch)
            return listing === undefined ? undefined : listingWire(listing)
        },
    }
}

/** A listing as the wire carries it: each model a plain record. */
export function listingWire(listing: ModelListing): ModelListingWire {
    return listing.ok
        ? { ...listing, models: listing.models.map((model) => ({ ...model })) }
        : listing
}

/** A provider's live listing with the key `keyFor` picks; `undefined` when no provider has that id. */
export async function listProvider(
    id: string,
    request: {
        readonly baseUrl?: string | undefined
        readonly apiKey?: string | undefined
        readonly credential?: string | undefined
        readonly region?: string | undefined
        readonly profile?: string | undefined
    },
    env: Env,
    fetch?: typeof globalThis.fetch,
): Promise<ModelListing | undefined> {
    const { catalogue } = await loadCatalogue({ refresh: false })
    const provider = providerById(catalogue, id)
    if (provider === undefined) return undefined
    const key = keyFor(provider, request, env)
    if (typeof key === "object") return key
    if (provider.lister === "bedrock") return bedrockListing(provider, request, key)
    return listModels({
        provider,
        baseUrl: request.baseUrl ?? provider.baseUrl,
        ...(key === undefined ? {} : { apiKey: key }),
        ...(fetch === undefined ? {} : { fetch }),
    })
}

/** The body's key, a named saved credential, the provider's own saved one, or its variable — in that order. */
export function keyFor(
    provider: CatalogueProvider,
    request: {
        readonly apiKey?: string | undefined
        readonly credential?: string | undefined
        readonly baseUrl?: string | undefined
    },
    env: Env,
): string | undefined | Extract<ModelListing, { ok: false }> {
    if (request.apiKey !== undefined) return request.apiKey
    // A saved or ambient key goes only to the endpoint the catalogue names for it. Paired with a
    // caller's own baseUrl it would send this machine's key wherever the request pointed.
    const elsewhere = request.baseUrl !== undefined && request.baseUrl !== provider.baseUrl
    if (elsewhere && request.credential !== undefined)
        return {
            ok: false,
            kind: "refused",
            reason: "A saved credential is sent only to its provider's own endpoint.",
            hint: "For another endpoint, send its key in apiKey; it is used for this request only.",
        }
    if (elsewhere) return undefined
    if (request.credential !== undefined) {
        let saved: { key: string } | undefined
        try {
            saved = readSavedKey(request.credential, env)
        } catch {
            saved = undefined
        }
        if (saved !== undefined) return saved.key
        return {
            ok: false,
            kind: "refused",
            reason: `No saved credential called "${request.credential}".`,
            hint: "`auth list` names the saved ones; `auth add <provider>` saves one.",
        }
    }
    const name = keyEnvFor(provider, (candidate) => (env[candidate] ?? "") !== "")
    return readSavedKey(provider.id, env)?.key ?? (name === undefined ? undefined : env[name])
}

async function bedrockListing(
    provider: CatalogueProvider,
    request: { readonly region?: string | undefined; readonly profile?: string | undefined },
    bearerToken: string | undefined,
): Promise<ModelListing> {
    if (request.region === undefined)
        return {
            ok: false,
            kind: "unsupported",
            reason: "Bedrock lists models per region.",
            hint: 'Send { "region": "eu-west-2" }, and "profile" for a named AWS profile.',
        }
    try {
        const models = await listBedrockModels({
            region: request.region,
            ...(request.profile === undefined ? {} : { profile: request.profile }),
            ...(bearerToken === undefined ? {} : { bearerToken }),
        })
        // The HTTP listings' own rule: a profile whose model this region does not list arrives with no modality.
        return { ok: true, ...filterListed(models, provider.models) }
    } catch (error) {
        return {
            ok: false,
            kind: "refused",
            reason: `Bedrock refused the listing in ${request.region}: ${error instanceof Error ? error.message : String(error)}`,
            hint: "Check the AWS credentials this server runs with, or save a Bedrock API key with `auth bedrock --api-key`.",
        }
    }
}
