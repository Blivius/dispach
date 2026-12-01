#!/usr/bin/env bun
/**
 * The canary job summary: how to install it, whether the last release can still boot on a volume it
 * has run on, and what it carries. A consumer that pins canaries (VelaCrew's pilot) reads this to name
 * the first canary with a feature and to know whether rolling back is still possible.
 *
 * Rollback is decided by the store schema alone: an older build refuses a newer database with
 * `store_version_ahead` (`migrate()`), so equal schema versions mean the older runtime boots there.
 *
 *     bun scripts/canary-summary.ts <version>     needs the last v* tag fetched (fetch-depth: 0)
 */

import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { changelogSection } from "./changelog-section.ts"

const ROOT = resolve(import.meta.dirname, "..")
const MIGRATIONS_PATH = "packages/core/src/store/sqlite/migrations.ts"

/** The schema version a migrations file reaches: its entries are 1-based and contiguous, so the count. */
export function schemaVersion(migrationsSource: string): number {
    return migrationsSource.match(/^\s+version: \d+,$/gm)?.length ?? 0
}

export function canarySummary(input: {
    version: string
    schema: number
    release: { tag: string; schema: number }
    unreleased: string
}): string {
    const { version, schema, release } = input
    const rollback =
        schema === release.schema
            ? `${release.tag} boots on a volume this canary has run on.`
            : `**This canary migrates the store past ${release.tag}.** An older runtime refuses a volume it has run on (\`store_version_ahead\`); roll back only to a version with schema ${schema}.`
    return [
        `### dispach ${version}`,
        "```",
        `npm i -g dispach@${version}`,
        `docker pull ghcr.io/blivius/dispach:${version}`,
        "```",
        `**Store schema ${schema}** (${release.tag}: ${release.schema}). ${rollback}`,
        "",
        `<details><summary>Unreleased since ${release.tag}</summary>`,
        "",
        input.unreleased.trim() || "_Nothing recorded in CHANGELOG.md._",
        "",
        "</details>",
        "",
    ].join("\n")
}

if (import.meta.main) {
    const version = process.argv[2]
    if (version === undefined) {
        process.stderr.write("\n  usage: bun scripts/canary-summary.ts <version>\n\n")
        process.exit(2)
    }
    const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" })
    const tag = git("describe", "--tags", "--abbrev=0", "--match", "v*").trim()
    process.stdout.write(
        canarySummary({
            version,
            schema: schemaVersion(readFileSync(join(ROOT, MIGRATIONS_PATH), "utf8")),
            release: { tag, schema: schemaVersion(git("show", `${tag}:${MIGRATIONS_PATH}`)) },
            unreleased:
                changelogSection(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"), "Unreleased") ??
                "",
        }),
    )
}
