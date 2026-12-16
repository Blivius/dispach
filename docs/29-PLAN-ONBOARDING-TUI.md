# 29 — Onboarding, sign-in, model discovery, approvals, the TUI and `sandhold`

Planned with Moeen on 2026-12-10, after a grill and five read-throughs of other harnesses and providers. Decisions 21.1–21.16 hold the
reasoning, and 21.17–21.35 what changed while building. This file sets the order and the bar. Each phase gets one GitHub issue and one branch off `development`.

| Phase | What | Status |
| --- | --- | --- |
| 40 | Provider foundation: catalogue from models.dev, live model listing, local detection, a verify call | built, 2026-12-11; live on every provider, llama-server included (2026-12-15) |
| 41 | Credentials and `auth`: the machine store, OpenAI and OpenRouter sign-ins, the chatgpt → openai rename, Bedrock API keys | built, 2026-12-11; live sign-ins confirmed |
| 42 | The wizard and web onboarding: provider → auth → endpoint → key → models → primary + fallback → verify | 42a (CLI wizard) and 42b (web) built 2026-12-11; container runs done 2026-12-15, the Telegram turn pending |
| 43 | Approvals in the TUI: an approver for `run`, the approval card, "don't ask again", `ask` for new agents | built, 2026-12-12; live embedded, attached and in the image |
| 44 | Input on Ink 8: one key per keypress in every terminal (21.30) | built, 2026-12-13; `keys` in Warp still to confirm by hand |
| 45 | `sandhold`: a Rust sandbox for `exec` (macOS + Linux, network allowlist, limits) | macOS filesystem and network, Linux, limits, `confine` and the release, built 2026-12-13/14 (21.37 to 21.42) |
| 46 | Lean `init`: the approval card asks, so `init` stops asking about access, the web, apps, channels, skills, the service and the location (21.34) | built, 2026-12-13 |
| 47 | The chat on OpenTUI (21.43) | planned, after 0.5.0 |
| 48 | The `init` wizard on `@clack/prompts` (21.43) | planned, after 47 |

40, 41 and 42 ship together as one onboarding release. 43 comes next, then 44, then 46. 45 touches none of the others' files.

## What was wrong (2026-12-10, `development` at 0.4.3)

- `init` asks for the model before it knows the endpoint or the key, and it never lists the models a provider serves. Nothing in
  the repo does: `measure-window.ts` and `model probe` read `/models` only to find a window.
- The ChatGPT plan cannot be reached from `init`, `presets.ts` or the web console. After login, `auth chatgpt` says to pick "a model
  `auth chatgpt status` lists", and `status` lists none.
- Bedrock asks only for a region. There is no profile question, no model list and no Bedrock API key.
- The web models panel coerces every role that is not Bedrock to chat-completions, so editing an `auth: chatgpt` role erases it
  (`web/src/models.tsx:69-102`). Web provisioning always defaults the model to gpt-5-6-sol, whatever provider was picked
  (`provision.ts:636`).
- The chat TUI never answers an approval. An embedded `run` has no approver, so an `ask` is refused. An attached `run` drops
  `approval.requested` (`transcript.ts:550`), and the turn waits with nothing on screen until its timeout. `init` writes
  `mode: allow`, so nothing asks anyway.
- `exec` has no confinement on macOS and no network egress control anywhere.

## Evidence (read 2026-12-10, nothing installed)

