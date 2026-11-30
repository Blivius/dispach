# CLAUDE.md — Dispach

Standing brief for coding agents working in this repository. Read this first, every session.

---

## What this is

**Dispach** is a lightweight, model-agnostic AI agent runtime. Apache-2.0.
`github.com/blivius/dispach`.

It turns a stateless OpenAI-compatible `/chat/completions` endpoint into an agent that lives
in messaging channels, uses tools, remembers, runs on a schedule, and delegates to other
agents. TypeScript; built and tested with Bun, shipped on Node.

Its first consumer is VelaOps, an agent provisioning platform, where it replaces the
OpenClaw gateway process inside each agent container. **VelaOps is a consumer, not the
owner.** Nothing VelaOps-specific belongs in this repo at all — there is no adapter and no
quarantine package. VelaOps calls `/v1` like any other client; Phase 12's compat adapter was
deleted rather than built, and `docs/06-VELAOPS-INTEGRATION.md` carries the migration.

**The owner is Moeen** — senior engineer, sole author. Assume fluency. Skip tutorials, skip
framework explainers, go straight to the specific thing.

---

## Before you write code

1. **Read `docs/00-DECISIONS.md`.** Every decision has a rationale. If you are about to
   propose something it rejects, the rationale tells you whether you have a genuine
   improvement or are re-litigating a settled question. Many decisions are *negative* —
   things deliberately not done — and those matter most.
2. **Find the current phase in `docs/05-PLAN.md`.** Implement that phase only.
3. **Read the phase's Non-goals.** They are binding. Work that belongs to a later phase
   makes this phase unreviewable.
4. **Stop at the acceptance criteria.** Report what passes and what doesn't. Do not
   continue into the next phase.

---

## Hard rules

1. **Never run `git commit` or `git push`.** Prepare the change, explain it, stop. Moeen
   reviews and commits.
2. **`packages/core` imports nothing from sibling packages.** CI enforces this. Core depends
   on the standard library, a YAML parser, and a schema validator. Nothing else.
3. **No brand strings outside `packages/core/src/brand.ts` and `package.json` files.** No
   directory, type, interface, or variable contains "dispach". A rename must be one commit.
4. **No network I/O before `runtime.ready`.** This single rule is why this project exists —
   the runtime it replaces blocks roughly four minutes on network calls during hook
   initialisation. Anything needing the network happens after readiness and reports status
   via events.
5. **No runtime `npm install` / `bun install`.** Plugins resolve at boot from the manifest.
   Ever installing at runtime reintroduces an entire bug class.
6. **No `any`.** Use real interfaces. `Record<string, unknown>` over `Record<string, any>`.
7. **Every error gets a `hint`.** A new error type without one fails review. The expensive
   part of a failure is almost never the failure — it's that the failure didn't say what
   was wrong.
8. **Nothing fails silently and exits 0.** Ever.
9. **Tests are required for `packages/core`.** Not optional here, whatever the conventions
   elsewhere. A harness is a state machine plus a scheduler plus a tool executor; those
   break in ways manual exercise cannot reach.
10. **Secrets are env var *names* in config, never values.** A manifest with a literal key
    fails validation.

---

## Stack

| | |
| --- | --- |
| Runtime | Node 26.13.0+ ships (npm bin, brew formula, container). Bun is the dev toolchain only: install, `bun build`, `bun test`. Nothing shipped runs under Bun since 0.1.3 — it cannot complete the WhatsApp handshake |
| Package manager | `bun` — never npm, pnpm, or yarn |
| Lint/format | Biome — not ESLint, not Prettier |
| Tests | `bun test` — not Vitest, not Jest |
| CLI rendering | Ink 7 + React 19, `.tsx`, in `packages/cli` only — lazily imported |
| Release | Semver. `CHANGELOG.md` by hand, `bun run release <version>` bumps and dates, the `v*` tag publishes (`RELEASING.md`) |

Commands whose rules are not in `package.json`:

```bash
bun run bench:boot        # must stay under 1000ms; CI fails at 1200ms
bun run test:node         # core only, under Node's runner — proves the sqlite adapter
```

---

## Architecture in one page

