# CLAUDE.md — packages/core

Gotchas specific to the core harness (`packages/core`). Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

- **Pinned blocks must survive every compaction stage including S5.** Anything that must
  always hold lives in slots 0/1, never in history.
- **Signed thinking blocks are replayed with tool results** when `capabilities.thinking` is
  `anthropic`, or multi-step reasoning silently degrades with no error. This bullet claimed it for
  three phases before it existed: reasoning was a concatenated string that reached `turns.reasoning`
  and nothing else. It is built since 26c. A transport emits `thinking_block` chunks, the loop puts
  them on the assistant call **within the turn only** (never stored; the next turn starts a fresh
  tool loop), and the transport replays them. `thinking-replay.test.ts` reads the second step's
  request, because every layer can be right while the value is dropped between them.
- **`tools.search` searches the provider's tool catalogue, not the web.** Two different things, and
  they have already been confused once. Web search is `web_search`.
- **`resolve()` omits a slug it does not own; the registry warns and leaves the tool out.** Never
  substitute a near match and never throw. What keeps an unresolved slug from being silent is the
  registry's `unknown_tool` warning on `agent.tools.warnings`, which `Runtime` emits and the banner
  prints, and `available()` telling the model what it was not given. See the `explainUnresolved()`
  bullet below for why throwing was wrong.
- **`mutating` defaults to true for a provider tool with no annotation, and that is the safe direction.**
  It is what serialises a call and suppresses its retry — so a write mislabelled as a read runs in
  parallel *and* is retried, and the side effect happens twice. 37 of 100 Composio tools carry no hint,
  so this default decides a third of the catalogue.
- **A cache-miss and a mistyped slug are different failures.** The registry's generic version blames the
  slugs: on a cold agent it read "no provider resolved GMAIL_FETCH_EMAILS … Available: now,
  memory_write". Only the provider knows the cache is empty, so only it can say so.
- **The outbox must be idempotent.** A crash mid-delivery must not double-send.
- **Frontmatter and HTML comments must never reach the model.** The workspace templates carry their
  authoring guidance in comments on the assumption the loader strips them. If it doesn't, every
  agent pays several hundred tokens per turn, forever, for documentation it can't use — and nothing
  reports it. Asserted on the assembled prefix, not trusted.
- **A workspace budget failure names the file and stops.** Never truncate to fit: that produces an
  agent running on partial instructions with no error anywhere, which is the same silent-degradation
  shape as a dropped tool call. The budgets are a *ceiling, not a target* — what a window fits and
  what a model follows are different numbers, and only the second matters. They are measured with
  `estimateTokens`, which runs 16 to 20% *low* on tool-heavy prompts (see the `estimateTokens`
  bullet below) and close on prose, so a per-file figure under budget is not a guarantee of one.
- **The renderer never rewrites a sentence.** `promptStyle` transforms delimiters and structure —
  `<example>` and `<rules>` markers, heading syntax — and nothing else. `intensity` varies one
  generated line in front of an author-marked `<rules>` block. Automatic rewriting of an instruction
  is decision 4.19's failure applied to a file whose rendered form nobody ever looks at, and the
  prose being byte-identical across all three renderings is asserted rather than assumed.
- **Rendering and rule-counting need different versions of the same text.** The model is billed for
  the *rendered* form, but the example exclusion in `countRules` is a property of the **authored**
  form — under `delimiters: markdown` the renderer turns `<example>` into a heading, and counting
  that text made every imperative inside a worked example look like a rule. A shipped example went
  from 1 rule to 4 with no edit, and only `bench:boot` noticed. `WorkspaceFile` carries both.
- **`validate` and `workspace` are different questions.** `validate` asks whether the manifest loads
  and fails when it does not; `workspace` asks whether the files are written well and only ever
  warns, because a heuristic judgement that refuses to load a file is a heuristic nobody keeps. Both
  call the same `ruleBudgetFailure` — a check only one of them performs is a check they disagree on.
- **A reasoning model thinks harder the more you constrain it, and bills that to the output budget.**
  Measured on `qwen3.5:9b`, same machine, same prompt: 151 reasoning tokens unconstrained, 387 under
  one rule, 1,778 under six — at which point it consumed a 2,000-token ceiling and returned **empty
  content**. `reasoningEffort: none` on the model role answered correctly in 2.1 s. This is the other
  half of the `reserveOutput` lever, and it is why an eval that looked like "local inference is too
  slow" was nothing of the kind — throughput was a normal 16–20 tok/s throughout.
- **An endpoint that ignores a request parameter says nothing about it.** On the same Ollama `/v1`
  endpoint, `reasoning_effort` took effect while `chat_template_kwargs` and `think` were accepted and
  silently discarded — same 200, same token count, full reasoning. Verify a control took effect by
  measuring its effect, never by the absence of an error.
- **`memory_write` has no file argument, and must not grow one.** The runtime resolves a single
  write target from the `volatile` tier. Letting the model name a file adds a second decision to
  every save, and a second decision is the two-hop shape small models fail — the same reasoning that
  keeps `tools.search` off. A workspace whose volatile files are all `editable: none` refuses by
  name; it never falls through to the default note file, because a save the model believes succeeded
  into a file the agent's own context never reads is worse than a failed call.
- **Slot number equals prompt position** in `SLOT` (`context/blocks.ts`). The two are kept equal so
  the table in `01-ARCHITECTURE.md` can be read in order; inserting a slot means renumbering, which
  is cheap because every reference is by name (`SLOT.input`, never `10`) — proven when `examples`
  and `knowledge` renumbered everything below slot 2 and zero tests changed.
- **The examples slot sits *before* the volatile tier.** Extracted examples are byte-stable and
  prefix caching is contiguous: behind the mutating volatile tier they would fall out of the
  cacheable region on every memory write despite never changing. And extraction is a *move*, never
  a rewrite — tags intact, prose byte-identical, tokens still billed to the file that authored them.
- **The full soul document's prose is exempt from the rule count; nothing else is.** A constitution
  explains at length by design and ships only to models declared capable (via `requires`) of
  deriving rules from explanation — the keyword heuristic counted 9 "rules" in the reference soul's
  prose the first time it ran. Its `<rules>` blocks still count, and the *distilled* file counts in
  full: it ships to small models, where the budget is the point. Keyed on
  `field === "context.soul.file"`, in both `ruleBudgetFailure` and the authoring checks.
- **Knowledge activation stops at the first entry that does not fit the budget — no skip-past.**
  Skipping would let a worse-ranked entry displace a better-ranked one purely by being short. An
  entry bigger than the whole budget fails the load; selection happens once per *turn*, never per
  step, so two steps of one turn cannot argue from different reference material.
- **Terminal escapes are stripped in core, for observations and for the approval prompt.** Not the
  rewrite decision 4.27 forbids: that rule is about meaning, and this removes bytes that carry none.
  `git status\x1b[2K\x1b[1G && rm -rf ~` displays on a real terminal as `git status`, so a prompt
  showing the raw string is showing a *different command* than the one about to run. Stripping shows
  more of the truth, never less. Doing it in the front end is how the front end being read at the
  moment it matters turns out not to do it.
- **A tool that is both `mutating` and `untrusted` is once-per-turn unless a `policy.allow` rule names
  it.** `exec` taints the turn with its own first call, and the second then has no authorisation to
  point at — the gate working exactly as designed, and indistinguishable from a broken runtime while
  a half-finished turn stops. `tool_gated_after_first_use` says it at load. A `deny` rule does not
  clear it: `deny` authorises nothing, and counting one as cover silences the warning for whoever
  thought about the shell hard enough to restrict it.
- **A model will invent a tool-call format, and more than one.** Measured on three fresh sessions with
  an eight-tool catalogue, deepseek-v4-pro produced `<action>…</action>`, `<TOOL_CALL><TOOL>…`, and
  `<ACTION: glob>` inside an `<ebml>` element — arguments correct every time. So the parser drops any
  lone XML tag as debris and sets `ParsedOutput.malformed` on anything still unreadable, which earns
  one repair. Untolerated this was the worst shape available: the markup became the **reply**, no
  repair was asked for, no event fired, and the turn was recorded as a clean answer. Do not "simplify"
  this by adding tolerances one shape at a time — the set is not enumerable, which is why the backstop
  exists.
- **Every shape the parser swallows, `mightBecomeStructure` must also hold.** A stream cannot un-emit,
  so a bracket that reaches the screen a moment before its line is swallowed stays there — which is
  how `<ebml>` and a bare slug line both leaked into a reply before the lookahead learned about them.
