# Coding agents: plugin and MCP

Two separate ways for a coding agent such as Claude Code, Codex, Antigravity or Gemini CLI to work with Dispach:

| | What it gives the coding agent | Needs |
| --- | --- | --- |
| **The plugin** | Skills: the procedures for installing Dispach, creating and serving an agent, channels, tools, schedules, the HTTP API, debugging, and steering Codex from a chat | Nothing running; the skills call the `dispach` command |
| **The MCP endpoint** | Tools on one of your running agents: ask it something, decide its approvals, and message you in its chat | A served agent and a token |

## The plugin

[blivius/dispach-plugins](https://github.com/blivius/dispach-plugins) is the official plugin: seven skills, Markdown only, with no hooks, binaries or MCP server. Every skill sends the coding agent to `dispach <command> --help` rather than copying a flag list, so it stays right as the CLI changes.

Install it from the repository with your coding agent's own command:

| Agent | Install | Update |
| --- | --- | --- |
| Claude Code | `claude plugin marketplace add blivius/dispach-plugins`, then `claude plugin install dispach@dispach-plugins` | `claude plugin update dispach@dispach-plugins` |
| Codex | `codex plugin marketplace add blivius/dispach-plugins`, then `codex plugin add dispach@dispach-plugins` | `codex plugin marketplace upgrade dispach-plugins`, then the same `add` |
| Gemini CLI | `gemini extensions install https://github.com/blivius/dispach-plugins` | `gemini extensions update dispach` |
| Antigravity | `agy plugin install https://github.com/blivius/dispach-plugins` | the same `install` |
| Any agent ([skills.sh](https://skills.sh)) | `npx skills add blivius/dispach-plugins` | `npx skills update` |

Inside Claude Code the same commands work as `/plugin marketplace add …` and `/plugin install …`. `npx skills add` installs into the current project; add `-g` for every project.

Then ask in plain words, for example *"set up a Dispach agent that answers on Telegram"* or *"call my Dispach agent from this route"*.

| Skill | Covers |
| --- | --- |
| [`dispach-setup`](https://github.com/blivius/dispach-plugins/blob/main/skills/dispach-setup/SKILL.md) | install, `dispach init --yes`, secrets, validate, serve |
| [`dispach-channels`](https://github.com/blivius/dispach-plugins/blob/main/skills/dispach-channels/SKILL.md) | Telegram, WhatsApp, Slack, Teams, `allowFrom`, delivery addresses |
| [`dispach-tools`](https://github.com/blivius/dispach-plugins/blob/main/skills/dispach-tools/SKILL.md) | shell and files, web, remote MCP servers, Composio, `tools.policy` |
| [`dispach-schedules`](https://github.com/blivius/dispach-plugins/blob/main/skills/dispach-schedules/SKILL.md) | cron, interval and one-shot schedules delivered to a chat |
| [`dispach-api`](https://github.com/blivius/dispach-plugins/blob/main/skills/dispach-api/SKILL.md) | the HTTP API and the TypeScript client |
| [`dispach-debug`](https://github.com/blivius/dispach-plugins/blob/main/skills/dispach-debug/SKILL.md) | status, validate, logs, turn records, error hints |
| [`dispach-codex`](https://github.com/blivius/dispach-plugins/blob/main/skills/dispach-codex/SKILL.md) | the MCP endpoint and the `codex-control` example below |

Each skill is one Markdown file, readable on GitHub as written. To take one skill instead of all seven, `npx skills add blivius/dispach-plugins --skill dispach-channels`. To use one without installing anything, `npx skills use blivius/dispach-plugins@dispach-setup` prints it as a prompt to paste into any agent.

If a skill gives wrong steps or an install fails, [open an issue on blivius/dispach-plugins](https://github.com/blivius/dispach-plugins/issues); its [README](https://github.com/blivius/dispach-plugins#help) lists where to ask about everything else.

The skills tell the coding agent never to read an agent's `.env` or ask for a secret in the chat: the person fills secrets in themselves, with `dispach config env <agent> <NAME>`.

## The MCP endpoint

Every served agent answers MCP (Streamable HTTP) at:

```
POST http://127.0.0.1:7420/v1/agents/<agent-id>/mcp
```

It is the HTTP API in another encoding, not a new authority. Each tool runs the matching route as the same principal, so a scoped key's limits hold exactly as they do over HTTP, and the route itself needs the `chat` capability. `tools/list` shows only the tools the key's capabilities allow.

| Tool | Capability | Does |
| --- | --- | --- |
| `ask(text, session?, waitSeconds?)` | `chat` | Sends the agent a message and waits for the turn |
| `get_turn(turnId, waitSeconds?)` | `read` | Reads a turn, with that session's pending approvals |
| `list_approvals()` | `read` | The agent's pending approvals |
| `decide_approval(approvalId, granted)` | `chat` | Grants or denies one |
| `notify_owner(text)` | `chat` | Sends you a message in the agent's chat |
| `ask_owner(question, waitSeconds?)` | `chat` | Asks you there; your next message in that chat is the answer |
| `get_reply(questionId, waitSeconds?)` | `read` | Reads that answer, for the key that asked only |

`waitSeconds` defaults to 45 and is capped at 230. A tool that fails returns `isError: true` with the error's code and hint in its text.

### A token for the coding agent

Use a scoped key rather than the server token. It is printed once:

```bash
dispach credential create --label coding-agent --agents <agent-id> --can read,chat
```

### The owner tools

`notify_owner`, `ask_owner` and `get_reply` are listed only when the manifest names an owner target and the key can reach that chat's session:

```yaml
delivery:
  targets:
    owner: { channel: tg, to: "<numeric chat id>" }
```

`dispach schedules <agent> --recipients` lists the addresses the agent can deliver to. Then run `dispach owner adopt <agent>`, so your messages, the notices and the coding agent's questions are one conversation.

One question is open per agent at a time; another waits behind it. Your answer starts no turn: the question and the answer are recorded in the chat's history. An unanswered question lasts at most 24 hours, and a restart abandons it.

### Connecting a coding agent

| Agent | How |
| --- | --- |
| Claude Code | `/plugin install dispach-agent@dispach-plugins`. It asks for the server URL, the agent id and the token |
| Antigravity | `agy plugin install https://github.com/blivius/dispach-plugins/tree/main/plugins/dispach-agent`, then `agy plugin enable dispach-agent`, which asks for the URL and token |
| Codex | `dispach mcp-config <agent>` prints the `codex mcp add dispach -- …` line, which runs `dispach mcp` and needs no token. For a server on another machine, `codex mcp add dispach --url <server>/v1/agents/<agent-id>/mcp --bearer-token-env-var DISPACH_TOKEN`, with the key in `DISPACH_TOKEN` |
| Gemini CLI | Add the server under `mcpServers` in `settings.json`, as below |
| Any client that launches a command | `dispach mcp-config <agent>` prints its configuration, as below |

```json
{
  "mcpServers": {
    "dispach": {
      "httpUrl": "http://127.0.0.1:7420/v1/agents/<agent-id>/mcp",
      "headers": { "Authorization": "Bearer ${DISPACH_TOKEN}" }
    }
  }
}
```

A client that starts its servers as commands (stdio), such as Claude Desktop or a desktop plugin, runs `dispach mcp`. It relays to the endpoint of an agent served on the same machine and finds the token there itself, so the client's configuration holds no secret. With no agent named it uses the one agent being served, and keeps it until the client closes; with several, it names them and you pick one.

Get the configuration from `dispach mcp-config <agent>`, or `/mcp-config` in a session. It prints the `claude mcp add` and `codex mcp add` lines and an `mcpServers` block with every path absolute:

```json
{
  "mcpServers": {
    "dispach": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/opt/homebrew/lib/node_modules/dispach/dist/index.js", "mcp", "/Users/you/.dispach/agents/milo/agent.yaml"]
    }
  }
}
```

Absolute, because a desktop app on macOS starts with launchd's `PATH`, which has no `node` and no `dispach`: `"command": "dispach"` works from a terminal and fails in the app. Run `mcp-config` again after changing Node versions or moving the install. `mcp-config --json` gives the same facts for a script.

`codex exec` with `approval_policy = "never"` refuses a tool that is not read-only unless the server allows it. For headless Codex runs, add this under `[mcp_servers.dispach]` in `~/.codex/config.toml`:

```toml
default_tools_approval_mode = "approve"
```

## Steering Codex from a chat

[`examples/codex-control`](https://github.com/blivius/dispach/tree/main/examples/codex-control) puts the two together. A Dispach agent on Telegram starts `codex exec` jobs on your repos. Codex asks you in the chat when it needs a decision (`ask_owner`), its report arrives when it finishes (`notify_owner`), and your reply continues the same Codex session. Its README lists the setup in order.

The agent can run exactly two wrapper scripts, because `tools.policy` denies everything else. The wrappers fix Codex's flags, including the `workspace-write` sandbox. Never allow `codex exec *` itself: a policy rule matches argument text, so that rule would also allow `--dangerously-bypass-approvals-and-sandbox`. Keep `allowFrom` to yourself, since anyone who can message the agent as you can run Codex on your repos.
