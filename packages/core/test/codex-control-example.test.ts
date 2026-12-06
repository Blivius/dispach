/**
 * `examples/codex-control` (phase 39, decision 20.5): Codex steered from a chat.
 *
 * The example ships no code of its own in core, so what is guarded here is what the example
 * promises: the manifest loads, its policy lets exactly the two wrappers run and nothing else (a
 * bypass flag, a compound command, a bare `codex`), and the notify hook turns Codex's payload into
 * one `notify_owner` call on the agent's MCP endpoint.
 */

import { spawn, spawnSync } from "node:child_process"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadManifest } from "../src/manifest/load.ts"
import { decidePolicy } from "../src/tools/policy.ts"
import { describe, expect, test } from "./_harness.ts"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
const EXAMPLE = join(ROOT, "examples", "codex-control")

function loaded() {
    return loadManifest(join(EXAMPLE, "agent.yaml"), {
        env: {
            ...process.env,
            FALLBACK_API_KEY: "stub",
            TELEGRAM_BOT_TOKEN: "stub",
            API_TOKEN: "stub",
        },
    })
}

describe("examples/codex-control", () => {
    test("the manifest loads, with an owner target on its one channel", () => {
        const { manifest } = loaded()
        expect(manifest.id).toBe("codex-control")
        expect(manifest.delivery?.targets.owner?.channel).toBe("tg")
        expect(manifest.channels?.[0]?.allowFrom).toEqual([manifest.delivery?.targets.owner?.to])
    })

    test("the policy runs the two wrappers and refuses everything else", () => {
        const policy = loaded().manifest.tools.policy
        const decide = (command: string) =>
            decidePolicy(policy, { slug: "exec", match: command }).effect

        expect(decide('bin/codex-job /Users/me/repo "fix the flaky test"')).toBe("allow")
        expect(decide('bin/codex-reply 01a24aa8-89d6 "also add a test"')).toBe("allow")

        // The reason for the wrappers: a rule on `codex exec *` would match these too.
        expect(decide("codex exec --dangerously-bypass-approvals-and-sandbox hi")).toBe("deny")
        expect(decide("codex exec -s danger-full-access hi")).toBe("deny")
        expect(decide('bin/codex-job /repo "x" --dangerously-bypass-approvals-and-sandbox')).toBe(
            "deny",
        )
        // Compound commands are matched per subcommand, so an allowed head carries nothing.
        expect(decide('bin/codex-job /repo "x"; rm -rf ~/src')).toBe("deny")
        expect(decide("cat ~/.ssh/id_ed25519")).toBe("deny")
        expect(decide("bin/codex-reply --full-auto hi")).toBe("deny")
        expect(decide("bin/codex-job -C / hi")).toBe("deny")
        expect(decidePolicy(policy, { slug: "now" }).effect).toBe("allow")
    })

    test("the notify hook sends Codex's report as one notify_owner call", async () => {
        const received: { auth: string | undefined; body: unknown }[] = []
        const server = createServer((request, response) => {
            let data = ""
            request.on("data", (chunk) => {
                data += String(chunk)
            })
            request.on("end", () => {
                received.push({ auth: request.headers.authorization, body: JSON.parse(data) })
                response.setHeader("content-type", "application/json")
                response.end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        result: { isError: false, content: [] },
                    }),
                )
            })
        })
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
        const { port } = server.address() as AddressInfo
        try {
            const payload = {
                type: "agent-turn-complete",
                "thread-id": "01a24aa8-89d6-7692-b638-4cd23fbb0330",
                "turn-id": "t1",
                cwd: "/Users/me/repo",
                client: "codex_exec",
                "input-messages": ["fix it"],
                "last-assistant-message": "Fixed the flaky test by awaiting the timer.",
            }
            const run = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
                // spawnSync would block the event loop the fake server answers on.
                const child = spawn(
                    "node",
                    [
                        join(EXAMPLE, "workspace", "bin", "codex-notify.mjs"),
                        JSON.stringify(payload),
                    ],
                    {
                        env: {
                            ...process.env,
                            CODEX_CONTROL_MCP_URL: `http://127.0.0.1:${port}/v1/agents/codex-control/mcp`,
                            API_TOKEN: "secret-123",
                        },
                    },
                )
                let stderr = ""
                child.stderr.on("data", (chunk) => {
                    stderr += String(chunk)
                })
                child.on("close", (status) => resolve({ status, stderr }))
            })
            expect(run).toEqual({ status: 0, stderr: "" })
            expect(received.length).toBe(1)
            expect(received[0]?.auth).toBe("Bearer secret-123")
            const call = received[0]?.body as {
                method: string
                params: { name: string; arguments: { text: string } }
            }
            expect(call.method).toBe("tools/call")
            expect(call.params.name).toBe("notify_owner")
            expect(call.params.arguments.text).toContain("Fixed the flaky test")
            expect(call.params.arguments.text).toContain(
                "thread 01a24aa8-89d6-7692-b638-4cd23fbb0330",
            )
        } finally {
            server.close()
        }
    })

    test("the wrappers refuse a flag where a thread id or a repo path belongs", () => {
        const env = { ...process.env, CODEX_CONTROL_MCP_URL: "http://x", API_TOKEN: "y" }
        const bin = join(EXAMPLE, "workspace", "bin")
        // Before `--`, a flag-shaped thread id would reach Codex as an option.
        const reply = spawnSync(
            "sh",
            [join(bin, "codex-reply"), "--dangerously-bypass-approvals-and-sandbox", "hi"],
            { env, encoding: "utf8" },
        )
        expect(reply.status).toBe(2)
        expect(reply.stderr).toContain("is not a thread id")
        const job = spawnSync("sh", [join(bin, "codex-job"), "-x", "hi"], { env, encoding: "utf8" })
        expect(job.status).toBe(2)
        expect(job.stderr).toContain("cannot start with")
    })

    test("the notify hook says so, and fails, when it cannot reach the owner", () => {
        const run = spawnSync(
            "node",
            [
                join(EXAMPLE, "workspace", "bin", "codex-notify.mjs"),
                JSON.stringify({ type: "agent-turn-complete", "thread-id": "t" }),
            ],
            { env: { ...process.env, CODEX_CONTROL_MCP_URL: "", API_TOKEN: "" }, encoding: "utf8" },
        )
        expect(run.status).toBe(1)
        expect(run.stderr).toContain("the owner was not told")
    })
})