```
inbound (channel | API | schedule)
  → resolve agent + session + phase
  → assemble context (fixed slot order, budgeted, cache-stable prefix)
  → step loop:
      model call → dialect.parse → coerce+validate → execute tools → observe
      → compaction ladder if over threshold
  → deliver via idempotent outbox
  → persist
```

**Non-obvious decisions you must not undo without reading the rationale:**

- **`init` writes `native` where the registry knows the model calls tools natively, `nlt` otherwise**
  (decision 14.125, revising 4.1). On the multi-turn harness benchmark native tied or beat NLT on 13
  of 14 models, and NLT fell to 37–62% on five by announcing a call and not making it
  (`evals/harness/`). The *schema* default is still `nlt`, so a manifest that omits the field behaves
  as it always did; the published +14.9pp NLT result did not reproduce here.
- **Dialect is config, never auto-detected.** Behaviour must not change silently when the
  model changes.
- **Tools are pinned at load, not searched at runtime.** Search-then-execute is two-hop
  reasoning, exactly where small models fail.
- **Phase-scoped tool visibility is in core.** Constraining the tool space per phase took
  local models from 2/10 to 10/10 on a benchmark subset with no model change. Too central
  to be a plugin.
- **Compaction is progressive (five stages), harness-driven.** Binary emergency compaction
  at 95% is the known-bad design.
- **Skill selection happens in the harness, not by the model.** Progressive disclosure
  assumes the model chooses to read a file; small models don't.
- **Memory is FTS5, not embeddings.** Prove lexical insufficient before paying for vectors.
- **Composio is called directly, never through MCP.** MCP is a fine integration protocol and
  a poor internal architecture.
- **System access is in scope. Dispach is a harness, not a channel-resident assistant** — peer to
  OpenClaw, Hermes Agent and Claude Code. It runs shell commands and touches files because that is
  what a harness does; channels are one surface it is reached through, not the limit of what it does.
  Shell lives in `packages/tools-system` and never in core: core is what an embedder runs *other
  people's* agents on, and a shell tool there is one every provisioned agent gets with no way to
  decline it.
- **A policy decides *whether* a command runs; a sandbox decides *where*.** Dispach ships the
  policy — `tools.policy`, enforced, with a hardline floor below every override. Containment is a
  deployment concern and stays one. Describing the permission layer without that sentence makes it
  read as a boundary it is not.
- **A remote provider resolves from disk at boot and refreshes after readiness.** Measured: boot 27 ms,
  refresh 1,474 ms. Awaiting the refresh inside boot makes boot sixty times slower and reintroduces the
  exact cost this project exists to remove. A cold agent is warmed once with `tools --warm`.
- **Plugins are trusted in-process code**, documented as such. `permissions` is advisory
  vocabulary in v1.
- **Workspace files are tiered, not a flat list.** Static (cached, read-only) before breakpoint A,
  volatile after it, reminder past the history. Frontmatter and HTML comments are stripped before
  injection. `context.files` survives as a deprecated alias that warns. All of Phase 3.5 is built:
  tiers, `promptStyle`, `examplesIn` placement, `SOUL.md` gating, and `knowledge/`.
- **Identity and operations are different files.** The soul answers *who* — gated on the model:
  `context.soul.requires` decides whether the full document ships or the hand-edited compact file
  does (`onUnmet: distill`), and `soul distill` only scaffolds — headings and `<rules>` survive
  verbatim, prose becomes placeholders a person fills, because a summariser drops exactly the
  parts that produce voice. `AGENTS.md` answers *what and how* — responsibilities, workflow, the
  memory procedure, team routing (an HTML comment until delegation ships) — ungated, written
  declaratively so the rule counter sees zero obligations. They coexist; what must never be
  listed is a second *identity* document.
- **Knowledge is Tier 3: keyword-gated, budgeted, never pinned.** Entries activate when the turn's
  input mentions a frontmatter keyword, at most `maxActive` per turn under `knowledge.budget`, in
  their own slot that compaction may drop. The selector is a ranking-only seam Phase 6 can attach a
  scored retriever to — and must not build a second index for.
