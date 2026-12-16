/**
 * A pipe where the runtime expects a file. Opening one to read waits for a writer, and a synchronous wait
 * stops every agent in the process, so each case runs in a child that is killed when it hangs.
 */

import { spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, test } from "./_harness.ts"

const SRC = resolve(import.meta.dirname, "../src/index.ts")
const FIFO = spawnSync("mkfifo", ["--help"]).error === undefined

/** Runs `body` with `core` and `dir` in a child, and returns what it printed, or HUNG. */
function child(body: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pipes-")))
    spawnSync("mkfifo", [join(dir, "agent.yaml"), join(dir, "p")])
    const script = join(dir, "case.ts")
    writeFileSync(
        script,
        `import * as core from ${JSON.stringify(SRC)}\nconst dir = ${JSON.stringify(dir)}\n${body}\n`,
    )
    const ran = spawnSync(process.execPath, [script], { timeout: 4000, encoding: "utf8" })
    return ran.error === undefined ? ran.stdout.trim() : "HUNG"
}

const codeOf = (call: string) =>
    `try { ${call}; console.log("read") } catch (error) { console.log(error.code ?? error.message) }`

// No mkfifo, no pipes to test.
if (FIFO)
    describe("a pipe", () => {
        test("at agent.yaml is refused by the load, the listing and the files of a stopped agent", () => {
            for (const call of [
                "core.loadManifest(dir + '/agent.yaml')",
                "core.readManifestHeader(dir + '/agent.yaml')",
                "core.manifestFiles(dir + '/agent.yaml')",
            ]) {
                expect(child(codeOf(call))).toBe("manifest_unreadable")
            }
        })

        test("is refused under confine wherever it is, not waited on", () => {
            const reach = "core.commandReach({ confine: 'workspace' }, dir)"
            // Outside every place commands can write, as a file tool reads it.
            const files = `core.agentFiles(${reach}, { check: () => {} })`
            expect(child(codeOf(`${files}.readFileSync(\`\${dir}/p\`)`))).toBe(
                "file_link_unresolved",
            )
            // To write with nobody reading, which is ENXIO.
            expect(child(codeOf(`${files}.writeFileSync(\`\${dir}/p\`, "x")`))).toBe(
                "file_link_unresolved",
            )
        })

        test("without confine is read as before, without stopping the process", () => {
            // Waits for a writer in the background, as at HEAD, while timers still run.
            const said = child(`
let ticks = 0
const timer = setInterval(() => { ticks += 1 }, 10)
const read = core.agentFiles(undefined, { check: () => {} }).readFile(\`\${dir}/p\`, "utf8")
const { writeFileSync: put } = await import("node:fs")
setTimeout(() => put(\`\${dir}/p\`, "hello"), 300)
console.log(await read, ticks > 5)
clearInterval(timer)`)
            expect(said).toBe("hello true")
        })
    })