- **The model is told what it was NOT given.** `ToolProvider.available?()` is optional so a
  25,000-tool catalogue omits it; the system provider's eight entries cost a handful of tokens.
  Without it a pinned-down agent is silently less capable than its runtime and only the manifest
  explains why. One shared renderer for both dialects — under `native` it is the *only* slot-1 block,
  because the request's `tools` parameter has no field for what was left out.
- **One thing writes `agent.yaml`: `core/manifest/edit.ts`.** There were three, and the guarantee
  depended on which caller you were — `skills enable` placed and wrote *unvalidated*, reasoning in its
  own comment that "the next load" would catch a bad result, which is the failure validation exists to
  prevent because the next load is somebody's agent refusing to start after a command reported success.
  `prepareManifestEdit` is **pure** (place → schema → `resolveProviders`) with sync and async wrappers,
  and pure is the load-bearing part: it is what stops a non-async caller skipping the checks. Core owns
  it because core owns the schema, the loader and `resolveProviders`, and because the CLI then needs no
  YAML parser of its own. What does *not* move is the **policy**: the agent's `floorRefusal` and the
  person's confirmations are different authorities, and each caller translates the writer's errors into
  its own audience's words — the agent's are prose for a model.
- **A rendering defect has to fail in the writer, not at somebody's next boot — so check `doc.errors`
  before the schema.** `prepareManifestEdit` ran `AgentManifestSchema.safeParse(parseDocument(next).toJS())`
  and `toJS()` on a *broken* document still returns an object: `renderScalar` permitted `@` in a bare
  scalar, `config allow` wrote `- @moeen_m` (invalid YAML — `@` is a reserved indicator and a plain
  scalar may not begin with one), `allowFrom` came back absent, the schema accepted the rest, and the
  writer reported success on a manifest the runtime refuses. The exact failure the module exists to
  prevent, inside the module. Corollary for the renderer: **the first character of a plain scalar is a
  separate question from the rest** — `./skills` and `127.0.0.1` stay bare, `@handle` and `~` are quoted.
- **A commented-out top-level block is uncommented in place, never appended.** `setInSource` appends to
  a parent and a top-level key has none, so it declines every block a generated manifest ships
  commented and the round-trip runs: writing `channels` for the first time changed **98 lines**,
  indenting `# ── context ──` four spaces inside `model:`. With the fallback it is 11, all of them the
  block. And uncommenting beats appending anyway — the manifest documents each block where it belongs,
  and *that uncommenting works is the file's whole premise*.
- **`agent.yaml` is edited by `config_set`, never by `file_write`, and never by re-serialising it.**
  A whole-file overwrite cannot be validated; a targeted change is re-checked against the schema
  before anything is written. And `parseDocument` → `setIn` → `String(doc)` **reflows the file**: a
  comment between two top-level keys belongs to the end of the first, so re-emitting indents a section
  header into the section above — one change produced a thirty-line diff. `setInSource` edits the
  source text and falls back to the round-trip only when it cannot place a path.
- **`config_set` escalates on purpose, and two edits are floored.** Pinning tools and adding allow
  rules is the point. Replacing `tools.policy.deny` and setting `tools.untrusted.onMutate: allow` are
  refused whatever the policy says. `onMutate` has to *stay in the settable list* for that floor to be
  reachable — left out, the settable check ran first and refused `confirm` for the wrong reason.
- **A `trust: "trusted"` declaration on a provider tool needs a `trustReason`.** The warning fired at
  every boot of every system-provider agent, and a warning always present for a correct configuration
  is one nobody reads. With a reason it is silent and `tools` prints the reason; without one it still
  warns, which is the case worth catching.
- **A tool observation has to fit `observationMaxTokens` or the model reads it again.** `config_read`
  returned the whole manifest — 2,766 tokens against a 2,000 budget — so it was middle-cut every
  time and a real model read it three times in one turn, 8,040 output tokens to change one line. The
  summary form is 549 tokens and the same task took one read. When a tool's output is *reference
  material*, size it against the budget rather than against what looks complete.
- **The agent must never widen its own containment.** `config_set` could write
  `tools.providerConfig.writeRoots`, and asked to create a file an agent granted itself the whole home
  directory and wrote there. Enabling a tool answers "what may I do"; a write root answers "where" —
  the second is the person's by definition. It is on the floor, and the floor is checked **before** the
  settable list or a floored path is refused as "not a setting" and the real reason never prints.
- **A `ChatMessage` is no longer just `{role, content}`.** Under the `native` dialect it carries
  `toolCalls` or `toolCallId`, and every layer that copies a message must copy those too — the wire
  mapper in `chat-completions.ts`, the `message` field on `ContextBlock`, and the store's
  `tool_calls`/`tool_call_id` columns. Each of the three dropped them at some point during Phase 3,
  and none of the three failed loudly: the endpoint accepts the request and the model simply never
  sees the call it made.
- **`uv run` materialises `.venv/` and `uv.lock` inside the skill directory.** Verified live: a
  `page-count` skill with a `pyproject.toml` gained both on its first call, and the first run's
  observation carries uv's own `Creating virtual environment` chatter. Neither is a bug — it is what
  declaring a Python environment means — but a skill shipping Python needs those two paths in a
  `.gitignore`, and an author reading a first observation should know the noise is one-time.
- **Both dialects must put the same guidance in front of the model.** `native`'s
  `function.description` carries `whenToUse` and `whenNotToUse`, not just the summary. Trimming it to
  the summary makes `evals/tools` measure the guidance and report it as a property of the dialect.
- **A placeholder in a prompt example is an instruction to a small model.** The NLT preamble said
  "exactly like this" and showed `field: value`; qwen3.5:9b wrote `field: title` / `value: <the value>`
  and NLT scored 27% against native's 92% — its reasoning about which tool and which arguments was
  correct every time. Examples in `PREAMBLE` are concrete, use a tool that exists in no catalogue, and
  are asserted by parsing the rendered catalogue with `parseNlt` itself. This cuts the other way too:
  because NLT's protocol is prose the model imitates and native's is a schema the API enforces, *any*
  defect in the preamble shows up as a dialect difference. Before believing an NLT-vs-native number,
  read what the model actually wrote — `results.json` keeps it on every non-`correct` attempt.
- **A field's floor has to move when the field moves.** `writeRoots` went from `tools.providerConfig`
  — a path `config_set` refused outright — to `tools.providers.system`, which sits *inside* a value the
  agent is allowed to write, because enabling the web provider is exactly what `config_set` is for. A
  floor pinned to the old path would have been a floor with a new way round it. It now refuses a
  `writeRoots` segment in any path **and** a `writeRoots` key nested anywhere inside a `tools.providers`
  value. When a settable field grows a nested shape, re-read the floor.
- **`tools.providers` is a map and the scalar is an alias, and the pair is refused rather than merged.**
  Merging would give the alias a position in the map that nobody wrote, and provider order decides which
  one is named first in a slug collision. Every reader goes through `resolveProviders` — the runtime,
  `Agent.create` (for the deprecation warning, so it lands on `agent.warnings` where a front end still
  finds it), `validate`, `tools --warm`, and `config_set`. `config_set` calls it *in addition to* the
  schema, because writing the map into a manifest that still has the scalar produces a document the
  schema accepts and the runtime refuses: an agent that boots today and not tomorrow, reported as success.
- **A `setInSource` value can now be a map, and until it was it wrote `[object Object]`.** The renderer
  handled scalars and lists, which was exactly the settable set until `tools.providers` joined it. The
  symptom was a schema error reading "expected record, received array" — pointing nowhere near the cause.
  A map replacement also drops the line's trailing comment rather than carrying it, because the value
  has moved onto child lines and the comment would end up annotating a key.
- **`context.reserveOutput` budgets the prompt; `model.<role>.maxTokens` caps the endpoint. They are
  not the same number and must never be wired together again.** Reserve fed `max_tokens` for three
  phases, so a budgeting figure became a hard truncation — and on a reasoning model the truncation
  lands on the thinking, which is how qwen3.5:9b returned **empty content** against an 8,192 limit
  nobody chose. `max_tokens` is now absent from the wire unless configured. When a reply comes back
  empty at `finish_reason: length`, read the message: it names whether the limit was ours or the
  endpoint's, and says "no usage reported" rather than printing a contradictory "0 spent".
- **Every context slot is framed except the one that was not, and that was the bug.** The static
  tier reads as a document, slot 1 opens with `# Tools`, untrusted output arrives fenced and
  labelled — and the volatile tier, whose whole job is *what you know about the person you work
  for*, arrived as a bare paragraph. A fresh agent with "Moeen is the person I work for" in its
  context answered "No, I can't read your name. Each session starts fresh." `VOLATILE_HEADER` fixes
  it, and the general rule is the useful part: **a fact with no frame is a fact a small model will
  not connect to a question.** Framing is structure and is allowed; rewriting an authored sentence
  is decision 4.19 and is not.