- **Vendor prompting guidance is encoded as a capability, never a constant.** Published advice is
  written for frontier models and a good fraction of it inverts at 3–8B — Anthropic now says to
  *remove* emphatic phrasing because models overtrigger on it; a 7B model needs it. That lives in
  `capabilities.promptStyle`, which is **derived from the model id** rather than stored on a
  capability-registry row: `qwen3.5*` matches a 9B and a 72B, and those want opposite `intensity`
  values. Size predicts the inversion and size is in the id. The small-model half is measured:
  the one emphatic framing line moves qwen3.5:9b's all-6-rules compliance +20pp and deepseek-chat
  not at all; `examplesIn` saturated in both placements (`evals/prompt-style/`).

Full detail: `docs/01-ARCHITECTURE.md`.

---

## Where things live

```
packages/core/       the loop, context, tools, skills, memory, store, schedule, plugins
packages/cli/        `dispach` binary — lib/ plumbing, components/ Ink, pure reducers at top level
packages/server/     HTTP/SSE/WS surface
packages/client/     typed client for the API — reattach, streams, typed errors
packages/channel-*/  Telegram, WhatsApp, Teams (Bot Framework, webhook-only), Slack (Socket Mode), A2A (JSON-RPC, peers
                     are agents: untrusted, acting for nobody). Each is a plugin the binary bundles
packages/tools-*/    system (shell, files), Composio, web, MCP (remote servers over Streamable HTTP — a provider,
                     never the substrate: decisions 4.7, 14.22)
packages/model-*/    model transports beyond chat-completions: Bedrock Converse. Its AWS SDK loads on
                     the first model call, never at boot (`bundle.test.ts` holds it)
packages/media-*/    media providers beyond the built-in openai: Amazon Transcribe and Nova Canvas.
                     Same lazy-SDK rule, same guard
packages/control/    the control plane: places, proxies, suspends and wakes one runtime per user.
                     **FSL-1.1, not Apache-2.0.** Imports nothing from the runtime and nothing
                     imports it (`check:deps`); read its own CLAUDE.md before touching it
docs/                design + plan (read these)
evals/               fixtures/ the shared catalogue and tasks; tools/ committed results.
                     Every performance claim has a number here
scripts/             bench-boot, rename-brand
```

---

## Specs are binding

| Doc | Governs |
| --- | --- |
| `docs/02-SPEC-MANIFEST.md` | `agent.yaml`. Adding a field means updating this doc in the same PR. |
| `docs/03-SPEC-PLUGIN-API.md` | Plugin contracts. First-party plugins use only public API — no back doors. |
| `docs/04-SPEC-WIRE.md` | HTTP surface and event schema. Event types are append-only within `v: 1`. **Checked** by `packages/server/test/spec.test.ts` and by a compile-time assertion on `EVENT_TYPES` — a documented event that nothing emits, or an emitted one that is undocumented, is a failing build. |
| `docs/07-SPEC-WORKSPACE.md` | Workspace file tiers, budgets, and `promptStyle` rendering. Supersedes `context.files`. Marks which sections are built. |

If a first-party package needs something the plugin API can't express, **the API is wrong
and gets fixed**. Do not add a private escape hatch.

---

## Verification

- `bun test` for core logic
- `bun run bench:boot` for every phase, not just the last
- Real endpoints for the model layer: OpenAI, an Anthropic-compat base URL, and a host serving open
  weights (`SMALL_MODEL_BASE_URL`). Three independent implementations unchanged is the bar — the
  claim is portability across implementations, not across machines, so a hosted open-weight endpoint
  serves it as well as a local one and returns in seconds rather than minutes.
- A real Telegram bot for channel work
- Committed eval fixtures for anything claiming small-model improvement

Never claim a performance property without a number in `evals/` and a script to reproduce it.

---

## Style

- Direct and technical. No preamble, no summarising the request back.
- Reference code as `path/to/file.ts:123`.
- Lead with the root cause in one or two sentences, then the change.
- Prefer a recommendation over a menu. If you must present options, rank them.
- Long explanations are fine when the mechanism is subtle — the loop, compaction, cache
  breakpoints, cancellation. Not for CRUD or config.
