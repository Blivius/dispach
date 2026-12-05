/**
 * `run --plain` says so when a reply it already printed was withdrawn.
 *
 * The plain path writes the reply as it streams, and a pipe cannot take text back, so a draft the
 * runtime withdraws (a claim that something was done when nothing ran) is already on stdout when
 * `tool.repair` arrives with `withdrawn: true`. A line saying the text above is not the answer is the
 * only honest thing left, and it is printed on a one-shot run too, because whatever parses the output
 * needs it most. Spawns the built binary, because the plain path's subscription is inside `runCommand`.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { BRAND } from "@dispach/core"

const BINARY = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js")

const roots: string[] = []
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Calls `now`, claims a save that never happened, then answers once the claim is withdrawn. */
function model() {
    return Bun.serve({
        port: 0,
        async fetch(request) {
            const step = (
                JSON.parse(await request.text()) as { messages: { role: string }[] }
            ).messages.filter((message) => message.role === "assistant").length
            const script = [
                "ACTION: now\nEND",
                "It is nine, and I've saved that for you.",
                "It is nine. Nothing was saved.",
            ]
            const content = script[step] ?? "Done."
            const frame = `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
            return new Response(`${frame}data: [DONE]\n\n`, {
                headers: { "content-type": "text/event-stream" },
            })
        },
    })
}

describe("run --plain and a withdrawn reply", () => {
    test("a one-shot run marks the withdrawn text and prints the answer after it", async () => {
        const server = model()
        try {
            const home = mkdtempSync(join(tmpdir(), "withdrawn-plain-"))
            roots.push(home)
            const manifest = join(home, "agent.yaml")
            writeFileSync(
                manifest,
                `apiVersion: ${BRAND.apiVersion}
id: plain
model:
  main:
    id: test-model
    baseUrl: http://127.0.0.1:${server.port}/v1
    apiKeyEnv: MODEL_API_KEY
tools:
  pinned: [now]
`,
            )
            const child = spawn(
                process.execPath,
                [
                    BINARY,
                    "run",
                    manifest,
                    "--input",
                    "what time is it?",
                    "--plain",
                    "--store",
                    join(home, "store.db"),
                ],
                {
                    env: {
                        ...process.env,
                        MODEL_API_KEY: "test-key",
                        [`${BRAND.envPrefix}HOME`]: join(home, BRAND.stateDir),
                        [`${BRAND.envPrefix}NO_BOOTSTRAP`]: "1",
                    },
                    stdio: ["ignore", "pipe", "pipe"],
                },
            )
            let out = ""
            child.stdout.on("data", (chunk: Buffer) => {
                out += chunk.toString()
            })
            await new Promise<void>((resolve) => child.on("exit", () => resolve()))
            const withdrawn = out.indexOf("the text above was withdrawn")
            expect(out.indexOf("I've saved that")).toBeGreaterThan(-1)
            expect(withdrawn).toBeGreaterThan(out.indexOf("I've saved that"))
            expect(out.indexOf("Nothing was saved.")).toBeGreaterThan(withdrawn)
        } finally {
            server.stop(true)
        }
    }, 30_000)
})