| Source | What we take | Read |
| --- | --- | --- |
| Codex `openai/codex@8f0967e` (`tui/src/onboarding/*`, `login/src/*`, `models-manager/`) | Device code chosen automatically over SSH or with no display; port 1455 with cancel-then-retry; a key read from stdin, never argv; a shipped model list merged with live `/models` (300 s cache, keyed per account); a style guide in a file; one key-hint helper; colours derived from the terminal's own (OSC 10/11); the approval overlay | `gh api`, commit 2026-12-10 |
| OpenClaw `openclaw/openclaw@622ad6c` (`docs/start/wizard*.md`, `src/flows/model-picker.ts`) | A searchable picker that pre-filters by provider above 30 models; pinned "enter manually" and "keep current" rows; a real completion before "inference ready"; a custom endpoint whose `/models` feeds the picker; Bedrock never rewrites a bare id to a profile | `gh api`, v2026.12.7 |
| Hermes `NousResearch/hermes-agent@c78e1bd` (`hermes_cli/model_setup_flows_*.py`) | Bedrock: credentials → region → IAM or API key → models filtered by region; a `/models` probe that suggests `/v1`; "Found N (filtered from M)"; `fallback check --live`; stale-while-revalidate model cache | `gh api`, v1.0.0 |
| Providers' terms | Allowed: SIWC "available to all open-source partners" (developers.openai.com/siwc), OpenRouter PKCE (openrouter.ai/docs/guides/overview/auth/oauth), Hugging Face OAuth (huggingface.co/docs/hub/oauth). Prohibited: Claude.ai login in third-party apps (code.claude.com/docs/en/legal-and-compliance), Kiro (kiro.dev/faq). Accounts banned: Gemini CLI / Antigravity OAuth (discuss.ai.google.dev, Feb 2026). Closed: Qwen OAuth free tier (2026-04-15). Partner-only: xAI (grok.com/news/grok-opencode, 2026-05-21), Copilot (github.blog changelog 2026-01-16) | fetched |
| models.dev `api.json` | 329 providers, 10,051 models, 6.9 MB, MIT, updated several times a day; 304 carry an `api` URL. Locally only `lmstudio` and `ollama-cloud` appear | curl, 2026-12-10 |
| SIWC models | `GET api.openai.com/v1/models` with the plan token returns `models[]` (not `data`), filtered to `visibility=="list"` | developers.openai.com/siwc/token-sharing-open-source/models-and-inference |
| Bedrock | `ListFoundationModels` + `ListInferenceProfiles` (control-plane `client-bedrock`); Bedrock API keys cover both and Converse | docs.aws.amazon.com/bedrock/latest/userguide/api-keys-reference.html |
| OpenTUI 0.9.17 (2026-12-07) | Node through `node:ffi` (Stability 1, flag), Node tests on 3 platforms, no Node CI for `@opentui/react`, 7–10 MB native binary per platform, roughly weekly 0.x releases | npm, `gh api anomalyco/opentui` |
| Ink 8.0.0 (2026-10-03) | Requires React ≥ 19.3. Mouse reports no longer reach `useInput` | npm |
| Claude Code permissions doc | The card: tool type title, intent line, exact command, numbered options, "don't ask again for `<prefix>`" shown in full, Tab to amend, Esc cancels | code.claude.com/docs/en/permissions |
| `@anthropic-ai/sandbox-runtime` 0.0.83 | The oracle for sandhold's escape suite on macOS (`blivius-hq/research/2026-12-10-sandbox-runtime.md`) | npm |

## Phase 40 — provider foundation

**Deliverables.**
- `scripts/catalogue.ts` writes `packages/cli/src/generated/catalogue.ts` from models.dev, stripped to providers plus the
  tool-capable text models. The size is measured before it is committed, and recorded here.
  **Measured 2026-12-10:** 329 providers and 8,591 models (deprecated ones dropped) come to **475 KB of JSON**, held as a string
  for `JSON.parse` rather than as an object literal. The same data as named objects was 881 KB. 325 providers are offered and 9
  are set aside with a reason. The file is a `.ts` module rather than `.json`, so `bun build --splitting` can give it a chunk of
  its own, reached only by `catalogue-store.ts`'s dynamic import.
- `lib/catalogue.ts` applies the override map for providers models.dev lists without an `api` URL, adds the local group (Ollama,
  llama.cpp, LM Studio, vLLM, LocalAI, Jan), maps each `npm` to a Dispach transport, and merges an init-time refresh
  (ETag, `~/<stateDir>/cache/models-dev.json`).