- State uncertainty plainly. If you don't know whether something still holds in the current
  code, say so and name the file to check rather than asserting.

---

## Things that are easy to get wrong

Package-specific gotchas live beside the code and load when you work there: `packages/core`, `packages/cli`,
`packages/server`, `packages/web`, `packages/tools-system`, `packages/tools-web`, `packages/tools-composio`,
`packages/channel-telegram` and `evals/` each have a `CLAUDE.md`. Read the one for the package you are changing.
The ones below cut across packages.

- The **cache-stable prefix** is load-bearing. Reordering context slots 0 and 1, or making
  their content vary per turn, silently destroys prompt caching and the cost goes up with no
  error anywhere.
- **`allowFrom` is inbound-only.** It confers nothing on outbound delivery. Conflating these
  produces a confusing "chat not found" class of failure.
- **A tool result is not automatically trustworthy.** `ToolSpec.trust` separates text the runtime wrote
  from text a stranger wrote, and a provider-resolved tool defaults to `untrusted`. The delimiters
  around untrusted content are advisory — a model can be talked past them. The write gate
  (`tools.untrusted.onMutate`, default `refuse`) is the part that holds. Do not "improve" this by
  filtering instruction-like phrasing out of untrusted text: it does not work, and an unreliable
  filter invites the belief that the problem is handled.
- **Turns are detached from the client connection.** Never cancel on disconnect. Persist
  partial content only on explicit stop.
- **A check that only `run` performs is a check `validate` disagrees with.** The rule guard first
  lived in `Agent.create` alone, and `validate` reported ok on a manifest `run` refused. Anything
  load-bearing goes in one function both call — `ruleBudgetFailure` returns the finding rather than
  throwing it, so each caller applies its own `onExceed`. Second instance, measured: a cron `expr`
  was parsed only by reconciliation, so `validate` **exited 0** on `expr: "not a cron at all"` *and
  printed it in its own report* as `schedules  broken (cron not a cron at all UTC)`, while `run`
  refused to boot. Harmless while nothing could write one; a trap the moment `config_set` could,
  because the edit reports success and the next boot fails. `validateSchedules` calls `parseSchedule`
  and `prepareManifestEdit` calls `validateSchedules` — the same shape as `resolveProviders` being
  called there rather than reimplemented.
- **A test that passes with the fix reverted is not a guard, and the reflex is to assume symmetry.** On
  finding the truncation I wrote a wizard test to match, and it passed with the width removed — the
  bordered frame was already doing the work. Second time in two phases: `palette.test.ts` counted 11
  entries against a 16-row list and had never been able to fail. **Revert the fix and watch the new test
  go red** before believing it, and before claiming a second caller has the same bug.
- **A field threaded through a pipeline needs one test at the *end* of it, because a spread is not
  excess-property-checked.** `assembleContext` handled `skills` correctly and `previewContext` called
  it directly, so both were green — while `TurnInput` had no `skills` field at all and `Agent.send`
  passed one through `...(x ? {} : { skills })`, which TypeScript accepts silently. The block was
  dropped on the only path that matters, with the preview still reporting it perfectly. Same shape as
  `ChatMessage.toolCalls` above: every layer individually right and one of them not connected. The
  cheap guard is a test that reads the *request body* — `skills-turn.test.ts` records `fetch` and
  greps the prompt. A related way to be green for the wrong reason: a default parameter fires on an
  explicitly passed `undefined`, so `load(dir, undefined)` used the runner it was meant to omit, and
  the no-runner test passed while testing nothing.
- **`bun run build` must build every package the binary imports, and for three phases it did not.**
  It built `core` and `cli`; the CLI imports `tools-system`, `tools-web` and `tools-composio` from
  their `dist`. So a provider change was invisible to the binary until someone rebuilt that package
  by hand, and the symptom is the worst kind — the new code is right, the test fails, and the stack
  trace points into a `dist` that still holds the old version. Recorded for `core` already; it was
  never a `core` property.
- **A slow boot is a symptom before it is a bug.** `ready in 132647 ms` and an earlier `ready in
  100339 ms` were both the machine being saturated, not the runtime being slow. `bench:boot` passes
  at 27 ms on an idle machine. Check `uptime` before profiling.
