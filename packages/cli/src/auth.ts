/**
 * `auth`: the credentials this machine's agents can use (decisions 18.3, 21.3–21.7).
 *
 *   auth [list]                         what is saved
 *   auth add <provider> [--label l]     save an API key, typed at a hidden prompt
 *   auth remove <provider>[@label]      forget one
 *   auth openai login|logout|status     Sign in with ChatGPT (`chatgpt` is the older name)
 *   auth openrouter login|logout|status a sign-in that creates a key on the person's account
 *   auth bedrock [--region r] [--profile p] [--api-key]
 *
 * Keys land in `<stateDir>/credentials/<name>.json` at 0600 (`lib/saved-keys.ts`); a manifest names
 * one with `credential: <name>`. A key never arrives through an argument or a pipe: an argument is in
 * shell history and in `ps`, and a pipe is a secret nobody watched arrive.
 *
 * Only sign-ins a provider allows other apps to offer exist here (21.3). Claude Pro/Max and Gemini's
 * consumer logins are refused by their owners' terms, so those providers take an API key.
 */

import {
    acknowledgePlan,
    BRAND,
    beginPlanSignIn,
    CHATGPT_AUTH,
    completePlanSignIn,
    type FetchLike,
    planCredentials,
    readPlanFile,
    signOutPlan,
} from "@dispach/core"
import { listBedrockModels } from "@dispach/model-bedrock"
import { UsageError } from "#lib/args"
import { openInBrowser, openMessage } from "#lib/browser"
import { type CatalogueProvider, providerById } from "#lib/catalogue"
import { loadCatalogue } from "#lib/catalogue-store"
import { askSecret } from "#lib/confirm"
import { listModels } from "#lib/model-list"
import { planCredentialsPath } from "#lib/plan"
import {
    canonicalName,
    keyEnding,
    listSaved,
    readSavedKey,
    removeKey,
    saveKey,
} from "#lib/saved-keys"
import {
    askLine,
    beginOpenRouter,
    canUseLoopback,
    exchangeOpenRouter,
    listenForCallback,
    OPENROUTER_AUTH,
    openRouterCode,
    pastedQuery,
    signInTimeout,
} from "#lib/sign-in"

/** The port OpenAI's own example uses; any free one works when it is taken. */
const PREFERRED_PORT = 1455

type Env = Readonly<Record<string, string | undefined>>

export interface AuthOptions {
    /** The positionals after `auth`. */
    readonly args: readonly string[]
    readonly label?: string
    /** No browser on this machine: paste the code or the address back instead. */
    readonly device?: boolean
    readonly region?: string
    readonly profile?: string
    /** `auth bedrock --api-key`: save a Bedrock API key rather than check the AWS chain. */
    readonly apiKey?: boolean
    readonly noOpen?: boolean
    readonly json?: boolean
    readonly env?: Env
    readonly write?: (text: string) => void
    /** Test seams. */
    readonly fetch?: FetchLike
    readonly askKey?: (question: string) => Promise<string | undefined>
    /**
     * Where a pasted redirect or code is read from. The terminal's readline by default; the init wizard passes its own
     * field, because readline under Ink fights it for stdin.
     */
    readonly ask?: (question: string) => Promise<string | undefined>
    readonly listBedrock?: typeof listBedrockModels
}

export async function authCommand(options: AuthOptions): Promise<number> {
    const write = options.write ?? ((text: string) => process.stdout.write(text))
    const env = options.env ?? process.env
    const [first = "list", second] = options.args
    switch (first) {
        case "list":
            return list(env, options.json === true, write)
        case "add":
            return add(required(second, "add"), options, env, write)
        case "remove":
            return remove(required(second, "remove"), options, env, write)
    }
    const provider = canonicalName(first)
    if (provider === "amazon-bedrock") return bedrock(options, env, write)
    const action = second ?? "status"
    if (!["login", "logout", "status"].includes(action))
        throw new UsageError({
            code: "auth_action_unknown",
            message: `Unknown action "${action}".`,
            hint: `Use \`${BRAND.slug} auth ${first} login\`, \`logout\` or \`status\`.`,
        })
    if (provider === "openai") {
        const path = planCredentialsPath(env)
        if (action === "login") return openaiLogin(path, options, env, write)
        if (action === "logout") return openaiLogout(path, write)
        return openaiStatus(path, options, env, write)
    }
    if (provider === "openrouter") {
        if (action === "login") return openRouterLogin(options, env, write)
        if (action === "logout")
            return remove(withLabel("openrouter", options.label), options, env, write)
        return keyStatus(withLabel("openrouter", options.label), options, env, write)
    }
    if (action === "status")
        return keyStatus(withLabel(provider, options.label), options, env, write)
    throw new UsageError({
        code: "auth_provider_no_sign_in",
        message: `${first} has no sign-in here.`,
        hint: `Save its API key with \`${BRAND.slug} auth add ${first}\`. Sign-ins exist only for openai and openrouter: Claude and Gemini subscriptions may not be used by other apps.`,
    })
}

