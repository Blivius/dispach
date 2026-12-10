/**
 * A 404 with the model named in the body is a wrong id, not a wrong path. Ollama and OpenAI both say so in
 * the body, and the hint used to send the person to fix a base URL that was correct.
 */

import { modelHttpError } from "../src/errors.ts"
import { describe, expect, test } from "./_harness.ts"

const URL = "http://localhost:11434/v1/chat/completions"

describe("modelHttpError 404", () => {
    test("names the model id when the body is about the model", () => {
        const ollama = `{"error":{"message":"model 'qwen9:9b' not found","type":"not_found_error"}}`
        const openai = `{"error":{"message":"The model \`gpt-9\` does not exist or you do not have access to it.","code":"model_not_found"}}`
        for (const body of [ollama, openai]) {
            expect(modelHttpError(404, body, URL).hint).toContain("does not serve this model id")
        }
    })

    test("still blames the path when the body is not about a model", () => {
        expect(modelHttpError(404, "404 page not found", URL).hint).toContain("version segment")
    })
})
