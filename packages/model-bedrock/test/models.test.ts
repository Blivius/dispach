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
})
