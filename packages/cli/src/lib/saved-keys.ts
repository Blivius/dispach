/**
 * Keys saved on this machine (decision 21.5): `<sandbox>/credentials/<provider>[@label].json`, 0600,
 * written atomically under the lock a sign-in refresh holds, so a refresh and a save never interleave.
 *
 * A manifest names one with `credential: <name>` and never holds the value (hard rule 10). Each file
 * carries the key and the variable name a transport reads it under, so loading needs no catalogue.
 *
 * `openai` is the one shared file: the ChatGPT sign-in and an OpenAI API key live in it side by side
 * (Moeen, 2026-12-11), so saving one never removes the other. It is `planCredentialsPath`, which keeps
 * a `chatgpt.json` already on disk where it is.
 */

import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import {
    CHATGPT_AUTH,
    CREDENTIAL_NAME,
    type CredentialSource,
    type PlanCredentialFile,
    planFile,
    readPlanFile,
    type StoredKey,
    withPlanLock,
    writePlanFile,
    writePrivateJson,
} from "@dispach/core"
import { UsageError } from "#lib/args"
import { planCredentialsPath } from "#lib/plan"
import { sandboxRoot } from "#lib/sandbox"

type Env = Readonly<Record<string, string | undefined>>

/** `chatgpt` is the older name of `openai` (decision 21.7), and `bedrock` is short for `amazon-bedrock`. */
export function canonicalName(name: string): string {
    const [provider = "", label] = name.split("@")
    const id =
        provider === "chatgpt" ? "openai" : provider === "bedrock" ? "amazon-bedrock" : provider
    return label === undefined ? id : `${id}@${label}`
}

export function credentialsDir(env: Env = process.env): string {
    return join(sandboxRoot(env), "credentials")
}

/** The file a credential lives in. Refuses a name that is not one, so no name reaches a path unchecked. */
export function credentialPath(name: string, env: Env = process.env): string {
    const canonical = canonicalName(name)
    if (!CREDENTIAL_NAME.test(canonical))
        throw new UsageError({
            code: "credential_name_invalid",
            message: `"${name}" is not a credential name.`,
            hint: "Use a provider id, optionally with a label: openrouter, or openrouter@work.",
        })
    return canonical === "openai"
        ? planCredentialsPath(env)
        : join(credentialsDir(env), `${canonical}.json`)
}

function readJson(path: string): Record<string, unknown> | undefined {
    if (!existsSync(path)) return undefined
    try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
        return typeof parsed === "object" && parsed !== null
            ? (parsed as Record<string, unknown>)
            : undefined
    } catch {
        return undefined
    }
}

function keyOf(file: Record<string, unknown> | undefined): StoredKey | undefined {
    return typeof file?.key === "string" && file.key !== "" && typeof file.keyEnv === "string"
        ? { key: file.key, keyEnv: file.keyEnv }
        : undefined
}

export function readSavedKey(name: string, env: Env = process.env): StoredKey | undefined {
    return keyOf(readJson(credentialPath(name, env)))
}

/** What `run`, `serve` and `validate` hand core for a role's `credential:`. Reads disk, never the network. */
export function savedKeySource(env: Env = process.env): CredentialSource {
    return (name) => {
        try {
            return readSavedKey(name, env)
        } catch {
            // A name the schema let through but no file can carry reads as not saved, which is the
            // refusal core already words.
            return undefined
        }
    }
}

/** Save (or replace) a key. Returns the file it went to. */
export async function saveKey(
    name: string,
    saved: StoredKey,
    env: Env = process.env,
): Promise<string> {
    const path = credentialPath(name, env)
    const fields = { key: saved.key, keyEnv: saved.keyEnv, keySavedAt: new Date().toISOString() }
    await withPlanLock(path, async () => {
        if (canonicalName(name) === "openai") writePlanFile(path, { ...planFile(path), ...fields })
        else writePrivateJson(path, { ...readJson(path), ...fields })
    })
    return path
}

/** Forget a key. The `openai` file keeps its sign-in; any other file is removed. */
export async function removeKey(name: string, env: Env = process.env): Promise<boolean> {
    const path = credentialPath(name, env)
    if (keyOf(readJson(path)) === undefined) return false
    await withPlanLock(path, async () => {
        const file = readPlanFile(path)
        if (canonicalName(name) === "openai" && file !== undefined) {
            const { key: _key, keyEnv: _env, keySavedAt: _at, ...rest } = file
            writePlanFile(path, rest)
        } else unlinkSync(path)
    })
    return true
}

export interface SavedCredential {
    readonly name: string
    /** The last four characters, never more. Absent when no key is saved. */
    readonly keyEnding?: string
    readonly keyEnv?: string
    readonly savedAt?: string
    /** OpenAI sign-ins in the same file. */
    readonly accounts: readonly {
        readonly account: string
        readonly active: boolean
        readonly plan: boolean
    }[]
}

/** Enough of a key to tell two apart, and never enough to use one. */
export function keyEnding(key: string): string {
    return key.length >= 12 ? `…${key.slice(-4)}` : "set"
}

/** Everything saved, sorted by name. */
export function listSaved(env: Env = process.env): SavedCredential[] {
    const dir = credentialsDir(env)
    const planPath = planCredentialsPath(env)
    const names = existsSync(dir)
        ? readdirSync(dir)
              .filter((file) => file.endsWith(".json"))
              .map((file) => file.slice(0, -".json".length))
              // The sign-in file is listed once, as `openai`, whichever spelling is on disk.
              .filter((name) => name !== "chatgpt" && name !== "openai")
        : []
    const entries = names.flatMap((name) => {
        const file = readJson(join(dir, `${name}.json`))
        const key = keyOf(file)
        return key === undefined ? [] : [entry(name, key, file?.keySavedAt, undefined)]
    })
    const plan = readPlanFile(planPath)
    const planKey = keyOf(plan as Record<string, unknown> | undefined)
    if (plan !== undefined && (planKey !== undefined || Object.keys(plan.accounts).length > 0))
        entries.push(entry("openai", planKey, plan.keySavedAt, plan))
    return entries.sort((a, b) => a.name.localeCompare(b.name))
}

function entry(
    name: string,
    key: StoredKey | undefined,
    savedAt: unknown,
    plan: PlanCredentialFile | undefined,
): SavedCredential {
    return {
        name,
        ...(key === undefined ? {} : { keyEnding: keyEnding(key.key), keyEnv: key.keyEnv }),
        ...(typeof savedAt === "string" ? { savedAt } : {}),
        accounts: Object.values(plan?.accounts ?? {}).map((account) => ({
            account: account.email ?? account.sub,
            active: account.sub === plan?.active,
            plan: account.scopes.includes(CHATGPT_AUTH.planScope),
        })),
    }
}
