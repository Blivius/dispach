/**
 * The protected set on a disk that ignores case, as a Mac's does (finding 171, decision 21.47).
 *
 * With a write root above the agent's directory, `/Agents/bob/agent.yaml` is the manifest on such a disk,
 * and a check comparing the folder path as written let it be replaced. Runs only where its folder really
 * is case-blind: `DISPACH_TEST_CASEBLIND` names one (in Docker, a bind mount from a Mac), else the temp
 * directory is tried.
 */

import { expect, test } from "bun:test"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { toolContext } from "@dispach/core"
import { fileEditHandler, fileWriteHandler } from "../src/files.ts"
import { resolveRoots } from "../src/root.ts"
import { ShellSessions } from "../src/session.ts"

const FOLDER = process.env.DISPACH_TEST_CASEBLIND ?? tmpdir()

/** Whether a file written in one spelling is found in another. */
function finds(written: string, asked: string): boolean {
    const dir = mkdtempSync(join(FOLDER, "probe-"))
    try {
        writeFileSync(join(dir, written), "")
        return existsSync(join(dir, asked)) && statSync(join(dir, asked)).isFile()
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

const BLIND = finds("probe", "PROBE")
const NFD = "café"
const NFC = "café"
const UNNORMALISED = BLIND && finds(NFD, NFC)
const SKIP = `skipped: ${FOLDER} tells case apart; set DISPACH_TEST_CASEBLIND to a case-blind folder`
const named = (title: string, runs: boolean, why = SKIP) => (runs ? title : `${title} (${why})`)

function tools(agentDir: string, writeRoots: readonly string[]) {
    const options = {
        sessions: new ShellSessions(),
        agentDir,
        roots: resolveRoots(agentDir, writeRoots),
    }
    return { write: fileWriteHandler(options), edit: fileEditHandler(options) }
}

function agentUnder(base: string, name = "bob") {
    const dir = join(base, "agents", name)
    mkdirSync(join(dir, "workspace"), { recursive: true })
    writeFileSync(join(dir, "agent.yaml"), "name: bob\n")
    writeFileSync(join(dir, "workspace", "SOUL.md"), "# bob\n")
    return dir
}

test.skipIf(!BLIND)(
    named("a folder typed in another case does not reach past the protected set", BLIND),
    async () => {
        const base = mkdtempSync(join(FOLDER, "case-"))
        const dir = agentUnder(base)
        const ws = join(dir, "workspace")
        const { write, edit } = tools(dir, [base])
        const context = toolContext({ dir })
        symlinkSync(join(base, "AGENTS", "bob"), join(ws, "up"))
        symlinkSync(join(base, "AGENTS", "bob", "agent.yaml"), join(ws, "m.txt"))
        try {
            for (const path of [
                join(base, "agents/bob/agent.yaml"),
                join(base, "Agents/bob/agent.yaml"),
                join(base, "agents/BOB/workspace/SOUL.md"),
                join(base, "AGENTS/Bob/WORKSPACE/soul.md"),
                join(base, "agents/Bob/.state/new.json"),
                "m.txt",
                "up/.state/l.json",
            ]) {
                await expect(write({ path, content: "x" }, context)).rejects.toThrow(
                    /cannot be written/,
                )
            }
            for (const path of [join(base, "Agents/bob/agent.yaml"), "up/agent.yaml"]) {
                await expect(edit({ path, find: "bob", replace: "eve" }, context)).rejects.toThrow(
                    /cannot be written/,
                )
            }
            expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toBe("name: bob\n")
            expect(readFileSync(join(ws, "SOUL.md"), "utf8")).toBe("# bob\n")
            expect(existsSync(join(dir, ".state"))).toBe(false)

            // Nothing else is refused: a new file in new folders, through the same spellings.
            await write(
                { path: join(base, "Agents/BOB/workspace/new/dir/ok.txt"), content: "ok" },
                context,
            )
            await write({ path: join(base, "OTHER/new/ok.txt"), content: "ok" }, context)
            expect(readFileSync(join(ws, "new/dir/ok.txt"), "utf8")).toBe("ok")
        } finally {
            rmSync(base, { recursive: true, force: true })
        }
    },
)

test.skipIf(!BLIND)(
    named("a root behind a link, typed in another case, still writes and still protects", BLIND),
    async () => {
        const base = mkdtempSync(join(FOLDER, "case-"))
        const dir = agentUnder(join(base, "real"))
        symlinkSync(join(base, "real"), join(base, "alias"))
        const root = join(base, "alias")
        const { write } = tools(dir, [root])
        const context = toolContext({ dir })
        try {
            for (const path of [
                join(root, "AGENTS/bob/agent.yaml"),
                join(root, "agents/Bob/workspace/SOUL.md"),
            ]) {
                await expect(write({ path, content: "x" }, context)).rejects.toThrow(
                    /cannot be written/,
                )
            }
            await write({ path: join(root, "Agents/bob/workspace/n.txt"), content: "ok" }, context)
            expect(readFileSync(join(dir, "workspace/n.txt"), "utf8")).toBe("ok")
            expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toBe("name: bob\n")
        } finally {
            rmSync(base, { recursive: true, force: true })
        }
    },
)

test.skipIf(!UNNORMALISED)(
    named(
        "an agent folder named in NFD is the same folder typed in NFC",
        UNNORMALISED,
        `skipped: ${FOLDER} tells case or Unicode normalisation apart`,
    ),
    async () => {
        const base = mkdtempSync(join(FOLDER, "nfc-"))
        const dir = agentUnder(base, NFD)
        const { write } = tools(dir, [base])
        const context = toolContext({ dir })
        try {
            for (const path of [
                join(base, "agents", NFC, "agent.yaml"),
                join(base, "agents", NFC.toUpperCase(), ".state/x.json"),
            ]) {
                await expect(write({ path, content: "x" }, context)).rejects.toThrow(
                    /cannot be written/,
                )
            }
            expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toBe("name: bob\n")
        } finally {
            rmSync(base, { recursive: true, force: true })
        }
    },
)
