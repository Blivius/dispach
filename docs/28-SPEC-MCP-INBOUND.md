# 28 — MCP inbound: spec

Phase 38 (`27-PLAN-MCP-INBOUND.md`, issue #73). Decisions 20.1–20.5. **Status: built 2026-12-06** (`packages/server/src/mcp.ts`, `packages/core/src/runtime/questions.ts`); see *Deviations* at the end.
Binding once built: `04-SPEC-WIRE.md` gains the route and the events, `02-SPEC-MANIFEST.md` gains the
`owner` target, in the same change.

## What it is

An agent answers MCP clients (Codex, Claude Code, Antigravity) at **`POST /v1/agents/:id/mcp`**, in
`packages/server`. It is **an MCP encoding of the `/v1` surface**, not a new authority:
- every tool calls the same function its HTTP route calls;
- the same principal, scope and capability checks apply;
- a key reaches through MCP exactly what it reaches through `/v1`, and nothing more.

The one new runtime capability is **asking the owner a question on a channel and getting the answer
back** (`ask_owner`). It lives in core, beside the outbox, because inbound, delivery and history are
core's.

Not a plugin (20.1, revised 2026-12-06). Approvals live in `packages/server/src/approvals.ts`, and
sending on another channel is `ChannelHub.deliver`. A plugin reaches neither through the public API,
and growing `PluginContext` for one first-party consumer is two contracts to keep for one feature.
`channel-a2a` stays a plugin because it needs neither.

## Transport

- `POST /v1/agents/:id/mcp`, JSON-RPC 2.0, Streamable HTTP. Every response is `application/json`; no
  SSE stream, because no tool streams.
- `GET` answers `405` with a hint.
- **Both protocol shapes:**
  - the stateless 2026-07-28 shape: no handshake, the version in the `MCP-Protocol-Version` header;
  - `initialize`, then `notifications/initialized`, for clients still on 2025-11-25.
  - `initialize` answers `serverInfo`, `capabilities: { tools: {} }` and the negotiated version. No
    session id is issued: state lives in turns and questions, which are already keyed.
- Methods: `initialize`, `notifications/initialized` (202, no body), `ping`, `tools/list`,
  `tools/call`. Anything else is JSON-RPC `-32601` with a hint in `error.data.hint`.
- **Verified 2026-12-06** against modelcontextprotocol.io (2026-07-28: changelog, versioning,
  streamable-http, tools, discover):
  - an unsupported version is `-32022` with `data: {supported, requested}`, HTTP 400;
  - a header that disagrees with the body (`MCP-Protocol-Version`, `Mcp-Method`) is `-32020`, HTTP 400;
  - `server/discover` is required;
  - `tools/list` carries `ttlMs` and `cacheScope`;
  - a POST body is one message, never a batch.
- **stdio** is `dispach mcp [agent]` (decision 20.7): a relay, one line to one POST, with the token
  found on the machine. Its own refusals, before the endpoint runs, are JSON-RPC errors with
  `data: {code, hint}`: `mcp_agent_not_serving`, `mcp_agent_ambiguous`, `mcp_relay_failed`,
  `mcp_line_not_json` (-32700) and `mcp_line_not_message` (-32600, a batch or a bare value). A
  notification that cannot be delivered is written to stderr. `dispach mcp-config <agent>` prints the
  client configuration with absolute paths.
- The route's own capability is `chat`: it takes writes, and no POST that can change state is `read`
  (`boundaries.test.ts`). Each tool then requires its own, below.
- **`tools/list` shows only the tools this principal's capabilities allow**, so a read-only key never
  sees `ask`. A `tools/call` for a hidden tool answers exactly as an unknown tool does.

## Tools

Every tool has a `title`, a JSON Schema `inputSchema` and explicit annotations (`readOnlyHint`,
`destructiveHint`, `idempotentHint`, `openWorldHint`). A failure is a `tools/call` result with
`isError: true`, whose text carries the runtime's `code`, `message` and `hint`. It is never a bare
JSON-RPC error, because a model reads the text and never the envelope.

| Tool | Capability | Hints | Same function as | Does |
| --- | --- | --- | --- | --- |
| `ask(text, session?, waitSeconds?)` | `chat` | not readOnly, not destructive | `POST /v1/agents/:id/messages` | Starts a turn. Waits up to `waitSeconds` (default 45, max 230, under Claude's 240 s tool limit), then returns `{status: "done", text, turnId}` or `{status: "running", turnId}` |
| `get_turn(turnId, waitSeconds?)` | `read` | readOnly | `GET /v1/agents/:id/turns/:turnId` | Status, text, and the turn's pending approvals. Waits the same way |
| `list_approvals()` | `read` | readOnly | `GET /v1/agents/:id/approvals` | Pending approvals in the sessions this principal reaches (`visibleSessions`) |
| `decide_approval(approvalId, granted)` | `chat` | **destructive** | `POST /v1/agents/:id/approvals/:approvalId` | `granted` is a required boolean, as on the route. Anything not visible answers `approval_not_found` |
| `notify_owner(text)` | `chat` | not readOnly, idempotent: false | `ChannelHub.deliver` | Delivers `text` to the `owner` target. Hidden when the manifest declares no `owner` target |
| `ask_owner(question, waitSeconds?)` | `chat` | not readOnly | the new `ChannelHub.ask` | Delivers the question and waits up to `waitSeconds` (default 45, max 230) for the answer. Returns `{status: "answered", answer, questionId}` or `{status: "pending", questionId}`. Hidden without an `owner` target |
| `get_reply(questionId, waitSeconds?)` | `read` | readOnly | `ChannelHub.reply` | The answer once there is one. **Only the principal that asked** can read it; anyone else gets `question_not_found` |

**`session`** for `ask` follows `POST /messages`' session rules. The default is
`mcp:<principal>`, where `<principal>` is the key id, or `operator` for the server token or an open
loopback server. A participant-bound key keeps its binding: MCP never widens a scope.

**Why `notify_owner` is not a new power:** any `chat` key can already deliver to any channel and
recipient through `POST /messages` with `deliver`. MCP narrows that to one target the manifest names.

`get_limits` (in the 2026-11-28 sketch) is **deferred**. No route reads the policy floor today, so it
would be a new wire contract, and the Codex flow does not need it.

## The `owner` target (manifest)

```yaml
delivery:
  targets:
    owner: { channel: tg, to: "123456789" }
```

- `delivery.targets` exists, is validated, and nothing reads it (`02-SPEC-MANIFEST.md` § `delivery`).
  **`owner` becomes the first name the runtime reads.** It is a reserved target name, not a new field.
  `validate` already checks its `channel` against the declared channels.
- `to` is the recipient the channel addresses: a Telegram chat id, a WhatsApp JID or number. It follows
  a schedule `deliver.to`'s rules exactly.
- Without an `owner` target, `notify_owner`, `ask_owner` and `get_reply` are absent from `tools/list`,
  never listed and then refused.
- **They also require a key that reaches the owner chat's session** (`<channel>:<to>`, by
  `reachesSession`). They write into and read from that conversation, which no `/v1` route checks for
  them, so a key narrowed to other sessions does not get them.

## Asking the owner (core)

New on `ChannelHub`: `ask(agentId, {text, askedBy}) → {questionId}` and
`reply(agentId, questionId, askedBy, waitMs) → answer | pending | not_found`.

1. **Delivery.** The question goes out through `deliver` to the `owner` target, with the session key
   that target's conversation has. It goes through the outbox, so it is chunked, retried and deduped
   like any reply. The delivered text is the question plus one line saying the next message in this
   chat answers it.
2. **One at a time per agent.** A second `ask` while one is pending is queued, and delivered when the
   first resolves or expires. The owner is never asked two things at once, so the next message is
   never ambiguous.
3. **Matching.** An inbound message answers the pending question when **all** of these hold:
   - it arrives on the `owner` target's channel;
   - its `peerId` or `senderHandle` matches `to`, normalised exactly as `allowFrom` matches (the same
     function, `normaliseSender`);
   - it is not a group message and not `senderKind: "agent"`;
   - its text is non-empty after trim. A voice note never answers; it goes on to be an ordinary turn.

   Matching runs **after** the inbox's deduplication and `allowFrom` (unlike 19.1's claim, which runs
   before `allowFrom` by design). A sender `allowFrom` refuses can never answer.
