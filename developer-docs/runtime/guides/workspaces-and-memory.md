# Workspaces and memory

Which workspace files to write, how to point the manifest at them, and how to configure memory. Why the tiers sit where they do, how recall scores a passage and what is never indexed are explained in [Workspace and memory](../concepts/workspace-and-memory.md).

## File tiers

List each file under the tier it belongs to. Paths resolve against `context.workspace` (default <!-- fact:default:context.workspace -->./workspace<!-- /fact -->):

```yaml
context:
  workspace: ./workspace
  static:            # identity and stable operating context, read-only
    - AGENTS.md
    - POLICY.md
  volatile:          # the person and the agent's notes, writable
    - USER.md
    - MEMORY.md
  reminder: REMINDER.md   # one or two rules, restated every turn
```

| Tier | Typical content | Prompt behavior |
| --- | --- | --- |
| Static | Identity and stable operating context | Cache-stable and read-only |
| Volatile | Editable notes and current state | Re-read as it changes |
| Reminder | Short rules that must remain visible | Placed after conversation history |

Each file can declare `tier`, `editable` (`none`, `append`, `replace`), `budget` and, for a volatile file, `eviction: oldest` in its frontmatter. A file listed in the manifest but missing from disk fails the load; a file over its budget fails the load naming it. `examples/workspace-template/` carries the standard set, and `dispach init` scaffolds the same files:

| File | Tier | Purpose |
| --- | --- | --- |
| `SOUL.md` | static | Who the agent is. Loaded through `context.soul`, not listed under `static` |
| `SOUL.compact.md` | static | The hand-written compact identity shipped to models the soul gate excludes |
| `AGENTS.md` | static | What it does and how: responsibilities, workflow, memory procedure |
| `POLICY.md` | static | Soft boundaries and how to behave when unsure |
| `USER.md` | volatile | What the agent knows about the person, written by the person |
| `MEMORY.md` | volatile | Working notes. Declares `eviction: oldest`, so `memory_write` lands here |
| `REMINDER.md` | reminder | One or two rules, in the first person |

Put HTML comments in a file for whoever edits it next; they never reach the model. Check the result with `dispach validate` (does it load) and `dispach workspace` (is it written well; warnings only, `--strict` for CI). Per-model rendering is set under `model.<role>.capabilities.promptStyle`; the default is derived from the model id.

Reference material that only some turns need goes in `knowledge/` instead of a tier. Each entry declares the words that activate it:

```yaml
---
keywords: [deploy, rollback, staging]
---
```

```yaml
knowledge:
  dir: ./workspace/knowledge
  maxActive: 2     # entries per turn
  budget: 600      # tokens across the activated entries
```

## Identity and operations

`SOUL.md` describes who the agent is; `AGENTS.md` describes responsibilities and operating procedures. Keep both, and do not list a second identity document under `static`. To ship the full soul only to models that can carry it:

```yaml
context:
  soul:
    file: SOUL.md
    requires:
      contextWindow: ">=200000"
    onUnmet: distill
    distilled: SOUL.compact.md
```

`dispach soul distill SOUL.md` writes a scaffold for the compact file. Fill in its placeholders by hand; the runtime never summarises an identity.

## Long-term memory

Memory works with no configuration beyond a writable volatile file. The settings that matter:

```yaml
memory:
  dir: ./memory          # where evicted notes are archived, by month
  maxActive: 5           # passages recalled per turn
  budget: 2000           # tokens across recalled passages
  threshold: 0.2         # score floor
  includeHistory: true   # index past conversations as well as notes
```

Defaults are <!-- fact:default:memory.dir -->./memory<!-- /fact -->, <!-- fact:default:memory.maxActive -->5<!-- /fact -->, <!-- fact:default:memory.budget -->2000<!-- /fact -->, <!-- fact:default:memory.threshold -->0.2<!-- /fact --> and <!-- fact:default:memory.includeHistory -->true<!-- /fact -->. If `memory.budget` is lowered, keep it above the size of one conversation exchange, or a long exchange at the top of the ranking blocks everything behind it.

To see what a turn would recall, run `dispach memory search <agent> "<query>"`; it prints each passage's lexical score and its boosted score. After editing a memory file in a way that kept its modification time and size, run `dispach memory rebuild <agent>`. To take one conversation out of recall without deleting it, send `POST /v1/agents/:id/sessions/:key/recall` with `{"recall": false}`.

The binding tier order, budgets, rendering, and knowledge selection rules are in the [Workspace specification](https://github.com/blivius/dispach/blob/main/docs/07-SPEC-WORKSPACE.md); retrieval is in the [Memory specification](https://github.com/blivius/dispach/blob/main/docs/08-MEMORY.md).