- `lib/model-list.ts`: OpenAI-compatible (`{data}` or a bare array), Anthropic (paginated), Gemini native, SIWC `models[]`,
  Ollama `/api/tags` + `/api/show`, LM Studio `/api/v0/models`, llama.cpp `/v1/models` + `/props`, Bedrock through a lazily
  imported `@aws-sdk/client-bedrock`. Results are filtered and annotated (tools, window, cost, dialect).
- `lib/local-probe.ts`: the default local ports on 127.0.0.1, 300 ms each, at init only.
- `lib/verify-model.ts`: one short turn through the real transport, with a tool.

**Non-goals.** Any wizard or web change (42); credentials beyond an env var (41).

**Moved, with the reason.** Listing the SIWC plan's models (`models[]`) needs the plan's credentials, so it moves to 41 with the
store. The `bundle.test.ts` markers for the catalogue chunk and `client-bedrock` move to 42: nothing imports either until the
wizard does, so today neither is in `dist` at all (checked by grep), and a lazy-chunk assertion would fail by having no chunk.

**Acceptance.**
- Listing works against the real endpoints: OpenAI, Anthropic, DeepSeek, OpenRouter, local Ollama, llama.cpp `llama-server`,
  and Bedrock in velacrew-dev.
- `bench:boot` is unchanged, and `bundle.test.ts` proves neither the catalogue nor `client-bedrock` loads at boot.
- Each guard fails with its fix reverted.

## Phase 41 — credentials and `auth`

**Deliverables.**
- The store (`<stateDir>/credentials/<provider>[@label].json`, mode 0600, atomic, locked) and two sign-ins: OpenAI (the
  existing flow, unchanged in core) and OpenRouter (in the CLI). Hugging Face is key-only, and there is no `packages/auth`
  and no `oauth4webapi` (21.17). One OpenAI file holds the sign-in and a key (21.18).
- The manifest gets `credential:` on a model role, and `options.auth: openai` with `chatgpt` as an alias.
- `auth list`; `auth <provider> login|logout|status` with `--device` and `--label`; `auth add <provider>` for keys (a hidden
  prompt only: never argv, never a pipe); `auth bedrock`; `auth openai status` lists the plan's models.
- The `/v1/auth/:provider*`, `GET /v1/providers` and `POST /v1/providers/:id/models` routes. Every `chatgpt` name stays as an
  alias.

**Non-goals.** Copilot, xAI, MiniMax, Kimi, Meta (21.3); a keychain (21.5); any wizard change (42).

**Acceptance.**
- The existing ChatGPT-plan tests pass, unchanged.
- OpenAI login works in a browser and through a device code or pasted redirect, over SSH into the container.
- OpenRouter PKCE creates a key.
- `auth chatgpt status` and the old routes still answer.

## Phase 42 — the wizard and web onboarding

**Deliverables.**
- New `init-flow.ts` steps: provider → authMethod → baseUrl → key or saved credential → model → fallback.
- The async interludes sit in the `WizardApp` root, with a `ModelPicker` (fuzzy, provider pre-filter, pinned rows).
- `manifestFor` writes `fallbacks`.
- Flags for each new step, plus the scripted twin.
- Fixes: the long-list overflow and the 80×24 layout.
- Web onboarding uses `/v1/providers`. The two web bugs above are fixed.

**Non-goals.** Approvals (43); any visual restyle beyond the picker (44).

**Split (Moeen, 2026-12-11).** 42a is the CLI wizard and its flags; 42b the web. Built in 42a:
- Steps `preset` (the provider, `--provider`), `auth`, `baseUrl`, `region`, `profile`, `apiKey`, `model`, `fallback`,
  `fallbackBaseUrl`, `fallbackRegion`, `fallbackApiKey`, `fallbackModel`, all pure in `init-flow.ts`.