4. **Resolution.** A matched message starts **no turn**:
   - the question and the answer are recorded with `agent.observe` into the conversation the owner's
     own turns from that chat run in: the channel key, or `owner:<P>` under `sessions.scope: owner`,
     resolved by `Agent.resolveSessionKey`. A later turn therefore knows what was asked and answered.
     Notifications are recorded the same way;
   - a short acknowledgement goes back through the outbox;
   - the waiting `ask` or `reply` resolves.
5. **Lifetime.** Questions are held in process memory, like approvals and for the same reason: a
   restart abandons the caller's wait, and a persisted question would describe a wait nobody holds.
   Each question has a `ttl` of 24 h, after which it is `abandoned`. `get_reply` on an unknown,
   abandoned or other principal's id answers `question_not_found`, one answer for all three, as
   `approval_not_found` is.
6. **Binding.** A question is bound to the principal that asked it (`askedBy`). This closes the
   class of the SDK advisory where a task was not bound to its creator.

## Events (append-only, `v: 1`)

| Event | Data | When |
| --- | --- | --- |
| `question.asked` | `questionId`, `channelId`, `queued: boolean` | `ask` accepted. `queued` means it waits behind another |
| `question.answered` | `questionId`, `channelId` | A matched message resolved it |
| `question.abandoned` | `questionId`, `reason: "ttl" \| "shutdown"` | It expired or the process stopped |

No question or answer text appears on the bus: it is in the conversation's history for anyone who
reaches that session. Each event is added to `EVENT_TYPES` and to `04-SPEC-WIRE.md` in the same change
(`spec.test.ts` fails otherwise).

