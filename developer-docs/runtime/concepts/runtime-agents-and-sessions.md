# Agents and sessions

A runtime hosts agents, an agent holds conversations, and each conversation is a session named by a key. The key is the unit of history, of ordering and of access: two turns in one session see each other, two turns in different sessions never do. Most of what follows is about how that key is chosen, because the key a turn runs in is not always the key the caller sent.

| Concept | Lifetime | Responsibility |
| --- | --- | --- |
| Runtime | Process | Loads agents, owns the store, executes turns, exposes transports |
| Agent | Configuration and workspace | Model, tools, policy, limits, identity, memory |
| Session | Conversation | Messages, turns and a checkpoint under one agent |
| Turn | One accepted input | Runs the step loop to an end reason ([Turn lifecycle](turn-lifecycle.md)) |

## One runtime, several agents

A runtime loads each agent from its manifest and keeps one in-memory instance per agent id. A server process can adopt an agent while it runs and dispose one without touching the others. Each agent is served by at most one live process at a time: the runtime records a lease row per agent id with its pid and a heartbeat, and a second process does not serve an agent a live process already holds: it declines that agent, and refuses to boot when it has nothing else left to serve. The lease exists because two processes polling one Telegram bot token cannot detect each other, and each message would land with whichever won that race.

## Agent identity

An agent is named by the manifest's `id`, a slug that may not start with `~` (that prefix is reserved for shared memory scopes). The directory holding the manifest is a separate name and need not match.

Everything durable is keyed by the `id`, not the directory. A sandbox root has one `store.db`, and every table holding an agent's data carries an `agent_id` column: sessions, messages, turns, schedules, memory passages. Service labels and logs are keyed by `id` too. Two consequences follow:

- Moving or renaming an agent's directory keeps its history. Changing its `id` starts it with none, and the old rows stay under the old `id`.
- Two directories declaring the same `id` share one history. The CLI's `remove` refuses such an agent (`cli_agent_id_shared`) rather than deleting rows another directory also reads.

Agent ids and session keys are routing identifiers, not authorization. Access control is [scoped operator keys and deployment isolation](security-and-trust.md).

## Session keys

A key has the shape `{channel}:{peerId}[:{thread}]`. The channel segment is a lowercase slug (`^[a-z][a-z0-9_-]*$`); the thread takes everything after the second colon, so a thread id may contain colons. A key with no colon, or an empty segment, is refused with `session_key_malformed`. The prefix is load-bearing: it is what stops a Telegram chat id colliding with a terminal session that happened to pick the same characters.

Each surface forms its own keys:

| Surface | Key |
| --- | --- |
| `POST /v1/agents/:id/messages`, WebSocket `message` | The `sessionKey` the request names, `api:default` when it names none |
| Terminal (`run`) | `local:` plus six base-32 symbols, a new key per run unless one is named |
| Web console | `web:` plus six base-32 symbols |
| Channel | `<channel id>:<peer id>[:<thread>]`, where the channel id is the manifest's `channels[].id`, not its type |
| Schedule | `schedule:<schedule id>:<run id>` by default (`session: isolated`); with `session: shared:<key>`, exactly `<key>` |
| Room | `room:<conversation id>` |
| Delegation | `handoff:<run id>` for a team member, `ask:<run id>` for a peer ask, `subagent:…` for a subagent |
| Person scope | `owner:<P>`, `peer:<Q>`, and rotations of them (`<base>~<six symbols>`) |

The base-32 alphabet drops `i`, `l`, `o` and `u`, because a key is read off a screen and typed back. A product with its own conversations should choose stable keys under a prefix of its own and store them beside its conversation records; the default `api:default` puts every caller that names no key in one conversation.

Delegated keys are fresh per run on purpose: a child turn or a peer ask starts with an empty history and cannot read the conversation that asked it. Conversation pickers hide `subagent:` and `handoff:` sessions; the API still lists them. [Multi-agent work](multi-agent.md) covers rooms, handoffs and peer asks.