- The key variable is the provider's own (`OPENAI_API_KEY`; `_302AI_API_KEY` for a digit-led one, 21.19). A key typed
  in the wizard goes to the machine store and the manifest names it (`credential: deepseek`, or `deepseek@<agent>`
  when a different key is saved there already, 21.20). `--preset` stays an alias and `bedrock` maps to
  `amazon-bedrock` (21.21).
- The picker is `components/FilterList.tsx` over `lib/fuzzy.ts` (four tiers, no dependency) rather than a separate
  `ModelPicker`: one type-to-filter list serves the 325 providers and every listing, and text that names no listed
  model is offered as the id. No provider pre-filter: the filter does that job.
- Interludes in `WizardApp`: the sign-in (its paste prompt in the wizard's own field), the listing (once per
  connection; a same-provider fallback reuses it) and the check after each model, with retry / pick another / keep.
- `lib/init-live.ts` holds everything that touches the network or the store; `init --yes` reaches neither
  (`init-live.test.ts`), and refuses a sign-in or saved key the machine does not have (`cli_init_not_signed_in`).
- Answered lines above the question are capped and counted, and long lists are windowed, so 80×24 holds.

Built in 42b (decision 21.22):
- `POST /v1/provision/steps` re-walks from the form's choices (`provisionSteps(defaults, given)`); a given answer counts only
  where the question offers it. Serve passes the catalogue and `keysTo: "agent"`, so the key prompt does not promise the
  machine store. `providersOf` is memoised per defaults object: the walk over 326 providers went from 521 ms to 40 ms.
- `POST /v1/provision/models` and `/verify` take `{answers, slot}` and run the wizard's `listRole`/`verifyRole` over
  `provisionRole` (`roleFor`). Gated like `POST /v1/agents`.
- The web form re-asks on each choice (`walkAnswers`, `carryAnswers`), lists a model on focus into a native `<datalist>`
  (`roleKey` keeps a listing per connection), and checks both models before creating, with check again / create anyway.
- `models.tsx` keeps the role's own `api`, and its `options` and `credential` while the transport is unchanged (`savedRole`).

**Acceptance.**
- Every provider path gets two `init` runs end to end, inside the container. Each run lists models, writes a primary and a
  fallback, passes verify, and gets an answer from the agent.
- A plan-only agent with a key fallback answers a Telegram turn through the fallback.
- `--yes` reaches no network.

## Phase 43 — approvals in the TUI

**Deliverables.**
- `run` gets an approver, both embedded and attached.
- An `ApprovalCard` with a queue, bell and title. Its options are Yes, "don't ask again for `<prefix>`", No, and "No, and tell
  it why" (Tab). Esc means No.
- "Don't ask again" writes the rule through `prepareManifestEdit`.
- An optional `note` on the resolution (append-only).
- New agents get `mode: ask` plus a read-only allow-list.

**Non-goals.** Approvals from Telegram; sandbox auto-allow (21.16).

Built in 43 (decisions 21.23 to 21.28):
- Core: `Approver` may answer `{granted, note}`, and the note becomes the refusal the model reads. `unattended` on
  `Agent.send` drops the approver for that turn; channel, schedule and stand-in turns set it, and delegate, ask, handoff
  and subagents forward it. A pattern rule never covers a part that redirects or substitutes (`hidesEffect`), and a
  compound is allowed when every part is covered by some rule.
- Wire: `note` on `POST …/approvals/:id` (`approval_note_invalid`), `unattended` on `POST …/messages`; the client carries
  both.
