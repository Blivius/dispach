# Workspaces and memory

Workspace files become ordered context blocks, each with a distinct lifetime and purpose.

## File tiers

Three tiers, each with its own budget:

| Tier | Typical content | Prompt behavior |
| --- | --- | --- |
| Static | Identity and stable operating context | Cache-stable and read-only |
| Volatile | Editable notes and current state | Re-read as it changes |
| Reminder | Short rules that must remain visible | Placed after conversation history |

Two more kinds of workspace content are not tiers. Worked examples extracted from the files sit in their own stable slot before the volatile tier, and still count against the file that wrote them. Entries under `knowledge/` are activated per turn when the input mentions one of their keywords, are never pinned, and are budgeted by `knowledge.budget` rather than by a tier.

Frontmatter configures a file for authors, and HTML comments can carry editing guidance. Neither reaches the model. The loader strips both before budgeting and prompt assembly.

Every configured file has a hard budget. Exceeding it names the file and stops loading; the runtime does not truncate instructions into a plausible but incomplete prompt.

## Identity and operations

`SOUL.md` describes who the agent is. A capability gate can choose a full or hand-distilled version for different models. `AGENTS.md` describes responsibilities and operating procedures. Both can coexist because they answer different questions.

## Long-term memory

Memory is lexical, with no embeddings: SQLite FTS5 finds candidate passages, and each is scored by BM25 weighted by how much of the query it covers and how recent it is. Saved notes and, by default (`memory.includeHistory`), the prose of past conversations are both indexed; tool output never is. `memory_write` resolves one editable target from the volatile tier, so the model does not choose arbitrary files. If no configured volatile file is writable, the tool refuses and names the problem.

The binding tier order, budgets, rendering, and knowledge selection rules are in the Workspace
specification.