- **`bun run build` before testing a workspace package from `src`.** Running `packages/cli/src/index.ts`
  still resolves `@dispach/channel-telegram` to its `dist`, so a transport change is invisible until
  that package is rebuilt. Recorded for `core` and the tool packages already; it is a property of
  every workspace dependency, and it cost a confused debugging round here.
- **Nothing shipped runs under Bun, and a Bun-only test cannot see the Node adapter.** Since 0.1.3 the
  npm bin, the brew formula and the container all run under Node, because the WhatsApp transport cannot
  complete the Noise handshake under Bun (measured; `onBun()` still names it for `bun run` from a
  checkout). `bun test` runs under Bun, so `serve({ engine: "node" })` is the only thing that exercises
  the adapter every install ships — and Bun's `node:http` shim never delivers a write made on an
  `upgrade` socket, so the 403/401 bodies of a refused WebSocket handshake are asserted by the CI
  `bundle` job under real Node, not by the suite. Run the built entry under `node` after touching the
  server or the bundle.
- **A volume mounted inside another makes the container runtime create the missing parent as root.**
  The workspaces volume at `~/.dispach/agents` inside the home volume left `~/.dispach` root-owned 0755,
  where `fsGroup` does not reach, so uid 1000 could not create `store.db` and the pod crash-looped with
  `store_open_failed`, whose hint talks about Node versions. Docker never shows it, because a named
  volume is seeded from the image's own directories and a Kubernetes volume is not. Found only by
  applying the example to a real cluster (k3s in Docker); the example's `layout` init container
  creates the directory first, as the same non-root user.
- **Ask what a *second* session would see.** That question caught the slot-2 phase bug before it shipped,
  and it generalises: anything memoised per agent — the config summary, the catalogue, the rendered
  workspace — is shared by every conversation that agent is having, so a per-session fact placed there is
  a leak rather than a staleness bug.
- **A rename is one commit *in the tree* and three things *outside* it.** `scripts/rename-brand.ts`
  really does hold — the tree went to `dispach` with zero stragglers and 2,190 tests green — and it
  says nothing about the machine it was run on. launchd's `disable` **persists** while `bootout` does
  not, so deleting a plist leaves `<oldslug>.agent.<id> => disabled` in
  `/var/db/com.apple.xpc.launchd/` forever, and a future job with that label then installs cleanly,
  reports success and silently never starts; `launchctl enable` is what clears it, and no verb deletes
  the row. `~/.bun/bin/<oldslug>` keeps working *by symlink luck* through a scope directory
  (`@<oldslug>/cli`) that no longer names any package — so the old command runs and the new one does
  not exist, which reads as the rename having failed. And `~/.<oldslug>/` is orphaned rather than
  migrated, taking the sandbox, the store and the skills cache with it. Corollary: **rename with the
  script, never by hand.** The hand edit lowercased `DISPACH_API_TOKEN` to `dispach_API_TOKEN` and
  the display name to `dispach`, both of which the script's `/DISPACH/g` and title-case
  substitutions get right — and it left the etymology epigraph reading "a dispach holds and governs a
  keep", which no substitution can fix because it was a sentence about the *old* word's meaning.
- **An error constructor nobody calls is a hint nobody reads.** `turnTimeout` and `turnStopped` were
  written in Phase 1, hints included, and never invoked — grep found only the definitions. So a
  timed-out turn had `status: "timeout"`, three empty error columns, one parenthesis of output, and
  **exit 0**. Grep for callers of an `errors.ts` factory before assuming a failure path reports itself.
- **`docs/04-SPEC-WIRE.md` carried six rows for events that do not exist or have different fields.** A
  second `context.pressure` naming `used`/`window`, a second `compaction.stage` naming `dropped`, a
  `context.reset` naming `sessionKey`, a duplicate `phase.changed`, and `skill.selected`/`skill.none`,
  which have never existed at all — sitting below the accurate rows in the *same table*, so anything
  written against them read `undefined` from a documented field. Check a spec table against
  `events/types.ts` before trusting it.
