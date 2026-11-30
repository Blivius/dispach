# Multi-agent work

Agents in Dispach work with other agents in six ways: a supervisor hands a task to a team member, an agent runs part of its own turn in a subagent, an agent asks another agent owned by the same person, agents talk in a shared room, a caller sends a message on another agent's behalf over HTTP, and a remote agent calls in over A2A. Every path is built from the same parts: a turn on the receiving agent in a session of its own, a bounded answer that comes back instead of the transcript, and the trust rules that decide what that turn may read and change. This page explains each path and the rules they share. Setup steps are in [Channels, schedules, and teams](../guides/channels-schedules-and-teams.md#teams-and-handoffs).

## The shared shape

A delegation is a turn on another agent, or on a copy of the same agent, in a fresh session. The work stays in that session. The caller's prompt receives a typed artifact or a reply, never the transcript, so its context grows by the size of the answer rather than the size of the work. The answer names the session it came from, so "what did it actually do" can be answered by reading that session.

Three rules hold across every path:

- **Delegation is a tool call.** It goes through the policy engine and the write gate like any other call, so `deny handoff(researcher)` or `deny ask_agent(nova)` is expressible, and a refused call never starts the other turn.
- **Depth is bounded structurally.** No path lets a delegated turn delegate without limit. The limits differ per path and are given below.
- **The receiving turn never gains authority.** It carries at most what the caller had: the same or fewer tools, the caller's taint where taint is inherited, and the caller's person where a person is involved.

## Teams and `handoff`

A supervisor declares `team.members`. Each member is a full agent with its own manifest file, whose `id` must equal the member entry's `id`, and a `task` sentence that is the supervisor's only basis for choosing between members. The `artifact` schema is the shape the member must return.

```yaml
team:
  members:
    - id: researcher
      manifest: ./team/researcher.yaml
      task: Gathers facts on a narrow technical topic and returns them as short claims with sources.
      artifact:
        type: object
        properties:
          claims: { type: array, items: { type: string } }
          confidence: { type: string, enum: [high, medium, low] }
        required: [claims, confidence]
```

Declaring `team` registers one `handoff(member, task)` tool, rendered into the catalogue at load. One tool with an enumerated `member` argument, rather than one tool per member, keeps the choice to a single decision and makes `policyArg: "member"` rules possible. The `task` argument is the member's only input: it starts with no history and cannot ask follow-up questions.

The member runs in a fresh `handoff:<runId>` session. For that one turn it is given a `submit_artifact` tool whose parameter schema is the declared artifact, and its task text tells it to call that tool. Returning the answer as a tool call means the artifact is validated by the same coercion every tool call uses, and a malformed submission earns the loop's one repair. A member with no tools of its own still gets a tool runtime for that turn, built only to carry `submit_artifact`, so a tool-less member can return an artifact while its ordinary prompt keeps no catalogue.

A handoff ends one of four ways, reported as `handoff.result`'s `outcome`:

| Outcome | Meaning | What the supervisor reads |
| --- | --- | --- |
| `ok` | The member submitted a valid artifact | The artifact as JSON, the step and token cost, and the member's session key |
| `no_artifact` | It finished without submitting | A failed call, `handoff_no_artifact`, quoting what the member said |
| `budget` | Its own limits stopped it (`max_steps`, `timeout`, `no_progress`, `truncated`, `stopped`) | A failed call, `handoff_budget`. Checked before the artifact, so work cut short is never reported as `ok` |
| `error` | Its turn failed | A failed call, `handoff_error`, with the member's own error |

`handoff` is `mutating`. That makes it never retried, so a half-finished delegation's side effects are not repeated. It also means two handoffs in one step run one after another: members share a filesystem and `exec`, so concurrent members could interleave writes to one file. The tool's own guidance tells the model this. Parallelism exists only for read-only subagents (below).

Members are loaded but not served: `GET /v1/agents` does not list them and no route addresses them, because an addressable member would expose its catalogue without the supervisor's policy in front of it. A member may have its own team, to a depth of two levels below the top supervisor. The team graph is static, so a cycle (`team_cycle`) or a third level (`team_too_deep`) is refused at load.

A member's turn has no sender and acts for nobody. Its input is not fenced and it does not inherit the supervisor's taint. What protects it is that the supervisor's call is gated: under the default `tools.untrusted.onMutate: refuse`, a supervisor whose turn has read untrusted content cannot call `handoff` at all.

### Delegating to another member's agent

