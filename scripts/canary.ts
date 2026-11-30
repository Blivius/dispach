#!/usr/bin/env bun
/**
 * Stamp a canary version into the checkout, for `.github/workflows/canary.yml`. Never committed: the
 * workflow writes it inside the job and publishes from that tree.
 *
 * `0.2.14` → `0.2.15-canary.<run>`: the next patch, so a canary sorts above the release it follows
 * and below the one it leads to. A checkout already on a pre-release (`0.3.0-pilot.1`) keeps its
 * core (`0.3.0-canary.<run>`), since that release has not shipped yet.
 *
 * Writes the three places a version must agree for the build and the image: the package, `VERSION`
 * in core, and the package's entry in `bun.lock` (the image runs `bun install --frozen-lockfile`).
 *
 *     bun scripts/canary.ts <run number>     prints the version it wrote
 */

import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { isPrerelease, parseVersion } from "./semver.ts"

export function canaryVersion(current: string, run: number): string {
    const v = parseVersion(current)
    if (v === undefined) throw new Error(`"${current}" is not a version`)
    if (!Number.isInteger(run) || run < 1) throw new Error(`"${run}" is not a run number`)
    const [major, minor, patch] = v.core
    return `${major}.${minor}.${isPrerelease(v) ? patch : patch + 1}-canary.${run}`
}

/** Replace exactly one occurrence, or refuse: a stamp that missed a file is a build that disagrees with itself. */
function replaceOnce(path: string, from: string, to: string): void {
    const text = readFileSync(path, "utf8")
    const count = text.split(from).length - 1
    if (count !== 1) {
        throw new Error(
            `${path}: expected one ${JSON.stringify(from)}, found ${count}. The version spots disagree; fix them before a canary.`,
        )
    }
    writeFileSync(path, text.replace(from, to))
}

if (import.meta.main) {
    const ROOT = resolve(import.meta.dirname, "..")
    const PACKAGE = join(ROOT, "packages", "cli", "package.json")
    const current = (JSON.parse(readFileSync(PACKAGE, "utf8")) as { version: string }).version
    const next = canaryVersion(current, Number(process.argv[2]))
    replaceOnce(PACKAGE, `"version": "${current}"`, `"version": "${next}"`)
    replaceOnce(
        join(ROOT, "packages", "core", "src", "version.ts"),
        `VERSION = "${current}"`,
        `VERSION = "${next}"`,
    )
    replaceOnce(
        join(ROOT, "bun.lock"),
        `"name": "dispach",\n      "version": "${current}"`,
        `"name": "dispach",\n      "version": "${next}"`,
    )
    process.stdout.write(`${next}\n`)
}