- **`bun link` points at the checkout, and `bin` points at `dist/`.** So a collaborator must build
  *before* linking or the symlink dangles, and `bun run build` must build every workspace package the
  binary imports or the command runs yesterday's provider code from a stale `dist`. Both were
  undocumented until the README grew a setup section; the second is already a recorded hazard, and it
  presents as "your change is correct, the test fails, and the stack trace points into `dist`".
- **CI has no `dist/`, so `build` runs second — after `lint` and before everything else.** The
  workflow was ordered "cheapest-first so a lint error does not wait on a build", which is right about
  lint and wrong about the rest: every sibling import resolves through that package's `dist/`, so on a
  fresh checkout `typecheck` reports **79** `TS2307: Cannot find module '@dispach/core'` and `bun test`
  **34** module-resolution errors — the merge gate red for nine days, on a tree where both commands
  pass locally. That is the inverse of the recorded stale-`dist` hazard and it hides better: a stale
  `dist` fails a test, an absent one fails a command that has nothing to do with the change, and the
  local run cannot reproduce it because an earlier build already left the directory there. **Verify a
  workflow change against a fresh clone, never against your working tree.**
- **A CI job with no `timeout-minutes` is bounded by GitHub's six-hour ceiling, twice per matrix leg.**
  A hang in `test under node` burned 6 h × 2 on every push for five days, reported as `cancelled`,
  which reads as somebody's own doing. The bound is structural for the same reason `KeepAlive:
  {Crashed: true}` is: a fault that stops once gets looked at, and one that retries forever gets a log
  nobody opens. `test:node` also carries `--test-timeout`, so a hanging *test* is named and the rest of
  the suite still runs — without it Node's runner stops dispatching at the hung file, and every file
  after it in the glob is silently never run, which is indistinguishable in the log from a suite that
  ended there.
- **A test that injects the thing being tested is not a guard.** The overlong-`at` test injected `setTimer`,
  so the real `setTimeout` never ran and the 32-bit coercion could not happen — it proved the scheduler did
  not *decide* to fire and passed with the clamp reverted. What makes it a guard is asserting the **delay it
  asks for**. Revert the fix and watch the new test go red, every time; this is the third instance recorded
  in this file.
- **Run it twice before believing it.** Three of Phase 8's four real bugs needed exactly that — two
  boots, two listings, one flag end-to-end. A phase that touches durable state across process
  lifetimes is not verified by one run, however clean that run looks: the double-fire, the
  restart-skips-an-occurrence and the dropped `init` flag all produced a perfect-looking first run.
- **A row rebuilt as an object literal drops the field added after it was written.** Seventh instance:
  `sessions` gained `head`, and both pickers in `run.ts` copied each row into a fresh literal naming the
  fields they knew, so a conversation `/new` had set aside still read "You". Nothing type-checks it, because
  the target type made `head` optional. The cure here was not a test per field: pass the rows through
  unchanged, so no copy exists to drop one. Prefer that wherever a layer only forwards what it was given.
  Eighth, found live a day later: the schedule `PATCH` rebuilt the stored row as a literal before
  validating, so `{expr}` alone erased `tools`, `timeoutMs` and `maxSteps`, the three fields added
  after it. Its guard writes every optional field, patches one, and requires the rest unmoved.
- **A fact typed twice is a fact that is wrong in one place, and the docs typed every fact twice.** An
  outside reader found four mistakes on the public site in five minutes: the hero's `npm install` led to
  a page that built from source; the HTTP reference showed `202 Empty` for the route whose body is the
  one handle a client must keep, because `openapi.ts` omitted *every* response body on the theory that
  the client's types were checked (`.json() as T` checks nothing); the API reference was reachable only
  through the section switcher; and the landing badge, the docs home and the sidebar named three
  different releases. Everything derived from `packages/cli/package.json` was right and everything typed
  by hand was stale. So **`scripts/facts.ts` is the one source**: prose carries
  `<!-- fact:NAME -->value<!-- /fact -->` (version, Node floor, image, endpoint count, console pages, any
  `default:<manifest.path>`), copyable text is matched by pattern, `bun run release` rewrites both and
  `docs:check` fails on a stale copy; the history files are exempt because rewriting them would falsify
  history. The reference now declares response schemas and the server harness parses every response the
  suite produces against them. Two rules generalise: **an omitted part of a generated document reads as
  a fact** ("Empty"), never as an omission; and **a new kind of doc fact gets a check, not a promise** —
  `check-docs.ts` now also fails on a local link that is no site route, a `/docs/…` href in `site/` that
  names no page, a landing quickstart that never shows the install the hero prints, and an operation with
  no response body.
- **Measure a dependency's payload before writing a sentence about it.** I wrote "several hundred
  kilobytes" about Scalar's bundle twice; it is **3.6 MB raw, 1.0 MB gzipped** — sixteen times this
  project's entire UI at 220 KB. The number is what decides CDN versus vendoring, so guessing it
  decides the argument by accident.
- **A guard that queries the store cannot fail when the thing that was supposed to query the store
  is broken.** The first test for the above asserted `store.schedules.nextDue(...)` and **stayed
  green with both defects reverted**, because it read the source of truth directly rather than
  anything the scheduler believes. The version that works waits for the turn to actually happen.
  This is the "passes with the fix reverted" hazard in a new costume, and the tell is the same:
  revert, watch it go red, and if it does not, ask which layer the assertion is really reading.
- **`git grep` cannot see a brand in a *filename*, and neither can the rename script.** A dead
  `packages/cli/bin/<oldslug>.js` survived the 2026-08-19 rename and sat tracked in the tree for a
  month — unreferenced by `bin`, excluded from `files`, invisible to grep because grep searches
  contents, and invisible to `scripts/rename-brand.ts` because that only ever rewrites contents
  (`renameSync` appears in it zero times). The decisions log claimed "the tree was clean" the whole
  time. The script is **not** wrong: it is correct *given* that no tracked path contains the brand,
  which hard rule 3 already says in words and nothing enforced. `boundaries.test.ts` asserts it now,
  over `git ls-files`. A path carrying an *old* brand stays uncatchable — nothing can enumerate names
  the project has not chosen — so what this buys is that no future rename leaves one behind.
  Corollary for any "is it all renamed?" question: check `git ls-files | grep -i <name>` as well as
  `git grep -i <name>`, and check the things outside the tree too (the GitHub description, the npm
  scope, `~/.<oldslug>/`).
- **`instanceof` asks which *copy* of a class built something, and a `--compile` binary can hold two.**
  In the shipped image every provisioning refusal came back `500 internal_error`, losing the code, the
  hint and the `field` a form marks — `provision_unknown_answer` had been that way since 16.5. The
  image builds with a newer bun than this repo pins, and that bun resolves `@dispach/core` to core's
  **`src/index.ts`** for `packages/cli`'s bundled source while the prebuilt `@dispach/server` it
  bundles carries core's **`dist/index.js`**: two `HarnessError` classes, so the route's `instanceof`
  was false for everything the CLI-injected provisioner threw. **Nothing in the suite could see it** —
  `bun test` imports source, so there is one copy of everything, and a test that ran the built binary
  would pass on the pinned bun, which resolves both sides to `dist` and agrees with itself. So the
  rule is not "add a binary test": it is **`instanceof` only where the throw and the catch are in one
  package**, `isHarnessError` (a `Symbol.for` mark, identical across copies by construction)
  everywhere else, and a boundaries test in `packages/server` refusing `instanceof HarnessError`
  outright because every `catch` there is catching a foreign error. The CLI has the same guard since
  26d, after the image printed a public-bind refusal (`server_public_without_token`, whose hint names the
  token) as `server_bind_failed`, claiming every port in the range was taken. The mark is set in the constructor
  rather than declared as a field: a symbol-keyed field reaches the `.d.ts` and makes the class
  *nominal*, at which point `tsc` reports the same duplication — a real finding, and the wrong place
  to spend it. The guard that works without a bundler imports the built `dist` beside the source, which
  puts a genuinely foreign class in one process and fails for exactly the reason the image did.
- **The published artefact is assembled from a directory nobody reviews.** `npm pack --dry-run` on
  this repo offered **2,693 files and 201 MB** for a CLI whose bundle is 246 KB — because no build
  cleaned `dist/`, `files: ["dist"]` ships whatever is in it, and `dist/` is gitignored so no diff
  ever showed it. A hundred of those files still imported `@dispach/core`, gone a month earlier.
  `rm -rf dist &&` prefixes every build script now. The guard is **not** a test that reads the
  tarball: the bundle is minified, and scanning it for `from "x"` matched the word *from* inside a
  help string and reported ten "undeclared dependencies" that were fragments of a UI. `bun run
  verify:package` packs, installs into an empty directory and *uses* it — the only tool that answers
  the question correctly, which makes it a release gate rather than a unit test.
- **A user-visible string must not be derived from a name a minifier is free to change.**
  `this.name = new.target.name` reads better and does not survive `--production`: `ConfigError`
  became `class f`, so an uncaught throw printed `f: Unsupported apiVersion` — a message that reads
  as a corrupted build. Each error class declares a static `ERROR_NAME`, which survives as a string
  literal. `--production` stays because it is also what selects `react/jsx-runtime` over the **dev**
  runtime, and the two cannot be separated by flags. Same family as the `instanceof` failure: a
  bundler's freedom to rewrite code meeting an assumption ordinary TypeScript cannot check.
- **A packaging step belongs in the lifecycle hook that needs it, not in `build`.** The npm page's
  readme is copied from the root README — put in `build`, it broke the **image**, whose builder stage
  copies `packages/`, `scripts/` and the tsconfigs and has no reason to carry a readme: `cp
  ../../README.md` found nothing and `bun run build` exited 1. `prepack` is the hook npm runs before
  `pack` and `publish`, which is exactly when a readme is wanted and never during a compile. The
  general form, and the third release defect from one root: **the working tree is not the environment
  the artefact is produced in.** Three guards, one per environment — `rsync`-to-`/tmp` for a fresh
  checkout, `npm publish --dry-run` for the normalised manifest, and `docker build` for the image —
  and each of the three bugs was invisible to the other two.
- **A bundled dependency is a `devDependency`, and getting that wrong is invisible in a working
  tree.** The siblings were moved out of `dependencies` because they are bundled into `dist/` —
  correct, a consumer must not install code that is already in the tarball — and not into
  `devDependencies`, where a *build-time* dependency belongs. Locally `bun run build` kept passing,
  because the symlinks were already in `node_modules` from before the edit. CI failed twice: first
  `bun install --frozen-lockfile` refused a lockfile nobody had regenerated after a package rename,
  and then the build itself with `Could not resolve: "@dispach/tools-web"`. **Regenerate `bun.lock`
  in the same commit as any package.json change**, and verify on a tree with no `node_modules` and
  no `dist` — `rsync -a --exclude node_modules --exclude dist . /tmp/fresh` is enough. A boundaries
  test now asserts that every `@dispach/*` specifier `packages/cli/src` imports is declared
  somewhere; it scans **source**, which is not minified, unlike the `dist/` scan that matched the
  word *from* inside a help string.
- **One npm name, and `exports["."]` is the library rather than the CLI.** Nine workspace packages
  publish as one — `dispach`, with the command at `bin` and the client at `dispach/client` — so there
  is one thing to own, version and transfer. `"."` pointed at the entry carrying the shebang, so
  `import "dispach"` printed the banner and exited; `bin` is not governed by `exports`, so there was
  never a conflict, only a wrong default. `ink` and `react` stay external while everything else is
  bundled, because the lazy `import("ink")` is what keeps ~170-210 ms off every non-interactive
  command and inlining them defeats it.
- **A wall-clock assertion in the unit suite fails under load, and load is what CI is.** `index cold in
  under 50 ms and cached in under 5 ms` passes on an idle machine and fails 2 runs in 3 with four
  builds running beside it — which is a shared 2-core runner every time. Its own comment says the
  criterion "gets renegotiated, not relaxed quietly", which is right and is why the number cannot just
  be raised: `evals/` and `bench:boot` are where a measurement belongs, and a unit test's job is that
  fifty skills load and the second scan is cached.
