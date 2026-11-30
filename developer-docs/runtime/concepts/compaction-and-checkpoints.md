# Compaction and checkpoints

A long session eventually produces more history than the model's window holds. Dispach handles that in the harness, before every model call, with a five-stage ladder that spends the cheapest kind of fidelity first and stops as soon as the prompt fits. The ladder rewrites the prompt and never the stored conversation; the one durable piece is a checkpoint, a saved digest that later turns start from so they do not pay for the same compaction again.

The design rejects the common alternative, a single emergency summary at about 95% of the window. That approach fires late, loses a great deal at once, and compounds its errors across successive summaries.

## The ladder

Each stage has a trigger in `context.thresholds`, and the triggers must ascend in this order (the validator refuses a manifest where they do not).

| Stage | Default trigger | What it does | What it leaves |
| --- | --- | --- | --- |
| `snip` | <!-- fact:default:context.thresholds.snip -->0.6<!-- /fact --> | Cuts an oversized tool result to its head and tail | The cut text plus an `artifact_read` pointer to the whole result |
| `micro` | <!-- fact:default:context.thresholds.micro -->0.7<!-- /fact --> | Replaces a tool result's body with a one-line pointer | Tool name, size and an `artifact_read` id |
| `collapse` | <!-- fact:default:context.thresholds.collapse -->0.8<!-- /fact --> | Digests everything except the newest two turns | A digest, then the person's requests verbatim |
| `reset` | <!-- fact:default:context.thresholds.reset -->0.88<!-- /fact --> | Digests everything except the current turn | A digest, then the person's requests verbatim |
| `trim` | <!-- fact:default:context.thresholds.trim -->0.95<!-- /fact --> | Drops replies and tool output outright | The person's requests and any digests, under a header saying the rest is gone |

```mermaid
flowchart LR
    S["snip 0.6: head and tail"] --> M["micro 0.7: pointer only"]
    M --> C["collapse 0.8: digest, keep 2 turns"]
    C --> R["reset 0.88: digest, keep this turn"]
    R --> T["trim 0.95: drop detail"]
    S -.-> P1["leaves artifact_read pointer"]
    M -.-> P1
    C -.-> P2["leaves a digest"]
    R -.-> P2
    T -.-> P3["leaves nothing"]
```

The thresholds are fractions of the prompt budget, which is `context.window` minus `context.reserveOutput` (default <!-- fact:default:context.reserveOutput -->4096<!-- /fact -->), not of the whole window. On a small model with a large output reserve the difference is the whole game: an 8,000-token window with a 2,000-token reserve puts a 5,800-token prompt at 72% of the window but 97% of the space the prompt may actually use.

### Ordered by what each stage destroys

The order is by information destroyed, not bytes freed. `snip` and `micro` leave a pointer the agent can follow back to the original. `collapse` and `reset` keep the meaning as a digest. `trim` keeps nothing of what it removes, so it runs last even though it frees the most.

The position of `trim` is forced, not a preference. If `trim` ran before the digest stages, the digests could never fire: they only run when the stage before them fell short, and a `trim` that fell short has already reduced history to the person's requests. A digest plus those requests is never smaller than the requests alone, so both digest stages would refuse every time. Summarising has to happen before destroying, or the summary has nothing to summarise. In its last position `trim` handles the case where the digests declined, typically a short history of terse turns where a digest would be larger than what it replaces.

Tool output goes first because it is most of a long session. On one measured 47-message session, observations were 83.9% of history bytes and everything the person typed was 0.3%.

### Which stages run, and how far they aim

Before each model call, the harness measures pressure and finds the deepest stage whose threshold it exceeds. Only stages up to that one may run, always starting from `snip`, and the ladder stops as soon as history is under target.

The target is the threshold of the rung below the deepest one that fired. With the defaults:

| Pressure | Deepest crossed | Stages allowed | Target |
| --- | --- | --- | --- |
| 0.62 | `snip` | `snip` | 0.55 |
| 0.72 | `micro` | `snip`, `micro` | 0.60 |
| 0.90 | `reset` | `snip` to `reset` | 0.80 |
| 0.96 | `trim` | all five | 0.88 |