- **A provider reports an unresolved slug through `explainUnresolved()`, and never throws from
  `resolve()`.** The registry hands *every* provider the whole `pinned` list, so a cold Composio is
  asked about `config_read` and cannot know the system provider is about to answer for it. Throwing
  there refused a correct manifest with "2 pinned Composio tools are not in the resolution cache:
  config_read, config_set" — wrong in both halves. Both principles hold and neither is sufficient
  alone: omit what you do not know, *and* only the provider knows an empty cache is the reason
  rather than a typo. The provider supplies the sentence; the registry asks for it only once a slug
  is missing everywhere. Silent once the cache holds anything — past the first warm it really is a
  typo, and nearest-match is the better message.
- **Name a disabled provider when it can tell the model what it lacks; document it when it cannot.**
  `web: {}` is named while switched off because that is what makes `available()` run. Composio was
  the exception — a 25,000-tool catalogue has nothing useful to list — until the meta tools gave it
  two fixed entries, and it is now named like the others. The rule outlived the exception, which is
  the point: it is about what `available()` can *say*, not about the provider.
- **"Not running in this session" is a fact about a process, and slot 2 needs the third state.** The
  rows read *"configured but NOT running in this session; only `serve` starts channels"* — true of the
  process rendering them — so an agent asked to schedule something sent its owner off to run `serve`,
  which was running in the next terminal holding the lease, polling Telegram and arming the schedules.
  Decision 5.17's failure one process boundary out. `claimLeases` returns `declined` — the leases a
  **live** other process holds, populated only under `run`, since a runtime about to open a channel
  refuses instead — and it had been computed and read by *nothing* since leases landed, the
  `includeHistory` shape again. `run.ts`'s `supervision()` had the same fact from the same rows for
  `/status`, which is exactly why the gap was visible there and invisible here. No pid in slot 2: it is
  frozen at first use, so a pid is a fact at boot and a guess by turn forty.
- **Slot 2 reports runtime state, not the manifest.** An agent told "channels: tg (telegram)" while
  running under `run` concluded the Telegram runtime had died and reported that nothing was
  listening on 7420 — from inside the running process. Every statement was true of the manifest and
  false of the moment. It is rendered lazily and frozen at first use, because channels start later
  inside `Runtime.create` and the port binds after it returns; `reportRuntimeState` throws if called
  after that, since slot 2 is in the cache-stable prefix.
- **An NLT field name has no spaces.** The class used to be `[\w .-]`, so any continuation line of a
  multi-line value containing a colon became a new field: `lsof -nP -iTCP:7420` parsed as the field
  `lsof -nP -iTCP`. A shell script is the normal value for `exec` and colons are everywhere in one.
- **The agent's own configuration is slot 2, injected — never left to `config_read`.** Knowing how
  you are set up was two-hop reasoning, which is what decision 4.7 refuses for tool discovery, and
  it fails harder here: a model that does not know a setting *exists* has no reason to look for it.
  Measured — an agent asked to put itself on Telegram, with `config_set` pinned, `config_set` in
  `policy.allow`, and a commented-out `channels` block in its own manifest, proposed Composio and
  then **started writing a Telegram bridge**. Every piece worked; none was reachable. The block
  names an absent capability as `none` rather than omitting it, because a missing row reads as "no
  such concept" and a `none` row reads as a switch that is off. Anything the runtime can be
  configured to do belongs in it — one row, not a new special case.
- **Enabling a capability is the agent's; who and where are the person's.** `config_set` may write
  `channels`, `delivery`, `server.enabled` and `server.port` — skipping a question in `init` must
  not be a dead end. It may never write `allowFrom`, `server.host`, `server.tokenEnv` or a
  `writeRoots` anywhere. `allowFrom` is the sharpest: it is the inbound gate, so an agent that could
  widen it could be talked into widening it by the message it is reading — and `config_set` is in
  `policy.allow` on a real manifest, so the write gate would not stop that. Floored by path *and* by
  the key hidden inside a value, both shapes.
- **A settable path with a new value *shape* silently writes `[object Object]`.** It happened for a
  map when `tools.providers` became settable, and again for a sequence of maps when `channels` did —
  and a third time in `config_read`'s summary, which stringifies list entries separately. The schema
  then rejects the result with a message pointing nowhere near the cause. Check the renderer whenever
  a new path's value is not a scalar.
- **`renderScalar`'s character classes say whether text can be written bare, never what it comes back
  *as*.** `"1"` passes both and is written unquoted, so YAML reads it back as the **number** 1 — and a
  Telegram chat id is exactly that shape, so the first schedule delivering to one was refused with
  `schedules.0.deliver: Invalid input`, a schema message pointing nowhere near the renderer. `"true"`,
  `"null"` and `"0x10"` are the same bug in other clothes, and the fix is not to enumerate YAML's
  resolvers: write it bare, `parse` it back with the same library `parseDocument` uses, and quote
  unless the identical string returns. Asking the parser cannot go stale; a list of prefixes can.
- **`.env` is a protected path, so the agent cannot supply its own secrets — and must say so.** A
  `config_set` that names a new `tokenEnv` reports that the agent will not start until the variable
  is filled in. Without that the agent writes a channel, reports success, asks for a restart, and
  the restart fails to load.
- **A disabled channel is never constructed.** `enabled: false` is the one thing that has to work on
  a broken channel; a factory that ran anyway and refused for a missing token would make switching
  one off impossible. Its `type` is still checked.
- **A channel `start()` returns once *running*, not once connected.** Awaiting a first successful
  poll would make a Telegram outage an unbootable runtime, and an orchestrator watching `/v1/ready`
  would restart the process into the same outage. `/ready` deliberately flips before channels
  connect; channel state lives on the agent resource. Verified live with an invalid bot token.
- **Inbound turns are serialised per session key, and `ChannelHost.receive` never awaits one.** Two
  messages during a turn would otherwise race the same history and append over each other; and a
  poll loop that awaited a 90-second turn is a bot that is deaf for 90 seconds.
- **A delivery's identity is derived, never generated, and the recipient is part of it.** A UUID at
  enqueue dedupes the outbox against itself — a problem it does not have. The duplicate that happens
  is the *enqueuer* running twice, and only a key both runs can recompute collides. Chunking
  therefore happens at enqueue, not at send: re-splitting later against a different
  `maxMessageChars` produces different keys for the same reply and the collision stops happening.
- **`node:sqlite` truncates a bound string at a NUL byte; `bun:sqlite` stores it whole.** An outbox
  group key built with a NUL separator round-tripped as `tg%3A1` under Node, matched no rows, and
  abandoned no chunks — no error, on one runtime out of two, and `grep` would not even search the
  file because it read as binary. Anything used as a *key* must be printable ASCII. It is row seven
  in `sqlite/driver.ts`'s table and is documented rather than normalised: a NUL in message content
  is still truncated under Node, deliberately, because escaping every bound string on the hot path
  is the wrong price for a byte chat text does not contain.
- **Every timestamp the outbox writes comes from the caller's clock.** `markRetry` always took an
  explicit `nextAttemptAt`; `enqueue` and `recoverInflight` stamped the wall clock while the engine
  asked `due` with an injected one. It never failed — it made tests pass or fail depending on the
  time of day, which for a queue whose whole contract is time is the worst available outcome.
- **Exactly-once is stated per crash point, never as one claim.** Before enqueue, before claim, and
  after `markSent` are all held. The window between the bytes leaving and the acknowledgement
  arriving cannot be closed without the provider deduplicating on a key we supply, which Telegram's
  `sendMessage` has no parameter for. `ChannelLimits.idempotentSend` says which kind of channel it
  is; a recovered row is re-sent, flagged `uncertain`, and that flag rides onto `delivery.sent` so a
  duplicate stays explicable afterwards. Setting the flag true without provider support turns a
  visible ambiguity into a silent duplicate, which is worse.
- **A failed chunk abandons the rest of its message.** `due` withholds any chunk whose predecessor
  is not `sent` — including one that is `failed`, which is the fail-closed direction. Half a message
  reaches a reader with nothing saying the rest is missing. The cascade is one count on one
  `delivery.failed`, because there was one fault.
