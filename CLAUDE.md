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
crates/sandhold/     a Rust sandbox for `exec` (Seatbelt on macOS, Landlock and seccomp on Linux); a standalone binary, Apache-2.0, srt-shaped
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
`packages/channel-telegram`, `evals/`, `scripts/`, `docs/`, `.github/` and `examples/kubernetes/` each have a
`CLAUDE.md`; packaging and release gotchas are in `packages/cli`'s. Read the one for the package you are changing.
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
- **Ask what a *second* session would see.** That question caught the slot-2 phase bug before it shipped,
  and it generalises: anything memoised per agent — the config summary, the catalogue, the rendered
  workspace — is shared by every conversation that agent is having, so a per-session fact placed there is
  a leak rather than a staleness bug.
- **An error constructor nobody calls is a hint nobody reads.** `turnTimeout` and `turnStopped` were
  written in Phase 1, hints included, and never invoked — grep found only the definitions. So a
  timed-out turn had `status: "timeout"`, three empty error columns, one parenthesis of output, and
  **exit 0**. Grep for callers of an `errors.ts` factory before assuming a failure path reports itself.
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
- **A wall-clock assertion in the unit suite fails under load, and load is what CI is.** `index cold in
  under 50 ms and cached in under 5 ms` passes on an idle machine and fails 2 runs in 3 with four
  builds running beside it — which is a shared 2-core runner every time. Its own comment says the
  criterion "gets renegotiated, not relaxed quietly", which is right and is why the number cannot just
  be raised: `evals/` and `bench:boot` are where a measurement belongs, and a unit test's job is that
  fifty skills load and the second scan is cached.
