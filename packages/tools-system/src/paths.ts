/**
 * Where this package puts the files it needs, and what it calls itself.
 *
 * Output spills into the runtime's own state folder rather than into the agent's own directory. The
 * agent directory is somebody's project — scattering log files through it is an unasked-for side
 * effect of running a command, and one that shows up in their `git status`. Not the temp directory
 * either (decision 21.64): in a container `/tmp` is often memory, where one long output takes what the
 * runtime needs to stay up, and it is emptied on every restart while the model still holds the path.
 *
 * The name is derived from `BRAND`, never written out, so a rename stays one commit (hard rule 3).
 */

import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { BRAND } from "@dispach/core"

/** `tools.provider` names this to get shell and file tools. Also `ToolSpec.provider`. */
export const SYSTEM_PROVIDER_ID = "system"

/**
 * Kept between runs on purpose: a spilled output file is handed to the model as a path, and deleting
 * it at the end of the turn would break the one thing spilling exists to make possible.
 * `~/.<slug>/output`, or under `<PREFIX>HOME`, the same root the CLI's sandbox reads.
 *
 * ponytail: nothing prunes it, as nothing pruned the agent's `.tmp/spill` before 0.5.0; age files out
 * here if a long-lived runtime's folder grows.
 */
export function spillDir(): string {
    const override = process.env[`${BRAND.envPrefix}HOME`]
    const root =
        override === undefined || override === ""
            ? join(process.env.HOME || homedir(), BRAND.stateDir)
            : resolve(override)
    return join(root, "output")
}
