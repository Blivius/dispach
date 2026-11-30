# Scopes and capabilities

A scope narrows an operator key that has already authenticated: which agents it reaches, which sessions, what it may do, and on whose behalf it speaks. It is opt-in. A key minted without one reaches everything, exactly as the server token does. A scope is isolation, not identity: Dispach has no users, teams or roles, and a product that needs them keeps its own and mints one narrowed key per person or tenant. Attribution comes from `from` on a message, and a scope can pin that too.

How keys are minted and presented is on [Authentication](authentication.md).

## The five capabilities

Every route declares the one capability it needs, and the server checks it before the route runs. The grouping is by what the holder is being trusted with, not by HTTP method.

| Capability | What it opens |
| --- | --- |
| `read` | The `GET` routes for agents, sessions and their messages, turns and their streams, `/v1/events`, approvals, schedules, tools, skills, usage, conversations and actions. Also the `/v1/ws` handshake |
| `chat` | Sending a message (`POST /v1/agents/{id}/messages` and a conversation's messages), answering an approval, stopping a turn, resolving and rotating a session key, answering an action, writing and deleting memory notes, setting presence. On the WebSocket, the frames that start or stop a turn |
| `write` | Changing an agent's conversations and schedules: clearing a session, setting its phase, compacting it, excluding it from recall, and creating, editing, deleting and running schedules |
| `admin` | Keys, webhooks, provisioning and deleting agents, start, stop and reload, configuration, secrets and variables, workspace files, export, import and backup, assignees, participants, creating conversations, `POST /v1/agents/{id}/deliveries`, and `GET /v1/activity` |
| `peer` | Only a plugin route that declares it, such as the A2A endpoint. No first-party route asks for it |

`chat` is separate from `write` because "talk to my agent" is the credential a product hands an end user, and it must not also let them rewrite that agent's schedules. `read` is not split further because a caller that can read a session can already read its messages. Not every `GET` is `read`: reading keys, webhooks, configuration, secrets, variables, workspace files, the activity log and a backup needs `admin`.

`peer` is narrower than the others rather than beside them. A remote agent calling the A2A endpoint holds a key with `can: ["peer"]`, which reaches that route and nothing else, so it cannot start a trusted turn through `POST /v1/agents/{id}/messages`.

The authoritative table, one row per route and checked against the route table in both directions by the test suite, is in the [Wire protocol specification](https://github.com/blivius/dispach/blob/main/docs/04-SPEC-WIRE.md#the-capability-each-route-requires).

### A scoped `admin` key manages only narrower keys

A key holding `admin` can mint, list and revoke keys, but only within its own scope. Every field it sets, the new key must set too, and no wider: the same agents or fewer, a session prefix that extends its own, a subset of its capabilities, its own participant, and an expiry no later than its own. Anything wider is `403 key_scope_exceeds_caller`, with `field` naming the scope field at fault. `GET /v1/keys` lists only the keys it could have minted, and revoking any other key answers `404 key_not_found`, the same as an id that never existed. So a key narrowed to one tenant's agents can hand out narrower keys for that tenant and cannot reach the operator's credentials. The server token and an unscoped key are not limited by this.

`admin` still opens every other `admin` route for the agents in scope (configuration, secrets, workspace files, start and stop), so give it to a tenant administrator, not to a browser.

## The scope fields

`scope` is an optional object in the `POST /v1/keys` body. Every field is optional, and every field absent is an unscoped key.

| Field | Absent means | Meaning |
| --- | --- | --- |
| `agents` | Every agent | Agent ids the key reaches. An id this server does not hold is refused at mint |
| `sessions` | Every session | A session-key prefix, with an optional trailing `*` |
| `can` | All five capabilities | The capabilities the key may exercise. An empty list is a key that may do nothing |
| `participant` | Any sender | The one participant every turn this key starts acts for |
| `expiresIn` | Never expires | Whole seconds from now. Stored and returned as an absolute `expiresAt` |

**`agents`** is checked at mint against the agents this server hosts plus those it holds stopped. An unknown id is `400 key_scope_agent_unknown`, because a key that authenticates and reaches nothing looks exactly like a working key until somebody uses it. Scoping a key to a stopped agent is accepted.

**`sessions`** is a prefix rather than a list because a product mints one key per end user before that user's conversations exist. `app:user_8812:` and `app:user_8812:*` mean the same thing. A prefix is not a namespace: `team_4` also matches `team_42:x`. End the prefix with a separator.

**`can`** distinguishes absent from empty. Absent means every capability. An empty array is honoured as written: the key authenticates and every route answers `403 capability_required`. Promoting it to "everything" would be the worst possible reading of a mistake.

**`participant`** binds the key to one person. A turn started with this key, over HTTP or the WebSocket, gets `from: { id: <participant>, kind: "user" }` when the request names no sender. A `from` naming anyone else, or claiming `kind: "agent"`, is refused with `403 sender_not_bound_participant` rather than silently corrected, because a silent correction would let the caller believe the turn was attributed as asked. The bound participant becomes the turn's acting participant, which every tool receives. The key also reaches that person's own conversation when `sessions.scope` resolves a turn there, even outside its `sessions` prefix; see [Sessions](sessions.md). The wire specification marks `participant` experimental.

**`expiresIn`** is relative so the caller and the server need not agree about the clock. An expired key answers `401 unauthorized`, the same as a revoked or wrong one, because "expired" would date a leaked credential.

A scope is fixed when the key is minted. To change one, mint a new key and revoke the old.

## How a request is checked

A request is checked in this order, and the first failure answers:

1. **Credential.** A missing or unaccepted one is `401 unauthorized`.
2. **Capability.** `scope.can` without the route's capability is `403 capability_required`.
3. **Agent.** An agent outside `scope.agents` is `404 agent_not_found`, the same answer as an agent that does not exist.
4. **Session or turn.** One outside `scope.sessions` is `404 session_not_found` or `404 turn_not_found`.
5. **Sender.** A `from` naming anyone but `scope.participant` is `403 sender_not_bound_participant`.

The capability check comes first, before the route looks anything up. The participant check applies only to the routes that start a turn.

### Out of scope is `404`, a missing capability is `403`

A key asking for an agent or session outside its scope gets the answer a caller asking for one that does not exist gets, byte for byte and code included:

```json
{
  "error": {
    "code": "agent_not_found",
    "message": "No agent \"ghost\".",
    "hint": "…"
  }
}
```

A `403` there would confirm that the agent exists, which turns a key narrowed to one tenant into a directory of the others. The same holds for a session, for a turn addressed by id whose session is outside the prefix (`turn_not_found`, on `GET .../turns/{turnId}`, its stream, and stop), and for a plugin route on an agent the key does not reach. A live turn can stream for a moment before its row is written; until the row says which session it belongs to, a scoped key cannot reach it, which is the fail-closed direction.

A missing capability is the one exception:

```json
{
  "error": {
    "code": "capability_required",
    "message": "This credential cannot POST /v1/agents/assistant/messages.",
    "hint": "The key is scoped, and \"chat\" is not among its capabilities. GET /v1/keys shows what each key may do; mint another with POST /v1/keys, or use the server token. An unscoped key has all of them.",
    "field": "scope.can"
  }
}
```

A capability refusal says nothing about what exists, only what this credential may do. Answering `404` there would tell someone holding a read-only key that an agent they are plainly reading had vanished.

### Listings filter

A listing is how a client discovers what it can reach, so listings narrow rather than refuse: `GET /v1/agents` shows only reachable agents (stopped ones included), `GET /v1/agents/{id}/sessions` only sessions inside the prefix, `GET /v1/agents/{id}/approvals` only approvals from those sessions, and `GET /v1/usage` sums only what the key could have reached turn by turn.

The event firehose follows the same rule. `GET /v1/events` and `/v1/ws` opened with no agent named deliver only events from reachable agents and sessions; a subagent's events are visible to a key that reaches the session that started it. Naming an agent outside the scope is `404` at the request or the handshake, not an empty stream. Without this, a key narrowed to one agent could read every other agent's prompts and tool calls by leaving a parameter out.

`GET /v1/keys` filters the same way: a scoped `admin` key lists only the keys within its own scope ([above](#a-scoped-admin-key-manages-only-narrower-keys)).

### A scoped key must name its session

`POST /v1/agents/{id}/messages` takes the session key in the body, so a caller can name any conversation. The server checks it against the prefix before accepting the turn. When the body omits `sessionKey`, the server uses `api:default`, which is outside any prefix that does not cover it, so a key with `sessions` set gets `404 session_not_found` until it names a session of its own:

```json
{ "text": "hello", "sessionKey": "app:user_8812:main" }
```

When `sessions.scope` would move a turn into a conversation the key cannot reach, the requested key stands instead, so a turn never lands where its caller could not read it back. [Agents and sessions](../concepts/runtime-agents-and-sessions.md#the-servers-extra-check) explains that rule.

## Minting a narrowed key

A product backend holds the server token or an unscoped key and mints one narrowed key per end user, then hands that key to the user's browser. This key reaches one agent, one user's conversations, and can talk and read but not reconfigure anything:

```http
POST /v1/keys
Authorization: Bearer <server token>
Content-Type: application/json

{
  "label": "web user_8812",
  "scope": {
    "agents": ["assistant"],
    "sessions": "app:user_8812:",
    "can": ["chat", "read"],
    "participant": "user_8812",
    "expiresIn": 3600
  }
}
```

```http
201 Created

{
  "keyId": "k_mx36if2v22kjin2r",
  "label": "web user_8812",
  "createdAt": "2026-11-30T11:22:42.775Z",
  "scope": {
    "agents": ["assistant"],
    "sessions": "app:user_8812:",
    "can": ["chat", "read"],
    "participant": "user_8812"
  },
  "expiresAt": "2026-11-30T12:22:42.775Z",
  "secret": "dispach_padre5pmx3sdewej6gsa4zgm2cjhfkcw"
}
```

`expiresIn` does not come back in `scope`; `expiresAt` is the instant the server computed. The listing shows the same `scope` and `expiresAt` for this key, without the secret. From a terminal, `dispach credential create --label … --agents assistant --sessions app:user_8812: --can chat,read --expires 1h` mints the same kind of key without a participant.

Typical shapes:

| Holder | Scope |
| --- | --- |
| One end user's browser | `agents`, a per-user `sessions` prefix, `can: ["chat", "read"]`, `participant`, a short `expiresIn` |
| A tenant's backend that names senders itself | `agents` for that tenant, `sessions` for the tenant prefix, `can: ["chat", "read"]`, no `participant` |
| A dashboard | `can: ["read"]`, optionally `agents` |
| A remote agent over A2A | `can: ["peer"]`, `agents` for the agent it calls |
| A tenant administrator | `agents` and `sessions` for that tenant, `can` including `admin`; it mints narrower keys for the tenant ([above](#a-scoped-admin-key-manages-only-narrower-keys)) |

Where a browser keeps the key and what the origin checks allow is on [Browsers, CORS and webhooks](browsers-cors-and-webhooks.md). Every route and the capability it requires are in the [HTTP API reference](../../reference/README.md); the scope rules in full are in the [Wire protocol specification](https://github.com/blivius/dispach/blob/main/docs/04-SPEC-WIRE.md#scope-what-one-key-may-reach).
