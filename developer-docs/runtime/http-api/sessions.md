# Sessions over HTTP

A session is one conversation under one agent, named by a key, and it is the unit of history, ordering and access: turns in the same session see each other and run one at a time, and turns in different sessions never meet. Over HTTP the key travels in the message body, so a caller names its conversation on every request. The key a turn runs in is not always the key the caller sent, because an agent can be configured to keep one person's conversation together across surfaces; the server tells you which key it used.

This page is the API side: naming a session, finding out where a message will land, and reading, compacting and clearing what a session holds. What a session is, how keys are formed on every surface, and the full resolution rules are on [Agents and sessions](../concepts/runtime-agents-and-sessions.md). The exact request and response shapes are in the [generated HTTP API](../../reference/README.md).

## Naming a conversation

`POST /v1/agents/{id}/messages` takes `sessionKey` in its body. A request that names none runs in `api:default`, which every such caller shares, so a product with conversations of its own should name one on every message. Keys have the shape `{channel}:{peerId}[:{thread}]`: a lowercase channel slug, a peer, and an optional thread that may itself contain colons ([Session keys](../concepts/runtime-agents-and-sessions.md#session-keys)).

Choose stable keys under a prefix of your own (`acme:acct-4411`, `acme:acct-4411:ticket-93`) and store them beside your own conversation records. The prefix keeps your keys apart from the ones channels, schedules and the terminal form, and it is what a scoped credential is narrowed by: a key minted with `sessions: "acme:"` reaches only sessions under that prefix, and anything else answers `404` as if it did not exist ([Scopes and capabilities](scopes-and-capabilities.md)). A session key is a routing identifier, not authorization.

Routes that take the key in the path (`/v1/agents/{id}/sessions/{key}`) percent-decode it, so encode the key as one path segment. Colons may stay as they are.

## Where a message lands

`sessions.scope` in the agent's manifest decides whether the key sent is the key used. The schema default is <!-- fact:default:sessions.scope -->channel-peer<!-- /fact -->, under which it always is. Under `owner`, turns from the agent's assigned owner land in the owner's current conversation (`owner:<participant>`) from every surface. Under `peer`, each registered participant also gets one conversation (`peer:<participant>`). `GET /v1/agents/{id}` reports the configured scope as `sessionScope`.

The server decides the key before it answers `202`, in three steps:

```mermaid
flowchart TD
    req["sessionKey from the body"] --> reach{"Credential reaches it?"}
    reach -->|no| nf["404 session_not_found"]
    reach -->|yes| res["Resolve by sessions.scope and from"]
    res --> back{"Credential reaches the result?"}
    back -->|yes| used["Run in the resolved key"]
    back -->|no| kept["Run in the requested key"]
```

The last check is the server's own. When `sessions.scope` would move a turn somewhere the caller's credential cannot read back, the requested key stands, so a turn never lands in a conversation its caller could not see.

The `202` carries the key actually used, and so does `ws.accepted` on the WebSocket:

```http
POST /v1/agents/assistant/messages
{ "text": "Where did we leave the migration?", "sessionKey": "web:k4m9qa" }

202 { "turnId": "t_mf3k2a9xq8r4w7zc", "sessionKey": "owner:user:ada" }
```

Always read `sessionKey` from the response. A client that filters events or pages messages by the key it sent will find nothing under `owner` scope, because the turn ran somewhere else.

### The caller with no `from` is the owner

A turn with no sender is treated as the operator's own work, and on an agent with an owner, unattributed work is the owner's. So under `owner` or `peer` scope, a message from an unscoped credential that omits `from` lands in the owner's conversation whatever `sessionKey` it named. That is what lets the terminal, the web console and the owner's Telegram chat continue one conversation. It also means a backend relaying several people's messages through one unscoped key must say who each message is from, or every one of them joins the owner's conversation. Send `from`, or give each person a key bound to them (below).

### Asking before sending: `resolve`

`POST /v1/agents/{id}/sessions/resolve` (capability `chat`) answers which key a message would run in, by the same function the message route applies, and creates nothing:

```http
POST /v1/agents/assistant/sessions/resolve
{ "sessionKey": "api:eve", "from": { "id": "user:eve", "kind": "user" } }

200 { "requested": "api:eve", "sessionKey": "api:eve" }
```

`from` is optional and takes the same shape as on a message. A body without `sessionKey` is refused with `session_key_required`, and a key the credential cannot reach answers `404`. Use it when a client subscribes to a conversation's events before it sends the first message.

## Senders and participants

`from` on a message says who is speaking when it is not the credential's holder: `{ "id": "user:ada", "kind": "user", "name": "Ada" }`. `kind` is `user` or `agent` and has no default, because it is the trust boundary. A message from an agent is fenced as untrusted data, blocks mutating tools for the turn, and always runs in the key it named; [Security and trust](../concepts/security-and-trust.md#untrusted-inputs) covers what that buys.

Under `owner` and `peer` scope, `from.id` is matched against participants the runtime knows:

| Route | Capability | Effect on sessions |
| --- | --- | --- |
| `PUT /v1/agents/{id}/assignee` | `admin` | Names the agent's owner (`participantId`) and the owner's own channel senders (`channelIds`). Turns from either land in `owner:<participantId>` |
| `POST /v1/participants` | `admin` | Registers a person (`id`, `name`, `role`, `title`, `timezone`, `channelIds`). Under `peer` scope, their turns from the API and from the listed channels share `peer:<id>` |

A sender who matches neither keeps the key they sent. An agent with `owner` or `peer` scope and no assignee behaves as `channel-peer` and reports `sessions_scope_unassigned` among its warnings.

A key minted with `scope.participant` is bound to one person. It fills an absent `from` with that participant, refuses a `from` naming anyone else with `403 sender_not_bound_participant`, and reaches that person's `owner:` or `peer:` conversation and its rotations in addition to its own session prefix. That is the credential to give a front end acting for one person; minting it is on [Scopes and capabilities](scopes-and-capabilities.md).

## Starting a new conversation: `rotate`

Under `channel-peer`, a new conversation is a new key on the next message. Under `owner` and `peer`, the person's base key (`owner:user:ada`) means whichever conversation is current, and `POST /v1/agents/{id}/sessions/rotate` (capability `chat`) moves that pointer to a fresh key on every surface at once:

```http
POST /v1/agents/assistant/sessions/rotate
{}

200 { "sessionKey": "owner:user:ada~3c2dc5", "previous": "owner:user:ada" }
```

The body may carry `from` to rotate a participant's conversation rather than the caller's own. The previous conversation stays listed and readable, and a message naming it explicitly continues it. Rotation answers `409 session_not_rotatable` when there is nothing of the caller's to rotate: `channel-peer` scope, a sender with no conversation of their own, or a conversation outside the credential's reach. The web console's new-conversation button and the terminal's `/new` call the same rotation, so the next Telegram message from that person lands in the fresh conversation too ([Starting a new conversation](../concepts/runtime-agents-and-sessions.md#starting-a-new-conversation)).

## Reading sessions

All three routes need `read`.

`GET /v1/agents/{id}/sessions` answers an array of every session the credential reaches; a narrowed key sees only its own rather than being refused. Each row carries `sessionKey`, `channel`, `peerId`, `thread`, `phase`, `recall` (present and `false` only for a session kept out of recall), `createdAt`, `updatedAt`, the counts `messages` and `turns`, `lastActivityAt`, `compactedAt` once it has a checkpoint, and `head`: whether this row is the current conversation of its base. Sessions have no title; a picker derives its label.

`GET /v1/agents/{id}/sessions/{key}` answers the session row without the counts, or `404 session_not_found`.

`GET /v1/agents/{id}/sessions/{key}/messages` pages through the stored transcript:

- **Newest first.** The first page, with no cursor, is the most recent messages. Pass the page's `nextBefore` back as `before` to go further back; the last page has no `nextBefore`. A display must reverse each page.
- **`limit`** defaults to 50.
- **Order by `id`, never by time.** The two messages of one turn can share `createdAt` to the millisecond, so a client that re-sorts by timestamp can put the answer above its question.
- Each message carries `id`, `role`, `content`, `turnId` and `createdAt`. Under the `native` tool dialect an assistant message that called tools carries `toolCalls`, and a `tool` message carries the `toolCallId` it answers. `origin` marks rows the runtime wrote rather than the person or the model, and `tainted` marks prose written after untrusted content entered its turn.

The transcript is every stored message. The prompt a turn starts from is the session's checkpoint plus the messages after it, so this page and what the model sees diverge once a session is compacted. A turn's own record, with its status and final text, is on `GET /v1/agents/{id}/turns/{turnId}` ([Turns and streaming](turns-and-streaming.md#reading-turns)).

## Changing a session

These routes need `write`, and each answers `404` for a key the credential cannot reach.

**Compact.** `POST /v1/agents/{id}/sessions/{key}/compact` folds everything before the last `keepTurns` turns (default 2) into a digest plus the person's own requests, and saves it as the session's checkpoint. The next turn starts from it instead of the whole history. The request waits for a turn running in that session to finish and never runs beside one, so the response can take as long as that turn plus the digest, which is a model call when the agent declares a compactor.

```http
POST /v1/agents/assistant/sessions/api:acct-4411/compact
{ "keepTurns": 3 }

200 { "sessionKey": "api:acct-4411", "before": 48210, "after": 6120, "digest": "model", "keptTurns": 3 }
```

`before` and `after` are estimated tokens of the history a turn would start from. `digest` is `model` when a model wrote the digest and `mechanical` when it was built without one. `409 session_too_short` means nothing is older than the kept turns, and `409 nothing_to_gain` means the checkpoint would not be smaller. No message is deleted, so the transcript and recall are unchanged. [Checkpoints](../concepts/compaction-and-checkpoints.md#checkpoints) covers what a checkpoint holds and when the runtime writes one by itself.

**Recall.** `POST /v1/agents/{id}/sessions/{key}/recall` with `{ "recall": false }` keeps the conversation's messages and takes it out of history recall, for an old wrong answer that keeps resurfacing in later prompts; `true` puts it back. It answers `{ sessionKey, recall }`.

**Clear.** `DELETE /v1/agents/{id}/sessions/{key}` deletes the conversation's messages, turns, checkpoint and its passages in the memory index, in one transaction, and answers `{ "cleared": "<key>", "memoryFilesKept": true }`. The session row stays, and so do the agent's memory files: those are workspace files, and no API call deletes them.

## Rooms are a separate resource

`/v1/conversations` is not another name for sessions. A conversation there is a room or a direct conversation among registered people and hosted agents; it keeps its own message log, and each agent member takes part through its own session `room:<conversationId>`, which the session routes above read like any other. Creating a room needs `admin`, posting a message `chat`, reading `read`. Its messages page the other way from a session's: `GET /v1/conversations/{conversationId}/messages` is oldest first, walks forward with `after` and `nextAfter`, and takes a `limit` up to 500 (default 200). How rooms decide which agent answers is on [Multi-agent work](../concepts/multi-agent.md#messages-from-agents-http-rooms-and-a2a).
