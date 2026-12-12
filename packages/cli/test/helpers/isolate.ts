/**
 * Every test run gets its own sandbox, set before any test file loads.
 *
 * `<PREFIX>HOME` is the one override `lib/sandbox.ts` reads, and only some tests set it. The rest resolved the real
 * `~/.dispach`: an in-process `init` found the developer's running host through its lease, asked it to adopt a test
 * agent, and failed on whatever that host answered; on a machine with no host it still created a `store.db` there.
 * So it is set here, for the whole run, unconditionally, so a developer's own export cannot leak in either. A test
 * that needs a different sandbox still sets and restores its own. Loaded by `bunfig.toml` here and at the root,
 * because bun reads only the bunfig of the directory it runs from.
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "@dispach/core"

process.env[`${BRAND.envPrefix}HOME`] = mkdtempSync(join(tmpdir(), "sandbox-"))
