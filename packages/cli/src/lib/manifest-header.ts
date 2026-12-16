/**
 * `readManifestHeader`, opened as that agent's files are (`AgentFiles` in core).
 *
 * The header says which agent a command acts on. Under `confine` a command can put a link where its
 * agent.yaml was, and following it would `stop` or `remove` the agent the link names.
 */

import {
    type AgentFiles,
    isLinkRefusal,
    manifestFiles,
    plainFiles,
    readManifestHeader,
} from "@dispach/core"

export function headerOf(
    manifestPath: string,
    files: AgentFiles = manifestFiles(manifestPath),
): ReturnType<typeof readManifestHeader> {
    try {
        // Plain, it is read as core reads one, which refuses a pipe rather than wait on it.
        if (files === plainFiles) return readManifestHeader(manifestPath)
        return readManifestHeader(manifestPath, (path) => files.readFileSync(path, "utf8"))
    } catch (error) {
        // Core wraps what the reader throws as "unreadable", which would lose the reason and its hint.
        if (error instanceof Error && isLinkRefusal(error.cause)) throw error.cause
        throw error
    }
}
