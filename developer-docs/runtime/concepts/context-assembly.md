# Context assembly

Before every model call the runtime builds the prompt from fixed slots in a fixed order, budgets it against the context window, and hands the result to the [step loop](step-loop.md). The order is fixed because prompt caching rewards a prefix that is byte-identical from one call to the next and silently charges full price for one that moves. So the content that never changes goes first, the content that changes every turn goes last, and nothing in between is allowed to drift. The assembler is `packages/core/src/context/assemble.ts`; the slot table is `SLOT` in `context/blocks.ts`.

## The slot order

```mermaid
flowchart TD
  subgraph A["Cache-stable prefix, ends at breakpoint A"]
    S0["0 identity: static workspace tier"]
    S1["1 tools: catalogue, not-enabled note"]
    S2["2 config: what this agent is"]
    S3["3 examples (examplesIn: user)"]
  end
  subgraph T["Changes per write or per turn"]
    S4["4 volatile workspace tier"]
    S5["5 active skill (breakpoint B)"]
    S6["6 knowledge entries"]
    S8["8 prior history (H1, H2 marks)"]
    S9["9 reminder tier"]
    S10["10 recalled memory"]
    S11["11 embedder's note"]
    S12["12 input"]
    TR["current turn's trace"]
  end
  S0 --> S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S8 --> S9 --> S10 --> S11 --> S12 --> TR
```

Slot number equals prompt position, so the table reads in order. Every reference in the code is by name (`SLOT.input`, never a number), which makes inserting a slot a renumbering with no logic change.

| Slot | Name | Message role | Pinned | Holds |
| --- | --- | --- | --- | --- |
| 0 | `identity` | system | yes | The workspace's `static` tier, read once at agent load |
| 1 | `tools` | system | yes | Under `nlt`, the preamble and catalogue; under both dialects, the note naming tools that exist and were not enabled |
| 2 | `config` | system | yes | A summary of the agent's own configuration and runtime state |
| 3 | `examples` | user | yes | Example blocks extracted from the workspace, only under `promptStyle.examplesIn: user` |
| 4 | `volatile` | user | yes | The workspace's `volatile` tier: what the agent knows about the person, and its notes |
| 5 | `skill` | `promptStyle.skillsIn` | no | The activated skill's body |
| 6 | `knowledge` | system | no | Knowledge entries activated by this turn's input |
| 7 | `digest` | | | Defined, not filled: compaction digests travel as history messages |
| 8 | `history` | per message | no | The conversation, oldest first |
| 9 | `reminder` | user | yes | The workspace's `reminder` tier |
| 10 | `memory` | user | no | Passages recalled for this turn, one block each |
| 11 | `note` | system | yes | The embedder's `runtimeNote` for this one message |
| 12 | `input` | user | yes | The person's message |
| 13 | `error` | system | yes | Defined in the assembler; the turn loop does not fill it |

## The cache-stable prefix

The assembler marks cache breakpoints on the messages it produces. Breakpoint A sits on the last of slots 0 to 3 present. Breakpoint B sits on the active skill. Two more mark the history: H2 at the end of the prior history, so this turn writes a prefix the next turn can read, and H1 at the end of the turn before last, which is where the previous turn's H2 was. Without them the slots after the history, which differ every turn, would make each turn pay to write the whole conversation again. When both history marks are present B is dropped, because the Anthropic and Bedrock protocols allow four markers and the transport uses the fourth itself. The marks are harness metadata: the chat-completions transport never sends them, and a transport with an explicit cache protocol decides whether to act on them.

Everything ahead of breakpoint A must be byte-stable for the life of the agent. That is why the identity text and the tool catalogue are rendered once at load rather than per turn, and why reordering slots 0 and 1, or letting either carry anything that varies (a re-sorted list, a timestamp), is expensive in a way nothing reports. The endpoint accepts the request, the answer is the same, and only the bill goes up.

The same reasoning sets the message roles. Some endpoints treat the leading run of system messages as one cacheable block and reuse none of it if any byte changes. With the volatile tier or recalled memory as system messages, every memory write or new question cached 0 of a 3,300-token prefix on one model in testing. So the tiers that change on a memory write or with each question are user messages: the volatile tier, the reminder and recalled memory.

