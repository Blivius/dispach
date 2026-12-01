/**
 * Where a ChatGPT sign-in lives and whether a role spends it (decision 18.3).
 *
 * Its own module because `run` and `serve` need these statically while `auth` is imported lazily,
 * and a module imported both ways produces a bundle that will not parse.
 */

import { join } from "node:path"
import { BRAND } from "@dispach/core"
import { sandboxRoot } from "#lib/sandbox"

/** Where the sign-in lives. One file per sandbox, so a test's sandbox override reaches it too. */
export function planCredentialsPath(
    env: Readonly<Record<string, string | undefined>> = process.env,
): string {
    // An operator's override, for a host whose sandbox is wiped between runs (the benchmark's
    // container), where the sign-in must live somewhere the wipe cannot reach.
    const override = env[`${BRAND.envPrefix}CHATGPT_CREDENTIALS`]
    if (override !== undefined && override !== "") return override
    return join(sandboxRoot(env), "credentials", "chatgpt.json")
}

/** Whether a model role is paid for by a signed-in ChatGPT plan. */
export function usesChatGPTPlan(role: {
    readonly api?: string | undefined
    readonly options?: unknown
}): boolean {
    return (
        role.api === "openai-responses" &&
        (role.options as { auth?: unknown } | undefined)?.auth === "chatgpt"
    )
}