- **A tool-less agent has no tool runtime, so anything a *turn* brings needs one made for it.**
  `submit_artifact` arrives as a turn tool and was layered only onto a runtime that existed, so a team
  member or delegate with no tools of its own could never return an artifact — every handoff to one
  failed as "finished without returning an answer". Every unit test gave its members tools; the image
  run with a bare delegate found it. `#bareToolRuntime` is used only for such a turn, so a tool-less
  agent's ordinary prompt keeps no catalogue.
- **A reload's trial has to build what the swap builds.** It built the tool registry only, so
  anything `Agent.create` refuses and the schema accepts — an unknown media provider, a workspace file
  over budget — passed the trial, the old instance was disposed, the rebuild threw, and the agent was
  simply gone from a running silo. Found by writing a bad `media` block through `PATCH /config` in the
  image. The trial calls `instantiateAgent` with a scratch bus and discards it.
- **A turn held for a reload must not count against the instance it is waiting to leave.** The swap
  waits for the old instance's `inFlight` to reach zero, so a held turn that took a slot there is a turn
  waiting on itself: the reload never lands and the turn never starts, with nothing reporting either.
  The held admission is a promise of the successor instead (`DEFERRED` in `agent.ts`), and `send`
  follows it — which is also why a channel queue or an HTTP handler holding a *stale* `Agent` reaches
  the new instance with no change of its own. Revert-checked: counting it deadlocks the hold test.
- **In a container every runtime is pid 1, so "is the holder's pid alive" answers about itself.** A
  container killed rather than stopped left a lease saying pid 1, and its replacement refused to
  serve for 45 minutes because pid 1 was alive. A holder with *our* pid is dead unless it is a
  runtime live in this process (`markRuntimeLive`); a graceful stop never showed it, because SIGTERM
  releases the lease. Decision 14.13.
- **A lease row is a claim, not a fact, and a dead pid outranks a fresh heartbeat.** A boot that
  fails *after* claiming leaves a row seconds old with no process under it, which blocked every
  retry for ninety seconds while naming a pid that no longer existed — at the moment somebody was
  fixing the fault. Check `process.kill(pid, 0)` first; the heartbeat only settles pid reuse.
  Anything reading a lease to report state must re-check liveness for the same reason.
- **`estimateTokens` runs 16–20% *low* on the prompts that matter, and its own file said the opposite for
  five phases.** Measured against a real endpoint over a session that fills with tool results
  (`evals/budget/`, deepseek-v4-pro, 31 turns): 14,057 estimated against 16,835 charged, because JSON and
  shell output split into more tokens per character than the 3.8 divisor assumes — and a session under
  compaction pressure is mostly tool results by definition. The error is in the **overflow** direction
  exactly when the window is tight. The divisor is deliberately not retuned: one constant cannot serve
  prose and JSON. `context/budget.ts` corrects it from the endpoint's own `prompt_tokens`, and the
  correction only works on a figure the endpoint actually *reported* — `StepResult.promptTokens` is seeded
  with the estimate, so feeding an unreported one back converges the ratio on exactly 1.0 and every
  accuracy check passes by construction. `promptTokensReported` is the guard.
- **`model.<role>.streamUsage` is on by default since Phase 7A, and a reported-usage anchor still is not
  guaranteed.** It was off until then, and turning it on for the first time found a bug that had
  shipped behind the unused flag: an OpenAI-compatible endpoint sends `"usage": null` on every chunk but
  the last, and the guard tested only for `undefined`. Verified live — a real deepseek session reports no
  usage, so `context.pressure` says `source: "estimated"` and carries the raw bias. Read the `source` field
  before trusting a pressure figure.
- **A compaction stage aims one rung *down*, and only the stages whose threshold is crossed may run.**
  Both obvious targets are wrong: getting just under the trigger lands on it and re-fires next turn, and a
  fixed comfortable level makes a 96% prompt destroy its way to 55%. Using the manifest's next-lower
  threshold gives hysteresis with no new constant. The consequence surprises tests: at high pressure the
  ladder often stops after `trim`, because `trim` reached the target — four tests failed asserting a digest
  had been written when the correct behaviour was not to write one. Forcing escalation needs a squeezed
  *history* budget (a large fixed part), not merely high pressure.
- **Compaction rewrites the prompt, never the messages — and a checkpoint is the one durable part.** A
  resumed session re-reads the conversation and re-compacts it, so a turn whose pressure has fallen below
  `trim` shows a previously-snipped observation in full again. Verified live. That is the right direction —
  the store is the audit trail — but a pointer is not durable in the transcript and a test asserting "the
  marker is still there next turn" is asserting something false. The cost of that design was found in
  0.2.2: a session over `reset` re-ran `reset` on **every** turn, re-paying a compactor's digest each time
  and warning "more than once" from the second. Decision 15.21 added `session_checkpoints`: a turn whose
  `reset` fired, and `POST …/sessions/:key/compact`, save a digest plus the person's requests as what the
  next turn starts from, through a message id. `messages` keeps every row, so the transcript, recall and
  `memory_forget` are unchanged; only `#promptHistory` reads the checkpoint, and `history()` — the
  screen's read — must not. The auto checkpoint keeps **one** turn, not `collapse`'s two: `reset` fired
  because the last two did not fit, so keeping two leaves the next turn over `reset` again (measured in
  `checkpoint.test.ts`, which reverts red without the save).
- **Every marker the runtime writes must carry what it takes to act on it, and a placeholder in a prompt is
  an instruction.** `snip`'s marker said an observation "is still readable with artifact_read" and named no
  id; a live model correctly reported there was no id to pass and answered from the visible fragment.
  Separately, `artifact_read`'s `whenToUse` showed `artifact_read("…")` — the same shape that made
  qwen3.5:9b write `value: <the value>` and score NLT at 27% against native's 92% — and the model kept
  insisting the id "cannot be guessed". Describe the field; never show a fake literal.
- **`toolContext()` is an object literal, so a new `ToolContext` field is silently dropped.** `readArtifact`
  was, and it is the fourth time: `apiKeyEnv`, `ChatMessage.toolCalls`, `TurnInput.skills`. A hand-built
  object is not excess-property-checked, so there is no type error — the guard is a test at the **far end**
  of the pipeline that reads the value out, which is how this one was caught within a minute of being written.
- **A gauge reports the state that resulted, not the state that triggered the response.** `context.pressure`
  first carried the pre-compaction figure and put `ctx 128%` on a status line for a session compaction had
  handled — true of a prompt nobody sent, and indistinguishable from an overflow. And the status line is
  truncated rather than wrapped, so *position* is load-bearing: a 100-column capture cut it mid-figure at
  `2564…`, which is why the gauge sits ahead of the turn stats.
- **The `stream_options` downgrade must not spend a retry attempt.** `streamUsage` is on by default since
  Phase 7A, and an endpoint refusing it is retried once without the field — but counting that against the
  retry budget made a single-attempt policy fall out of the loop with **no response at all**, returning an
  empty stream and reporting nothing. The match is on the field name in the response body, never on the
  status: a 400 is also what a malformed prompt returns, and retrying that hides a real error behind an
  extra request. Verified live on deepseek: turn one reports `source: "estimated"`, turn two onward
  `corrected` — and on a *prose* session the correction runs slightly **high**, the opposite direction from
  the observation-heavy eval, which is the whole reason the 3.8 divisor cannot be retuned to one constant.
- **A phase is per session; slot 2 is per agent and frozen. Never put the phase in slot 2.** It is the
  natural home for runtime state and the wrong one here: `#configSummary` is memoised per agent and
  frozen at first use because it sits in the cache-stable prefix (5.17), while a phase changes mid-turn —
  so two sessions in one process would render each other's phase, a wrong statement in the one block that
  exists to stop the runtime lying about its own state. The current phase lives in `phase_set`'s
  description, which is slot 1, already rebuilt per phase, and therefore cannot go stale or leak.
- **`let` where a closure reassigns it means TypeScript stops narrowing across an `await`, correctly.**
  `tools` became reassignable when `setPhase` landed, and every post-`await` use of it stopped being
  narrowed — which is the compiler pointing out that `phase_set` may have swapped the view in between.
  Optional-chain at the use site rather than re-narrowing: the registry wanted after an execution is
  whichever one resolved the call.
- **An NLT call block is `ACTION: <slug>`, not `ACTION` with a `tool:` field.** A test helper written the
  second way produced a turn with exactly one request and no tool call, because the block parsed as
  prose — and the failure looks identical to a model that declined to call anything. `PREAMBLE` in
  `nlt.ts` is the authority; a fixture that builds a block should be checked against it.
