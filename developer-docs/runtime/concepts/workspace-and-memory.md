# Workspace and memory

An agent carries two kinds of persistent text. The workspace is a set of markdown files the runtime injects into every prompt, sorted into tiers by how often they change and where they must sit. Memory is what the agent learns while it runs: notes it saves and conversations it has had, indexed lexically and retrieved per turn. Both are shaped by the same two constraints, the cache-stable prefix and the small models that have to use what they are given.

## Three tiers, placed by how they change

A flat list of files cannot say which ones are stable, which ones the agent may write, or which ones must sit after the conversation. Each of those has a cost when it is wrong: an invalidated prompt cache, an agent writing over its own identity, or rules that fade as the history grows. So every workspace file belongs to one tier, and the tier decides its position.

| Tier | Slot | Message | Cache | Writable | Default tier budget |
| --- | --- | --- | --- | --- | --- |
| `static` | 0 | system | before breakpoint A | no | <!-- fact:default:context.budgets.static -->2000<!-- /fact --> |
| `volatile` | 4 | user, framed | after breakpoint A | yes | <!-- fact:default:context.budgets.volatile -->3500<!-- /fact --> |
| `reminder` | 9 | user, framed | never | no | <!-- fact:default:context.budgets.reminder -->500<!-- /fact --> |

The **static** tier holds identity and stable operating context. It sits first because prompt caching needs a byte-stable prefix: slots 0 to 3 (static files, the tool catalogue, the configuration block and extracted examples) form that prefix, with cache breakpoint A at its end. A file that changed ahead of the breakpoint would invalidate the cache on every write and raise the bill with no error anywhere. Static files are read once at load and never re-read.

The **volatile** tier holds the user model and working notes, which is why it is the only writable tier. It sits immediately after breakpoint A so a write leaves slots 0 to 3 untouched. Each turn stats its files and re-reads any whose modification time or size moved, so a note saved in one session, or a line a person deleted in an editor, reaches the next turn of every session without a restart. A re-read that would break a budget is reported as `workspace_reload_refused` and the agent keeps the last version that loaded.

The **reminder** tier is one or two rules re-asserted after the history. Rule adherence decays over a long conversation, and attention is stronger at the ends of the context than in the middle, so a rule stated once at the top of a thirty-turn session is effectively in the middle. The runtime frames the block as the agent's own instructions, so write `REMINDER.md` in the first person.

The volatile tier and the reminder are user messages rather than system messages because some providers reuse none of a leading run of system messages once any byte in it changes. Only byte-stable slots are system messages. Each user-role block opens with a frame saying what it is and closes with a line saying the person's message follows separately, so the model does not read the next request as part of the block. Every file is also labelled with its own name (`SOUL.md`, `MEMORY.md`) in the active delimiter style, so a model asked whether a file is loaded can connect the name to the text. The full slot order is on [Context assembly](context-assembly.md).

A static or reminder file whose frontmatter asks to be writable is refused at load (`workspace_not_writable_tier`) rather than quietly downgraded. A file whose frontmatter names a different tier from the manifest list it appears in is refused too (`workspace_tier_mismatch`): trusting either side silently would move a file somewhere its author did not put it.

### Two slots that are not tiers

**Examples.** Under `promptStyle.examplesIn: user`, `<example>` blocks in static files are moved into their own user message in slot 3. The move happens before the volatile tier because the examples never change, and prefix caching is contiguous: placed after the volatile tier they would fall out of the cacheable region on every memory write. Extraction is a move, never a rewrite: tags and prose are byte-identical, and the tokens still count against the file that authored them, so moving examples cannot make a file look cheaper. Under `examplesIn: system` the blocks stay where they were written.