function required(value: string | undefined, verb: string): string {
    if (value !== undefined && value !== "") return value
    throw new UsageError({
        code: "auth_provider_missing",
        message: `\`auth ${verb}\` needs a provider.`,
        hint: `For example \`${BRAND.slug} auth ${verb} openrouter\`. \`${BRAND.slug} auth list\` shows what is saved.`,
    })
}

function withLabel(provider: string, label: string | undefined): string {
    return label === undefined ? provider : `${provider}@${label}`
}

// ─── Saved keys ─────────────────────────────────────────────────────────────────────────

function list(env: Env, json: boolean, write: (text: string) => void): number {
    const saved = listSaved(env)
    if (json) {
        write(`${JSON.stringify({ credentials: saved }, null, 2)}\n`)
        return 0
    }
    if (saved.length === 0) {
        write(
            `Nothing saved. Save a key with \`${BRAND.slug} auth add <provider>\`, or sign in with \`${BRAND.slug} auth openai login\`.\n`,
        )
        return 0
    }
    const width = Math.max(...saved.map((entry) => entry.name.length))
    for (const entry of saved) {
        const parts = [
            ...(entry.keyEnding === undefined ? [] : [`key ${entry.keyEnding} (${entry.keyEnv})`]),
            ...entry.accounts.map(
                (account) =>
                    `signed in as ${account.account}${account.plan ? "" : " (plan usage not granted)"}`,
            ),
        ]
        write(`${entry.name.padEnd(width)}  ${parts.join(" · ")}\n`)
    }
    write(`\nUse one from an agent with \`credential: <name>\` on a model role.\n`)
    return 0
}

/** The catalogue row a key is for. Refuses an unknown provider rather than guessing its variable. */
async function catalogueProvider(id: string): Promise<CatalogueProvider> {
    const { catalogue } = await loadCatalogue({ refresh: false })
    const provider = providerById(catalogue, id)
    if (provider !== undefined) return provider
    throw new UsageError({
        code: "auth_provider_unknown",
        message: `No provider called "${id}".`,
        hint: "Use a provider id from models.dev (openrouter, anthropic, deepseek, groq…). For an endpoint of your own, put its key in the agent's .env and name it with apiKeyEnv.",
    })
}

/** The variable a transport reads this provider's key under. */
function keyEnvFor(provider: CatalogueProvider): string {
    return provider.keyEnv ?? `${provider.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`
}

async function add(
    target: string,
    options: AuthOptions,
    env: Env,
    write: (text: string) => void,
): Promise<number> {
    const [id = "", inlineLabel] = canonicalName(target).split("@")
    const name = withLabel(id, options.label ?? inlineLabel)
    const provider = await catalogueProvider(id)
    const keyEnv = keyEnvFor(provider)
    const ask = options.askKey ?? ((question: string) => askSecret(question))
    const key = await ask(`${provider.name} API key (${keyEnv}):`)
    if (key === undefined || key.trim() === "") {
        write(
            `Nothing saved: a key is typed at a terminal, never piped or passed as an argument. For a script, put ${keyEnv} in the agent's .env instead.\n`,
        )
        return 1
    }
    const checked = await checkKey(provider, key.trim(), options, env)
    if (checked.refused !== undefined) {
        write(`Not saved: ${checked.refused}\n`)
        return 1
    }
    const path = await saveKey(name, { key: key.trim(), keyEnv }, env)
    write(`${checked.note}Saved ${name} (${keyEnding(key.trim())}) to ${path}.\n`)
    write(usageSnippet(name, provider))
    return 0
}

/**
 * One listing call with the key, so a typo is caught now rather than at an agent's first turn.
 * Only a refusal blocks the save; an unreachable endpoint is reported and the key kept.
 */
