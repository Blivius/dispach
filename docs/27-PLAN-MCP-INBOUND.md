# 27 — MCP inbound and Codex control

Planned with Moeen on 2026-12-06. Research and the reasoning behind every gate:
`~/Personal/blivius-hq/research/2026-12-06-dispach-official-plugins.md` (builds on the 2026-11-28 MCP
note). Decisions 20.1–20.6 carry the reasoning; this file is the order and the bar. One GitHub issue
and one branch off `development` per phase.

| Phase | What | Status |
| --- | --- | --- |
| 38 | MCP inbound in `packages/server` (`/v1/agents/:id/mcp`): an agent answers Codex first, then Claude Code and Antigravity — #73 | **built and accepted** 2026-12-06: live Codex to Telegram round trip in the container (`28-SPEC-MCP-INBOUND.md`) |
| 39 | `examples/codex-control`: Codex steered from Telegram/WhatsApp through an agent | planned, after 38 |
| — | The `dispach` plugin (skills) for Claude, Codex, Antigravity, Gemini CLI and skills.sh | **another repo** (`blivius/dispach-plugins`, decision 20.6) |
| — | ChatGPT web custom connector | **parked**: needs this server to be an OAuth authorization server (20.2) |

## Phase 38 — MCP inbound

Spec: **`28-SPEC-MCP-INBOUND.md`**, which is binding for this phase. Decisions 20.1–20.4.

**Deliverables.**
- `POST /v1/agents/:id/mcp` in `packages/server`: Streamable HTTP, hand-written, both protocol shapes.
  It is an MCP encoding of `/v1`: every tool calls its HTTP route's function, under the same
  principal, scope and capability checks.
- Seven tools: `ask`, `get_turn`, `list_approvals`, `decide_approval`, `notify_owner`, `ask_owner`,
  `get_reply`. `tools/list` is filtered by the key's capabilities. `get_limits` is deferred.
- Core: `ChannelHub.ask` and `ChannelHub.reply`. One pending question per agent, answered by the next
  message from the `owner` target's chat, after `allowFrom`. That message starts no turn and is
  recorded with `agent.observe`. Questions are in memory, with a 24 h ttl, bound to the principal that
  asked.
- Manifest: `delivery.targets.owner` becomes the first target the runtime reads.
- Events `question.asked`, `question.answered` and `question.abandoned`, added to `04-SPEC-WIRE.md`
  and `EVENT_TYPES`. The spec docs are updated in the same change, plus a guide page with the Codex
  and Claude Code snippets.

**Non-goals.**
- OAuth: an authorization server, CIMD or DCR (20.2).
- A plugin version, or any growth of `PluginContext`.
- Quote-reply matching (the next message is the rule; quoting is added only if one-at-a-time hurts).
- MCP Tasks, MCP Apps cards, elicitation.
- A directory listing.
- Anything that starts a coding agent; that is phase 39.

**Acceptance.** `28-SPEC-MCP-INBOUND.md` § Acceptance, run in the container, proven from Codex first.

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
  - `config.toml` points Codex's MCP at the agent's `/v1/agents/:id/mcp` endpoint, so Codex can `ask_owner` and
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
