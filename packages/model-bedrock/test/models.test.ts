import { describe, expect, test } from "bun:test"
import { bedrockModelsFrom } from "../src/models.ts"

describe("bedrockModelsFrom", () => {
    test("keeps on-demand active text models and active profiles, and never rewrites an id", () => {
        const models = bedrockModelsFrom(
            [
                {
                    modelId: "amazon.nova-lite-v1:0",
                    modelName: "Nova Lite",
                    providerName: "Amazon",
                    outputModalities: ["TEXT"],
                    inferenceTypesSupported: ["ON_DEMAND"],
                    modelLifecycle: { status: "ACTIVE" },
                },
                // Reachable only through a profile: as a bare id it is refused, so it is not offered.
                {
                    modelId: "anthropic.claude-sonnet-4-6",
                    outputModalities: ["TEXT"],
                    inferenceTypesSupported: ["INFERENCE_PROFILE"],
                },
                {
                    modelId: "amazon.titan-embed-text-v2:0",
                    outputModalities: ["EMBEDDING"],
                    inferenceTypesSupported: ["ON_DEMAND"],
                },
                {
                    modelId: "anthropic.claude-v2",
                    outputModalities: ["TEXT"],
                    inferenceTypesSupported: ["ON_DEMAND"],
                    modelLifecycle: { status: "LEGACY" },
                },
            ],
            [
                {
                    inferenceProfileId: "eu.anthropic.claude-sonnet-4-6",
                    inferenceProfileName: "EU Claude Sonnet 4.6",
                    status: "ACTIVE",
                },
            ],
        )
        expect(models).toEqual([
            { id: "amazon.nova-lite-v1:0", name: "Nova Lite", provider: "Amazon", profile: false },
            { id: "eu.anthropic.claude-sonnet-4-6", name: "EU Claude Sonnet 4.6", profile: true },
        ])
    })

    test("a profile is judged by the model it routes to, and an unlisted model is kept", () => {
        const arn = (id: string) => [
            { modelArn: `arn:aws:bedrock:eu-west-1::foundation-model/${id}` },
            { modelArn: `arn:aws:bedrock:eu-north-1::foundation-model/${id}` },
        ]
        const ids = bedrockModelsFrom(
            [
                { modelId: "cohere.embed-v4:0", outputModalities: ["EMBEDDING"] },
                { modelId: "stability.stable-style-transfer-v1:0", outputModalities: ["IMAGE"] },
                { modelId: "anthropic.claude-sonnet-4-6", outputModalities: ["TEXT"] },
            ],
            [
                "cohere.embed-v4:0",
                "stability.stable-style-transfer-v1:0",
                "anthropic.claude-sonnet-4-6",
                "anthropic.claude-released-today",
            ].map((id) => ({
                inferenceProfileId: `eu.${id}`,
                status: "ACTIVE",
                models: arn(id),
            })),
        ).map((model) => model.id)
        expect(ids).toEqual([
            "eu.anthropic.claude-released-today",
            "eu.anthropic.claude-sonnet-4-6",
        ])
    })
})
