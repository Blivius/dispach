# 27 — MCP inbound and Codex control

Planned with Moeen on 2026-12-06. Research and the reasoning behind every gate:
`~/Personal/blivius-hq/research/2026-12-06-dispach-official-plugins.md` (builds on the 2026-11-28 MCP
note). Decisions 20.1–20.6 carry the reasoning; this file is the order and the bar. One GitHub issue
and one branch off `development` per phase.

| Phase | What | Status |
| --- | --- | --- |
| 38 | `packages/channel-mcp`: an agent answers MCP clients (Codex first, then Claude Code and Antigravity) | planned |
| 39 | `examples/codex-control`: Codex steered from Telegram/WhatsApp through an agent | planned, after 38 |
| — | The `dispach` plugin (skills) for Claude, Codex, Antigravity, Gemini CLI and skills.sh | **another repo** (`blivius/dispach-plugins`, decision 20.6) |
| — | ChatGPT web custom connector | **parked**: needs this server to be an OAuth authorization server (20.2) |

## Phase 38 — MCP inbound

Decisions 20.1–20.4. The template is `packages/channel-a2a/src/server.ts`: a request becomes a turn, the
reply goes through the outbox, and sessions are keyed by the caller.

**Deliverables.**
- `packages/channel-mcp`, mounted with `defineRoute` (14.45) at
  `/v1/agents/<id>/plugins/mcp/`. That gives **one MCP server per agent**, behind the gate every
  first-party route uses, so there is no `list_agents` and no `agent` argument.
- Streamable HTTP, hand-written. It answers the stateless 2026-07-28 shape *and* the 2025-11-25
  `initialize` handshake, because clients still speak both.
- Tools, each with a `title` and explicit annotations:

| Tool | Hint | Does |
| --- | --- | --- |
| `ask(text, session?)` | not readOnly, not destructive | Starts a turn. Waits up to `waitSeconds` (default 45, capped under the client's tool timeout), then returns the text, or `{turnId, status: "running"}` |
| `get_turn(turnId, waitSeconds?)` | readOnly | Status, text and pending approvals for that turn |
| `list_approvals()` | readOnly | Owner principals only |
| `decide_approval(approvalId, granted, note?)` | **destructive** | Owner principals only. The server re-checks the principal and the exact pending call ID; the client's confirm UI is not the boundary |
| `get_limits()` | readOnly | The floor: what this agent cannot change |
| `notify_owner(text)` | not readOnly | Delivers `text` to the owner on the agent's channel through the outbox |
| `ask_owner(question, waitSeconds?)` | not readOnly | Delivers the question and waits for the owner's reply, else returns `{questionId}` for `get_reply` |
| `get_reply(questionId, waitSeconds?)` | readOnly | The owner's answer, once there is one |

- Sessions `mcp:<principal>:<session|default>`. A caller that isn't the owner is `senderKind: "agent"`,
  untrusted and acting for nobody, exactly as an A2A peer (14.47).
- Docs: `04-SPEC-WIRE.md` for every new event, `03-SPEC-PLUGIN-API.md` if `defineRoute` grows, and a
  guide page with the Codex `config.toml` and `claude mcp add` snippets.

**The one open design question, settled in a spec before code: how a reply is matched to `ask_owner`.**
The owner answers in an ordinary chat, so the next inbound message has to resolve the pending question
instead of starting a turn. The candidates are reply-to-quote where the channel has it (Telegram,
WhatsApp) and "the next owner message within N minutes" otherwise. It must never resolve from a
non-owner sender. Write `28-SPEC-MCP-INBOUND.md` first; it decides this and the event names.

**Non-goals.**
- OAuth: an authorization server, CIMD or DCR (20.2).
- MCP Tasks, MCP Apps cards, elicitation.
- A directory listing.
- Anything that starts a coding agent; that is phase 39.

**Acceptance (in the container, per memory `test-inside-the-container`).**
- [ ] Codex with `[mcp_servers.<agent>] url = …` and `bearer_token_env_var` lists the eight tools.
- [ ] `ask` returns text on a short turn and a `turnId` on a long one; `get_turn` finishes it.
- [ ] An `approval.requested` is answered from Codex with an owner key, and the turn continues. A
      non-owner key gets a refusal from `decide_approval` and sees no approvals.
- [ ] `ask_owner` from Codex arrives on a real Telegram bot; the reply comes back through `get_reply`.
      A reply from a non-owner chat never resolves it.
- [ ] Principal A cannot read B's turn, approval or question. The test is revert-checked: drop the
      principal check and watch it go red.
- [ ] The same tools work from `claude mcp add --transport http … --header "Authorization: Bearer …"`.
- [ ] `bun test`, `bun run test:node`, typecheck, lint, `check:deps` and `bench:boot` all pass. Run the
      built entry under `node` (the server rule in `CLAUDE.md`).

## Phase 39 — Codex control from Telegram/WhatsApp

Decision 20.5. It ships as an example, not as core: a manifest plus a skill, built on phase 38 and on
Sign in with ChatGPT (18.3).

**Deliverables.**
- `examples/codex-control/agent.yaml`:
  - The model is the owner's ChatGPT plan (`api: openai-responses`, `options: { auth: chatgpt }`),
    with an API-key **fallback** model, because Codex and the agent share one plan limit.
  - `tools.policy` allows `codex exec*` and nothing broader.
  - A Telegram or WhatsApp channel, with `allowFrom` set to the owner.
- A `codex` skill for that agent:
  - It starts `codex exec --json --sandbox workspace-write -C <repo> "<task>"` through `exec` with
    `background: true`, sends follow-ups through `codex exec resume`, and reads flags from
    `codex exec --help` rather than hardcoding them.
  - It never passes `--dangerously-bypass-approvals-and-sandbox`.
- The Codex side:
  - `config.toml` points Codex's MCP at the agent's phase-38 endpoint, so Codex can `ask_owner` and
    `notify_owner`.
  - Its `notify` hook POSTs completion to the agent, so a backgrounded job's end reaches the owner.

**Verify before writing (unverified on 2026-12-06):**
- whether an owner-bound Telegram or WhatsApp sender has `forOwner` true, so 18.3 spends the plan on
  their turns;
- the `codex exec resume` syntax and the `notify` payload, on the installed Codex version.

**Non-goals.**
- Claude Code or Antigravity workers. Same shape later; Claude Code channels are allowlist-only.
- A DAG, a verifier or overnight runs. That is nightshift, whose own gates stand.
- Any change to core.

**Acceptance (in the container).**
- [ ] From a real Telegram chat: "fix <small thing> in <repo>" starts a Codex job. A question Codex
      asks arrives in the chat, the reply reaches Codex, completion is reported, and the diff stays
      uncommitted in the repo.
- [ ] A stranger's message in the same chat starts nothing.
- [ ] With the plan exhausted (or 18.3 refusing), the fallback model still sends the report.
- [ ] Run twice (the `CLAUDE.md` rule for anything spanning process lifetimes): a second job after an
      agent restart behaves the same.
