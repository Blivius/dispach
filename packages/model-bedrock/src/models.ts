/**
 * The Bedrock models one region and credential can call, for `init`'s picker (decision 21.4).
 *
 * Two listings, because a model id and an inference profile are different things to call: `ListFoundationModels`
 * gives the models callable by bare id on demand, and `ListInferenceProfiles` the cross-region profiles
 * (`eu.anthropic.claude-…`) that newer models are reachable through *only*. Both are offered as listed, and a bare id
 * is **never rewritten to a profile**: a profile routes across regions, which changes where the data is processed, and
 * that is the person's decision rather than a convenience the picker makes for them.
 *
 * The control-plane SDK is imported on call, like the runtime SDK in `transport.ts`. Its callers are `init`, `auth add`
 * and `auth bedrock` (`auth.ts`) and serve's provider routes (`serve-auth.ts`); a command that never lists Bedrock
 * models never parses it.
 */

import { bearerAuth, containerCredentials } from "./credentials.ts"

export interface BedrockModel {
    /** What goes in `model.<role>.id`: a bare model id or an inference profile id. */
    readonly id: string
    readonly name?: string
    readonly provider?: string
    /** A cross-region profile rather than a model id. */
    readonly profile: boolean
}

interface FoundationSummary {
    readonly modelId?: string | undefined
    readonly modelName?: string | undefined
    readonly providerName?: string | undefined
    readonly outputModalities?: readonly string[] | undefined
    readonly inferenceTypesSupported?: readonly string[] | undefined
    readonly modelLifecycle?: { readonly status?: string | undefined } | undefined
}

interface ProfileSummary {
    readonly inferenceProfileId?: string | undefined
    readonly inferenceProfileName?: string | undefined
    readonly status?: string | undefined
    /** The foundation model it routes to, once per region: `arn:aws:bedrock:<region>::foundation-model/<id>`. */
    readonly models?: readonly { readonly modelArn?: string | undefined }[] | undefined
}

/**
 * Keep what an agent can call: text out, active, and on demand for a bare id. A model offered only through a profile
 * (`INFERENCE_PROFILE` without `ON_DEMAND`) is dropped as a bare id because calling it that way is refused; its
 * profile carries it instead. A profile says nothing about what it answers with, so it is judged by the model it routes
 * to; one whose model this region does not list is kept, because a newer model is often reachable only this way.
 */
export function bedrockModelsFrom(
    foundation: readonly FoundationSummary[],
    profiles: readonly ProfileSummary[],
): BedrockModel[] {
    const models: BedrockModel[] = []
    const notText = new Set(
        foundation
            .filter((model) => model.outputModalities?.includes("TEXT") === false)
            .map((model) => model.modelId),
    )
    for (const model of foundation) {
        if (model.modelId === undefined) continue
        if (model.outputModalities !== undefined && !model.outputModalities.includes("TEXT"))
            continue
        if (model.modelLifecycle?.status !== undefined && model.modelLifecycle.status !== "ACTIVE")
            continue
        if (!(model.inferenceTypesSupported ?? []).includes("ON_DEMAND")) continue
        models.push({
            id: model.modelId,
            profile: false,
            ...(model.modelName === undefined ? {} : { name: model.modelName }),
            ...(model.providerName === undefined ? {} : { provider: model.providerName }),
        })
    }
    for (const profile of profiles) {
        if (profile.inferenceProfileId === undefined) continue
        if (profile.status !== undefined && profile.status !== "ACTIVE") continue
        if (profile.models?.some((model) => notText.has(model.modelArn?.split("/").pop()))) continue
        models.push({
            id: profile.inferenceProfileId,
            profile: true,
            ...(profile.inferenceProfileName === undefined
                ? {}
                : { name: profile.inferenceProfileName }),
        })
    }
    return models.sort((a, b) => a.id.localeCompare(b.id))
}

export interface ListBedrockOptions {
    readonly region: string
    readonly profile?: string
    /** A Bedrock API key, used instead of the credential chain. */
    readonly bearerToken?: string
    readonly signal?: AbortSignal
}

/**
 * List the region's models with the default credential chain or a named profile. Throws the SDK's error unchanged —
 * `AccessDeniedException` names the missing `bedrock:ListFoundationModels` permission, which is the useful sentence.
 */
export async function listBedrockModels(options: ListBedrockOptions): Promise<BedrockModel[]> {
    const sdk = await import("@aws-sdk/client-bedrock")
    const container = options.profile === undefined ? containerCredentials(process.env) : undefined
    const client = new sdk.BedrockClient({
        region: options.region,
        maxAttempts: 2,
        ...(options.profile === undefined ? {} : { profile: options.profile }),
        ...(container === undefined ? {} : { credentials: container }),
        ...bearerAuth(options.bearerToken),
    })
    const send = { abortSignal: options.signal ?? AbortSignal.timeout(10_000) }
    const foundation = await client.send(new sdk.ListFoundationModelsCommand({}), send)
    const profiles: ProfileSummary[] = []
    let nextToken: string | undefined
    for (let page = 0; page < 20; page += 1) {
        const response = await client.send(
            new sdk.ListInferenceProfilesCommand({
                maxResults: 1000,
                typeEquals: "SYSTEM_DEFINED",
                ...(nextToken === undefined ? {} : { nextToken }),
            }),
            send,
        )
        profiles.push(...(response.inferenceProfileSummaries ?? []))
        nextToken = response.nextToken
        if (nextToken === undefined) break
    }
    return bedrockModelsFrom(foundation.modelSummaries ?? [], profiles)
}
