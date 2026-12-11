import { describe, expect, test } from "bun:test"
import { filterOptions } from "#lib/fuzzy"

const OPTIONS = [
    { value: "gpt-5-mini", label: "gpt-5-mini" },
    { value: "gpt-5", label: "gpt-5" },
    { value: "o4-mini", label: "o4-mini" },
    { value: "deepseek", label: "DeepSeek", hint: "api.deepseek.com" },
]

describe("filterOptions", () => {
    test("an empty filter keeps the list's own order", () => {
        expect(filterOptions(OPTIONS, "  ").map((o) => o.value)).toEqual(
            OPTIONS.map((o) => o.value),
        )
    })

    test("exact, then prefix, then substring, then letters in order", () => {
        expect(filterOptions(OPTIONS, "gpt-5").map((o) => o.value)).toEqual(["gpt-5", "gpt-5-mini"])
        // A substring nearer the start ranks first.
        expect(filterOptions(OPTIONS, "mini").map((o) => o.value)).toEqual([
            "o4-mini",
            "gpt-5-mini",
        ])
        expect(filterOptions(OPTIONS, "g5m").map((o) => o.value)).toEqual(["gpt-5-mini"])
    })

    test("matches the label as well as the value, without regard to case", () => {
        expect(filterOptions(OPTIONS, "DEEPS").map((o) => o.value)).toEqual(["deepseek"])
    })

    test("nothing matching returns nothing, so the caller can offer the text itself", () => {
        expect(filterOptions(OPTIONS, "claude")).toEqual([])
    })
})