- **A block whose slot is missing from `assembleContext`'s ordering list is built, charged for, and
  thrown away.** The output is composed from explicit `pinned.filter(b => b.slot === SLOT.x)` lines, so
  a new slot pushed into `pinned` but forgotten there costs prompt budget — it is counted in
  `pinnedTokens`, which takes room from the history — and reaches the model never. `SLOT.memory` was
  exactly that for a debugging round: retrieved, ranked, selected, billed, never sent, with slightly
  less history as the only symptom. There is now an invariant that throws naming the orphaned block.
- **`ToolRuntime` and `ToolContext` are both built with conditional spreads, so a field on the wrong
  one type-checks and lands nowhere.** `memoryDir` was declared on `ToolContext`, set on the
  *`ToolRuntime`* literal in `agent.ts`, and silently dropped — `memory_write` degraded to appending
  without eviction, with no error anywhere. That is the **fifth** time this shape has cost a round here
  (`apiKeyEnv`, `ChatMessage.toolCalls`, `TurnInput.skills`, `ToolContext.readArtifact`), and the guard
  is the same one every time: declare the field on every object that forwards it, and put one test at
  the *far end* that reads the value out of the request body.
- **`eviction: oldest` was declared vocabulary nothing consumed, and `memory_write` could brick the
  agent.** The workspace budget is a hard load failure by design, so ~200 saves took a freshly
  scaffolded agent to `workspace_budget_exceeded: MEMORY.md is 7843 tokens against its 2000-token
  budget` — the tool the agent is told to use for remembering, used enough, stopped it starting.
  Eviction moves **only top-level list items**; frontmatter, comments, headings and prose stay at their
  original bytes. And it is **gated on the declaration**, because `writeTarget` resolves the first
  writable `volatile` file and `init` lists `USER.md` first — without the gate, eviction would have
  deleted an author's hand-written prose about themselves into a dated archive.
- **The write target prefers a file declaring `eviction: oldest` over declared order, and the plain rule
  was wrong on the generated workspace.** `USER.md` before `MEMORY.md`, both writable, so every saved
  note went into the person's file — 1,500-token budget, no eviction, no intention of being trimmed —
  while the notes file was never touched. Found by running the real command against a real agent rather
  than by reading. The declaration *is* the author naming the target.
- **A memory corpus of near-identical notes retrieves nothing, and that is `discriminating()` working.**
  Any query term present in more than half the corpus is dropped as uninformative, so twelve notes that
  all say "the deploy pipeline waits for a manual approval gate" have no informative vocabulary at all.
  A test fixture hit this first and it read as "memory is broken". Corollary: **corpus composition
  changes the normalisation** — the same query scored 0.284 with `USER.md` in the corpus and 0.404
  without it, because a term's df decides whether it counts toward the denominator.
- **FTS5 supplies candidates, never the score.** `bm25()` computes its statistics over the whole table
  and one sandbox root has one store shared by every agent in it, so a corpus-wide average document
  length would make one agent's scores move when an unrelated agent saved a note. Scoring in
  `rank/bm25.ts` also makes FTS5's tokeniser irrelevant, which matters because `porter` stems
  differently from `stem()` and no built-in tokeniser applies a stopword list — scoring through
  `bm25()` would have made `skills.threshold` and `memory.threshold` two different floors wearing one
  number. What is indexed is `terms()` output, so the indexed column is **derived**: `TOKENISER_VERSION`
  is what turns a changed tokeniser into a rebuild instead of into silently worse retrieval.
- **`syncFiles` reconciles rather than adds.** A source present in the index and absent from `files` is
  dropped, so calling it with one file forgets every other source — correct for "here is the corpus",
  catastrophic for "here is one more file". The first test written against it made exactly that mistake,
  indexing five files one call at a time and finding four of them gone.
- **Do not claim a score improvement without measuring it.** Stripping the ISO stamp out of the indexed
  text looks like it must help — five junk terms beside six real ones — and it does not: every passage
  carries a stamp, so removing them moves each document's length and the corpus average together, and
  the measured change was **0.278 → 0.284**. The change is kept for the reasons that survive (a smaller
  index, a `length` that means what it says), and the docstring says so, because a false number in a
  comment outlives whoever guessed it.
- **A fake model that decides "have I already acted this turn?" from the prompt must key on the input,
  not on the tail.** `SLOT.input` is ordered *after* the history, so an observation is never the last
  message; and an observation stays in the history forever, so "does the prompt contain OBSERVATION" is
  true from the second turn onward. Both mistakes were made in one fixture and both presented as
  "eviction does not work" rather than as a broken test.
- **A memory query that reduces to *one* informative term scores a rare match as highly as the right
  one, and no threshold separates them.** The normalisation divides by `Σ idf` over the terms it sums, so
  with a single term idf cancels. Measured: "who won the 1998 world cup" reduces to `{1998}`, matches a
  filler note containing that number once, and scores **0.490** — above the genuine two-of-three match
  at **0.394**. Same shape as the skills collapse on `{the}` at 0.771, with the fix inverted: there the
  culprit was a *common* term and a stopword list removed it; here it is a term the corpus holds **once**,
  which idf calls maximally informative. Accepted because the cost differs by an order of magnitude — a
  wrong skill displaces the right one, a wrong memory spends twenty tokens — and because a rule refusing
  single-term queries would refuse "frankfurt?" too. Do not "fix" it with a constant; it is a property of
  a normalised score.
- **`includeHistory` indexes messages with *no* `origin` — an allowlist of prose, never a blocklist of tool
  output.** The runtime stamps everything it authored (`observation`, `call`, `repair`, `digest`), so the
  allowlist excludes a fifth kind added later by default. Inverting it is not a style choice: `observation`
  holds text a stranger wrote, and indexing that makes prompt injection **durable** — retrieved into slot 10
  in a later session, long after the write gate that fenced it stopped applying. Related trap: under NLT an
  assistant message that called a tool carries its prose *and* the `ACTION` block in one `origin: "call"`
  row. The **index** still excludes it and that is a choice rather than an omission: `exchanges` pairs a
  question with its final answer, so hundreds of near-identical "let me look that up" passages would only
  move every document frequency and could be mistaken for the reply in a turn that ended on a tool call.
  The **screen** does not exclude it any more. A live session shows that narration as it streams, so
  omitting it made a resumed conversation a different transcript of the same turn from the one that had
  been on screen — `proseOf` strips the block at *read* time, which needs no stored field (a conditional
  spread on `ChatMessage` is the shape that has cost six rounds) and works on rows already written.
  `lib/resume.ts` owns which origins count, extracted from `run` precisely because four chained lambdas
  inside a function needing a live runtime is how that filter shipped wrong twice.
- **Memory has two reconciliation namespaces and `reconcile` drops whatever it was not handed.** That drop
  is a feature — it is how a deleted archive file stops being retrieved — and it is why `syncFiles` and
  `syncSessions` are separate functions over `session:<key>` and everything else. Recall syncs files every
  turn; conversations are indexed at turn end. One shared pass would delete every indexed conversation on
  the next turn, and the symptom is memory that works right after a rebuild and stops a turn later, with
  nothing throwing. For the same reason `rebuildMemory` restores **both** unconditionally rather than
  behind a `--history` flag: `clear` wipes both, so an opt-in would make a plain rebuild delete every
  conversation and report success. `enumerateFiles` refuses a memory file named `session:*.md`, which
  would otherwise be dropped by whichever pass ran second and re-added by the other, forever.
- **A shared memory scope is a separate corpus, never a third prefix, and private memory reaches a prompt two
  ways.** Phase 29's scopes (`space`, `owner:<id>`, `project:<id>`) are indexed under `~<scope>` rather than
  as sources in an agent's corpus, so `syncFiles` and `syncSessions` cannot see them and `syncNotes` may own
  its whole corpus, provided it is handed the scope's whole note list every time. A turn barred from private
  memory, a stand-in or a room, must also lose the **volatile tier**: `USER.md` and `MEMORY.md` are injected
  every turn, so skipping recall alone still handed a stand-in every saved note. `memory-scopes.test.ts`
  asserts both, and each goes red with its guard reverted.
- **A retrieved conversation excerpt needs a different sentence from a retrieved note, and slot 2 needs a
  memory row.** Both were measured on the same live agent, and both are the "a fact with no frame is a fact
  a small model will not connect to a question" lesson again. With one frame for both, an agent holding
  three excerpts of its own earlier sessions answered correctly and then added *"that's what the saved
  notes say; the actual transcripts don't carry over"* — wrong about its own state, while holding the
  evidence. Fixing the frame moved the *reasoning* ("all from conversations on 2026-08-19") and left the
  reply's claim intact, because slot 2 had no `memory` row: with nothing telling it otherwise the model
  fell back on what a stateless assistant is right to assume. Both together, and the claim went away. The
  row is trimmed hard — slot 2 is billed every turn of every session, `context.test.ts` caps the block, and
  a new capability is a legitimate reason to grow it while a wordier sentence is not.