## Errors (each with a hint, hard rule 7)

| Code | Where | Hint (gist) |
| --- | --- | --- |
| `mcp_method_unknown` | JSON-RPC `-32601` | The methods this endpoint answers |
| `mcp_version_unsupported` | JSON-RPC `-32602` | The versions it speaks |
| `mcp_tool_unknown` | tool result | Call `tools/list`; this key may not reach that tool |
| `owner_target_missing` | tool result (only if called anyway) | Add `delivery.targets.owner` to the manifest |
| `question_not_found` | tool result | Answered, expired after 24 h, lost in a restart, or asked by another key |
| `approval_not_found`, every `/v1` turn error | tool result | Reused unchanged from the route |

## Codex and Claude Code

```toml
# ~/.codex/config.toml
[mcp_servers.vela]
url = "http://127.0.0.1:7420/v1/agents/vela/mcp"
bearer_token_env_var = "VELA_KEY"
# Codex asks before any tool that is not read-only. Headless (`codex exec`, approval_policy never)
# it refuses instead, so a non-interactive run needs this for the server:
# default_tools_approval_mode = "approve"
```

```bash
claude mcp add --transport http vela http://127.0.0.1:7420/v1/agents/vela/mcp \
  --header "Authorization: Bearer $VELA_KEY"
```

## Acceptance

Run in the container. Every guard is revert-checked: remove the check it guards and watch it go red.
- [ ] Codex lists exactly the tools the key's capabilities allow; a read-only key is refused at the
      route (403).
- [ ] `ask` returns `done` on a short turn and `running` with a `turnId` on a long one; `get_turn`
      finishes it.
- [ ] An approval raised by an `ask` turn is decided from Codex with `decide_approval`, and the turn
      continues. A key whose scope does not reach that session gets `approval_not_found`.
- [ ] `ask_owner` from Codex arrives on a real Telegram bot. The next message from the `owner` chat
      answers it, starts no turn, and appears in that chat's history.
- [ ] A message from a different chat, a group or an agent sender never answers. A second `ask_owner`
      queues and is delivered after the first resolves.
- [ ] Principal B cannot `get_reply` principal A's question, and the answer is indistinguishable
      from an unknown id.
- [ ] The three events are in `EVENT_TYPES` and `04-SPEC-WIRE.md`, and `spec.test.ts` passes.
- [ ] `validate` reports an `owner` target naming an undeclared channel, as `run` would (the "one
      function both call" rule).
- [ ] Both shapes work: a client that sends `initialize` and one that does not.
- [ ] `bun test`, `bun run test:node`, typecheck, lint, `check:deps`, `bench:boot`; the built entry
      runs under `node`.

## Live acceptance, 2026-12-06

In the container built from this tree (`docker/Dockerfile`), with a fresh test bot and Codex CLI
0.173.0 pointed at `/v1/agents/vela/mcp` over bearer auth:
- Codex listed all seven tools.
- `ask_owner` delivered "which colour, red or blue?" to the owner's Telegram chat.
- The reply "Red" came back to Codex as the tool's answer.
- The owner chat's history holds the question, the answer and the acknowledgement, and the answer
  started no turn.
- A failed turn (unreachable model) reached Codex as `model_unreachable` with its hint.

Found by running it, not by reading:
- **Codex refuses a non-read-only MCP tool under `approval_policy = "never"`.** It needs the
  per-server `default_tools_approval_mode = "approve"`; interactive Codex simply asks.
- **A failed turn came back as `done` with empty text.** `ask` and `get_turn` now return the turn's
  `errorCode`, `errorMessage` and `errorHint` as a tool error, with a revert-checked test.

## Deviations, as built

- **Owner tools need the owner session in scope.** The spec gated them on capability and target only.
  Writing the deviations found that a key scoped to `team_42:` could then write into, and read the
  owner's answer from, `tg:42`, which is MCP adding authority. Fixed, with a revert-checked test.

- **A voice note never answers.** The spec allowed one to answer after transcription. Transcription
  runs inside the turn path, and pulling it ahead of the match is a second place that decides what a
  voice note means. A spoken answer becomes a turn, which can still reply.
- **`ask` defaults to the session `mcp:<key id>`, or `mcp:operator`.** A session-scoped key must name a
  session inside its prefix. The route refuses the default exactly as it refuses any key outside the
  scope.
- **The MCP route is `chat`, not `read`.** The spec had it `read` so a read-only key could use
  `get_turn`. The route-shape guard (`boundaries.test.ts`) refuses a state-changing POST at `read`, and
  read-only MCP was never asked for, so the route was raised rather than the guard given an exception.
  The owner tools are still gated by the tool filter, because they are the one path that does not go
  through a `/v1` handler; `mcp.test.ts` revert-checks that filter with a `chat`-only key.
- **The notification's bodiless 202** is the one named exemption in `check-docs.ts`'s "success with no
  body" rule, because the transport requires it.
