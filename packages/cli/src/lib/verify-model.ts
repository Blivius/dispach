/**
 * One short real call before `init` writes a model into a manifest (decision 21.8).
 *
 * A listing proves a key can read a catalogue, which is a different permission from calling a model: an OpenRouter
 * key with no credit lists 300 models and answers every completion with 402, and a Bedrock model visible in the
 * console still refuses until its access is granted. So the wizard sends one turn, with one tool offered, and reports
 * what came back.
 *
 * The role is built by core's `resolveRoles` from a manifest the schema accepted, so this is the path `run` takes —
 * transport, headers, options and all — rather than a second fetch that could disagree with it.
 */

import {
    AgentManifestSchema,
    BRAND,
    BUILT_IN_TRANSPORTS,
    type ChatRequest,
    type CredentialSource,
    isHarnessError,
    type ModelRoleConfig,
    type ModelTransport,
    type PlanCredentials,
    resolveRoles,
} from "@dispach/core"

const VERIFY_TIMEOUT_MS = 45_000

export interface VerifyOutcome {
    readonly ok: boolean
    /** The model called the offered tool natively, which is what `dialect: native` needs. */
    readonly toolCall: boolean
    readonly elapsedMs: number
    readonly error?: { readonly message: string; readonly hint?: string }
}

export interface VerifyOptions {
    readonly role: ModelRoleConfig
    /** The key, under the name `role.apiKeyEnv` gives it. Never read from the process environment here. */
    readonly env?: Readonly<Record<string, string>>
    /** Every transport the binary carries; the built-in three when absent. */
    readonly transports?: Readonly<Record<string, ModelTransport>>
    /** Saved keys, for a role that names one with `credential:`. */
    readonly credentials?: CredentialSource
    /** The signed-in ChatGPT plan, for a role with `options.auth: openai`. */
    readonly planCredentials?: PlanCredentials
    readonly fetch?: typeof fetch
    readonly now?: () => number
}

const REQUEST: Omit<ChatRequest, "model"> = {
    messages: [
        { role: "system", content: "You are checking that a tool call works. Call the tool." },
        { role: "user", content: "What time is it? Use the clock tool." },
    ],
    tools: [
        {
            name: "clock",
            description: "Returns the current time.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
        },
    ],
}

export async function verifyModel(options: VerifyOptions): Promise<VerifyOutcome> {
    const now = options.now ?? Date.now
    const started = now()
    const done = (rest: Omit<VerifyOutcome, "elapsedMs">): VerifyOutcome => ({
        ...rest,
        elapsedMs: now() - started,
    })
    try {
        const manifest = AgentManifestSchema.parse({
            apiVersion: BRAND.apiVersion,
            id: "verify",
            model: { main: options.role },
        })
        const transports = new Map([
            ...BUILT_IN_TRANSPORTS,
            ...Object.entries(options.transports ?? {}),
        ])
        const { main } = resolveRoles(manifest, {
            transports,
            env: options.env ?? {},
            ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
            ...(options.planCredentials === undefined
                ? {}
                : { planCredentials: options.planCredentials }),
            retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        })
        let toolCall = false
        let answered = false
        const signal = AbortSignal.timeout(VERIFY_TIMEOUT_MS)
        for await (const chunk of main.provider.chat(
            { ...REQUEST, model: options.role.id },
            signal,
        )) {
            if (chunk.type === "tool_call") toolCall = true
            if (chunk.type === "text" || chunk.type === "tool_call" || chunk.type === "finish")
                answered = true
        }
        if (!answered) {
            return done({
                ok: false,
                toolCall,
                error: {
                    message: signal.aborted
                        ? `No answer in ${VERIFY_TIMEOUT_MS / 1000} s.`
                        : "The endpoint closed the stream without answering.",
                    hint: "Retry, pick another model, or save it anyway and check with `run`.",
                },
            })
        }
        return done({ ok: true, toolCall })
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return done({
            ok: false,
            toolCall: false,
            error:
                isHarnessError(error) && error.hint !== undefined
                    ? { message, hint: error.hint }
                    : { message },
        })
    }
}
