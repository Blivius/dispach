import { parseDotEnv } from "../src/manifest/env.ts"
import { describe, expect, test } from "./_harness.ts"

describe("parseDotEnv", () => {
    const assignments: [string, string][] = [
        ["K=bare", "bare"],
        ["export K=x#y", "x#y"],
        ["K=bare # note", "bare"],
        ['K="value" # note', "value"],
        ['K="" # empty', ""],
        [String.raw`K='a\nb # literal' # note`, String.raw`a\nb # literal`],
        [String.raw`K="say \"hi\" # literal" # note`, 'say "hi" # literal'],
        [String.raw`K="a\\nb"`, String.raw`a\nb`],
        [String.raw`K="a\\rb\\tc"`, String.raw`a\rb\tc`],
        [String.raw`K="a\nb\rc\td"`, "a\nb\rc\td"],
        [String.raw`K="end\\" # note`, "end\\"],
        [String.raw`K="unknown\q"`, String.raw`unknown\q`],
        ['K="value" trailing', '"value" trailing'],
        ["K='unclosed", "'unclosed"],
    ]

    test.each(assignments)("reads %s", (line, value) => {
        expect(parseDotEnv(line)).toEqual({ K: value })
    })

    test("skips comment lines and invalid keys and keeps the last assignment", () => {
        expect(parseDotEnv('# K=comment\r\nK=old\r\nnot-a-key=x\r\nexport K="new" # last')).toEqual(
            {
                K: "new",
            },
        )
    })
})
