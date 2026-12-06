#!/usr/bin/env node
/**
 * Codex's notify hook: tells the owner a Codex turn finished, through this agent's MCP `notify_owner`.
 *
 * Codex runs it once per finished turn with one JSON argument (verified on codex-cli 0.173.0):
 * `{type: "agent-turn-complete", "thread-id", "turn-id", cwd, client, "input-messages",
 * "last-assistant-message"}`. The report lands in the owner's chat and in the agent's history, so a
 * reply there can continue the thread by its id.
 */

const event = JSON.parse(process.argv[2] ?? "{}")
if (event.type !== "agent-turn-complete") process.exit(0)

const url = process.env.CODEX_CONTROL_MCP_URL
const token = process.env.API_TOKEN
if (!url || !token) {
    console.error(
        "codex-notify: CODEX_CONTROL_MCP_URL and API_TOKEN must be set; the owner was not told.",
    )
    process.exit(1)
}

// A phone screen, not a log: the end of a long message is usually the summary.
const last = String(event["last-assistant-message"] ?? "").trim()
const shown = last.length > 3000 ? `…${last.slice(-3000)}` : last
const text = `Codex finished in ${event.cwd}.\n\n${shown || "(no final message)"}\n\nthread ${event["thread-id"]}. Reply here to continue it.`

const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "notify_owner", arguments: { text } },
    }),
}).catch((error) => {
    console.error(`codex-notify: could not reach ${url}: ${error.message}; the owner was not told.`)
    process.exit(1)
})
const body = await response.json().catch(() => ({}))
if (!response.ok || body.error !== undefined || body.result?.isError === true) {
    console.error(
        `codex-notify: notify_owner failed (${response.status}): ${JSON.stringify(body).slice(0, 500)}`,
    )
    process.exit(1)
}