- CLI: `lib/approval-rules.ts` builds the "don't ask again" rules (`exec(git push:*)`, one per part, none for a part that
  hides its effect) and checks them against the engine before offering them. `lib/approval-card.ts` is the pure card
  (options, keys, rows charged by `chatFrame`), `ApprovalCard.tsx` draws it in place of the composer. The transcript
  queues `approval.requested` ahead of the subagent branch. `AgentSource.answerApproval` and `allowAlways`: embedded
  through `lib/approvals.ts` and `editManifest`, attached through the host's approvals route and `PATCH /config`. A saved
  rule is also granted for the rest of the session. Bell and title through `onAttention`. `run --plain` at a terminal
  asks `[y/N]` on stderr, reading the answer from the REPL's own line iterator; piped, its turns are unattended.
- `init`: "How careful?" after `system: full`, `--approvals ask|allow`, default `ask`, which writes `mode: ask`, the
  allow list, and `untrusted.onMutate: confirm`.

Ceilings: an attached `run` opened after a question was raised does not show it (the console's listing is the recovery
path); a conversation room's turn stays attended; a rule saved attached while a turn holds the agent applies at the next
reload, and the session grant covers the gap. The floor was not reached live: the model would not emit `rm -rf /`, so it is
held by the policy suite and by the init test that runs the generated manifest through the engine.

**Acceptance.**
- Every option works, in both run modes.
- A saved rule stops the second ask.
- The web answers an approval the TUI queued.
- The hardline floor still refuses.

## Phase 44 — input on Ink 8

Rescoped by decision 21.30 (Moeen, 2026-12-12). The visual overhaul is dropped, because the TUI moves to OpenTUI
after the milestones if a spike holds up (21.31), and the look would be rewritten there. What stays is what the
person types with, which is where the bugs were: a key acting twice under the kitty protocol, a click typed in as
text, and an arrow lost to a stale key record (all fixed during 43's review, in `hooks/useKeys.ts`,
`lib/stdin-tap.ts` and `lib/csi.ts`).

**Deliverables.**
- Ink 8 and React 19.3. Ink 8 drops mouse reports from `useInput` itself; anything of ours it covers is deleted,
  and the wheel scroll and drag selection are re-proven.
- A pty key matrix: every key and chord in each terminal's spelling (Terminal.app legacy, iTerm2 CSI, Warp, kitty
  with press and release) driven through every surface (chat, approval card, wizard, pickers, settings editor,
  skill browser), against the built binary under Node.

**Non-goals.** The visual overhaul (theme tokens, markdown, diffs, footer, fuzzy lists, error cards, the wizard
restyle); OpenTUI itself (21.31); user themes (11.14).

**Built (2026-12-13).** Ink 8.0.0 and React 19.3.1. Ink 8 reads super off `CSI 1;9D` itself and drops terminal
replies, so `lib/csi.ts`, the tap's correction and `isTerminalReply` are deleted, and the protocol asks for
`disambiguateEscapeCodes` only (21.32). Ink 8 also drops mouse reports before `useInput`, so the chat reads them
off stdin's `data` and feeds the same `moveView` the scroll keys use; X10 is a documented ceiling (21.33). The
matrix is two files: `test/key-matrix.test.tsx` (41 cases: ↓, enter, space, esc and a letter in the legacy, SS3,
`CSI u` and press-and-release spellings, through the picker, the session picker, the settings editor, the skill
browser, the wizard, the approval card and the composer) and `test/key-matrix-pty.test.ts` (the built binary
under Node in a pty: the handshake bytes, a press-and-release letter, mouse reports into the composer, and the
approval card answered by ↓ and enter as press and release). Both go red with the release drop removed, the pty
one also with `reportEventTypes` asked for again, and the wheel test with the stdin listener removed. `--plain`,
`validate --json` and `--help` were diffed against a build of the previous commit: identical. Open: Warp sends
`CSI 1;9D` for cmd+← and the in-process test proves Ink 8 reads it, but nobody has pressed it in Warp since.

**Acceptance.**
- The matrix passes: one keystroke is one action on every surface, and no mouse report reaches any text.
- Frame tests at 60, 80 and 100 columns still pass.
- `--plain` and `--json` output is byte-identical to before.
- `bench:boot` stays under 1000 ms.