async function checkKey(
    provider: CatalogueProvider,
    key: string,
    options: AuthOptions,
    env: Env,
): Promise<{ readonly note: string; readonly refused?: string }> {
    if (provider.lister === "bedrock") {
        const region = regionOf(options, env)
        if (region === undefined) return { note: "Not checked: no --region given.\n" }
        try {
            const models = await (options.listBedrock ?? listBedrockModels)({
                region,
                bearerToken: key,
            })
            return { note: `Bedrock accepted the key: ${models.length} models in ${region}.\n` }
        } catch (error) {
            return { note: "", refused: `Bedrock refused the key in ${region}: ${message(error)}` }
        }
    }
    const listing = await listModels({
        provider,
        baseUrl: provider.baseUrl,
        apiKey: key,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch as typeof fetch }),
    })
    if (listing.ok)
        return { note: `${provider.name} accepted the key: ${listing.models.length} models.\n` }
    if (listing.kind === "unauthorized")
        return { note: "", refused: `${listing.reason} ${listing.hint}` }
    return { note: `Not checked: ${listing.reason}\n` }
}

function usageSnippet(name: string, provider: CatalogueProvider): string {
    return `\nUse it from an agent:\n  model:\n    main:\n      id: <a model>\n${
        provider.transport === "chat-completions"
            ? `      baseUrl: ${provider.baseUrl}\n`
            : `      api: ${provider.transport}\n`
    }      credential: ${name}\n`
}

async function remove(
    target: string,
    options: AuthOptions,
    env: Env,
    write: (text: string) => void,
): Promise<number> {
    const name = canonicalName(
        options.label === undefined || target.includes("@") ? target : `${target}@${options.label}`,
    )
    const removed = await removeKey(name, env)
    write(
        removed
            ? `Forgot the key saved as ${name}.${name.startsWith("openrouter") ? ` It still exists on OpenRouter; revoke it at ${OPENROUTER_AUTH.keysPage}.` : ""}\n`
            : `No key is saved as ${name}.\n`,
    )
    return 0
}