- **`memory.budget` and `maxActive` are sized for the *largest* passage kind, because `selectPassages`
  stops at the first that does not fit.** It never skips past — deliberately, so a short worse-ranked entry
  cannot displace a long better-ranked one — which means an oversized passage does not merely go
  uninjected, it sits at the top of the ranking and blocks everything behind it. So indexing conversations
  *required* 600 → 2000 rather than merely benefiting from it: an exchange bills near 370 tokens against a
  note bullet's handful. Each side of an exchange is capped for the same reason, and truncating there is
  legitimate where truncating a workspace file is not — `messages` is canonical and the indexed document is
  a projection, so a capped passage still carries the stamp and source needed to find the whole thing.
- **A message rendered into markdown must be collapsed to one line first.** The indexed document is fed to
  `splitPassages`, which reads a line beginning `- ` as a new passage and `#` as a heading — so a person's
  message containing either *becomes structure*, splitting one exchange into several or hanging a heading
  over unrelated notes. Collapsing whitespace per message removes the class rather than escaping cases, and
  the test writes the hostile message rather than trusting the argument.
- **`StoredMessage` never declared `origin` while `toMessage` had always set it.** A conditional spread is
  not excess-property-checked, so the field arrived at runtime and was invisible to every reader's types —
  anything filtering a page by origin silently compared `undefined`. That is the **sixth** time this exact
  shape has cost a round here (`apiKeyEnv`, `ChatMessage.toolCalls`, `TurnInput.skills`,
  `ToolContext.readArtifact`, `ToolContext.memoryDir`). Corollary learned writing the tests for it: an `as
  never` cast on a test fixture defeats the check that would have caught the field name being wrong, which
  is the one place that check is cheapest.
- **One `store.db` per sandbox root, every table keyed by `agent_id` — so isolation is a property of the
  queries, not of the filesystem.** Which means "removing one agent leaves another's data alone" is a
  thing to *assert*: a `DELETE` missing its `WHERE agent_id = ?` passes every test that only ever puts
  one agent in the store, which is every test anybody writes by default. `store-purge.test.ts` populates
  two. Two consequences already load-bearing elsewhere: `memory_fts*` shadow tables are shared, which is
  why ranking is computed in `rank/bm25.ts` rather than through FTS5's `bm25()`; and the `kv` table
  was the one table with no `agent_id` **and no consumer anywhere**, so `purgeAgent` could never clean
  up after it — dead vocabulary, the `includeHistory` shape again, removed by migration 32 rather
  than carried.
- **A step budget is not a plan, and the guard against a loop is repetition.** `init` wrote `maxSteps:
  6` and justified it in its own comment — "a two-tool chain needs five steps… one spare" — which is the
  budget for answering a question. Live, `create a sample pdf` spent six *productive* steps and died one
  step before succeeding, its reply ending on "Let me install it". Four numbers disagreed (schema 12,
  `init` 6, reference 8, minimal 4), which is itself the tell that none was reasoned. 40 now, with
  `limits.noProgress.identicalCalls` as the real guard: a small cap and a repetition check both stop a
  loop, and only one of them also stops recovery.
- **How the loop exited is recorded, never inferred.** `steps >= maxSteps` is true both for a turn the
  budget stopped and for an answer arriving exactly on the last permitted step, so it cannot decide
  between them — `answered` is set at the one break that means the work is done. The old
  `pendingWork || text === ""` reached the right verdict on every case that mattered; it is gone
  because it asked about the model's sentence to learn about the loop. **Corollary about research: the
  "max_steps misfiled as final" defect reported during planning was not real.** The reporting gap under
  it was, and a plausible mechanism traced through source is still a hypothesis until the store agrees.
- **`stats.reason` reached the transcript and was rendered nowhere, and that was the whole bug.** In the
  TUI a turn stopped by its budget was pixel-identical to a completed one; the plain path had a sentence
  for `max_steps` and printed it only when the reply was *empty*; `channels.ts:363` returns on empty text,
  so a cut turn with no prose delivered **nothing at all** to Telegram. `endNote` is in **core** because
  the channel path needs it too — three callers, one formatter — and `endedBadly` is `!== "final" &&
  !== "stopped"` so a new reason cannot exit 0 by omission. Related: the plain path filtered
  `agent.warning` to the single code `manifest_changed`, hiding every other warning ever added.
- **Compaction never drops what the person said, and that is arithmetic rather than policy.** Measured
  on a real 47-message session: observations **83.9%** of history bytes, assistant prose 12.6%, tool
  calls 3.2%, everything the person typed **0.3%** — 423 bytes of 150 KB. Deleting all of it frees
  nothing and costs the only record of the task, in a session full of `"continue"` and `"yes"` that
  oldest-first *kept* while dropping the instruction. One predicate, `isTurnStart`, shared by the
  ladder's `trim` and `assembleContext`'s blunt trim — two definitions is how one path honoured the rule
  while the other, on the same session a moment later, did not. Found live, not by reading.
- **Keeping what the person said is not enough: a digest that drops every reply leaves every earlier question
  open.** Measured live (decision 18.7): after `reset`, each turn answered the turn *before* it — with a model's
  digest too, and with the question placed first in the message — because the spine was a run of unanswered
  requests and the largest, an attached document, sat right above the new one-liner. The spine pairs each request
  with the opening of its turn's final reply (`REPLY_KEEP_TOKENS`, never a tool call) and cuts a long request to
  its opening in the prompt as well as the checkpoint. Whole replies are not the fix: they made the next turn
  reset again. A fixture whose only digestible content was the replies now correctly refuses to compact.
- **The trace boundary is a position in a history the ladder can shrink, so it moves when the history is
  replaced.** `turn.ts` measured the trace as "messages added since the turn began", which a digesting stage
  silently falsifies: after `reset` the kept requests were counted as trace and sent *after* the current
  question, so the model answered the previous one, and Bedrock refused outright once the spine ended on an
  answer. Every layer was right alone — the guard reads the request body of the turn a reset fires in.
- **The ladder is ordered by information destroyed, not bytes freed — and that ordering is forced.**
  `snip .60 → micro .70 → collapse .80 → reset .88 → trim .95`. `snip`/`micro` leave an `artifact_read`
  pointer, `collapse`/`reset` leave meaning as a digest, `trim` leaves nothing, so `trim` is last despite
  freeing the most; its gentle name is exactly why it was misplaced. The forced part: with `trim` third,
  `collapse` and `reset` **could never fire** — they only run when `trim` failed to reach target, which
  means `trim` had already stripped history to the request spine, and a digest *plus* the preserved spine
  is never smaller than the spine alone. Measured 8316 → 7860 → 5064, then both `changed=false` at 495.
  **Summarising must precede destroying or the summary has no subject.**
- **Reordering `STAGE_ORDER` moves two invariants nobody names.** `runLadder` *replaces* the displacement
  map with whatever a stage returns, and `trim` reindexes — so `trim` running third with an empty map
  strands every artifact `snip` and `micro` recorded, leaving live `artifact_read` pointers to ids
  `persist()` was never asked to write. And a digest is not a turn start, so an unprotected one is the
  first thing `trim` eats. Both were silent; both are now guarded by tests that go red with the fix
  reverted. Also: `TRIM_MARGIN` was a fact about the *floor* named after a stage, and `validate.ts` kept
  a hand-copied `THRESHOLD_ORDER` that silently described a ladder that no longer existed.
- **`this.window` is main's window, and the compactor is a different model.** Thirteen lines in
  `agent.ts` had three defects: `requestParamsFor(compactor, this.window)`, no bound on the span against
  `compactor.capabilities.contextWindow`, and `signal: new AbortController().signal` — never aborted, so
  a hanging compactor outlived both the turn signal and `turnTimeoutMs`. `roles.ts` calls a cheap
  compactor beside a large main "the intended production shape and usually the biggest available cost
  win", which is precisely the configuration that overflows: it threw, `digestFor` caught it, the ladder
  fell back to `mechanicalDigest`, and `digestSource: "mechanical"` was reported to nobody. **The
  recommended cost optimisation had never once worked.** Guarded by reading the digest request's body.
- **Two things may pass the prompt budget; nothing may pass the window in silence.** The current turn's
  own trace and the person's requests are kept past `promptBudget`, because the alternative is a model
  reasoning about a tool result absent from its own prompt — `reserveOutput` is a reserve being spent.
  The window is not a reserve: measured live at a declared 6,000, a 12-step turn assembled **6,743**
  tokens and was simply sent. An endpoint whose real window matched would have refused it. The rescue is
  capped at the window and `prompt_over_window` names three remedies.