**Knowledge.** Every `*.md` under `knowledge.dir` is an entry whose frontmatter must declare `keywords`, since a file that can never activate is a configuration error. An entry activates when the turn's input contains one of its keywords as a whole word, case-insensitive ("art" does not match "start"). Entries are ranked by how many keywords matched, ties in filename order, and the walk takes up to `knowledge.maxActive` entries while the running total fits `knowledge.budget`. It **stops at the first entry that does not fit** rather than skipping past it, so a worse-ranked entry can never displace a better-ranked one by being short. An entry larger than the whole budget fails the load by name. Selection happens once per turn, not per step, so two steps of one turn never argue from different reference material. Activated entries go to slot 6, unpinned: compaction may drop them, and they cost nothing on turns that do not mention them.

## What reaches the model

The loader strips frontmatter and HTML comments before it measures or injects anything. The generated templates carry their authoring guidance in comments on that assumption; if stripping ever regressed, every agent would pay several hundred tokens per turn for documentation it cannot use, so the assembled prefix is asserted in tests rather than trusted.

After stripping, the text is rendered for the model in front of it through `capabilities.promptStyle`, which is derived from the model id because vendor prompting advice is written for frontier models and part of it inverts at small sizes. Rendering changes structure and nothing else:

- `delimiters` (`xml`, `markdown`, `plain`) decides how `<example>` and `<rules>` markers and file labels are written.
- `intensity` varies one generated line in front of an author-marked `<rules>` block: `emphatic` adds "Follow these rules exactly. They are not suggestions.", `soft` adds "Where it helps:", `neutral` adds nothing.

The author's sentences are byte-identical under every rendering, and that is asserted. The runtime never rewrites an instruction: a rewritten rule is a change nobody reviews, in a file whose rendered form nobody reads.

Budgets are measured on the rendered text with the runtime's own estimator, at three levels: each file against its frontmatter `budget:` (or its tier's budget when it declares none), each tier, and the whole workspace against `context.budgets.total` (default <!-- fact:default:context.budgets.total -->6000<!-- /fact -->). Exceeding any of them fails the load with `workspace_budget_exceeded`, naming the file, and nothing is truncated. A truncated workspace is an agent running on partial instructions with no error anywhere. The budgets are ceilings rather than targets: everything inside them is paid on every turn of every session.

## Identity and operations

`SOUL.md` answers who the agent is; `AGENTS.md` answers what it does and how (responsibilities, workflow, the memory procedure). Kept apart, a change of tone never touches a procedure and a change of workflow never risks the voice. What a workspace must not do is list a second identity document beside the soul, because two identity files in one prefix contradict each other.

A long-form soul written in the style of a model constitution assumes the model can derive rules the author never wrote. Small models cannot, and the document eats their window. So `context.soul` gates it on the model actually configured:

```yaml
context:
  soul:
    file: SOUL.md
    requires:
      contextWindow: ">=200000"   # compared against the resolved window
      class: frontier             # derived from the model id: under 14B is small
    onUnmet: distill              # distill | omit | fail
    distilled: SOUL.compact.md
```

When the requirements hold, the full file loads first in the static tier. When they do not, `onUnmet` decides: `distill` ships the hand-edited compact file and warns (`soul_distilled`) so nobody wonders which identity is running, `omit` ships nothing and warns, and `fail` refuses the load. `validate` applies the same gate through the same function, so a `fail` is heard before production. Distillation is never automatic: `soul distill` scaffolds a compact file that keeps the headings and copies `<rules>` blocks verbatim, and leaves placeholders for a person to fill, because a summariser drops exactly the parts that produce voice.

`AGENTS.md` ships ungated to every model. The rule counter that guards the static and reminder tiers exempts the full soul's prose (it explains at length by design) but still counts its `<rules>` blocks, and counts the distilled file in full.