## Phase 46 — lean `init`

Decided by Moeen on 2026-12-13 (21.34, 21.35), once 43 shipped the approval card: a risky command can be
agreed to when it happens, with the command in front of you, so `init` no longer needs to guess at it up front.

**Deliverables.**
- `init` asks only for you, the agent and its models: user, name, purpose, provider, how to reach it, the key, the
  model and a fallback. `system`, `approvals`, `web`, `composio`, `telegram`, `whatsapp`, `skills`, `daemon` and
  `dirChoice` leave `STEP_ORDER`, keep their flags, and are defaulted in `complete()` from `INIT_DEFAULTS`: a shell
  and files that ask before anything risky, no web (21.36), the starter skill, the background service, the sandbox.
- The confirm screen and the closing steps say what the agent may do, and how to add a channel, search or apps.
- `channels pair <agent> telegram|whatsapp` adds the channel to an agent that has none (21.35).
- The web console's form loses the same questions and sends the same two grants; `POST /v1/agents` without them
  still writes none.
- Tests run in a sandbox of their own: seven `init` and `serve` tests failed while a real host ran on the machine.

**Non-goals.** Making `config_set` ask (it is on the generated allow-list); a web route that adds a channel;
changing what an existing agent has.

**Acceptance.**
- `init --yes` with no capability flags writes `exec` pinned and no web tool (21.36), `mode: ask`, the starter skill and
  no channels; every withdrawn flag and every withdrawn HTTP answer still works.
- The wizard never shows a withdrawn question, and a flag that sets a parent still asks its follow-up.
- `channels pair <agent> telegram` adds, saves the token and validates.
- The suite passes with a real host running on the machine.

## Phase 45 — `sandhold`

**Deliverables.**
- `crates/sandhold`, run as `sandhold --settings <file> -- <cmd>`.
  - macOS: a Seatbelt profile.
  - Linux: Landlock filesystem rules plus ABI v4 TCP.
  - A CONNECT allowlist proxy.
  - Resource limits.
  - An escape suite run against srt on macOS and the Python launcher on Linux.
- A `sandhold` backend for `confine`, and the manifest fields `tools.providers.system.network.allow` and `.limits`.
- A cargo release matrix. The binary ships as unscoped npm packages `sandhold-<os>-<arch>` (no `@dispach` scope exists, O.2),
  and also inside the archives, the brew formula and the image.

**Non-goals.** UDP filtering via seccomp (21.14 ceiling); Windows; a sandbox that auto-allows approvals.

**Built so far (2026-12-14): the macOS filesystem (21.37) and network (21.38), Linux (21.39), and limits (21.40).** `crates/sandhold` (Rust, serde and libc), `sandhold --settings <file>
[--print-profile] -- <cmd>`; the settings and their rules are in its `README.md`. The escape suite (`tests/escape.rs`, 62 cases on a
fake machine, 5 of them online behind `SANDHOLD_NET=1`) runs every case unconfined first, where each attack must succeed, then under
sandhold, then under srt when `SANDHOLD_SRT` names it. srt 0.0.83 agrees on every case but six, each explained in the suite: two
files srt leaves open, the write root inside a `denyRead`, UDP to the proxy's port, and two HTTPS clients that srt breaks (its
trust services are closed and it does not set `NODE_USE_ENV_PROXY`). A separate test proves that what the command leaves running
dies with it. The filesystem's nine mechanisms (the unlink-and-create twins, the pinned folders, the
built-in denies, git's redirects, the pinned `.git`, a readable write root, `deny default`, the rename deny on globs, canonical paths)
each turn the suite red when removed, and so do the network's twenty (deny before allow, ports, the address guard and its
loopback, listed-address, own-address, carried-address and digit rules, case-blind wildcards, mapped entries, both rewritten
heads, credentials in a URL, the profile's single TCP port held on both loopbacks, the proxy variables, and the group kill).
Nine of those came from an adversarial review (21.38). Release binary 857 KB; `sh -c true` costs 7 to 9 ms more under sandhold,
proxy or not, and 106 ms more under srt.

