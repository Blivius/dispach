/**
 * The key matrix's far end: the built binary, under Node, in a real pty.
 *
 * `key-matrix.test.tsx` proves every surface against Ink's parser in-process. What it cannot see is the host:
 * which keyboard flags the process actually pushes, whether mouse tracking is switched on, and whether the
 * chat's raw-stdin mouse listener gets the bytes a terminal writes, with Ink 8 reading the same stream. So one
 * session, driven the way a terminal drives it: a letter as kitty's press and release, mouse reports into the
 * composer, then an approval answered by ↓ and enter, each as press and release. Each must act once.
 *
 * Skipped with a named reason when `dist` is absent (build first, as CI does) or this Bun has no pty.
 */

import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { BRAND } from "@dispach/core"

const ENTRY = resolve(import.meta.dirname, "..", "dist", "index.js")
const PREFIX = BRAND.envPrefix

interface Pty {
    write(data: string): void
    close(): void
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences are what is being removed
const ANSI = /\u001B\[[0-9;?<>=:]*[ -/]*[@-~]|\u001B\][^\u0007]*\u0007|\u001B[()][A-Z0-9]|\u001B./g

/** The last frame Ink drew: everything after its final synchronized-output begin, escapes removed. */
function lastFrame(out: string): string {
    const at = out.lastIndexOf("\u001B[?2026h")
    return (at < 0 ? out : out.slice(at)).replace(ANSI, "")
}

describe("the built binary in a pty", () => {
    test("one keystroke is one action, and no mouse report reaches the message", async () => {
        if (!existsSync(ENTRY)) {
            console.warn(`skipped: ${ENTRY} is missing; run \`bun run build\` first`)
            return
        }
        if (process.platform === "win32") {
            console.warn("skipped: Bun has no pty on Windows")
            return
        }

        const home = mkdtempSync(join(tmpdir(), "key-matrix-"))
        const agentDir = join(home, "agent")
        mkdirSync(agentDir)
        // A model that asks for one command, then says it is done: enough to raise the approval card.
        let calls = 0
        const server = Bun.serve({
            port: 0,
            async fetch(request) {
                calls += 1
                const { messages } = (await request.json()) as { messages: { role: string }[] }
                const answered = messages.some((message) => message.role === "assistant")
                const content = answered ? "Done." : "ACTION: exec\ncommand: echo matrix-ran\nEND"
                const chunk = JSON.stringify({ choices: [{ delta: { content } }] })
                return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
                    headers: { "content-type": "text/event-stream" },
                })
            },
        })
        const manifest = join(agentDir, "agent.yaml")
        writeFileSync(
            manifest,
            [
                `apiVersion: ${BRAND.slug}/v1`,
                "id: matrix",
                "model:",
                "  main:",
                "    id: test-model",
                `    baseUrl: http://127.0.0.1:${server.port}/v1`,
                "    apiKeyEnv: MODEL_API_KEY",
                "tools:",
                "  providers:",
                "    system: {}",
                "  pinned: [exec]",
                "  policy:",
                "    mode: ask",
                "",
            ].join("\n"),
        )

        let out = ""
        const decoder = new TextDecoder()
        const proc = Bun.spawn(["node", ENTRY, "run", manifest], {
            cwd: home,
            env: {
                ...process.env,
                HOME: home,
                [`${PREFIX}HOME`]: home,
                [`${PREFIX}NO_BOOTSTRAP`]: "1",
                // CI=true would make the CLI pick its plain path; this test is about the terminal one.
                CI: "false",
                MODEL_API_KEY: "x",
                TERM: "xterm-256color",
            },
            terminal: {
                cols: 100,
                rows: 34,
                data(_terminal: unknown, bytes: Uint8Array) {
                    out += decoder.decode(bytes, { stream: true })
                },
            },
        } as Parameters<typeof Bun.spawn>[1])
        const pty = (proc as unknown as { terminal: Pty }).terminal

        const waitFor = async (check: () => boolean, ms = 15_000): Promise<boolean> => {
            const end = Date.now() + ms
            while (Date.now() < end) {
                if (check()) return true
                await Bun.sleep(50)
            }
            return false
        }
        /** One write per chunk with a gap, the way a terminal writes a press and then its release. */
        const send = async (...chunks: string[]): Promise<void> => {
            for (const chunk of chunks) {
                pty.write(chunk)
                await Bun.sleep(60)
            }
        }

        try {
            expect(await waitFor(() => lastFrame(out).includes("test-model"))).toBe(true)
            // The handshake: one flag (disambiguate), never 3, which asked for the releases (21.32).
            expect(out).toContain("\u001B[>1u")
            expect(out).not.toContain("\u001B[>3u")
            expect(out).toContain("\u001B[?1000h\u001B[?1002h\u001B[?1006h")

            // A letter as press and release between two plain ones; the wheel and a click mid-word.
            await send(
                "x",
                "\u001B[113;1:1u",
                "\u001B[113;1:3u",
                "\u001B[<64;10;5M",
                "\u001B[<0;10;5M",
                "\u001B[<0;10;5m",
                "y",
            )
            expect(await waitFor(() => lastFrame(out).includes("xqy"))).toBe(true)
            expect(lastFrame(out)).not.toContain("[<")
            expect(lastFrame(out)).not.toContain("xqqy")

            // ^U clears the draft, then a message that raises the card.
            await send("\u0015", "g", "o", "\r")
            expect(await waitFor(() => lastFrame(out).includes("echo matrix-ran"))).toBe(true)
            await Bun.sleep(200)

            // ↓ and enter, each as press and release: option 2, "yes, and don't ask again". Doubled, ↓
            // lands on "no" and enter answers twice.
            await send("\u001B[1;1:1B", "\u001B[1;1:3B", "\u001B[13;1:1u", "\u001B[13;1:3u")
            expect(await waitFor(() => lastFrame(out).includes("Done."))).toBe(true)
            expect(readFileSync(manifest, "utf8")).toContain("exec(echo")
            expect(calls).toBe(2)
        } finally {
            proc.kill()
            pty.close()
            await server.stop(true)
            rmSync(home, { recursive: true, force: true })
        }
    }, 60_000)
})