`snip` has no rung below it, so its target is its own threshold minus a fixed five-point margin. Aiming one rung down gives hysteresis with no extra constant: aiming just under the trigger would land on it and fire again next turn, and aiming at a fixed comfortable level would make a prompt at 96% destroy as much as it takes to reach, say, 55%. A consequence worth knowing when reading events: at high pressure the ladder often stops early because a cheap stage already reached the target, so no digest is written.

If every allowed stage runs and history is still over target, the ladder stops there rather than reaching for a stage the pressure has not authorised. `assembleContext` then drops the oldest messages that still do not fit and emits `context.dropped`.

```mermaid
flowchart TD
    A["Assemble the prompt"] --> B["Pressure = corrected tokens / prompt budget"]
    B --> C{"Any threshold exceeded?"}
    C -- no --> G["Emit context.pressure, call the model"]
    C -- yes --> D["Target = threshold one rung below"]
    D --> E["Run allowed stages in order until under target"]
    E --> F["Persist displaced results, reassemble"]
    F --> G
```

## What survives every stage

Three things are never removed by compaction.

- **Pinned blocks.** The workspace, the tool catalogue and the configuration summary are not history, so no stage sees them. Anything an agent must always hold belongs there (see [Context assembly](context-assembly.md)).
- **The current turn's trace.** Calls and results appended during the running turn are a protected tail. A stage that replaced the result the model is about to reason over would break the turn it was trying to rescue.
- **The person's requests.** The predicate is `isTurnStart`: a `user` message that is not tool output. The digest stages lift those messages out of the span they replace and put them back, verbatim, after the digest; `trim` keeps them in place and drops what lies between them. The same predicate drives the fallback trim in `assembleContext`, so neither path can drop the instruction while keeping the "yes" and "continue" that followed it.

The current turn's trace and the person's requests may push the prompt past the prompt budget, into the output reserve, because the alternative is a model reasoning about a result missing from its own prompt. They may not pass the window silently: when the assembled prompt exceeds it, the runtime emits an `agent.warning` with code `prompt_over_window`, naming `context.window`, `limits.maxSteps` and `context.observationMaxTokens` as the remedies. A turn whose own work outgrows the window cannot be rescued by compaction.

## Pointers and artifacts

`snip` only touches tool results over 200 estimated tokens and keeps about 400 of them, two thirds from the head (where a result says what happened) and one third from the tail (where a shell run reports its exit status). `micro` replaces a body only when the pointer is smaller than what it replaces. Both work oldest first.

The full text a stage removes is stored as an artifact before the next model call, so the pointer can be followed on the very next step. Artifact ids are derived from the content rather than generated, so a result that `snip` cuts and `micro` later replaces resolves to one artifact holding the original, not two. An agent follows a pointer with the local tool `artifact_read`, which it has only when the manifest lists it among its tools; the generated compaction notice in the configuration summary mentions the tool only when it is present (turn the notice off with `context.compactionNotice: false`).

## Digests and the compactor

`collapse` and `reset` need a digest. When `model.compactor` is configured, the harness asks that model for one, with an instruction to write notes for its own later use (decisions, facts established by tools, anything outstanding) and to end with a line naming what the summary does not cover. When no compactor is configured, the digest is mechanical: counts of requests and tool results, the tools used, the opening request, and a sentence telling the model to ask rather than guess.