The exhaustive rules, including the authoring checks and the rule budget, are in the [Workspace specification](https://github.com/blivius/dispach/blob/main/docs/07-SPEC-WORKSPACE.md).

## Memory is lexical

Memory uses SQLite FTS5 and a BM25 score, with no embeddings. A second persistent index is a cost to pay only once lexical retrieval is proven insufficient, and the committed eval has not shown that (`evals/memory/`).

FTS5 supplies candidates; it never supplies the score. Its `bm25()` computes statistics over the whole table, and one sandbox root keeps one store for every agent in it, so a corpus-wide average would make one agent's scores move when an unrelated agent saved a note. The score is computed in `rank/bm25.ts` instead, from per-agent statistics, with the same tokeniser, stemmer, stopword list and normalisation the skill selector uses:

```text
score = normalised BM25 × coverage × recency
```

- **Normalised BM25** is bounded below 1, so `memory.threshold` (default <!-- fact:default:memory.threshold -->0.2<!-- /fact -->) means the same thing for every corpus size. A query term present in more than half the corpus is dropped as uninformative.
- **Coverage** is the share of the original query's terms a passage holds, including terms the corpus lacks entirely. It is what stops a four-word question that shares one rare number with a filler note from retrieving that note, without refusing a genuine one-word query.
- **Recency** boosts a new passage by up to 25%, halving every 30 days. It is kept small because memory's worse failure is surfacing something irrelevant, not something slightly stale.

When the FTS5 match is empty, absent query terms may be corrected against the indexed vocabulary (`stagng` to `staging`). A query whose terms cannot all be corrected retrieves nothing rather than matching on the half that could.

Selection then applies the threshold, then `memory.maxActive` (default <!-- fact:default:memory.maxActive -->5<!-- /fact -->), then `memory.budget` (default <!-- fact:default:memory.budget -->2000<!-- /fact --> tokens), and like knowledge it stops at the first passage that does not fit. That is why the budget is sized for the largest passage kind, a conversation exchange: an undersized budget does not merely skip a long passage, it lets that passage sit at the top of the ranking and block everything behind it. Selected passages go to slot 10, after the history and the reminder and immediately before the current input, because a small model given the right passage ahead of the history did not use it, and putting the evidence next to the question did. A turn that recalled anything emits `memory.recalled` with each passage's source and score.

## What gets indexed, and from where

| Source | Indexed into | When |
| --- | --- | --- |
| The memory file `memory_write` appends to, which slot 4 carries every turn | the agent's corpus | at recall, every turn |
| Its archive in `memory.dir`, where the oldest entries go when the file is over budget | the agent's corpus | at recall, every turn |
| Conversations, prose only, when `includeHistory` is on | the agent's corpus, under `session:<key>` | at turn end |
| Notes in a shared scope | that scope's own corpus | see [Shared scopes](#shared-scopes) |

Recall reads those corpora and keeps the best passages:

```mermaid
flowchart LR
  I["Turn input"] --> C["FTS5 candidates"] --> S["Score: BM25, coverage, recency"] --> L["Select: threshold, maxActive, budget"] --> M(["Slot 10"])
```

An agent's own corpus has two reconciliation namespaces. **Files** (the carried file and the archive) are synced at recall, every turn. **Conversations** are indexed at turn end under `session:<key>`, after the reply exists; indexing at recall would leave every conversation one turn stale, and that is the turn somebody is most likely to ask about. The two passes are separate because reconciliation drops any source it was not handed: one shared pass would delete every indexed conversation on the next file sync. Recall excludes the live session and the carried file, since both are already in the prompt.

`memory.includeHistory` (default <!-- fact:default:memory.includeHistory -->true<!-- /fact -->) controls conversation indexing, and it indexes **only messages with no `origin`**: what the person typed and the agent's replies. The runtime stamps everything it authored itself (tool observations, call blocks, repairs, digests), so the rule is an allowlist of prose rather than a blocklist of known kinds, and a kind added later is excluded by default. Tool output is never indexed at any setting. An observation holds text a stranger wrote, and indexing it would make prompt injection durable: retrieved into a later session's prompt long after the write gate that fenced it stopped applying (see [Security and trust](security-and-trust.md#untrusted-inputs)). Assistant prose written after untrusted output is stored as tainted and excluded for the same reason. Each side of an exchange is capped and collapsed to one line before indexing, so a message containing `- ` or `#` cannot become passage structure. `POST /v1/agents/:id/sessions/:key/recall` with `{"recall": false}` takes one conversation out of recall without deleting its messages.

### Shared scopes

Beside its private corpus, an agent in a team can read shared scopes: `space` (the team's notes), `owner:<id>` (notes a person shares with their agents), `project:<id>`, and `agents:<id>` (what one person's agents remember, shared among them). Each scope is a separate corpus keyed `~<scope>`, never a third prefix inside the agent's own, so neither reconciliation pass can see it and drop it. Scope passages rank on the same normalised scale as private ones, so one selection covers both.

Who may read what is decided per turn. A stand-in answering for an absent owner reads the owner's scope and the space; a room turn reads shared scopes only; a peer ask from someone other than the agent's owner reads what the owner shares. None of them reads private memory. Those turns also lose the **volatile tier**, because `USER.md` and `MEMORY.md` are private memory injected on every turn: skipping recall alone would still hand a stand-in every saved note. Team and delegation rules are on [Multi-agent](multi-agent.md).

## Writing and forgetting

`memory_write` takes the note text and optional tags, and no file argument. The runtime resolves one write target from the volatile tier: the first writable file declaring `eviction: oldest`, otherwise the first writable file in declared order. Letting the model choose a file would add a second decision to every save, and a second decision is the two-hop shape small models fail. The `eviction: oldest` preference exists because the generated workspace lists `USER.md` before `MEMORY.md`; by declared order alone, every note landed in the person's hand-written file until it broke its budget. If every volatile file is `editable: none`, the call is refused by name (`workspace_not_editable`) rather than falling through to a file the agent's own context never reads.

Each note is appended as a timestamped top-level list item. When the target declares `eviction: oldest` and passes its budget, the oldest top-level list items move into a monthly archive under `memory.dir` (`2026-08.md`), where only retrieval reaches them. Frontmatter, comments, headings and prose never move, and the last note is never evicted: one note larger than the budget is a configuration problem, and the observation says so. A target without the declaration still takes the note and reports how far over budget it now is, because the next load is what fails. When the agent works for an owner with `memory.shared` on, the note is also copied into that owner's `agents:` pool, after the private save and never instead of it.

`memory_forget` is the only other path that changes memory, and it takes two calls. `{query}` lists notes and past messages containing every word of it (substring matching, since recall's threshold is the wrong rule for choosing a deletion) and deletes nothing. `{ids}` then deletes exactly the confirmed ones from the carried file, the archives and the pool, and redacts in place the past messages within its reach (the asker's own, and the turn whose `memory_write` saved a deleted note). It is refused in a room and in a stand-in, and kept out of the generated `policy.allow`, so a turn tainted by something the agent read cannot delete. It emits `memory.forgotten` with the scope and counts, never the deleted text.

Files are canonical; the index is a projection of them and of the message store. Staleness is detected by modification time and size, so an edit that preserves both is invisible until `dispach memory rebuild <agent>`, which calls `rebuildMemory`: it clears the agent's index, rebuilds every shared scope from its stored notes, re-reads the files and, when `includeHistory` is on, re-indexes every conversation. Conversations are restored unconditionally because the clear wipes both namespaces, and a rebuild that dropped them would report success while deleting memory.

The retrieval pipeline, the eval figures and what was deliberately refused are in the [Memory specification](https://github.com/blivius/dispach/blob/main/docs/08-MEMORY.md); the shared-pool rules are in the [Sessions specification](https://github.com/blivius/dispach/blob/main/docs/23-SPEC-SESSIONS.md). For which files to write and how to configure them, see the [Workspaces and memory guide](../guides/workspaces-and-memory.md).