## How a turn's key is chosen

`sessions.scope` in the manifest decides whether the requested key is the key used. The schema default is <!-- fact:default:sessions.scope -->channel-peer<!-- /fact -->; `init` writes `owner` into what it generates.

| Scope | Effect |
| --- | --- |
| `channel-peer` | The key sent is the key used |
| `owner` | Every turn from the agent's assigned owner, from any surface, lands in the owner's current conversation. Everyone else keeps their surface key |
| `peer` | As `owner`, and each registered participant also gets one conversation (`peer:<Q>`) across the surfaces their `channelIds` name. Unregistered senders keep their surface key |

The default stays `channel-peer` because an embedder that chooses and parses its own keys would otherwise find conversations it kept apart merged into one.

The resolution is `Agent.resolveSessionKey`, a pure read over the store. Rules apply in order, and the first that matches decides:

```mermaid
flowchart TD
    start["Requested key and sender"] --> cp{"scope is channel-peer?"}
    cp -->|yes| keep["Use the requested key"]
    cp -->|no| agent{"Agent sender or peer ask?"}
    agent -->|yes| keep
    agent -->|no| sched{"Schedule source?"}
    sched -->|yes| keep
    sched -->|no| kept{"Room, delegation or schedule key?"}
    kept -->|yes| keep
    kept -->|no| assigned{"Agent has an owner?"}
    assigned -->|no| keep
    assigned -->|yes| who{"Operator or the owner?"}
    who -->|yes| ownerBase["Base owner:P"]
    who -->|no| peer{"scope peer, known participant?"}
    peer -->|no| keep
    peer -->|yes| peerBase["Base peer:Q"]
    ownerBase --> named{"Names another owner or peer key?"}
    peerBase --> named
    named -->|yes| keep
    named -->|no| head["Use the base's current head"]
```

Three details in that walk matter in practice.

**Nobody named is the operator, and the operator is the owner.** A turn with no sender (the terminal, the server token, an unscoped key with no `from`) is unattributed work on the owner's agent, so it lands in the owner's conversation. That is what makes the terminal and the web console continue the same conversation as the owner's Telegram chat.

**Who counts as the owner.** A sender is the owner when its participant id equals the assignment's, or when it arrived on a channel and its id or handle matches one of the assignment's `channelIds`. A stand-in acting for someone else is never the owner. Matching on the sender's handle rather than the chat id matters in groups, where the chat id is the group and would make every member the owner.

**Unassigned agents fall back.** `owner` or `peer` on an agent nobody is assigned to loads, behaves as `channel-peer`, and reports `sessions_scope_unassigned` on the agent's warnings. The hint names `owner adopt` and `PUT /v1/agents/:id/assignee`. `GET /v1/agents/:id` reports the configured scope as `sessionScope`.

### The server's extra check

The HTTP route resolves the key before answering `202`, and `send` resolves it again; a resolved key resolves to itself, so the two agree. The server then applies one rule core does not know about: when the resolved key is outside what the caller's credential may reach (a key scoped to `team_42:` used with no `from` reads as the operator, and would otherwise land in the owner's conversation), the requested key stands. A turn never lands somewhere its caller could not read back.

The `202` body, and `ws.accepted` on the WebSocket, carry the key actually used:

```json
{ "turnId": "…", "sessionKey": "owner:me:3c2dc5" }
```

A client that follows a turn's events by session key must follow that key, not the one it sent. `POST /v1/agents/:id/sessions/resolve` answers the same question before sending, with the same function, and creates nothing:

```http
POST /v1/agents/assistant/sessions/resolve
{ "sessionKey": "local:k4m9qa" }

200 { "requested": "local:k4m9qa", "sessionKey": "owner:me:3c2dc5" }
```

The reply still goes back where the message came from. A channel turn's outbound delivery is addressed from the inbound message's channel, peer and thread; the resolved key is only the delivery's dedupe group and event context. So under `owner` scope a Telegram message and a web message share one history, and each answer arrives on the surface it was asked on.