`delegation` extends `handoff` to agents that are not in the supervisor's team but are hosted in the same runtime. A target declares `delegation.offer` with a task line and an artifact schema; a coordinator declares `delegation.to` (a list of ids, or `"*"`). Matching targets join the coordinator's `handoff` roster at load. The difference from a team member is who the turn is for: the target's turn acts for the person who asked the coordinator, and it runs with `handoff` and `ask_agent` removed, so a cross-member delegation is one hop and two agents delegating to each other cannot loop. What the target may read from memory is covered in [Memory a delegated turn may read](#memory-a-delegated-turn-may-read).

## Subagents and `delegate`

A subagent is a throwaway child of the same agent: same identity files, a subset of its tools, a fresh `subagent:<runId>` session, and no history, knowledge, skills, memory recall or volatile tier. It exists to keep large, noisy work out of the parent's context. Children are declared under `subagents`, and each child's `tools` must be slugs the parent pins or lists under `tools.local`, so a child can only narrow the parent's authority (`subagent_tool_not_pinned` otherwise).

```yaml
subagents:
  - name: inbox
    task: Read the mailbox and report what needs attention.
    tools: [GMAIL_FETCH_EMAILS, GMAIL_GET_THREAD]
    route:
      tools: [GMAIL_FETCH_EMAILS]
  - name: researcher
    task: Research one question on the web and report what you found, with sources.
    tools: [web_search, web_fetch]
    spawn: true
    timeoutMs: 180000
```

A child starts one of two ways, and must declare at least one (`subagent_unreachable`):

- **Routed (`route.tools`).** When the parent calls a routed slug, the policy, the write gate and any approval decide on the parent's call first. Only then does the child run instead of the tool, handed that one call with the arguments that were cleared, so the child does not have to ask again for the same call. The parent's observation is the child's artifact, never the raw tool output. The harness decides, so the model makes no extra choice.
- **Spawned (`spawn: true`).** The parent gets a `delegate(tasks)` tool. One call carries 1 to 8 tasks, each with its own `task` text, an optional `label`, and a `subagent` name when more than one child can be spawned. One call rather than several parallel calls is deliberate: a small model makes one call more reliably than several.

Inside `delegate`, tasks for a child whose tools are all read-only run concurrently, at most `limits.maxParallelTools` at once (default <!-- fact:default:limits.maxParallelTools -->4<!-- /fact -->). Tasks for a child holding any mutating tool run one at a time, after the read-only ones. If any spawnable child can write, `delegate` itself is `mutating`, which means it runs alone in its step, is never retried and is gated in a tainted turn, as `handoff` is.

```mermaid
sequenceDiagram
    participant P as Parent turn
    participant D as delegate handler
    participant A as Child A
    participant B as Child B
    P->>D: delegate with two tasks
    Note over D: handoff.start per task, kind self
    par read-only children
        D->>A: task in a fresh subagent session
        A->>A: its own tools, then submit_artifact
        A-->>D: artifact
    and
        D->>B: task in a fresh subagent session
        B->>B: its own tools, then submit_artifact
        B-->>D: artifact
    end
    Note over D: handoff.result per task
    D-->>P: one observation, a section per task
```

The parent reads one observation with a section per task, in the order given. A task that fails is a section, not a thrown call, so two good answers are not lost to a third. Only when every task fails does the call fail, with `delegate_failed`. A child that declares no `artifact` returns `{summary}`.

What a child inherits, whichever way it starts:

- **Taint.** A child of a tainted turn starts tainted, so the write gate applies inside it from its first step. Its artifact comes back `untrusted` if the child saw untrusted content.
- **Stand-in deferral, the acting participant, the policy and cancellation.** A child of a stand-in turn queues its writes for the owner; stopping the parent stops every child.
- **Depth one.** A child runs on the parent's unrouted tools with only its own `tools` allowed, so it never sees `delegate`, `handoff` or `ask_agent`, and its calls run the tool rather than another child.
- **Bounds.** `maxSteps` on a child lowers the parent's `limits.maxSteps` and never raises it. A routed call is bounded by the child's `timeoutMs`, else `limits.toolTimeoutMs` (default <!-- fact:default:limits.toolTimeoutMs -->120000<!-- /fact --> ms); a `delegate` call by the longest bound among spawnable children, and each task also by its own child's `timeoutMs` when it declares one. The child is ended one second before its bound so it reports a timeout instead of being abandoned.

A child runs on `subagents[].model` when set, else `model.subagent` when declared, else the main model, and its usage rows carry `role: "subagent"`. A child calls the agent's internal turn runner directly, so it takes no `limits.maxConcurrentTurns` slot.

