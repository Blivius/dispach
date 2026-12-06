# codex-control: steer Codex from Telegram

Message this agent from your phone and it starts Codex on one of your repos. When Codex needs a
decision it asks you in the same chat, and your next message is the answer. When it finishes, its
last message arrives in the chat, and a reply there continues the same Codex session. Your ChatGPT
plan pays for both the agent and Codex.

Phase 39 of `docs/27-PLAN-MCP-INBOUND.md`, decision 20.5. It is configuration and three small
scripts: nothing here is in core.

```
you (Telegram) ──▶ this agent ──exec──▶ bin/codex-job ──▶ codex exec (workspace-write sandbox)
      ▲                 ▲                                   │
      │                 └──── MCP: ask_owner / notify_owner ┘  (Codex's questions, its report)
      └──────────── your next message answers; a reply after the report runs bin/codex-reply
```

## Setup, in order

Run it on your own machine: Codex needs your repos and your Codex sign-in, and the ChatGPT plan pays
only for the owner's own turns on a loopback host (decision 18.3).

1. **Codex.** Install the `codex` CLI and sign in once by running `codex`.
2. **Your plan.** Run `dispach auth chatgpt login`. ChatGPT's settings then list the agent under
   Connected App Limits.
3. **A bot.** Create one with @BotFather and copy `.env.example` to `.env`. Fill in
   `TELEGRAM_BOT_TOKEN`, a long random `API_TOKEN`, and `FALLBACK_API_KEY`.
4. **Your chat id.** Start the agent (`dispach serve agent.yaml`), message the bot once, and read the
   id from `dispach schedules --recipients codex-control`. Put it in **both** `allowFrom` and
   `delivery.targets.owner.to` in `agent.yaml`.
5. **You as owner.** Run `dispach owner adopt agent.yaml`. This assigns the agent to you and
   recognises you on Telegram. Without it your messages are not the owner's, and the plan refuses
   them; the fallback model answers instead.
6. Restart `dispach serve agent.yaml` and write to the bot: *"In /Users/you/code/app, make the flaky
   date test deterministic."*

## What keeps it narrow

- **Only two commands run.** `tools.policy` is `mode: deny` and allows exactly `bin/codex-job` and
  `bin/codex-reply`. The wrappers fix Codex's flags: the `workspace-write` sandbox, the MCP server
  and the notify hook. A rule on `codex exec *` would also match
  `--dangerously-bypass-approvals-and-sandbox`, and `exec(*dangerously*)` is denied as well. A
  compound command is checked per subcommand, so `bin/codex-job … ; rm …` is refused.
- **Only you reach it.** `allowFrom` is your chat id alone. Anyone who can message this agent as you
  can run Codex on your repos, so treat the bot token like a key to the machine.
- **Codex commits nothing.** Its changes stay in the working tree for you to review.
- **A policy decides whether, the sandbox decides where.** Containment is Codex's own sandbox; the
  policy only decides which command may start it.

## Things found by running it

- `codex exec` reads more prompt from an open stdin and waits forever on one. The wrappers pass
  `</dev/null`.
- Headless Codex refuses a non-read-only MCP tool under `approval_policy = "never"` unless the server
  sets `default_tools_approval_mode = "approve"`. The wrappers set it for the agent's server only.
- Codex and the agent share one plan limit. When it is spent, `model_plan_unavailable` moves the
  agent to `FALLBACK_API_KEY`'s model, so the report still arrives.

## WhatsApp

Swap the channel for `type: whatsapp` (pair it from `dispach web`). Then use your number in
`allowFrom`, and the JID that `schedules --recipients` shows as `owner.to`. Nothing else changes.