Examples sit in slot 3, before the volatile tier, for the same reason. They never change, and caching is contiguous: behind the volatile tier they would fall out of the cacheable region on every memory write.

## Slots 1 and 2: what the agent can do and what it is

Slot 1 tells the model which tools it has and, through a separate note, which tools exist and were not enabled for it. The note exists because a pinned-down agent is otherwise silently less capable than its runtime: asked to do something it was not given, it says "I can't", which is false of the runtime, or works around the decision with a different tool. Under `native` the tools themselves travel in the request's `tools` parameter, which has no field for what was left out, so the note is the only slot-1 block. Tool visibility per phase changes slot 1 by design; see [Tools and phases](tools-and-phases.md).

Slot 2 summarises the agent's own configuration (model, channels, server, providers, permissions) and how it would change them. It is injected because knowing your own setup is otherwise a two-hop decision (realise there is a configuration, decide to read it, then act) that models do not make. An agent asked to put itself on Telegram, with `config_set` available and a `channels` block commented out in its own manifest, proposed a third-party integration and then started writing a Telegram bridge. The summary names an absent capability as `none` rather than omitting it, because a missing row reads as "no such concept".

Slot 2 reports runtime state, not the manifest: whether channels are actually started in this process, whether the server is listening. That state is only known after startup, so the block is rendered lazily on first use and then frozen. Reporting runtime state after it has been rendered throws, because the block is part of the cached prefix.

Because the block is rendered once per agent, it is shared by every session that agent is running. A per-session fact placed there would leak between conversations. The session's current phase is the example: it changes mid-turn and differs between sessions, so it lives in `phase_set`'s description in slot 1, which is rebuilt per phase, and never in slot 2.

## The workspace tiers

The workspace files arrive in three tiers, placed by different reasoning:

- **Static** (slot 0) never changes between loads, so it opens the prefix.
- **Volatile** (slot 4) changes whenever the agent writes to memory, so it sits after breakpoint A. The runtime re-reads it on a turn when its files have changed. It is framed by a fixed header saying what it is ("What I already know, carried from before this conversation…") and a closing line saying the person's message follows separately. A fact with no frame is a fact a small model does not connect to a question: unframed, an agent whose `USER.md` named the person answered that it could not know their name.
- **Reminder** (slot 9) sits after the history, because rule adherence decays across a conversation and a rule stated once at the top of a long session is, by position, in the middle of it.

