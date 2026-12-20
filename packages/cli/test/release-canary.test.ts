/**
 * The canary's version. It must sort above the release it follows and below the one it leads to, or
 * `npm i dispach@canary` installs something older than `latest`.
 */

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { canaryVersion } from "../../../scripts/canary.ts"
import { canarySummary, schemaVersion } from "../../../scripts/canary-summary.ts"
import { compareVersions, parseVersion } from "../../../scripts/semver.ts"
import { MIGRATIONS } from "../../core/src/store/sqlite/migrations.ts"

const v = (text: string) => {
    const parsed = parseVersion(text)
    if (parsed === undefined) throw new Error(`unparsed ${text}`)
    return parsed
}

describe("canary versions", () => {
    test("a release's canary is the next patch, between the two releases", () => {
        const c = canaryVersion("0.2.14", 42)
        expect(c).toBe("0.2.15-canary.42")
        expect(compareVersions(v(c), v("0.2.14"))).toBeGreaterThan(0)
        expect(compareVersions(v(c), v("0.2.15"))).toBeLessThan(0)
        expect(compareVersions(v(canaryVersion("0.2.14", 43)), v(c))).toBeGreaterThan(0)
    })

    test("a pre-release keeps its unreleased core", () => {
        expect(canaryVersion("0.3.0-pilot.1", 7)).toBe("0.3.0-canary.7")
    })

    test("refuses what is not a version or a run number", () => {
        expect(() => canaryVersion("next", 1)).toThrow()
        expect(() => canaryVersion("0.2.14", Number.NaN)).toThrow()
        expect(() => canaryVersion("0.2.14", 0)).toThrow()
    })
})

describe("canary summary", () => {
    test("the schema count matches the migrations the store runs", () => {
        const source = readFileSync(
            join(import.meta.dirname, "../../core/src/store/sqlite/migrations.ts"),
            "utf8",
        )
        expect(schemaVersion(source)).toBe(MIGRATIONS.length)
    })

    test("says whether the last release can still boot on the volume", () => {
        const base = { version: "0.2.15-canary.3", unreleased: "### Added\n- x" }
        const same = canarySummary({ ...base, schema: 35, release: { tag: "v0.2.14", schema: 35 } })
        expect(same).toContain("v0.2.14 boots on a volume this canary has run on.")
        const ahead = canarySummary({
            ...base,
            schema: 36,
            release: { tag: "v0.2.14", schema: 35 },
        })
        expect(ahead).toContain("migrates the store past v0.2.14")
        expect(ahead).toContain("- x")
    })
})