### Starting a new conversation

`owner:<P>` names a person's conversation; which history it means is the base's head. A base nobody rotated is its own head. `POST /v1/agents/:id/sessions/rotate` moves the head to a fresh `<base>~<six symbols>` and answers `{ sessionKey, previous }`. The web console's new-conversation button and the terminal's `/new` call the same rotation, so Telegram's next message lands in the fresh conversation too. The old head stays listed and readable, and a request naming it explicitly continues it. `~` is the separator because a key travels in a URL path, where `#` would end it.

Rotation answers `409 session_not_rotatable` when there is nothing of the caller's to rotate: `channel-peer` scope, a sender with no person behind it, or a conversation outside the key's reach. Under `channel-peer` a new conversation is simply a new key on the next message.

The full rule table, the participant matching rules and the shared memory pool are in the [Sessions specification](https://github.com/blivius/dispach/blob/main/docs/23-SPEC-SESSIONS.md).

## One turn at a time per session

`Agent.send` serialises turns on the resolved key: a second turn in a session waits until the first has finished. Two turns running against one history would both read the same prior messages and append over each other, and under `owner` scope a web turn and a Telegram turn now share a key that used to be two. The queue is per key, so one slow conversation never stalls another. Channel turns are additionally queued per key in the channel host, which lets a poll loop hand off a message without awaiting a turn that may take minutes.

A delegated turn runs in its own key, so a parent waiting on a child or a peer ask never waits on itself. `POST …/sessions/:key/compact` takes the same queue and never runs beside a turn in that session. Concurrency across sessions is bounded separately by `limits.maxConcurrentTurns`, which refuses a turn over the cap (`429` over HTTP) rather than queueing it.

## What a session stores

| Stored | Holds |
| --- | --- |
| Session row | Channel, peer, thread, the current phase, whether it is kept out of recall, timestamps |
| Messages | Every message of the conversation, in order, including the runtime's own tool calls, observations and repairs |
| Turns | One row per turn: input, sender, source, status, final text, steps, tokens, error code and hint |
| Checkpoint | At most one: a digest plus the person's requests, standing in for every message up to a given id |
| Heads | Per base key under `owner` or `peer` scope: which rotation is current |

A turn's row is written with status `running` before the model is called, so a crash can be told apart from a turn that never began. The messages a turn appends are written when it ends; a turn that failed appends nothing unless a mutating tool succeeded, because a half-answer in the history conditions the next turn as though it had been said.

Two readers see different histories. `Agent.history()`, the transcript a screen shows and `GET /v1/agents/:id/sessions/:key/messages` pages through, reads every stored message. The prompt reads the checkpoint and the messages after it, so a long conversation does not re-run compaction on every turn. Compaction never deletes a message; it changes what the next prompt starts from. [Compaction and checkpoints](compaction-and-checkpoints.md) covers when a checkpoint is written, and [Context assembly](context-assembly.md) covers how history is placed in the prompt.

When the agent's memory indexes conversations (`memory.includeHistory`), finished exchanges are also indexed for recall. `POST …/sessions/:key/recall` with `{ "recall": false }` keeps a conversation's history and drops it from recall, for an old wrong answer that keeps resurfacing.

## Listing and deleting

`GET /v1/agents/:id/sessions` lists every session the caller's key can reach, with message and turn counts, last activity, when it was last compacted, and `head`: whether the row is the current conversation of its base. Sessions have no title field. Pickers derive the label: the owner's conversation reads "You", a conversation a rotation left behind "You · earlier", and a participant's conversation their id.

`DELETE /v1/agents/:id/sessions/:key` clears a conversation: its messages, turns, checkpoint and its passages in the memory index are deleted in one transaction. The session row and the agent's memory files stay; the response says so with `memoryFilesKept: true`. Memory files are workspace files, and no API call deletes them.

The routes and their exact bodies are in the [generated HTTP API](../../reference/README.md).
