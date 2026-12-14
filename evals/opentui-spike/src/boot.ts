/**
 * The real runtime, built the way `run.ts` builds an embedded one, and handed to the chat as an
 * `AgentSource`. Reused from `packages/cli/src` by path rather than copied: the spike measures the
 * renderer, so everything below the renderer must be the code that ships.
 *
 * Narrower than `run.ts` on purpose: no attach, no `/restart`, no picker, no session resolution beyond
 * "a fresh `local:` key". Those are command plumbing and do not change with the renderer.
 */

import { randomBytes } from "node:crypto"
import { planCredentials, Runtime } from "@dispach/core"
import { ambientEnv } from "../../../packages/cli/src/lib/ambient.ts"
import { localApprovals } from "../../../packages/cli/src/lib/approvals.ts"
import { planCredentialsPath } from "../../../packages/cli/src/lib/plan.ts"
import {
    BUILT_IN_PLUGINS,
    CHANNELS,
    MEDIA_PROVIDERS,
    MODEL_TRANSPORTS,
    scriptRunner,
    TOOL_PROVIDERS,
} from "../../../packages/cli/src/lib/providers.ts"
import { priorMessages } from "../../../packages/cli/src/lib/resume.ts"
import { pluginRoot } from "../../../packages/cli/src/lib/sandbox.ts"
import { savedKeySource } from "../../../packages/cli/src/lib/saved-keys.ts"
import { type AgentSource, embeddedSource } from "../../../packages/cli/src/lib/source.ts"

export interface Booted {
    readonly source: AgentSource
    readonly sessionKey: string
    readonly showReasoning: boolean
    stop(): Promise<void>
}

export async function boot(manifestPath: string): Promise<Booted> {
    const approvals = localApprovals()
    const runtime = await Runtime.create({
        agents: [manifestPath],
        approve: approvals.approver,
        toolProviders: TOOL_PROVIDERS,
        modelTransports: MODEL_TRANSPORTS,
        planCredentials: planCredentials(planCredentialsPath()),
        credentials: savedKeySource(),
        mediaProviders: MEDIA_PROVIDERS,
        builtInPlugins: BUILT_IN_PLUGINS,
        pluginRoot: pluginRoot(),
        scriptRunner: scriptRunner(),
        channels: CHANNELS,
        env: ambientEnv([manifestPath]),
        // A spike keeps nothing: every run is a fresh conversation in memory.
        store: ":memory:",
    })
    const agent = runtime.list()[0]
    if (agent === undefined) throw new Error("The manifest produced no agent.")

    const sessionKey = await agent.resolveSessionKey(`local:${randomBytes(3).toString("hex")}`, {
        source: "repl",
    })
    const described = agent.describe()
    const source = embeddedSource({
        agent,
        bus: runtime.bus,
        send: (text, options) => agent.send(text, options),
        history: async (key) => priorMessages(await agent.history(key), described.dialect),
        sessions: async () => [],
        clearSession: async (key) => {
            await agent.clearSession(key)
        },
        ownConversation: async () => undefined,
        resolveSessionKey: (key) => agent.resolveSessionKey(key, { source: "repl" }),
        rotateSession: async () => undefined,
        // No `/context` in the spike: its view is private to run.ts and is command plumbing.
        context: async () => {
            throw new Error("not in the spike")
        },
        answerApproval: approvals.answer,
        manifestPath,
        streamFilter: () => agent.streamFilter(),
        description: {
            agentId: agent.id,
            name: described.name,
            model: described.model,
            dialect: described.dialect,
            window: described.window,
            catalogueTokens: described.catalogueTokens,
            thinking: agent.roles.main.capabilities.thinking,
            warnings: [...agent.warnings, ...agent.tools.warnings],
        },
    })
    return {
        source,
        sessionKey,
        showReasoning: agent.roles.main.capabilities.thinking !== "none",
        stop: () => runtime.stop("cli-exit"),
    }
}
