/**
 * Every place sandhold's version is written. It is Dispach's version (decision 21.42): the CLI pins its
 * four platform packages exactly, so a release or a canary that moved one copy and not the others
 * would install another release's binary, or, because npm skips an optional dependency it cannot
 * find, no binary at all and no error.
 */

import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** `<os>-<arch>` as Node names them, which is how the lookup in tools-system finds the package. */
export const SANDHOLD_PLATFORMS = [
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
] as const

/** Replace exactly one occurrence, or refuse: a stamp that missed a file is a build that disagrees with itself. */
export function replaceOnce(path: string, from: string, to: string): void {
    const text = readFileSync(path, "utf8")
    const count = text.split(from).length - 1
    if (count !== 1) {
        throw new Error(
            `${path}: expected one ${JSON.stringify(from)}, found ${count}. The version spots disagree; fix them first.`,
        )
    }
    writeFileSync(path, text.replace(from, to))
}

/** Moves sandhold from `from` to `to` everywhere, lockfiles included. */
export function stampSandhold(root: string, from: string, to: string): void {
    const cli = join(root, "packages", "cli", "package.json")
    const lock = join(root, "bun.lock")
    for (const platform of SANDHOLD_PLATFORMS) {
        replaceOnce(
            join(root, "crates", "sandhold", "npm", platform, "package.json"),
            `"version": "${from}"`,
            `"version": "${to}"`,
        )
        replaceOnce(cli, `"sandhold-${platform}": "${from}"`, `"sandhold-${platform}": "${to}"`)
        replaceOnce(
            lock,
            `"name": "sandhold-${platform}",\n      "version": "${from}"`,
            `"name": "sandhold-${platform}",\n      "version": "${to}"`,
        )
        replaceOnce(lock, `"sandhold-${platform}": "${from}"`, `"sandhold-${platform}": "${to}"`)
    }
    replaceOnce(
        join(root, "crates", "sandhold", "Cargo.toml"),
        `\nversion = "${from}"`,
        `\nversion = "${to}"`,
    )
    replaceOnce(
        join(root, "Cargo.lock"),
        `name = "sandhold"\nversion = "${from}"`,
        `name = "sandhold"\nversion = "${to}"`,
    )
}
