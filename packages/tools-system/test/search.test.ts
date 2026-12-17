/**
 * `glob` and `grep` and links: where a search starts, and what it meets on the way down.
 *
 * Every case runs in the four ways an agent can be set up, because each takes a different path to the
 * secret check: plain `node:fs`, `confineReads`, `confine`, and both. Each fake credential folder lives in
 * a temporary HOME of its own, and the roots are widened to it, so the secret check is the only thing
 * that can keep a search out.
 */

import { expect, test } from "bun:test"
import {
    mkdirSync,
    mkdtempSync,
    realpathSync,
    renameSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commandReach, type Reach, toolContext } from "@dispach/core"
import { resolveRoots } from "../src/root.ts"
import { globHandler, grepHandler } from "../src/search.ts"
import { ShellSessions } from "../src/session.ts"

const MODES = [
    { name: "plain", confineReads: false, confine: false },
    { name: "confineReads", confineReads: true, confine: false },
    { name: "confine", confineReads: false, confine: true },
    { name: "confine and confineReads", confineReads: true, confine: true },
] as const

type Mode = (typeof MODES)[number]

/** An agent with a workspace, and a HOME beside it that the roots are widened to. */
function layout() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "search-test-")))
    const dir = join(base, "agent")
    const ws = join(dir, "workspace")
    const home = join(base, "home")
    mkdirSync(ws, { recursive: true })
    mkdirSync(home)
    return { base, dir, ws, home }
}

function search(mode: Mode, dir: string, home: string) {
    // `workspace`, not `agent`: only then is a workspace that is a person's own link followed (21.55).
    const reach = mode.confine
        ? (commandReach({ confine: "workspace", writeRoots: [home] }, dir) as Reach)
        : undefined
    const roots = resolveRoots(dir, [home], mode.confineReads, reach)
    const options = { sessions: new ShellSessions(), roots }
    const context = toolContext({ dir })
    // A refusal is an answer too: what matters is that no secret line comes back.
    const run = async (handler: ReturnType<typeof grepHandler>, args: Record<string, unknown>) => {
        try {
            return String(await handler(args, context))
        } catch (error) {
            return `THREW ${(error as { code?: string }).code}`
        }
    }
    return {
        grep: (args: Record<string, unknown>) => run(grepHandler(options), args),
        glob: (args: Record<string, unknown>) => run(globHandler(options), args),
    }
}

for (const mode of MODES) {
    test(`grep started at a link to a credential folder in HOME quotes nothing out of it (${mode.name})`, async () => {
        const { dir, ws, home } = layout()
        // Names no secret rule knows on their own: only the folder says they hold credentials.
        for (const [folder, file] of [
            [".ssh", "config"],
            [".aws", "credentials"],
            [".kube", "config"],
        ] as const) {
            mkdirSync(join(home, folder))
            writeFileSync(join(home, folder, file), "token sk-live\n")
            symlinkSync(join(home, folder), join(ws, `notes-${folder.slice(1)}`))
        }
        mkdirSync(join(home, "plain"))
        writeFileSync(join(home, "plain", "a.txt"), "token fine\n")
        symlinkSync(join(home, "plain"), join(ws, "notes-plain"))
        const { grep } = search(mode, dir, home)

        for (const path of ["notes-ssh", "notes-aws", "notes-kube", join(ws, "notes-ssh")]) {
            const output = await grep({ pattern: "token", path })
            expect(output).not.toContain("sk-live")
            expect(output).toContain("Nothing under")
        }
        // An ordinary folder behind a link is still searched, and named the way the caller wrote it.
        const output = await grep({ pattern: "token", path: "notes-plain" })
        expect(output).toContain("a.txt:1: token fine")
        expect(output).toContain(join(ws, "notes-plain"))
    })

    test(`glob and grep skip a linked file and a linked folder inside the workspace (${mode.name})`, async () => {
        const { dir, ws, home } = layout()
        writeFileSync(join(ws, "own.txt"), "token own\n")
        mkdirSync(join(home, "away"))
        writeFileSync(join(home, "away", "far.txt"), "token far\n")
        writeFileSync(join(home, "near.txt"), "token near\n")
        symlinkSync(join(home, "away"), join(ws, "folder"))
        symlinkSync(join(home, "near.txt"), join(ws, "file.txt"))
        // And links that stay inside the workspace: skipped all the same, since the target is walked anyway.
        mkdirSync(join(ws, "sub"))
        writeFileSync(join(ws, "sub", "deep.txt"), "token deep\n")
        symlinkSync(join(ws, "sub"), join(ws, "again"))
        symlinkSync(join(ws, "own.txt"), join(ws, "twin.txt"))
        const { grep, glob } = search(mode, dir, home)

        const found = await grep({ pattern: "token" })
        expect(found).toContain("own.txt:1: token own")
        expect(found).toContain("sub/deep.txt:1: token deep")
        for (const skipped of ["far", "near", "again/", "twin.txt", "file.txt", "folder/"]) {
            expect(found).not.toContain(skipped)
        }
        const listed = await glob({ pattern: "**/*" })
        expect(listed).toContain("2 matches")
        expect(listed.split("\n").slice(1).sort()).toEqual(["own.txt", "sub/deep.txt"])
    })

    test(`glob and grep work in a workspace that is itself behind a link (${mode.name})`, async () => {
        const { base, dir, ws, home } = layout()
        // Outside HOME, so only the workspace's own real place lets confineReads in.
        const volume = join(base, "volume")
        renameSync(ws, volume)
        symlinkSync(volume, ws)
        mkdirSync(join(volume, "src"))
        writeFileSync(join(volume, "src", "a.ts"), "export const token = 1\n")
        // The agent's directory behind a link as well, as a shell's `cd` through `/var` would name it.
        symlinkSync(base, join(base, "var"))
        for (const agentDir of [dir, join(base, "var", "agent")]) {
            const { grep, glob } = search(mode, agentDir, home)
            expect(await grep({ pattern: "token" })).toContain("src/a.ts:1: export const token = 1")
            expect(await grep({ pattern: "token", path: "src" })).toContain("a.ts:1:")
            expect(await glob({ pattern: "**/*.ts" })).toContain("1 match for **/*.ts")
        }
    })
}