- **A new `TurnEndReason` needs a store migration, and SQLite cannot alter a CHECK constraint.**
  `turns.status` is `TEXT NOT NULL CHECK (status IN (…))`, so `truncated` and `no_progress` needed
  migration 7 to create-copy-drop-rename. Nothing references `turns` (`messages.turn_id` is a plain
  column), which is what makes that safe — and the indexes go with the table, including the *partial* one
  on `running`, without which crash recovery at boot degrades from an index scan to a full scan of every
  turn ever taken, silently and only on a large store.
- **A floor and a ceiling are different claims, and the registry's honesty about that is how it stayed
  wrong.** A request that *succeeds* at 100,000 tokens proves the window is at least that; one *refused
  naming a number* proves it is exactly that. `deepseek-v4-pro` sits at 393,216 against a published
  1,048,576 because the row recorded a floor — its comment says so, *"Claiming only what was shown"* —
  and nothing downstream could tell a floor from a fact, so nobody corrected one. `model probe` labels
  every finding, prefers a ceiling over a *larger* floor (a floor of 900,000 beside a ceiling of 128,000
  means the search measured something else), and `--write` refuses a floor by name. The corollary that
  cost a round before any money was spent: **a floor must be reported in the endpoint's own
  `prompt_tokens`, never in the size the loop asked for** — `filler()` repeats a word and a word is not
  a token, so labelling a floor with the requested size makes the one honest output of the technique a
  guess. Resolved live: `deepseek-v4-flash*` said 393,216 — inherited from the pro row, where the test
  comment records it as *"a proven floor: max_tokens=393216 beside an 85-token prompt was accepted"* —
  and the endpoint refused a 1,048,576-token prompt **naming** 1,048,576. The registry had been
  publishing 37.5% of the window. `maxOutput` stays 393,216: the two were equal on that model and are
  not any more, which is the case where assuming they track each other breaks.
- **The `promptCache: "none"` alarm was refuted by the thing built to check it, and the answer was
  already in a comment.** The suspicion — that `none` on every `deepseek-*` row meant the cache-stable
  prefix had never been exercised — reached a plan document and a memory note before anybody measured
  it. The registry comment beside those rows had answered it already (*"a statement about the runtime's
  job, not the provider's behaviour"*), and a live probe measured **1024 of 1115 prompt tokens cached**
  with no cache-control markers sent. Two things survive: the field is read by exactly one thing in the
  tree, a line of `validate`'s output, which is the `includeHistory` shape again; and **a false premise
  that reaches a plan is how the next round starts from the same wrong place**, so the refutation is
  written where the alarm was, including in the memory note that carried it.
- **An error message is full of numbers that mean nothing, and one of them is a *lower* bound.** The
  refusal parser was deliberately narrow — only *labelled* numbers, never the largest integer, because
  a request id would eventually become somebody's context window — and it still answered **1** on
  DeepSeek's real wording, `the valid range of max_tokens is [1, 393216]`, printing `output cap 1`. The
  adversarial tests covered unlabelled numbers and never anticipated a labelled *range*. Found by
  running the command against a real endpoint, not by reading it. `Math.max` over every labelled match
  is what saves it once the range pattern exists.
- **A memory query's *plan* is pinned with a unary `+`, because three SQLite versions disagree and the
  slow one sits between the two fast ones.** `memory_passages_source` indexes `(agent_id, source)`, so
  given `WHERE memory_fts MATCH ? AND p.agent_id = ?` a planner may enter through the agent filter and
  probe the virtual table once per row it finds — `SCAN f VIRTUAL TABLE INDEX 0:=M1`, where the `=` is
  SQLite telling you it is a per-row probe. Measured over 5,000 passages, `:memory:`, same code: 3.51.0
  (bun) **0.7 ms**, 3.51.3 (node 22) **260 ms**, 3.53.3 (node 24) **0.7 ms**. So it is not a version to
  wait out, and the cost is linear in corpus size — it gets worse exactly as an agent remembers more.
  `+p.agent_id` suppresses index use on that one term and pins `SCAN f` on all three. Corollary that
  cost a round: **the plan assertion cannot fail under `bun test`**, because bun already chooses right,
  so the guard also asserts the `+` in the SQL text. A guard that can only go red on the
  `continue-on-error` leg is the "passes with the fix reverted" shape again.
- **A model writes a shell script into an `exec` argument without NLT's `<<<`, and a blank line inside it
  ends the argument — the rest becomes the *reply* and the truncated command still runs.** `consumeLine`
  clears `openKey` on a blank line (deliberately: gluing prose onto the last value is its own bug), so the
  next line has a block open, no open key and no key match, and falls to `closeBlock(); text.push(line)`.
  Measured on the real parser: `command` came back as `python3 <<PY\nimport sys`, the remaining script
  landed in the reply, and **`malformed` was `undefined`** — no repair, no event, exit 0. The truncated
  string is *valid*, so `coerceArgs` raises nothing; the shell sees an unterminated heredoc, reads to EOF
  and executes half the script. The `word:` variant (`try:`, `else:`) is the safe one — it becomes a field
  and earns a repair. Do **not** fix this by tolerating blank lines: the set is not enumerable, which is
  why the backstop exists. Full reproduction in `docs/05-PLAN.md` under *Carried backlog*.
- **`setTimeout` clamps a delay past 2^31−1 ms (24.86 days) to 1 and fires immediately.** Measured on both
  runtimes — bun at 7 ms, node at 3 ms, `TimeoutOverflowWarning` on stderr the only signal. `at` schedules
  are documented to accept ten years, so a raw `setTimeout(dueAt − now)` delivers a 2036 reminder at boot,
  marks the one-shot spent and reports success. Everything armed goes through `min(delay, HORIZON)`. The
  clamp also buys suspend and clock jumps: timers run on libuv's **monotonic** clock, so an NTP step does
  not move an armed one — which is why a firing timer means *re-read the wall clock*, never *this is due*.
- **A due schedule is advanced at dispatch, never at completion — and the in-flight set is not enough.**
  Found live: one `at` schedule ran **twice, 852 ms apart, in one process**, with every piece behaving as
  designed. Advancing after the run left the row due for the whole turn, so `#arm` read a past due time,
  armed a zero delay, woke immediately, found the same row, and *correctly* deferred it — and the deferral
  fired it again on completion. The in-flight set prevents **concurrency**; only advancing the row stops it
  being **due**, and those are different questions. Corollary: this is why there is no `UPDATE … RETURNING`
  claim. The lease already makes one process the only writer per agent, so a claim guards a race that
  cannot happen and introduces one that can — clearing the due time mid-run leaves it NULL forever if the
  process dies, and the schedule stops with nothing reporting it.
- **Jitter must not compound.** The next run is anchored on the **un-jittered** boundary; feeding the
  jittered instant back adds the offset once per fire and measured 16m19s between fires of a 15-minute
  schedule — the exact cumulative drift the design exists to prevent, reintroduced by the mechanism meant
  to spread load. `cron` self-corrects because it recomputes from the expression, so only `every` could
  accumulate, which is precisely why `DueDecision` returns `anchor` for both.
- **DST falls out of walking local calendar fields; it is not coded.** The cron search asks `zone.ts` for
  each candidate's instant, so a spring-forward gap has none and is skipped (Quartz's behaviour — a daily
  02:15 does not fire that day) and a repeated fall-back hour is visited once by a forward walk. Two
  further traps in that module: `hourCycle: "h23"`, because `hour12: false` reports midnight as hour **24**
  on some engines and silently becomes the next day; and the **verification** in `instantFrom` is what
  distinguishes "this local time exists" from "this local time is in a gap" — without it a 02:30 that never
  happened resolves to 01:30 and the schedule fires at the wrong time rather than not at all.
- **The next-occurrence horizon is 1462 days, and 366 is a defect that rejects legal expressions.** From
  March 2026 the next 29 February is in **2028**, so `0 3 29 2 *` returns nothing at a one-year bound — and
  the closest prior art additionally *refuses it at write time* as unsatisfiable. Descend by calendar unit
  rather than counting minutes: measured, that is 0.03 ms against a flat scan's 25.7 ms on the same query.