Only a configured compactor writes digests. Role resolution falls back to `main` for an unconfigured `compactor`, but compaction does not use that fallback: asking the busy main model, mid-turn, on a prompt that is already too large, is how a compaction becomes the thing that overflows the window. See [Models](models.md#roles) for why a cheaper compactor beside a larger main model is the recommended shape.

The compactor has its own window, and the span it is asked to summarise is fitted to 60% of that window, oldest messages dropped first, with the instruction telling the model that part of the span is missing. The call carries the turn's abort signal, so a hanging compactor ends with the turn.

A compactor that fails, throws or returns empty text does not fail the turn. The ladder falls back to the mechanical digest, and the runtime says so: `compactor_failed` when the call errored, and `compactor_fell_back` whenever a configured compactor ended in a mechanical digest. Each `compaction.stage` event from a digesting pass carries `digest: "model"` or `digest: "mechanical"`, because a thin digest and an unreachable compactor need different fixes.

## The prompt changes; the store does not

Compaction operates on the history a turn assembles, never on the `messages` table. The transcript, history recall and `memory_forget` all see every message as it was written. One consequence is easy to misread: a resumed session re-reads its stored history and compacts it afresh, so a tool result that was snipped while pressure was high appears in full again once pressure has fallen.

The cost of that design is repetition. Without anything durable, a session over the `reset` threshold would rerun the ladder, and pay for a fresh digest, on every turn.

## Checkpoints

A checkpoint is the one durable product of compaction. It is a row in `session_checkpoints`, one per session, holding a digest, the person's requests from the span it covers, and the id of the last stored message it covers (`through_id`). A turn starts from the checkpoint plus every message stored after `through_id`; a session that was never checkpointed starts from its whole history. The stored messages are untouched, and the screen's read of a conversation still returns all of them.

Checkpoints are written two ways.

- **Automatically after a `reset`.** When a turn's ladder ran `reset` and it changed the history, the runtime saves a checkpoint keeping one turn verbatim, the turn that just finished. It keeps one rather than `collapse`'s two because `reset` fired precisely because the last two did not fit, so keeping two would put the next turn over `reset` again. A failure to save emits `session_checkpoint_failed`; the reply has already been delivered and the next turn simply compacts the whole history again.
- **On demand.** `POST /v1/agents/:id/sessions/:key/compact` with an optional body `{"keepTurns": n}` (a whole number of at least 1, default 2) folds everything before the last `n` turns into a checkpoint. It needs the `write` capability, waits for any turn running in that session, and answers with the estimated token counts before and after:

```json
{ "sessionKey": "api:default", "before": 41210, "after": 6890, "digest": "model", "keptTurns": 2 }
```

A session with nothing older than the kept turns answers `409 session_too_short`, and one whose older turns are already as short as a digest of them answers `409 nothing_to_gain`; nothing is saved in either case.

A new checkpoint covers the previous one: its span is the earlier checkpoint's messages plus everything stored since, so checkpoints chain rather than stack. In a checkpoint, a request longer than 600 estimated tokens is kept as its opening (about 500 tokens) with a marker. The full message is stored as an artifact, readable with `artifact_read` when the agent has it, and otherwise the marker says it is in the stored conversation. A long paste therefore stops dominating the prompt after compaction without being lost. Session listings carry `compactedAt` once a session has a checkpoint. The design is recorded in the [fan-out and compact-on-demand specification](https://github.com/blivius/dispach/blob/main/docs/25-SPEC-FAN-OUT.md).

## Observing compaction

| Event | When | Payload |
| --- | --- | --- |
| `context.pressure` | Every step, after any compaction | `fraction`, `tokens`, `budget`, `source`, and `peak` when compaction changed the figure |
| `compaction.stage` | Once per stage that ran, in order | `stage`, `before`, `after`, `changed`, `digest` when a digest was written |
| `context.reset` | Each time `reset` changed the history | `count` per session, and `warning` from the second |
| `context.dropped` | The fallback trim dropped messages | `messages`, `budget`, `keptTokens` |
| `session.compacted` | A checkpoint was saved | `before`, `after`, `digest`, `keptTurns` |

`context.pressure` describes the prompt actually sent, not the one the ladder was handed; `peak` keeps the figure the ladder faced. Its `source` says how far to trust the number. `estimated` means no endpoint has reported `prompt_tokens` yet, so the figure carries the character-based estimator's raw bias, which is measured at 16 to 20% low on tool-heavy prompts (`evals/budget/`). `corrected` means the estimate has been calibrated against what the endpoint charged; [Models](models.md#token-usage-and-the-pressure-gauge) covers where that figure comes from. Read `source` before tuning thresholds against a pressure figure.

A `compaction.stage` record with `changed: false` is not noise: it is why the next stage ran. A second `context.reset` in one session is a configuration problem rather than a busy session, and its `warning` says so: raise `context.window`, lower `context.reserveOutput`, or cut what the pinned blocks carry. Event envelopes and streaming are covered in [Events and streaming](../reference/events-and-streaming.md), and the step that calls the ladder in [The step loop](step-loop.md).
