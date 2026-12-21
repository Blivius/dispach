# Channels, schedules, and teams

Channels and schedules are inbound transports into the same turn lifecycle used by HTTP.

## Channels

Telegram, WhatsApp, Slack, Microsoft Teams, and A2A are first-party channel packages bundled with the binary; Slack, Teams, and A2A are experimental. Other channels can ship as plugins. Channel connections start after runtime readiness so an unavailable network cannot block local boot.

Use `allowFrom` to restrict inbound senders. It has no effect on outbound permission: a bot still needs a valid destination and provider permission to deliver there.

```bash
dispach config allow milo @ada_lovelace
dispach channels list milo
```

A refused sender hears nothing unless the channel sets `refusedReply`: that text goes once to the chat, in a direct chat only, and is remembered across restarts. `maxAgeMs` drops a message older than it by the provider's timestamp, reported as `agent.channel.rejected` with reason `stale`, so what piled up while a channel was disconnected is not answered late. Both are in the [manifest reference](../reference/manifest-fields.md).

```yaml
channels:
  - type: whatsapp
    id: wa
    allowFrom: ["8801711223344"]
    refusedReply: "This number only answers its owner."
    maxAgeMs: 600000          # ignore anything older than 10 minutes
    groupHistory: 50          # in a group: show the agent what was said since it last answered
    ackReaction: "👀"         # in a group: mark a question until it is answered
```

**Files.** A file sent on Telegram or WhatsApp is saved in the agent's workspace under `inbox/<date>/` and its text goes into the turn: plain text, CSV, Markdown and JSON, plus PDF, Word, Excel and PowerPoint through the bundled `@dispach/media-documents`. A WhatsApp file keeps its caption. Over 20 MB the sender is told, and the channel reports `agent.channel.error` `file_too_large`. WhatsApp sends a long reply in parts of at most 4,000 characters.

**WhatsApp: pair a spare number.** The WhatsApp channel uses Baileys, which works by reverse-engineering WhatsApp Web. WhatsApp's terms do not permit that, and a banned number has no appeal path, during development too. `init --whatsapp connected --whatsapp-number <digits>` sets `pairWith`, the account the agent runs as; pairing is an eight-character code typed into the phone under *Linked devices*:

```bash
dispach channels pair milo wa     # shows the code and waits
dispach channels unpair milo wa   # forget the session
```

In a group, an agent answers only when it is @mentioned (on WhatsApp, also when someone replies to one of its messages), and `allowFrom` still applies to the member who wrote. WhatsApp answers in no group until its JID is listed in the channel's `groups`; @mention the agent in a group and the channel reports the line to add. A group turn (a WhatsApp or Telegram group, a Slack channel or group DM, a Teams group chat or channel) reads shared memory only and cannot write the agent's private notes, because everyone in the group would hear them. The model sees who spoke, as `Name (number or handle): text`.

When several people ask one agent in a group, each can add to their own question, correct it, delete it or say "stop" before the answer comes; nobody can do that to another person's. On WhatsApp, `groupHistory` shows the agent what was said since it last answered, with the next question, and `ackReaction` marks a question as received while it waits. Both are off until you set them: the first is other people's talk, so tell the group.

## Schedules

Schedules support cron, interval, and one-shot triggers. Named time zones and daylight-saving transitions are handled by the scheduler. Manifest schedules are declarative; reconciliation restores their configured state after restart.

An `every` schedule takes an optional `start`, its first occurrence; the series is `start` plus whole intervals, and an interval of whole days stays at `start`'s time of day across daylight saving. `jitter: none` fires at the occurrence itself instead of the default offset of up to 15 minutes.

```yaml
schedules:
  - id: fortnightly-review
    kind: every
    expr: 14d
    start: "2026-12-14T09:00:00+06:00"
    timezone: Asia/Dhaka
    jitter: none
    task: "Write the fortnightly review."
    deliver: { channel: tg, to: "123456789" }
```

Validate a schedule through the CLI or configuration API before relying on it. The same parser runs for validation and execution, so an invalid cron expression cannot pass one path and fail the other.

How a schedule is armed, advanced and delivered, including what happens across a restart or a daylight-saving change, is in [Schedules](../concepts/schedules.md).

## Teams and handoffs

Work moves between agents three ways:

- **`handoff`** sends one self-contained task to a `team` member, which returns a typed artifact. The member runs its own turn under its own manifest and policy. `handoff` is a mutating call, so it is never retried and the write gate applies to it in a turn tainted by untrusted output.
- **Subagents** are children of the same agent, started for a routed tool call or by the model with `delegate`, which fans up to eight tasks out to children that declare `spawn: true`. A child inherits the parent's taint, stand-in deferral and acting participant, runs only its own `tools`, and ends inside the parent call's deadline.
- **`ask_agent`** puts a free-form question to another agent the same person owns, when both declare `delegation.ask`. It is one hop: the asked turn cannot hand off or ask in turn.

None of these fences the receiving turn's input. Fencing, and a turn that starts tainted so the write gate applies from step one, belong to a message sent over HTTP with `from.kind: "agent"`. Persist handoff and turn identifiers when a product needs to show work across agents.

The mechanism behind each path, its session keys, what memory the receiving turn may read, and the events it emits are in [Multi-agent work](../concepts/multi-agent.md).

For an embeddable product, prefer HTTP and the typed client as the ownership boundary. A channel adapter should remain a transport, not the place where agent state or business authorization lives.