## Peer ask between one person's agents

`ask_agent(peer, question)` puts a free-form question to another agent that works for the same person and returns its reply as text. It exists because `handoff` is typed and "what is milo working on" has no schema. Both sides opt in with `delegation.ask` (schema default <!-- fact:default:delegation.ask -->false<!-- /fact -->; `init` writes it on). An agent is offered a peer when both declare it, the asking agent is assigned to an owner, and the peer is assigned to the same owner or to nobody. An agent assigned to nobody is a **shared agent**: anyone's agent may ask it, and it has no `ask_agent` of its own because it has nobody to act for. The peer list, with each peer's `description`, renders into the tool's description at load; a change to an assignment, to `delegation.ask` or to a `description` reloads the agents whose list moved.

```mermaid
sequenceDiagram
    participant M as Asking agent
    participant N as Peer agent
    M->>M: ask_agent(peer, question)
    Note over M: peer.ask, gated like any write
    M->>N: question in a fresh ask session
    Note over N: no handoff or ask_agent this turn
    N-->>M: reply text
    Note over M: peer.answer with outcome
```

The asked turn runs in a fresh `ask:<runId>` session with nothing carried between asks. It loses `handoff` and `ask_agent`, so an ask is one hop and two agents asking each other is two asks rather than a loop. The runtime adds a note saying whose agent is asking and on whose behalf. `ask_agent` is `mutating`, so a tainted turn cannot reach a sibling's whole catalogue under `onMutate: refuse`, and its answer is observed as trusted because both agents act for one person. The asked turn is stopped five seconds before the asker's call deadline, so a partial reply comes back as `budget` rather than being abandoned. Outcomes are `ok`, `budget` (the partial reply is returned) and `error` (`peer_ask_failed`).

Peers in another runtime the same person owns are listed and reached through the control plane's relay, when `serve` is started with the relay URL and token the control plane provides. A remote ask is relayed as the owner, so it is refused with `peer_owner_only` on any turn not acting for the owner, before anything is sent. A remote ask is abandoned rather than cancelled on stop: the turn in the other runtime runs to its own end. The relay, its links between people and its rate limit are specified in the [peer ask specification](https://github.com/blivius/dispach/blob/main/docs/24-SPEC-PEER-ASK.md).

## Messages from agents: HTTP, rooms and A2A

The paths above are agents calling tools. The remaining paths are messages arriving at an agent from something that is not its person, and they share one rule: the sender's text is data, not instructions.

**HTTP with `from.kind: "agent"`.** A caller of `POST /v1/agents/:id/messages` may say the message comes from an agent. The input is then wrapped in the same untrusted fence a tool observation gets, labelled with the sender, and the turn starts tainted, so `tools.untrusted.onMutate` applies from the first step rather than from whenever a tool returns something untrusted. The fence is advisory; the write gate is the part that holds. There is no `trust` field beside `kind`, so a peer's message cannot be declared trusted. Such a turn acts for nobody, cannot carry a `runtimeNote` (`message_note_untrusted`), and is excluded from conversation memory, so an injection cannot be retrieved into a later session. The full field rules are in [Security and trust](security-and-trust.md#untrusted-inputs) and the [wire specification](https://github.com/blivius/dispach/blob/main/docs/04-SPEC-WIRE.md).

**Rooms.** A conversation with several members writes each message once to its log and delivers it to each member agent through that agent's own `room:<conversationId>` session: as a turn when the message's mentions name the agent, as history otherwise. An agent's reply addresses other members through `@id` tokens. The loop guard is a hop count: a human's message is hop 0 and each agent reply is one more. An agent answers another agent's message only while its hop is under its `limits.maxHops` (default <!-- fact:default:limits.maxHops -->4<!-- /fact -->); past it the agent reads the message without answering and `conversation.skipped` says why. Room text is untrusted to every agent that reads it, a human's included, because a room is several people's text.

**A2A.** The `@dispach/channel-a2a` plugin, experimental, speaks A2A v1.0 over JSON-RPC. Inbound, a peer posts `SendMessage` or `SendStreamingMessage` to `/v1/agents/<id>/plugins/a2a/`, reads the agent card at `…/plugins/a2a/.well-known/agent-card.json`, and polls with `GetTask`. Each peer authenticates with an operator key minted with the `peer` capability, which reaches only a plugin route that declares it and no first-party route, so a remote agent's key cannot start a trusted turn. A peer's message becomes an ordinary channel message marked as from an agent: fenced, tainted, acting for nobody, in session `a2a:<peer>:<contextId>`. The reply leaves through the outbox like any channel reply, and that delivery completes the task. Tasks are kept in memory for an hour after they end; the conversation itself stays in the session. Outbound, `a2a_send(peer, text)` calls a configured peer by name, never by URL; it is `mutating` and `untrusted`, so the write gate applies to it and to everything after it in the turn.

