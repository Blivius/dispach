/**
 * `envOverrides`: what counts as the environment overriding the agent's own `.env`.
 */

import { envOverrides, layeredEnv, mergeEnv, parseDotEnv } from "../src/manifest/env.ts"
import { describe, expect, test } from "./_harness.ts"

describe("envOverrides", () => {
    test("an empty placeholder is not something the person set", () => {
        // What `init` writes, and the two other spellings the parser delivers as "".
        const dotEnv = parseDotEnv('DEEPSEEK_API_KEY=\nTAVILY_API_KEY=   \nMODEL_ID=""\n')
        const real = { DEEPSEEK_API_KEY: "sk-1", TAVILY_API_KEY: "tvly-1", MODEL_ID: "m" }
        expect(envOverrides(dotEnv, real)).toEqual([])
    })

    test("a real disagreement is still reported, a secret by name only", () => {
        const dotEnv = parseDotEnv("MODEL_ID=flash\nMODEL_API_KEY=mine\nSAME=x\nBLANK=\n")
        const real = { MODEL_ID: "pro", MODEL_API_KEY: "theirs", SAME: "x", BLANK: "set" }
        expect(envOverrides(dotEnv, real)).toEqual([
            { key: "MODEL_ID", mine: "flash", theirs: "pro" },
            { key: "MODEL_API_KEY" },
        ])
    })

    test("quoted spaces are a value, and so is an environment variable set to nothing", () => {
        expect(envOverrides(parseDotEnv('PREFIX="  "\n'), { PREFIX: ">" })).toEqual([
            { key: "PREFIX", mine: "  ", theirs: ">" },
        ])
        expect(envOverrides({ MODEL_ID: "flash" }, { MODEL_ID: "" })).toEqual([
            { key: "MODEL_ID", mine: "flash", theirs: "" },
        ])
    })

    test("with no such variable in the environment, the placeholder still reads as empty", () => {
        expect(mergeEnv({ K: "" }, {}).K).toBe("")
        expect(layeredEnv({ K: "" }, {}).K).toBe("")
    })
})
