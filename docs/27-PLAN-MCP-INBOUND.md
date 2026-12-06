# 27 — MCP inbound and Codex control

Planned with Moeen on 2026-12-06. Research and the reasoning behind every gate:
`~/Personal/blivius-hq/research/2026-12-06-dispach-official-plugins.md` (builds on the 2026-11-28 MCP
note). Decisions 20.1–20.6 carry the reasoning; this file is the order and the bar. One GitHub issue
and one branch off `development` per phase.

| Phase | What | Status |
| --- | --- | --- |
| 38 | MCP inbound in `packages/server` (`/v1/agents/:id/mcp`): an agent answers Codex first, then Claude Code and Antigravity — #73 | **built and accepted** 2026-12-06: live Codex to Telegram round trip in the container (`28-SPEC-MCP-INBOUND.md`) |
| 39 | `examples/codex-control`: Codex steered from Telegram/WhatsApp through an agent | **built and accepted** 2026-12-06: live Telegram → Codex job → report → follow-up on the same thread |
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

### Phase 39: as built (2026-12-06)

**Verified before writing:**
- `codex exec resume <thread> <prompt>` resumes a session, and the thread id is `thread.started.thread_id`.
- The `notify` hook gets one JSON argument: `type`, `thread-id`, `turn-id`, `cwd`, `client`,
  `input-messages`, `last-assistant-message`.
- `codex exec` hangs on an open stdin.
- A channel sender is `forOwner` only once `owner adopt` has put them in the assignment's `channelIds`.

**Deviations from the plan as written:**
- **Two wrappers instead of a `codex exec*` rule.** Policy rules on shell arguments match strings, so
  `exec(codex exec *)` would also allow `--dangerously-bypass-approvals-and-sandbox` or
  `-s danger-full-access`. `bin/codex-job` and `bin/codex-reply` fix the flags, the policy is
  `mode: deny` with exactly those two allowed, and flag-shaped arguments are refused both by the
  wrappers (a UUID-shaped thread id, a repo path not starting with `-`) and by deny rules.
  `codex-reply`'s check came from a security review: before `--`, the thread id could have smuggled
  a flag.
- **`workspace/AGENTS.md` instead of a skill.** A single-purpose agent needs its workflow on every
  turn, and skills are keyword-gated.
- **One core fix, found live.** Under `sessions.scope: owner` (which `owner adopt` sets), the owner's
  turns run in `owner:<P>`, while `notify_owner` and `ask_owner` recorded under the channel key. So
  the report holding the thread id sat in a session no later turn read. The hub now resolves the
  owner's session with `Agent.resolveSessionKey`, revert-checked in `owner-questions.test.ts`. The
  same gap exists for 19.1's `channel.claim`, which predates this phase and is not fixed here.
- **Acceptance ran on the host, not in a container.** 18.3 spends the plan only on a loopback host,
  and Codex needs the owner's repos and sign-in. A container run would test the fallback model and
  nothing of the plan.

**Live run:** Telegram (test bot), `gpt-6.1-sol` on the owner's Plus plan, Codex 0.173.0.
1. "add farewell(name) to greet.js" started a background job, and the agent said so.
2. Codex edited the file and reported through `notify_owner`.
3. "add greet.test.js" ran a second job, whose report carried `thread 01a24ab4-…`.
4. "also rename farewell to bye" ran `bin/codex-reply` on that thread, which changed both files and
   reported again.

Nothing was committed by Codex. `ask_owner` from inside a job was not exercised here, because Codex
needed no decision; phase 38's live run covers it.
