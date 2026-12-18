/**
 * Where an OpenAI sign-in lives and whether a role spends it (decisions 18.3, 21.7).
 *
 * Its own module because `run` and `serve` need these statically while `auth` is imported lazily,
 * and a module imported both ways produces a bundle that will not parse.
 */

import { existsSync } from "node:fs"
import { join } from "node:path"
import { BRAND, usesPlan } from "@dispach/core"
import { sandboxRoot } from "#lib/sandbox"

/**
 * Where the sign-in lives. One file per sandbox, so a test's sandbox override reaches it too.
 *
 * `openai.json` since 21.7, revised by 21.18: but a `chatgpt.json` already on disk is used where it is and never
 * renamed, so an older binary still finds its sign-in after a downgrade.
 */
export function planCredentialsPath(
    env: Readonly<Record<string, string | undefined>> = process.env,
): string {
    // An operator's override, for a host whose sandbox is wiped between runs (the benchmark's
    // container), where the sign-in must live somewhere the wipe cannot reach. The CHATGPT name is
    // the older one and still read.
    for (const name of ["OPENAI_CREDENTIALS", "CHATGPT_CREDENTIALS"]) {
        const override = env[`${BRAND.envPrefix}${name}`]
        if (override !== undefined && override !== "") return override
    }
    const dir = join(sandboxRoot(env), "credentials")
    const older = join(dir, "chatgpt.json")
    return existsSync(older) ? older : join(dir, "openai.json")
}

/** Whether a model role is paid for by a signed-in ChatGPT plan. */
export function usesChatGPTPlan(role: {
    readonly api?: string | undefined
    readonly options?: unknown
}): boolean {
    return role.api === "openai-responses" && usesPlan(role.options)
}