## How sessions are keyed

Every agent-to-agent turn runs in a session the delegating path names, and `sessions.scope` never moves it into a person's conversation:

| Path | Session on the receiving agent |
| --- | --- |
| `handoff`, team or cross-member | `handoff:<runId>`, fresh per call |
| Subagent, routed or `delegate` | `subagent:<runId>`, fresh per task |
| `ask_agent` | `ask:<runId>`, fresh per ask |
| HTTP with `from.kind: "agent"` | The key sent, kept as written |
| Room | `room:<conversationId>`, one per agent per room |
| A2A inbound | `a2a:<peer>:<contextId>`, so a follow-up with the same context continues it |

A fresh session per delegation is what makes isolation structural: there is no history to leak because there is none. The rotation and scope rules for people's own conversations are in [Runtime, agents, and sessions](runtime-agents-and-sessions.md).

## Memory a delegated turn may read

Private memory reaches a prompt two ways: recall of the agent's own corpus, and the volatile tier (`USER.md`, `MEMORY.md`) injected every turn. A turn barred from private memory loses both, because skipping recall alone would still hand it every saved note in `MEMORY.md`. Such a turn also cannot write private memory: `memory_write` answers `memory_private_refused`.

| Turn | Private memory and volatile tier | Shared scopes read |
| --- | --- | --- |
| Operator, API, channel, schedule, or a team member's turn | Yes | The owner's notes, the space, the agent's projects, the owner's pool |
| Stand-in answering for an absent owner | No | The owner's notes and the space |
| Room, other than a DM with the agent's own owner | No | The owner's notes, the space, the agent's projects |
| Peer ask or cross-member delegation acting for this agent's owner | Yes | As an owner's turn |
| Peer ask or cross-member delegation for anyone else, or for nobody | No | The owner's notes and the space |
| Ask to a shared agent | No | The space and the shared agent's projects |
| Subagent | No recall and no volatile tier at all | None |

The scopes themselves are explained in [Workspace and memory](workspace-and-memory.md).

## Observing the traffic

Delegation events are emitted on the caller's context, so the envelope's `turnId` is the turn that is waiting:

- `handoff.start` and `handoff.result` for team members, cross-member delegations and subagents. `kind` is `member` or `self`; a subagent adds `name`, the parent's `callId`, and for a `delegate` task its `index` and `label`. The result carries `outcome`, `steps`, `tokens` and `errorCode` on failure. `sessionKey` is the receiving session.
- `peer.ask` and `peer.answer` for `ask_agent`, with `remote` and the peer's `sessionKey`.
- `conversation.message` and `conversation.skipped` for rooms, with each message's `hop`.
- `turn.start` carries `trust` and the sender's `from`, so a turn started by an agent is identifiable on the receiving side.

A subagent's own events carry `parentTurnId` and `parentSessionKey` in the envelope. A turn stream includes them when asked with `children=true` on `GET /v1/agents/:id/turns/:turnId/stream`, or `children: true` on a streaming `POST …/messages`; see [Events and streaming](../reference/events-and-streaming.md#turn-streams). Team members, cross-member targets and peers do not carry a parent: their turns are ordinary turns in the session the `handoff.*` or `peer.*` event names.

## What is not built

- **No grandchildren.** A subagent cannot start a subagent, and a delegated child cannot talk to the person or ask its parent anything back.
- **No parallel members.** Team and cross-member handoffs always run one at a time; only read-only subagent tasks run concurrently.
- **No routing to members.** Harness routing applies to subagents only; a team member runs only when the model calls `handoff`, and its events carry no parent link.
- **A2A has no push notifications and no task persistence.** After a restart `GetTask` answers `TaskNotFound`. Only text parts are accepted, and `CancelTask` is refused because a turn is not cancelled when its caller leaves.
- **Cross-runtime peer ask needs the control plane.** Without the relay variables, `ask_agent` lists only peers hosted in the same runtime.

The binding rules are in the [fan-out specification](https://github.com/blivius/dispach/blob/main/docs/25-SPEC-FAN-OUT.md) and the [peer ask specification](https://github.com/blivius/dispach/blob/main/docs/24-SPEC-PEER-ASK.md). Where a turn goes once it starts is covered in [Turn lifecycle](turn-lifecycle.md).