function keyStatus(
    name: string,
    options: AuthOptions,
    env: Env,
    write: (text: string) => void,
): number {
    const saved = readSavedKey(name, env)
    if (options.json === true) {
        write(
            `${JSON.stringify({ name, saved: saved !== undefined, ...(saved === undefined ? {} : { keyEnding: keyEnding(saved.key), keyEnv: saved.keyEnv }) }, null, 2)}\n`,
        )
        return 0
    }
    write(
        saved === undefined
            ? `No key saved as ${name}. Run \`${BRAND.slug} auth ${name.startsWith("openrouter") ? "openrouter login" : `add ${name.split("@")[0]}`}\`.\n`
            : `${name}: key ${keyEnding(saved.key)} (${saved.keyEnv})\n`,
    )
    return 0
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

// ─── A browser round trip ───────────────────────────────────────────────────────────────

/**
 * Open `url` and wait for the browser's return, or — with no browser that can reach this machine —
 * for the person to paste it. The loopback listener runs in both cases, so whichever comes first wins.
 */
async function roundTrip(
    url: string,
    options: AuthOptions,
    env: Env,
    write: (text: string) => void,
    paste:
        | {
              readonly question: string
              readonly parse: (text: string) => URLSearchParams | undefined
          }
        | undefined,
    command: string,
): Promise<URLSearchParams> {
    const pasting = paste !== undefined && (options.device === true || !canUseLoopback(env))
    if (pasting) {
        write(`Open this in a browser on any machine:\n  ${url}\n\n`)
        const pasted = (options.ask ?? askLine)(paste.question).then((text) => {
            const query = text === undefined ? undefined : paste.parse(text)
            if (query !== undefined) return query
            throw new UsageError({
                code: "auth_paste_invalid",
                message:
                    text === undefined
                        ? "Nothing was pasted, and pasting needs a terminal."
                        : "That is not what the sign-in returned.",
                hint: `Run \`${BRAND.slug} ${command}\` again from a terminal and paste exactly what the page gives you.`,
            })
        })
        return pasted
    }
    const opened = await openInBrowser(url, {
        isTty: process.stdout.isTTY === true,
        ...(options.noOpen === undefined ? {} : { noOpen: options.noOpen }),
    })
    write(`${openMessage(url, opened)}\n`)
    return new Promise<never>(() => {})
}

// ─── OpenAI (Sign in with ChatGPT) ──────────────────────────────────────────────────────

async function openaiLogin(
    path: string,
    options: AuthOptions,
    env: Env,
    write: (text: string) => void,
): Promise<number> {
    const callback = await listenForCallback(CHATGPT_AUTH.callbackPath, PREFERRED_PORT)
    const redirectUri = `http://127.0.0.1:${callback.port}${CHATGPT_AUTH.callbackPath}`
    const pending = beginPlanSignIn(path, redirectUri)
    write("Continue with ChatGPT in your browser.\n")
    try {
        const query = await Promise.race([
            callback.query,
            roundTrip(
                pending.url,
                options,
                env,
                write,
                {
                    question: `After approving, the browser tries to open ${redirectUri}… and fails.\nPaste that whole address here:`,
                    parse: pastedQuery,
                },
                "auth openai login",
            ),
            signInTimeout("auth openai login"),
        ])
        const account = await completePlanSignIn(path, pending, query)
        write(`Signed in as ${account.email ?? account.sub}.\n`)
        if (!account.scopes.includes(CHATGPT_AUTH.planScope)) {
            write(
                "ChatGPT plan usage was not granted, so this sign-in pays for nothing. Run login again and allow it.\n",
            )
            return 1
        }
        if (account.acknowledged !== true) {
            // OpenAI's first-use notice, shown once per account.
            write(
                "\nYou're using your ChatGPT plan\n" +
                    "Eligible requests from your agents use your ChatGPT plan, only for turns you start on this machine.\n" +
                    `Manage it in ChatGPT settings: ${CHATGPT_AUTH.usageUrl}\n`,
            )
            acknowledgePlan(path, account.sub)
        }
        write(
            `\nUse it from an agent with:\n  model:\n    main:\n      id: <a model \`${BRAND.slug} auth openai status\` lists>\n      api: openai-responses\n      options: { auth: openai }\n`,
        )
        return 0
    } finally {
        callback.close()
    }
}

async function openaiLogout(path: string, write: (text: string) => void): Promise<number> {
    const file = readPlanFile(path)
    const sub = file?.active ?? Object.keys(file?.accounts ?? {})[0]
    if (sub === undefined) {
        write("No ChatGPT account is signed in.\n")
        return 0
    }
    const email = file?.accounts[sub]?.email ?? sub
    const revoked = await signOutPlan(path, sub)
    write(
        revoked === true
            ? `Signed out ${email}.\n`
            : `Signed out ${email} on this machine. OpenAI did not confirm revoking the sign-in; disconnect ${BRAND.name} in ChatGPT's settings to be sure.\n`,
    )
    return 0
}

async function openaiStatus(
    path: string,
    options: AuthOptions,
    env: Env,
    write: (text: string) => void,
): Promise<number> {
    const file = readPlanFile(path)
    const accounts = Object.values(file?.accounts ?? {}).map((account) => ({
        account: account.email ?? account.sub,
        active: account.sub === file?.active,
        plan: account.scopes.includes(CHATGPT_AUTH.planScope),
        signedInAt: account.signedInAt,
    }))
    const key = readSavedKey("openai", env)
    const models = accounts.some((entry) => entry.plan)
        ? await planModels(path, options)
        : undefined
    if (options.json === true) {
        write(
            `${JSON.stringify(
                {
                    accounts,
                    ...(key === undefined
                        ? {}
                        : { key: { keyEnding: keyEnding(key.key), keyEnv: key.keyEnv } }),
                    ...(models === undefined
                        ? {}
                        : models.ok
                          ? { models: models.ids }
                          : { modelsError: models.error }),
                },
                null,
                2,
            )}\n`,
        )
        return 0
    }
    if (accounts.length === 0) write(`Not signed in. Run \`${BRAND.slug} auth openai login\`.\n`)
    for (const entry of accounts)
        write(
            `${entry.active ? "*" : " "} ${entry.account}  ${entry.plan ? "using ChatGPT plan" : "plan usage not granted"}  since ${entry.signedInAt.slice(0, 10)}\n`,
        )
    if (key !== undefined) write(`  API key ${keyEnding(key.key)} (${key.keyEnv})\n`)
    if (models !== undefined)
        write(
            models.ok
                ? `\nModels on this plan (${models.ids.length}):\n${models.ids.map((id) => `  ${id}`).join("\n")}\n`
                : `\nCould not list the plan's models: ${models.error}\n`,
        )
    if (accounts.length > 0) write(`Manage usage: ${CHATGPT_AUTH.usageUrl}\n`)
    return 0
}

/** The models the signed-in plan can call, from OpenAI's own listing with the plan's token. */
async function planModels(
    path: string,
    options: AuthOptions,
): Promise<
    | { readonly ok: true; readonly ids: readonly string[] }
    | { readonly ok: false; readonly error: string }
> {
    try {
        const { accessToken } = await planCredentials(path, options.fetch).token()
        const provider = await catalogueProvider("openai")
        const listing = await listModels({
            provider,
            baseUrl: CHATGPT_AUTH.resource,
            apiKey: accessToken,
            ...(options.fetch === undefined ? {} : { fetch: options.fetch as typeof fetch }),
        })
        return listing.ok
            ? { ok: true, ids: listing.models.map((model) => model.id) }
            : { ok: false, error: `${listing.reason} ${listing.hint}` }
    } catch (error) {
        return { ok: false, error: message(error) }
    }
}

// ─── OpenRouter ─────────────────────────────────────────────────────────────────────────

async function openRouterLogin(
    options: AuthOptions,
    env: Env,
    write: (text: string) => void,
): Promise<number> {
    const name = withLabel("openrouter", options.label)
    const pasting = options.device === true || !canUseLoopback(env)
    const callback = pasting ? undefined : await listenForCallback(OPENROUTER_AUTH.callbackPath)
    const pending = beginOpenRouter(
        callback === undefined
            ? undefined
            : `http://localhost:${callback.port}${OPENROUTER_AUTH.callbackPath}`,
        options.label,
    )
    write(
        "Approve a new OpenRouter key in your browser. It is billed to your own OpenRouter credits.\n",
    )
    try {
        const query = await Promise.race([
            ...(callback === undefined ? [] : [callback.query]),
            roundTrip(
                pending.url,
                options,
                env,
                write,
                pasting
                    ? {
                          question: "Paste the code OpenRouter shows:",
                          parse: (text) => new URLSearchParams({ code: text.trim() }),
                      }
                    : undefined,
                "auth openrouter login",
            ),
            signInTimeout("auth openrouter login"),
        ])
        const key = await exchangeOpenRouter(openRouterCode(pending, query), pending, options.fetch)
        const path = await saveKey(name, { key, keyEnv: OPENROUTER_AUTH.keyEnv }, env)
        write(`Saved a new OpenRouter key as ${name} (${keyEnding(key)}) to ${path}.\n`)
        write(usageSnippet(name, await catalogueProvider("openrouter")))
        return 0
    } finally {
        callback?.close()
    }
}

// ─── Bedrock ────────────────────────────────────────────────────────────────────────────

/**
 * Check what an agent on Bedrock would get: the AWS chain or a profile in a region (21.4). With
 * `--api-key`, save a Bedrock API key instead. Nothing about the chain is saved — the AWS SDK
 * resolves it at each call, so the manifest's `options.region` and `options.profile` are the record.
 */
async function bedrock(
    options: AuthOptions,
    env: Env,
    write: (text: string) => void,
): Promise<number> {
    if (options.apiKey === true) return add("amazon-bedrock", options, env, write)
    const region = regionOf(options, env)
    if (region === undefined)
        throw new UsageError({
            code: "auth_bedrock_region_missing",
            message: "Bedrock needs a region.",
            hint: `Run \`${BRAND.slug} auth bedrock --region eu-west-2\` (add --profile <name> for a named AWS profile), or set AWS_REGION.`,
        })
    const profile = options.profile
    try {
        const models = await (options.listBedrock ?? listBedrockModels)({
            region,
            ...(profile === undefined ? {} : { profile }),
        })
        const profiles = models.filter((model) => model.profile).length
        if (options.json === true) {
            write(
                `${JSON.stringify({ region, ...(profile === undefined ? {} : { profile }), models }, null, 2)}\n`,
            )
            return 0
        }
        write(
            `Bedrock in ${region}${profile === undefined ? " (default AWS credentials)" : ` (profile ${profile})`}: ${models.length} models, ${profiles} of them cross-region profiles.\n`,
        )
        write(
            `\nUse it from an agent:\n  model:\n    main:\n      id: <a model id from this list>\n      api: bedrock-converse\n      options: { region: ${region}${profile === undefined ? "" : `, profile: ${profile}`} }\n`,
        )
        return 0
    } catch (error) {
        write(`Bedrock refused in ${region}: ${message(error)}\n`)
        write(
            profile === undefined
                ? `Check the AWS credentials this shell has (\`aws sts get-caller-identity\`), pass --profile <name>, or save a Bedrock API key with \`${BRAND.slug} auth bedrock --api-key\`.\n`
                : `Check that profile ${profile} is signed in (\`aws sso login --profile ${profile}\`) and may call bedrock:ListFoundationModels.\n`,
        )
        return 1
    }
}

/** The flag, then the AWS variables; an empty one is unset, as the AWS CLI treats it. */
function regionOf(options: AuthOptions, env: Env): string | undefined {
    return [options.region, env.AWS_REGION, env.AWS_DEFAULT_REGION].find(
        (value) => value !== undefined && value !== "",
    )
}
