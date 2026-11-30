# The step loop

A turn is a loop of steps. Each step makes one model call, reads any tool calls out of the reply, runs them, and appends what they returned, until the model replies without calling a tool or a limit ends the turn. The loop is in `packages/core/src/loop/turn.ts`; one model call is `loop/step.ts`, and tool execution is `tools/execute.ts`. How a turn is accepted, delivered and stored is on [Turn lifecycle](turn-lifecycle.md).

The loop is shaped by two commitments. It reports how a turn ended as what it was: a turn the step budget stopped is `max_steps`, never a completed answer. And it treats a failure the model can fix (a bad argument, a failed tool) as an observation for the next step, while a failure only a person can fix (a refusal, an exhausted output budget) ends the turn with a hint naming the field to change.

## One step

```mermaid
flowchart TD
  S([Step starts]) --> AB{"Turn aborted?"}
  AB -- yes --> SX(["stopped or timeout"])
  AB -- no --> CTX["Assemble context, compact"]
  CTX --> M["Model call (streamed)"]
  M --> P["Dialect parses the reply"]
  P --> FR{"Finish reason"}
  FR -- "length, no call" --> TR(["truncated, or error if empty"])
  FR -- refusal --> RF(["error: model_refused"])
  FR -- other --> C{"Tool call in reply?"}
  C -- no --> NU{"Silent or unkept promise?"}
  NU -- "yes, first time" --> NOTE["Append runtime note"]
  NU -- no --> F([final])
  C -- yes --> R{"Repeating itself?"}
  R -- yes --> NP([no_progress])
  R -- no --> V["Resolve and coerce arguments"]
  V -- invalid --> RP{"First repair?"}
  RP -- no --> E(["error: tool_repair_failed"])
  RP -- yes --> RN["Append repair note"]
  V -- valid --> X["Policy, then execute"]
  X --> O["Append observations"]
  O --> N{"Under maxSteps?"}
  RN --> N
  NOTE --> N
  N -- yes --> S
  N -- no --> MS([max_steps])
```

In order, a step does this:

1. **Checks the turn signal.** A caller's stop and the turn timeout are linked into one abort signal that remembers which fired, so `stopped` and `timeout` stay separate outcomes.
2. **Assembles the prompt** from the fixed slots, then runs the compaction ladder if a threshold is crossed (see [Context assembly](context-assembly.md) and [Compaction and checkpoints](compaction-and-checkpoints.md)). Assembly happens on every step, not once per turn, because each step's observations grow the history.
3. **Calls the model**, streaming. Text and reasoning deltas are emitted as they arrive; tool calls reported structurally by the endpoint are collected.
4. **Parses the reply** with the agent's dialect, which returns the tool calls in the order the model wrote them, the prose outside them, and anything it could not read.
5. **Checks the finish reason.** A reply cut off at the output limit or declined by the model ends the turn here (see [How a turn ends](#how-a-turn-ends)).
6. **Decides whether the model is done.** No tool call means the reply is the answer, with one exception: a reply that says nothing after a tool result, promises an action without calling anything, or claims something was done when nothing that acts ran gets one framed note from the runtime and one more step. That nudge is spent once per turn.
7. **Checks for repetition** before anything runs, then **resolves, coerces and authorises** each call and **executes** them.
8. **Appends** the model's own call message and the observations to the history, and loops.

Everything a step appends is also recorded as the turn's trace, which is what gets persisted. A turn that ends in `error` appends nothing to the session, with one exception: if a mutating tool succeeded during the turn, the trace is kept, because the side effect happened and a next turn that did not know about it would do it again.

## Two dialects

The dialect decides how tools are described to the model and how its output is read back. Both render the same `ToolSpec`, including its `whenToUse` and `whenNotToUse` guidance, so the model receives the same information either way.

| | `nlt` | `native` |
| --- | --- | --- |
| Catalogue | A text block in slot 1, with a preamble that shows a worked `ACTION:` block | The request's `tools` parameter; slot 1 holds only the note about tools not enabled |
| A call | Text: `ACTION: <slug>`, one `name: value` field per line, `END` alone on a line, `<<<` and `>>>` around a multi-line value | The endpoint's structured function call |
| Observations | One message carrying every result of the step | One `tool` message per call, naming the call id it answers |

The dialect is `tools.dialect`, and it is configuration, never detected from the model id. Detection would mean behaviour changing silently when someone edits `model.main.id`. The schema default is <!-- fact:default:tools.dialect -->nlt<!-- /fact -->, so a manifest that omits the field behaves as it always has. `init` writes the field as a literal: `native` when the capability registry knows the model calls tools natively, `nlt` otherwise. On the multi-turn harness benchmark in `evals/harness/`, native tied or beat NLT on 13 of 14 models, and NLT fell to 37 to 62% on five of them by announcing a call and not making it. Writing it as a literal means an existing agent keeps its dialect when its model changes.

Under `native` the tool schemas travel in the request body, where the prompt assembler cannot count them. The loop subtracts their estimated size from the window before assembling, so the budget is honest about the room they take.

## Malformed calls and the single repair

A model can fail to produce a usable call in two ways, and the loop handles both with one repair message.

The first is an unreadable call. Under `native` that is an `arguments` document that is not JSON, for example because the output limit cut it off. Under `nlt` it is markup from some other tool-calling protocol. Models invent formats: on three fresh sessions with an eight-tool catalogue, one model produced `<action>…</action>`, `<TOOL_CALL><TOOL>…`, and `<ACTION: glob>` inside an invented element, with correct arguments every time. The NLT parser drops any lone XML tag as debris and stays tolerant of readable variations, and whatever it still cannot read sets `ParsedOutput.malformed`. Without that flag the markup would become the reply, shown to the person as prose and recorded as a clean answer. The set of invented formats cannot be enumerated, which is why the flag is a backstop rather than a list of tolerances. NLT also sets `malformed` alongside parsed calls when a value arrived damaged, such as a multi-line value written without `<<<` that lost its indentation.

The second is a call that parses but names a tool that does not exist, or whose arguments fail coercion against the tool's schema (a missing required field, a wrong type).

Either way the step is all-or-nothing: if anything in it is malformed, nothing in it runs. Running the good calls and repairing the bad one would make the model rewrite the whole step and re-run a mutating call that had already succeeded. The dialect renders one repair message naming each field, the loop emits `tool.repair`, and the next step gets a chance to correct it. A call cut off by the output limit gets a different hint: sending it again whole would hit the same limit, so the repair tells the model to split the work across smaller calls.

There is never a second repair. Consecutive repairs end the turn as `error` with the code `tool_repair_failed`, because a second identical failure is a catalogue or routing problem that another attempt cannot fix. A step whose calls were usable resets the count.

## Running the calls

Each call is resolved against the registry and its arguments coerced. Then, per call, the policy decides whether it runs, asks an approver, or is refused, and the write gate refuses a mutating call once untrusted content is in the turn unless a policy rule names it ([Security and trust](security-and-trust.md)). A refused call is answered with an observation saying so; it does not end the turn.

`mutating` decides how calls run together:

- Consecutive read-only calls run concurrently, up to `limits.maxParallelTools` (default <!-- fact:default:limits.maxParallelTools -->4<!-- /fact -->).
- A mutating call runs alone in its own group.
- Groups run in the order the model wrote the calls, so `read, read, write, read` is two parallel reads, the write, then the last read. Parallelism never reorders side effects.

The taint that drives the write gate accumulates between groups. A model can write `web_fetch` and `memory_write` in one step; because the write runs in its own later group, the fetch has already returned and tainted the turn by the time the write is authorised.

The executor does not retry a failed tool call. A failure is returned to the model as an observation, with the error's message and hint, so the model can decide what to do about it. A mutating tool is one the runtime promises never to retry, which is why a provider tool with no read-only annotation is treated as mutating: a write mislabelled as a read would run in parallel and could be retried, and its side effect would happen twice. Retries of the model call itself (rate limits, transient endpoint failures) happen in the model transport and appear as `model.retry`; see [Models](models.md).

### Timeouts

`limits.toolTimeoutMs` (default <!-- fact:default:limits.toolTimeoutMs -->120000<!-- /fact --> ms) bounds each call. The handler receives an abort signal that fires on either the turn's cancellation or its own timeout, but nothing can kill a handler that ignores its signal: when the timeout fires, the call is reported as failed with `tool_timeout` and the handler is abandoned. A tool that owns a child process therefore has to stop it before the harness gives up, or the process outlives anything referencing it. `ToolContext.deadlineMs` tells the handler the bound actually in force for this call, so it can. The shell tool `exec` clamps its own timeout to five seconds under that deadline.

`limits.turnTimeoutMs` (default <!-- fact:default:limits.turnTimeoutMs -->1800000<!-- /fact --> ms) bounds the whole turn. It must exceed any upstream timeout on the model endpoint.

## How a turn ends

| `reason` | When | Error code |
| --- | --- | --- |
| `final` | The model replied with no tool call | none |
| `max_steps` | `limits.maxSteps` steps ran and the model never replied without a call | none |
| `no_progress` | The same calls repeated, or one tool called too often | `no_progress` |
| `truncated` | The reply hit the output limit part-way through its text | `reply_truncated` |
| `stopped` | The caller cancelled the turn | `turn_stopped` |
| `timeout` | `limits.turnTimeoutMs` elapsed | `turn_timeout` |
| `error` | An empty reply at the output limit, a refusal, a second repair, or a thrown failure | `empty_reply_output_exhausted`, `model_refused`, `tool_repair_failed`, or the failure's own code |

`limits.maxSteps` defaults to <!-- fact:default:limits.maxSteps -->40<!-- /fact -->. It is generous on purpose: real work recovers (a mangled command becomes a script file, a missing library gets installed), and a small cap stops that recovery along with any loop. The guard against a loop is `limits.noProgress`, which looks for repetition:

- `identicalCalls` (default <!-- fact:default:limits.noProgress.identicalCalls -->3<!-- /fact -->, minimum 2): this many consecutive tool-calling steps with the same tools and the same arguments end the turn. The same tool with different arguments is progress; `exec ls` three times running is not. Two in a row is allowed because a transient failure deserves one more try, and a call whose failure message says it is temporary (a 429, "try again", "unavailable") is let past the check up to twice more.
- `sameTool` (off unless set, minimum 2): calls to any one tool in the turn, whatever the arguments. It catches churn the identical-call check cannot see, such as a lookup called forty times with new arguments each time.

Both checks run before the calls execute. A loop that has already run twice has had its side effects twice, and refusing the third is the only refusal still worth making.

The loop records why it exited rather than inferring it afterwards. `steps >= maxSteps` is true both of a turn the budget stopped and of an answer that arrived on the last permitted step, so it cannot tell them apart. A flag, `answered`, is set at the single exit that means the model chose to stop, and `max_steps` is reported only when the loop ran out of steps without it.

Output-limit endings are diagnosed separately because they look like answers. `max_tokens` is sent only when `model.<role>.maxTokens` is configured, so the message names which limit was hit: the configured one or the endpoint's own. On a reasoning model the reasoning is billed to the output budget, so the hint points at `reasoningEffort` as well as the cap. A call cut off mid-arguments is excluded from both endings and goes to the repair instead.

Every ending other than `final` and `stopped` counts as a failure (`endedBadly`), so a command exits non-zero on it. The sentence each surface shows a person comes from one function in core (`endNote` in `loop/turn-end.ts`), so a terminal, a channel and a log say the same thing.

## Signed thinking within a turn

When the main role's `capabilities.thinking` is `anthropic`, the model emits signed thinking blocks, and the next step must send them back with the tool results or multi-step reasoning degrades with no error. The transport emits them as `thinking_block` chunks; the loop attaches them to the assistant message that made the call, and the transport replays them on the next request. They live within the turn only: the store does not keep them, and the next turn starts a fresh tool loop that needs none of them.

The same family binds each block to everything before it, which is why the current turn's trace is placed after the input rather than before it ([Context assembly](context-assembly.md#history-and-the-current-turn)).

## Middleware wrap points

A plugin's middleware wraps parts of the loop. Wrapping, unlike an event, can retry, substitute or short-circuit. Plugins compose in manifest order, outermost first.

| Hook | Wraps | Where in the step |
| --- | --- | --- |
| `wrapTurn` | The whole turn, including its timeout | Around the loop |
| `wrapContext` | The assembled blocks | After compaction, immediately before the model call. Token counts are recomputed from whatever it returns |
| `wrapModelCall` | One model step, not the raw stream | Around the call; `next()` re-runs the request from the start, which is what a retry needs. It cannot see individual deltas |
| `wrapToolCall` | One tool call, including its policy decision | Inside the executor, per call |

Because `wrapToolCall` sits outside the policy decision, a middleware that short-circuits can only refuse a call. Granting one means calling `next()`, and `next()` is the policy engine. Writing a plugin is covered in [Tools, skills, and plugins](../guides/tools-skills-and-plugins.md#plugins); the contract is the [Plugin API specification](https://github.com/blivius/dispach/blob/main/docs/03-SPEC-PLUGIN-API.md).

## Events from one step

A turn opens with `turn.start` and closes with `turn.end`, which carries the `reason`, step count and tokens. Between them, one step emits roughly this sequence:

- `context.pressure`, then `compaction.stage` per stage that ran and `context.reset` when `reset` fired (only when compaction is configured);
- `context.assembled` with per-slot token counts, and `context.dropped` if the budget dropped history;
- `model.call`, `model.chunk` per text or reasoning delta, `model.retry` or `model.fallback` from the transport, and `model.result` with the finish reason, token counts and latency;
- `tool.repair` when the step needed one; `tool.call` and `tool.result` per executed call, `tool.usage` when a tool reports metered use, `tool.gated` for a refused call, and `approval.requested` / `approval.resolved` around an approval;
- `phase.changed` if a call moved the session to another phase ([Tools and phases](tools-and-phases.md));
- `agent.warning` with the code and hint when a limit ends the turn, and `error` with a stack when the turn throws.

`model.call`, `model.chunk`, `model.result` and the tool events carry a `stepId`, so a consumer can group them by step. The full catalogue and payloads are on [Events and streaming](../reference/events-and-streaming.md).