Linux (21.39): Landlock everywhere, a mount layer where user namespaces work, a seccomp filter, and a
connect supervisor for domain lists; the README's Linux section has the rules and ceilings. The
suite runs in two containers, Docker's default seccomp (Landlock alone, where the denies inside the
workspace are left out and a test proves they are refused) and seccomp unconfined (the mount layer,
with srt 0.0.83 as the oracle). It has 82 cases now, 78 on Linux; srt agrees on all but thirteen there,
each explained, and `FLOOR` lists the 21 expected to get through without the mount layer. Each of 30
mechanisms, removed in turn, turns a test red. An adversarial review confirmed about 40 issues, all
fixed or documented (21.39). Release binary 1.11 MB; `sh -c true` costs about 1 ms more, plus 170 ms
with the mount layer in a 131,000-entry checkout (`evals/sandhold/`, Linux only).

Limits (21.40): `memoryMb`, `processes`, `cpuSeconds`, `wallSeconds` and `fileSizeMb`. Memory, CPU and
processes are measured over the whole tree (processes by the kernel inside a user namespace), and a
breach exits 137 with the limit named. `tests/limits.rs` has 13 bounded cases; each of 12 mechanisms,
removed in turn, turns one red in the mode that uses it. A fork bomb against 64 stops at 71 to 183
where the count is measured.

`confine` (21.41): sandhold is the backend wherever it is found, with the launcher as Linux's
fallback, and `tools.providers.system.network` and `.limits` are read. In Docker, through the CLI and
a scripted model, `git ls-remote` to github.com is refused with a hint naming the setting while the
model endpoint and the allowed `registry.npmjs.org` answer. The confine suite passes through sandhold
in both Linux modes, through the launcher, and through Seatbelt on macOS; each of 9 mechanisms,
removed in turn, turns a test red.

The release (21.42): four `sandhold-<os>-<arch>` npm packages that the CLI pins at its own version,
musl static on Linux, built and tested by `sandhold.yml` on native runners for CI, the release and the
canary. The standalone archives, the image (a Rust stage) and the GitHub Release carry the binaries,
and crates.io gets the crate. A published release is installed on three platforms to prove each
finds its sandhold, because npm skips a missing optional pin with exit 0.

**Acceptance.**
- The escape suite agrees with the oracle on each platform.
- `git push` to an unlisted host is refused in the container, while the model API is still reached.
- A kernel older than ABI v4 with an allowlist set refuses, with a hint.
- Per-`exec` overhead is in `evals/`.
- With the package removed, Dispach falls back to the Python launcher.

## Phase 47 — the chat on OpenTUI

Decided by 21.43 (Moeen, 2026-12-15), from the spike in `evals/opentui-spike/`. Its own branch, after 0.5.0 ships.

**Deliverables.**
- `run`'s chat on `@opentui/core` and `@opentui/react`, pinned exactly, with the peers kept out of the install.
- Everything the Ink chat does today, including the palette, `/` commands, history and ^R, the session picker,
  panes and the reasoning fold, none of which the spike ported.
- The Ink-chat machinery the port makes dead (the spike's README lists it) deleted in the same change.

**Non-goals.** The wizard (Phase 48); the pickers, settings editor and skill browser outside the chat; user themes (11.14).

**Acceptance.**
- The spike's 14 pty checks pass against the built binary under Node, in Docker, on Linux x64 and arm64, and by
  hand on macOS.
- `run --plain` and every `--json` output is byte-identical to before.
- `bench:boot` stays under 1000 ms, and Ink is not loaded by `run`.
- The install grows by no more than the spike's 30 MB without peers, measured.

## Phase 48 — the `init` wizard on `@clack/prompts`

Decided by 21.43. Planned after 47; scoped when 47 ships.