- **`anchorAt` is the *pending* boundary, never the last one — and whether it has been consumed is an
  argument, not something to infer.** The boot recompute treated it as already fired and asked for the
  occurrence *after* the one still waiting: measured live across two starts, a daily brief went "in 4h"
  → "in 28h" and a leap-year schedule 2028 → 2032, on schedules that had never run. It needs two
  process lifetimes with something pending in between, so no unit test could see it. The paired trap:
  dispatch and boot want *different* answers from the same anchor, and inferring consumption from
  `from >= at` marked an overdue one-shot spent without ever firing it — which is the miss the
  late-fire policy exists to prevent. `decideDue` takes `consumed` because only the caller knows.
- **The store is keyed by agent `id`, so one agent's *load* can destroy another's durable state.** Two
  `milo` directories declared `id: milo`; reconciliation ends with `removeManifestExcept`, so loading
  the sandbox copy — which declares no schedules — deleted the repo copy's row, and the next load
  re-created it with a fresh anchor because `unchanged` requires `existing !== undefined`. Three
  commands against the real pair: `in 3m`, gone, `in 16m`. A 15-minute schedule reloaded every few
  minutes never fires, and nothing reports a fault, because each manifest is *correct about the rows
  it can see*. `source_path` (migration 9) scopes that one delete; `''` is unknown provenance and is
  adoptable once. Two edges worth keeping: a bare ref from the agent's own directory resolves to the
  **sandbox** copy with no ambiguity note, so the agent diagnosing "why hasn't it fired" was the thing
  resetting it; and the note that *does* print elsewhere says "run it from elsewhere", which was the
  destructive advice. `remove` refusing and `listAgents` warning were already recorded — the lesson is
  that a warning is not a guard when the damage is done by an ordinary read-only-looking command.
- **`markFired` records the turn, not the delivery, and `ok` was every surface's answer for a schedule
  that delivered nothing.** `hub.deliver` enqueues; the send happens on a later outbox tick and can
  fail permanently. Measured: fired correctly every 15 minutes, `Bad Request: chat not found` every
  time, and `dispach schedules` printed **`ok just now`** while `err.log` sat at **0 bytes** and
  `daemon status` exited 0. `delivery.failed` was emitted and **nothing anywhere subscribed to it** —
  the boot-warnings empty room again, and `schedules.ts`'s own docstring says the listing exists to
  catch exactly this. The subscription is unconditional rather than behind `startSchedules` (the
  outbox drains under `run` too) and matches on a **run id**, so a report landing after the schedule
  has fired again is discarded instead of blamed on the wrong run. `shared:<key>` sessions carry no
  schedule id and are therefore out of scope — a real limit, stated rather than guessed at.
- **`deliver.to` is not `allowFrom` vocabulary, and Telegram's `@name` addresses a channel only.** A
  private chat has no address but its numeric id — the one inbound messages arrive on. The handle is
  the recognisable form, so copying it across is the obvious move and produces a schedule that fires
  perfectly and reaches nobody. It **warns and never refuses**, because `@somechannel` is legitimate.
  The useful half is not the warning: `schedules --recipients` lists addresses **observed** in the
  sessions table, because a bot cannot ask Telegram for the id behind a handle, so the only
  trustworthy value is one a real message already arrived on. It stays a reader — creating a schedule
  there would be a third writer beside the manifest and the API.
- **An absent row means enabled, and that direction is the safe one.** The alternative is a
  provisioning path that has to remember to write an "on" row, where a forgotten write is an agent
  that is silently unhosted — and `init` would have to know about a table it has no other reason to
  touch. The cost is that "has anybody touched this" and "is this on" are the same question, which
  is why `disabled_at` and `reason` survive an enable: they are the record of what happened, so a row
  that forgot it was ever off cannot answer "why was this down last Tuesday".
- **A backtick inside a SQL comment in a template literal terminates the string.** The error points
  at the line *after* it, so the five minutes go on the wrong statement. Write SQL comments in plain
  prose and keep the code spans in the TypeScript docblock above.
- **Anything held flattened can only be torn down all at once, and `stop()` is the only caller that
  wants that.** The runtime kept `#providers` as one array, so disposing a single agent either left
  its backgrounded `exec` children unreaped — the failure that took a machine to load average 351 —
  or reaped every other agent's with it. The map was already built per agent inside `create`; only
  the copy kept on the class threw the keys away. Same shape one layer over: `ChannelHub.unregister`
  has to stop the **outbox poll loop** as well as the transports, because that loop is a
  `setInterval` scoped to one agent, so after a `replace` there would be two of them draining one
  queue — turning the double-send the idempotency key exists to *survive* into routine. And
  `bus.on` returns an unsubscribe that nothing was holding: harmless while an agent only ever left
  by the process exiting, a leak with a behavioural symptom the moment one can be removed, since a
  replaced agent's old plugin watcher goes on observing the new one's turns. The guard for the whole
  class is one test: adopt and dispose in a loop, then assert nothing is bigger than it started.
- **A closure that reads the array a constructor was handed reads the set that existed at boot.**
  Both of the `Scheduler`'s agent lookups did, so an adopted agent's schedules were never in the due
  query and a disposed agent's still were — a throw arriving on a timer with nobody watching. Read
  the *runtime's own map* (`runtime.all()`), lazily, which is the same trick the team `handoff`
  getter already uses and needs the same explicit type annotation to break the inference cycle.
  Reconciling a row is also not enough to make it fire: `#arm` sleeps until the soonest due time it
  knew about when it last looked, up to `SCHEDULER_HORIZON_MS` (30 s), so anything that writes a schedule calls
  `scheduler.changed()`.
- **`#started` is a precondition, not just a flag `start()` sets.** `ChannelHub.startAgent` was
  extracted from `start()`'s loop so an agent adopted into a running server takes the same path a
  booted one does — and without re-checking the flag it also started channels for an agent adopted
  into a `run`-mode runtime, opening a Telegram long-poll nobody asked for. That is the exact
  surprise `startChannels` exists to prevent, and the reason a one-shot `run --input` would then
  hang on exit.
- **A state a client cannot act on must not displace one it can.** `ChannelStatus` gained
  `needs_input` before anything produces it, because `status` is a **string on the wire** and adding
  a member is additive inside `v: 1` while changing the field to an object is not — so the
  structured half rides beside it as `input?: {kind, payload, issuedAt, expiresAt?}` rather than
  turning four payload-free states into wrappers. The cost of that shape is that `needs_input` with
  no `input` is *expressible*: `ChannelHost.status` is overloaded so TypeScript refuses it, and the
  hub refuses it again for a JavaScript plugin — **keeping the previous state**, because recording it
  would turn a channel that is waiting into one that looks broken, which is worse than the plugin's
  own bug. Three things that are easy to get wrong around it. The payload is **stored** and returned
  by `statusOf`, or a page that opens after the QR was issued holds a state it cannot act on with
  the bytes gone — and a field the runtime has and does not hand back is one a client can only learn
  by having been subscribed at the right moment. `issuedAt` is the runtime's and is **required**,
  since WhatsApp rotates its QR about every 20 seconds and a code nobody can tell is expired reads
  as a broken scanner rather than an old picture. And `kind` has one member, because a second with no
  producer is dead vocabulary while a reader needs an unknown-kind branch regardless.
- **Anything in an agent's directory is opened through `AgentFiles`, never `node:fs`** (21.55):
  `agent.files`, `loaded.files` or `context.files`. Under `confine` a command can replace any file it
  can write with a link to another agent's, and the runtime is not confined. A `catch` that treats an
  unreadable file as missing must rethrow or report `isLinkRefusal(error)`, or the refusal becomes a
  silently empty file. Never open the path `real()` returns with `node:fs`: the link can change in
  between. Under Node, async `readFile` on a folder descriptor returns empty text where Bun fails with
  `EISDIR`, so only the Node run catches that. SQLite opens the store by path, which is why the store
  must stay outside a confined agent's directory.
- **Only deny rules get the extra readings of a command** (21.57). A new launcher belongs in
  `STARTERS` (deny only); adding it to `LAUNCHERS` changes what allow rules cover. Deny readings come
  from the quote-aware `commandsIn`, with the old split as the fallback when quotes do not pair. Deny
  matching is linear (`inOrder`); turned back into a regex, `**/*.pem` on a 10,000-character path took
  68 seconds.
- **The hardline floor reads commands more strictly than a deny rule, because nobody can lower it** (21.59).
  A wrong deny reading refuses something the person can fix by editing their rule; a wrong floor reading
  cannot be fixed by anyone. So `floorOf` uses only the quote-aware `commandsIn`, never
  the naive split, skips comments and heredoc bodies, and tracks `HOME` the script sets. Every change there
  is checked in bash (`echo RAN` in place of `rm`) against both lists: bypasses that must be floored and
  their nearest neighbours that must not be. Four review rounds each found a false positive the round before
  had added.
