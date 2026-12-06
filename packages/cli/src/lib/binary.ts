/**
 * The running interpreter and CLI script, resolved through every symlink.
 *
 * Anything that launches this CLI from somewhere without the shell's PATH (a launchd service, a
 * desktop app starting an MCP server) needs both absolute: launchd's PATH holds no `node`, so a bare
 * command name or the `#!/usr/bin/env node` shim exits 127 there. `realpathSync` on both rather than
 * trusting `argv[1]`: Node resolves the main module's realpath today, but that is a flag away from
 * changing (`--preserve-symlinks-main`).
 */

import { realpathSync } from "node:fs"

export function realpathOr(path: string): string {
    try {
        return realpathSync(path)
    } catch {
        return path
    }
}

/** `realpath(process.execPath)` and `realpath(process.argv[1])`. */
export function selfInvocation(): { readonly execPath: string; readonly scriptPath: string } {
    return {
        execPath: realpathOr(process.execPath),
        scriptPath: realpathOr(process.argv[1] ?? ""),
    }
}