Frontmatter and HTML comments are stripped before injection, budgets are enforced per file, and a file over budget fails the load rather than being truncated. The details are on [Workspace and memory](workspace-and-memory.md) and in the [Workspace specification](https://github.com/blivius/dispach/blob/main/docs/07-SPEC-WORKSPACE.md).

## Per-turn selections

Skills, knowledge and recalled memory are selected by the turn's input, once per turn rather than once per step, so two steps of one turn cannot argue from different material. All three are unpinned: they apply to the turn that summoned them, and compaction may drop them where it must never drop a workspace tier.

Recalled memory sits in slot 10, after the history and reminder and just before the input: evidence next to the question, not ahead of a long transcript. Each passage is framed with where it came from and when, and a passage from an earlier conversation says it is not part of this one. Without that sentence a model took another conversation's unfinished task as its own.

## History and the current turn

History fills whatever the pinned blocks leave of the budget, walked newest first. The walk stops at the first message that does not fit and drops everything older, which keeps the history contiguous: an assistant message whose call has vanished would make the model redo the work.

Two things survive the budget:

- **The current turn's trace.** The calls and observations of this turn are kept whatever they cost. A model reasoning about a tool result removed from its own prompt answers as though the tool never ran.
- **The person's requests.** Messages the person wrote are rescued from the dropped range, newest first. Measured on a real session, they were 0.3% of the history's bytes, so dropping them frees nothing and loses the only record of what was asked.

Both may pass the prompt budget, eating into the output reserve. Neither may pass the window; when the assembled prompt still exceeds it, the turn emits `agent.warning` with the code `prompt_over_window`, naming the remedies. Messages dropped to fit are counted and reported as `context.dropped`.

The current turn's trace is placed after the input, not before it. Behind the input, the person's request read as unanswered and finished calls were issued again; signed thinking blocks are bound to everything before them, so moving the input behind a call invalidated every replayed block; and a cached prefix is reused only when each step appends. It is on for every model unless the model's capability entry sets `traceAfterInput: false`, and it stays on whatever that entry says for a model with signed thinking or an Anthropic or Bedrock prompt cache.

## Pinned blocks and compaction

A pinned block is never dropped or summarised by any compaction stage, including `reset`. Anything that must always hold (identity, guardrails, the tool catalogue, the input) lives in a pinned slot and never in history, because compaction reliably eats initial instructions and the fix is structural placement rather than a stronger prompt. Compaction itself rewrites only the history; see [Compaction and checkpoints](compaction-and-checkpoints.md).

## Budgets

The prompt budget is `context.window` minus `context.reserveOutput` (default <!-- fact:default:context.reserveOutput -->4096<!-- /fact -->). `context.window` defaults to the model's context window capability. Under the `native` dialect the window is first reduced by the estimated size of the tool schemas in the request body, which the assembler cannot otherwise see.

`context.reserveOutput` and `model.<role>.maxTokens` are different numbers. The reserve keeps the prompt from crowding out the reply; it is a budgeting figure and is never sent. `maxTokens` caps what the endpoint may generate, and `max_tokens` is sent only when it is configured. Wiring the reserve into `max_tokens` turned a budget into a hard truncation, and on a reasoning model that truncation lands on the thinking and the reply comes back empty. See [Models](models.md).

Token counts come from `estimateTokens`: characters divided by 3.8, plus one per newline, plus four per message for framing. It is deliberately cheap and deliberately approximate. Measured over a session filling with tool results (`evals/budget/`), it ran 16 to 20% low, because JSON and shell output split into more tokens per character than prose, and a session under compaction pressure is mostly tool results. The divisor is not retuned, because no single constant fits both prose and JSON.

Instead, the compaction ladder corrects the estimate from the endpoint's own `prompt_tokens`, learned one call late as a ratio and applied to the next prediction; the same evaluation measured 14.21% mean error uncorrected against 2.88% corrected. The correction only learns from a figure the endpoint actually reported. A step's prompt token count is seeded with the estimate and overwritten only when usage arrives, so the two are indistinguishable by value; `promptTokensReported` is the flag that tells them apart, and without it the correction would converge on exactly 1.0 against itself. `context.pressure` carries `source: "estimated"` until a reported figure has arrived and `"corrected"` afterwards, which is the field to read before trusting a pressure figure.

## Untrusted content

Text a stranger wrote reaches the prompt fenced. An observation from an untrusted tool, or the input of a turn sent by another agent, is preceded by a notice that the text is data and not instructions, and wrapped in `--- BEGIN UNTRUSTED_TOOL_OUTPUT (<slug>) ---` and a matching end line. The marker is neutralised inside the payload so the content cannot close its own fence early.

The fence is advisory. A model can be talked past an intact one, so it is not the security property: the write gate is, because it acts at the tool call where prose cannot reach. See [Security and trust](security-and-trust.md). Framing of this kind is structure and is allowed; the runtime never rewrites an authored sentence.

## Inspecting the prompt

`GET /v1/agents/:id/context` returns the context the next turn would send, with token counts per slot:

```http
GET /v1/agents/assistant/context?sessionKey=local:3c2dc5&input=what%20did%20we%20decide HTTP/1.1
Authorization: Bearer <key>
```

The response carries `slots` (slot, label, tokens, pinned), `history` (what the history slot is made of, largest first, by kind such as tool results, tool calls, what you said and assistant replies), `total`, `window`, `wireTokens`, `reserveOutput`, the session's `calibration`, its `compactions`, and `cache` figures when the endpoint reported any. Skills and knowledge are selected from the input, so a preview with no `input` shows a turn that activates neither.

The route calls `Agent.previewContext`, which calls the same assembler with the same arguments a real turn uses, including the volatile tier's refresh and the window reduction for native tool schemas. A preview that rebuilt the argument list itself would describe a prompt nothing sends, and would drift the first time a slot moved. During a turn, the `context.assembled` event reports the same per-slot counts for each step. Request and response schemas are in the [API reference](../../reference/README.md).
