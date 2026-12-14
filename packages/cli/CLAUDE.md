# CLAUDE.md — packages/cli

Gotchas specific to the CLI and TUI (`packages/cli`). Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

- **Ink redraws its whole dynamic tree every frame, and chat no longer has a `<Static>` to escape
  into.** `<Static>` writes a node once and never touches it again, so history used to cost nothing —
  but it appends to the *scrollback*, and the alternate buffer is wiped on leave with a scrollbar that
  reaches nothing, so the two cannot both be true. The chat transcript is a buffer of rows we own with
  a window over it (`lib/scroll.ts`), which puts it back in the redrawn tree; `MAX_TRANSCRIPT_ITEMS`
  is what bounds that and is load-bearing rather than prudent — it was described here as existing for
  three phases before it did. `<Static>` is still right for the wizard and the picker, which do not
  take the screen. The unit is a **row, not an item** for an *offset* — an item-indexed one pages over
  a forty-row reply in one keystroke and lands on the question before it — and an **item** for the
  cap, because the reducer that owns the buffer is pure and a row count needs the terminal width.
- **Eviction is gated on `pinned`, and the gate is the whole feature.** Rows are addressed by position,
  so dropping any from the front shifts every offset below them: a reader parked twelve turns back keeps
  their offset and silently starts reading different text, which is the "looks live and is not" failure
  `pinned` was introduced to prevent — strictly worse than the slow growth it fixes. So `trim` is an
  *action* the layer holding that flag dispatches, never something `append` does on its own, and the
  reducer returns **identical state** when there is nothing to do so the caller can ask on every change
  without checking first. Its dependency on `state.items.length` is a trigger the body never reads, and
  the lint rule offers to delete it — taking that offer enforces the cap once at mount and never again,
  which lints clean and does nothing.
- **Whoever owns a bounded window wraps the text itself, and every piece of chrome reports its height.**
  `visualRows` counted rows by dividing the character count by the width; Ink breaks at spaces, so 240
  characters at 80 columns is **four** rows drawn and three counted — every cap built on that division
  was short, and short by a row on the alternate screen is a frame taller than the terminal, which
  scrolls the buffer and leaves the status line halfway up the display. So `wrapText` decides the rows
  and each renders `wrap="truncate"`. `lib/chat-frame.ts` sums the chrome and spends one further row as
  a margin, in the direction that cannot be seen: an underestimate is a blank line, an overestimate is
  corruption. It restates each component's geometry, so **every function is asserted against the line
  count of a real render** — deriving it from a render is not available, because the layout has to be
  decided before anything is drawn.
- **A height check at one width is a height check that passes at one width.** The first real overflow
  was the status line, which had no `wrap="truncate"`: at 80 columns `ready · deepseek-v4-pro ·
  live:two · last 2369 prompt · 119 output · 3180 ms · ^C twice to leave · /exit` wrapped onto a second
  row, and at 100 columns it fit and nothing looked wrong. The App height test loops over widths for
  that reason, and a status line is the one thing that must never change height, because everything
  else is laid out against it.
- **`pinned` is a flag, not a comparison against the bottom.** Deriving "follow the tail only when
  already at the tail" from the offset looks equivalent and is not: the instant a row is appended the
  old offset *is* one short of the bottom, so a reader who deliberately scrolled up one row gets yanked
  back down. And scrolling back down to the bottom re-**pins** rather than parking there — parking
  looks identical and then quietly stops updating, which is a session that appears live and is not.
- **`^U` and `^D` are not the scroll keys, whatever the shell habit says.** Both are taken by the
  editor, both are documented, and both are reached by muscle memory — a scroll key that silently
  deleted half a message is a worse bug than no scroll key. Paging is PgUp/PgDn, a row is ⌥↑/⌥↓, the
  ends are ⌥PgUp/⌥PgDn, `esc` returns to the newest reply. Relatedly, an idle `^C` **arms** rather than
  exiting: the alternate buffer is discarded on leave, so one reflexive press during a long reply would
  throw the visible conversation away. `keymap.ts` decides; only the expiry clock lives in the component.
- **A probe that writes a whole line in one call is testing the paste path.** Ink delivers `"/help\r"`
  written in a single `os.write` as one input chunk with no `return` flag, which the keymap reads as a
  paste — and a paste *composes* rather than sends, deliberately. The first pty run of the full-screen
  session reported `/help` as broken when the buffer read `/help/help`: two pastes, no submit, working
  exactly as designed. Type keystroke by keystroke when driving the composer.
- **A question asked mid-turn on the plain path reads from the REPL's own lines, never from a second reader.**
  A second `readline` on stdin takes the `y` *and* leaves it queued as the next message, so the REPL loop pulls
  an iterator by hand and `readLine` shares it. In the Ink chat, a frame can show the approval card before the
  passive effect that attaches its `useInput` has run, so a test that presses a key after `settle(0)` presses
  it into nothing — `approvalcard.test.tsx` settles 30 ms, and the bell assertion was the first to show it.
- **Every surface reads keys through `hooks/useKeys`, never Ink's `useInput`.** While the kitty protocol's
  `reportEventTypes` was negotiated, Ink passed every release through and only the chat's keymap dropped it: the
  wizard, the pickers, the settings editor and the approval card moved two rows per arrow and typed each letter
  twice in kitty, Ghostty and WezTerm, and never in Terminal.app, which is why it read as "weird" rather than as a
  bug. We no longer ask for releases (decision 21.32) and the hook still drops one, for a terminal that sends it
  unasked. `use-keys.test.tsx` refuses a direct `useInput` in any component but `KeyProbe`, which shows releases on
  purpose, and `key-matrix.test.tsx` goes red on every surface when the drop is removed.
- **A log follower is polled, follows both streams, and must notice a file getting *shorter*.**
  `--truncate` empties a service log **in place** — launchd holds the descriptor, so deleting it leaves
  output flowing into a deleted inode — and an offset carried across that means never printing another
  line and never explaining why. `fs.watch` on macOS reports another process's appends unreliably, so
  polling is the honest choice: a follower that misses the line somebody is waiting for is worse than one
  300 ms late. Both streams, because a sender refused by `allowFrom` is the runtime working as configured
  and therefore goes to *stdout*, never to the failure path — the same reason `status` reads both. The
  blind spot is a rewrite to exactly the same byte count, which is asserted by a test rather than hidden.
- **A pane runs a child to completion, so it must refuse a command that never finishes.** `/daemon logs
  --follow` would spin until the 30-second timeout and then report being killed. Dropping the flag and
  returning the tail is worse: it looks like a following command that stopped immediately. `paneRefusal`
  reads the command's **own spec**, so a second `follow` flag is covered with nothing to remember.
- **A measurement of zero is unknown, and `?? fallback` does not cover it.** A pty reports a width of 0 —
  recorded beside `FALLBACK_COLUMNS`, handled in `useTerminalSize` from the start, and *not* handled in
  `screenColumns`, so a caller passing a stream's own measurement clamped to the 40-column floor and laid
  its rows out for half the terminal. Found in a capture rather than by reading: the session picker's rows
  came out **43 characters wide on an 80-column screen**, uniformly, which reads as a design choice.
- **A key that gets typed back has no confusable symbols in it.** A session key is `local:` plus six
  base-32 symbols with `i`, `l`, `o` and `u` removed, because `local:1i0o` is one nobody transcribes
  reliably off a screen. Exactly 32 symbols also divides a byte's low five bits — an alphabet that does not
  divide evenly makes its first symbols likelier than its last, so collisions become more likely than the
  arithmetic claims. A timestamp was the alternative and lost: `sessions` already sorts by
  `lastActivityAt`, so the ordering it carries is information the listing has and the key does not need.
- **A transcript cannot be re-keyed in place, so switching conversation rebuilds.** `useReducer`'s initial
  state seeds only on mount. `/restart` already tears a mount down and reopens, so `/sessions` reaches the
  loop the same way and carries the draft across — measured at 19 ms, and the rebuild re-reads the store,
  which is what moving conversations wants anyway. The banner's `restarted` boolean had to become a
  three-valued `reopened`: the restart note is about configuration and would be a lie about a switch.
- **A wordmark is rendered from `BRAND.name`, never written down.** An ASCII wordmark *is* a brand string,
  so a literal one is the largest hard-rule-3 violation available and a rename stops being one commit. One
  5×5 glyph table (the researched floor for a legible Latin glyph without anti-aliasing) renders four
  tiers, and the degradation is mandatory rather than polish — the big figlet faces pass 120 columns on a
  nine-letter word and this CLI's floor is 40. Two non-obvious details: half-blocks are what make the
  compact tier read as type, because one cell per pixel renders a 5×5 glyph tall and thin (a cell is
  roughly 1:2); and the odd fifth row pairs with a blank at the **top**, since padding the bottom leaves
  every baseline a thin `▀` while padding the top makes it a full `█`, and caps want to be bottom-heavy.
- **A resumed conversation is painted now, and the banner's message count is what made the old behaviour
  indefensible.** The chat used to render no stored history at all — the messages reached the *model*, not
  the screen — so `session local:3c2dc5 · 17 message(s)` sat above a **blank screen** and the only honest
  reading was that something had been lost. `seedHistory` seeds the transcript from `agent.history()`;
  prose only, no turn statistics (they were true of a process that has exited), rich path only, because
  `--plain` must match a pipe byte for byte. `freshSession` is still passed by `run` — it is the only
  layer that knows whether the key it resolved was generated — but it is no longer the only signal, since
  `landing` also tests for a `user` item and that is now true of anything resumed.
- **A value flag's bare form is declared per flag, because its safety is a fact about the field.** The
  parser consumes the next token unconditionally, dash or not, since `--input -5` is the text "-5".
  `FlagSpec.bare` inverts that for one flag — a session key cannot start with a dash — and a global
  inversion would make a real message unsendable. `--session=` stays refused: an explicit `=` with nothing
  after it is a typo, and keeping that error is what makes the bare form read as intent.
- **Nothing on a shared CLI path may import Ink or React.** They cost ~170-210 ms under Node,
  more than the entire runtime of `validate --json`. A structural test enforces it.
- **`--plain` at a terminal must produce exactly what a pipe produces.** That is why the
  terminal restore fires only when the rich path has dirtied the terminal.
- **Boot warnings are read off the agent, never caught on the bus.** `Runtime.create` emits
  `agent.warning` during boot, which finishes before any command subscribes — so a trimmed catalogue
  and a provider-declared-trusted tool had been landing in an empty room since they were written. The
  banner reads `agent.warnings` and `agent.tools.warnings` directly. Anything true for the whole
  session belongs where a person still sees it after scrolling.
- **`init` must generate what the current phase actually supports.** It shipped a manifest with no
  `system` provider, no `policy` block, and `untrusted.onMutate` commented under a "Phase 3.6" heading
  for something that already existed — so the only way to reach shell access was to know the field
  names already. A generated file that hides its own options is not doing the job it exists for.
  `--system none|read|write|full` is the flag (`full` with `mode: ask` by default since 21.34); the generated `policy.allow` entries are what stop a
  fresh agent reading one file and then refusing to save a note for the rest of the turn.
- **`config` is the person's editor and nothing in it is floored.** The agent's floor exists because an
  agent that could widen its inbound gate could be *talked into* it by the message it is reading;
  `config_set` sits in `policy.allow` on a real manifest, so the write gate would not stop that. A
  person at a terminal is not that threat, and refusing them is what left the fields decision 11.29
  *reserves* for them — `allowFrom`, `server.host`, `server.tokenEnv`, `writeRoots` — with the worst
  ergonomics in the system. Two edits are confirmed rather than refused, and only two: `onMutate:
  confirm` is silent because it **tightens** the gate, the same asymmetry the agent's floor has.
- **A secret is prompted, never taken from an argument or a pipe.** An argument lands in shell history
  *and* in `ps`, readable by every local process for the call's lifetime — the exposure `renderPlist`
  throws to prevent, and short-lived does not change it. Not a TTY returns nothing rather than reading a
  pipe, so CI is told instead of a secret arriving unaudited. readline cannot do it (suppressing its
  echo means overwriting a private method, which needs a forbidden cast), so the bytes are read directly
  — raw mode restored in a `finally`, because returning with it on leaves the next shell unable to echo
  and reads as a hung terminal. Drop **whole** escape sequences: `[A` left in a value nobody can see is
  worse than three characters, because it looks like nothing happened.
- **The pane's manifest position comes from the command's own spec, and a typed slash command uses the
  palette's dispatch.** Two hand-kept lists, both wrong. `NO_MANIFEST` omitted `soul` (so `/soul
  distill` ran as `soul <manifestPath> distill` and the action became a path — broken for as long as it
  has been offered) and *included* `agents` (which takes a manifest first, so it ran with none); it also
  cannot express `config` and `memory`, where the manifest is positional **1**. And
  `resolveSessionCommand(text)` was called with no `offered` list, so no CLI command resolved when typed
  with arguments: the palette ran `/config` and typing `/config get model.main.id` spent a model turn
  instead. Both derived now. `dispatch`'s own comment already said it was "shared so the two cannot
  diverge" — only one of the two reached it.
- **`ambientEnv` is not "the agent's environment", and using it as one makes a surface lie.** It layers
  the *cwd*'s `.env` against an agent's — demoting a colliding variable so a project checkout cannot
  silently change which model a sandbox agent runs on — and returns `process.env` unchanged when nothing
  is in tension. It never *adds* the file beside the manifest; `loadManifest` does that through
  `layeredEnv`. Asked "is this set", it reported a token missing that plainly was not, and put `(not
  set)` on an editor row immediately after somebody set it. `lib/config-env.ts` is the honest version.
  The comment claiming the layered behaviour was written *before* the code that would have provided it,
  which is the transferable half.
- **`LineCursor` without `columns` truncates, and its own docstring says so — `TextField` never passed
  it.** So in the settings editor a value longer than the terminal was clipped at the right edge with
  the caret *past* the clip: you could not see what you were typing, and `tools.pinned` is 92 characters
  in a generated manifest, which makes it the first long value anybody opens. The wizard escaped it
  because a **bordered box bounds its text whatever the field passes** — and that distinction is the
  transferable part: `Prompt` passed `columns`, `TextField` did not, and only the caller drawing into an
  unbordered column was broken.
- **A field that owns the screen should use it.** `FIELD_ROWS` is sized for a field sharing a box with
  other content; the settings editor's editing view draws a description, the field and a hint and nothing
  else, so bounding it at three rows made a 140-character value scroll while two-thirds of the terminal
  sat empty — a self-inflicted version of the bug being fixed. And naming the old value in the hint
  (`esc keeps …`) is useful for a scalar and becomes a truncated second copy of the line above it for a
  list, in the one row that should say which keys do what.
- **A prop that bounds a list is a ceiling; the terminal wins.** Handing the editor `MAX_SCREEN_ROWS` as
  its window put the whole list on a 30-row terminal — one row too many, so Ink's own output scrolled
  the buffer and the first block, the cursor and the footer went off the top with nothing saying so. An
  overflowing frame is corruption, not a scrollbar; clamp against the measured rows, which is the line
  `SkillBrowser` already had. And the slack goes **below** a long list: bottom-anchoring reads as a menu
  for a dozen short rows and starts twenty-plus settings mid-screen under eight blank ones.
- **A field consumed by one of two renderers looks consumed from the type and is silent in the other.**
  `Screen` puts `ScreenHeader.summary` on its own dim line; `titleLine`, the one-line variant every pane
  uses, dropped it — so the conversation switcher passed "pick a conversation" and the settings editor
  "settings", and neither had ever appeared. Not dead vocabulary, which is what makes it hard to see.
- **A surface that mounts Ink refuses a non-terminal.** `config edit` did not, and without a tty it wrote
  the alternate-screen escape **into a pipe** while Ink's own raw-mode error left the command exiting
  **0** — hard rule 8, from inside a command whose whole job is being careful. `resolveModeFromProcess`
  is the question `browse` and `init` already ask. Name the alternative in the refusal: "needs a
  terminal" on its own is a dead end for the scripted case.
- **`--system none` still names the provider and pins the config pair.** With nothing pinned there is
  no provider, so `available()` never runs and the agent cannot even tell you the file tools exist —
  it says "I don't have a tool that touches your file system" and, asked to enable one, that its
  tools are fixed at startup. Both true, both useless. `none` means no *file or shell* access, never
  "cannot read or change its own settings".
- **`/restart` exists because an agent's settings are fixed for its lifetime.** The catalogue resolves
  once and slot 1 renders once, on purpose — so `config_set` cannot take effect in the session that
  called it, and `manifest_changed` says so. `runCommand` loops over `Runtime.create`; renderers return
  a `RESTART` symbol rather than a magic exit code.
- **Sandbox paths come from `cli/src/lib/sandbox.ts` and nowhere else.** `~/<BRAND.stateDir>` with
  a `<ENVPREFIX>HOME` override — tests point that at a tmpdir and never touch real HOME. Discovery
  uses `readManifestHeader`, never `loadManifest`: loading checks that key env vars are set, so a
  picker built on it fails exactly when it is needed most. Ref resolution is filesystem-first
  (git's pathspec rule); a bare name shadowed by a cwd entry prints a note instead of silently
  running the wrong agent — which happened in the first live test.
- **The chat banner lives INSIDE `<Static>` as a `banner` role item.** A sibling rendered above
  the transcript sits in Ink's dynamic region, which draws *below* Static output and redraws
  every frame. The plain path writes banner lines directly and never calls `seed`, which is what
  keeps plain output byte-identical.
- **`ink-testing-library` is a declared devDependency and every component has a frame test.** It sat
  unused from the commit that introduced Ink, which is why the paint was reported as unverifiable for
  three phases — wrong on both halves. A reducer test and a frame test are different claims: `rows.ts`
  was asserted as strings and correct while the rendered list wrapped at 40 columns, because nothing
  read a finished line. Use `test/helpers/frame.tsx`, not the library's `render` — its fake stdout
  hardcodes `columns` to 100, has no `rows` and emits no `resize`. Measure width in **code points**;
  `awk` counts bytes and reported 69 overlong lines where there were none. A boundaries test fails when
  a component arrives with no test, and it caught a real cursor bug within the hour.
- **Mount before you wait.** `browse.ts` fetched the catalogue at line 197 and mounted Ink at 249, so
  the twenty-second clone, its progress and the install report were all `process.stdout.write` — four
  of five phases of the command in plain text, which is what "why do you keep dropping out of the TUI"
  was about. termheat's `App.tsx` is the shape: mount, then `useEffect` → load, spinner inside the
  frame. And progress reaches the screen through a **callback**, never stdout, because writing to
  stdout while Ink owns the frame paints over it.
- **Ink's kitty keyboard protocol is opt-in, and not opting in is why `⌥r` typed `®` for nine rounds.**
  Without it `⌥` depends on a terminal setting that is off by default in Warp, so the composed character arrives,
  and `cmd` cannot be expressed at all. `negotiateKeyboard()` is one call site because it also registers the pop:
  Ink withdraws the protocol on unmount and cannot on a signal. It asks for `disambiguateEscapeCodes` **only**.
  Under Ink 7 `reportEventTypes` was needed too, because Ink's kitty branch required the `:eventType` field and
  read `CSI 1;9D` on its legacy path as `meta`, so cmd+← word-moved like ⌥←; Warp omitted the field anyway, and
  `lib/csi.ts` corrected the modifier from the raw bytes. Ink 8 makes the field optional (`parse-keypress.js:129`)
  and drops terminal replies itself, so the flag, the correction and `isTerminalReply` are gone (decision 21.32).
  The flag's cost had outlived its reason: it is what made kitty-family terminals send a release for every key.
  The pty matrix asserts the pushed bytes are `CSI > 1 u`, so asking for it again is a red test.
- **`useInput` cannot tell you what the terminal sent, so a byte probe taps stdin.** For a special key Ink
  reports `input: ""` with flags set, so `keys`, built to print bytes, printed an **empty byte row for every arrow,
  Home and cmd chord**, which is exactly the set it exists to diagnose. Found by driving it under a pty. The tap is
  drained and joined per keystroke, because a chunk is not a keystroke: a key can split across two chunks, and a
  reply Ink swallowed has no keystroke of its own. The protocol line reports **evidence** (a `super` key, or a
  `CSI … u` in the bytes) and says "requested, unproven" until one arrives rather than defaulting to a verdict.
- **The ⌥ chords had no drift test while the ^ chords had one in both directions, and that asymmetry is how
  a documented binding rots.** `DOCUMENTED_CTRL_LETTERS` has walked every `^X` through `keyToIntent` since
  Phase 2; nothing walked `⌥`, so `⌥r` being documented, bound, handled and dead was invisible to 1,000
  passing tests. Adding the arm found two things at once: `⌥([A-Za-z])` extracts a phantom `⌥p` from
  `⌥PgUp`, so the class has to be lowercase-with-nothing-following; and `b`/`f` are honoured-but-undocumented
  because they are the `ESC b`/`ESC f` *spellings* of `⌥←`/`⌥→` — an encoding, not a binding — so they are
  exempted **by name** rather than by loosening the check.
- **A selection is anchor-plus-cursor, and a row is painted as runs.** A `{start, end}` pair cannot say
  which end is moving, so extending left past the anchor and back collapses to the wrong side. `anchor` is
  `number | undefined` rather than optional for the same reason `search` is — an optional field cannot be
  *cleared* by assignment under `exactOptionalPropertyTypes`, and this is cleared on every unshifted key.
  One `extend` intent carries the motion instead of ten shifted twins, and the reducer applies it through
  the same code the plain chord uses, so the two can never disagree about where the cursor lands. Three
  orderings are load-bearing and each was a bug first: the shift branch must precede the cmd/ctrl/option
  blocks, because each matches its own modifier without consulting shift (`cmd+shift+←` is `CSI 1;10D`);
  an edit replacing a selection must delete the range and **return** for ⌫/⌦, or backspace eats the
  selection *and then another character*; and `shiftMotion` reads flags only, never `input`, since `⌥←`'s
  `ESC b` spelling arrives shifted as `ESC B` and matching a capital is how `shift+B` starts selecting.
  Rendering splits into runs rather than slices because the caret can sit *inside* the selection — two
  overlapping slice ranges make the caret vanish — and the highlight is a `backgroundColor`, not
  `inverse`, which would cancel against the caret and read as several highlights across coloured roles.
  `ComposerRow` offsets are **buffer-absolute**: `wrapRows` reports them per line, and line-relative ones
  highlight the wrong text on every line after the first.
- **`wrap.ts` measures columns, and the test that had to invert is the proof.** It counted code points, so
  `"👍".repeat(10)` measured 10 and drew 20 — and the suite asserted that as correct for three phases. Every
  cap built on it was short, and short by a row on the alternate screen is a frame taller than the terminal.
  `lib/width.ts` is a range table, not a dependency, and it is honest about being per **code point**: a
  grapheme cluster is summed, so a flag emoji over-measures — which wraps early, the only safe direction.
  The long-word cut advances by columns rather than cells, because a cut inside a double-width character is
  half a glyph nothing can draw.
- **Mouse selection is in *buffer* coordinates, and that is the whole reason it is small.** The reference CLI
  works in screen coordinates against a viewport grid and spends ~40% of its selection state surviving that
  — accumulators for rows that scrolled out mid-drag, parallel soft-wrap bitmaps, clamp debt. We never lose
  the text, so `{row, column}` into the row buffer needs none of it: scrolling moves the window and not the
  selection, and a copy is a substring of data still in hand. What it *did* need is provenance on the row —
  `lead` so a copy never contains the `› ` we added, `continuation` so a wrapped paragraph rejoins into its
  source line — both known at construction and **not** recoverable afterwards. Mode **1002** is the enabling
  change: without motion-while-held a drag is never reported, so selection was unreachable rather than
  merely off. A selection is *cleared* by eviction, never re-keyed: rows are addressed by position, so a
  trim would slide the highlight onto different text. And the release derives its range from its own report,
  not from the closure's state, which on a fast drag is one motion behind.
- **A key chord is verified against a real terminal, never against the parser.** Ink reporting *a* key
  says nothing about the bytes a terminal sent, and most chords have two spellings — ⌥← is `input "b" +
  meta` in Apple Terminal and `leftArrow + meta` in iTerm2; honour both. Two measured facts that cost a
  debugging round each: Ink holds a **lone ESC for 20 ms** before committing it
  (`ink/build/components/App.js:45`), so a test reading the frame immediately sees escape silently
  dropped and it looks like a component ignoring the key; and Ink already parses kitty's `CSI 13;2u`
  into `return + shift`, which is the whole reason shift+⏎ works after `terminal-setup` with no runtime
  change.
- **A cursor that runs out of list stays put; it never lands on an unselectable row.** `skipUnselectable`
  fell through to returning its own already-moved parameter, so ↑ on the first skill parked the cursor on
  the source heading where space and enter did nothing — and a heading draws no cursor, so the pointer
  disappeared from the list entirely. Walk in the direction of travel, then reverse, then stay; and read
  the direction off the **indices**, not the kind of move, because `first` travels backwards to row 0 and
  must then search forwards.
- **A `<Box>` inside a `<Text>` renders nothing at all — no error, an empty frame.** `LineCursor` became
  multi-line and therefore returns a `Box`; `TextField` still wrapped it in a `Text`, and the whole
  wizard field went blank. Only a frame test sees this. The related rule: a prompt glyph belongs in
  `LineCursor`'s `gutter`, not beside it, or the second line of a message starts one column left of the
  first and reads as a separate message.
- **The paste handler composes; it does not send.** Submitting every line in the chunk was right while
  the buffer was single-line, and became the bug multi-line exists to remove: a twelve-line block
  arrived as twelve messages, each conditioned on the last and none editable. When a data structure
  gains a capability, re-read the handlers that existed to work around its absence.
- **A module imported both statically and dynamically produces a bundle that will not parse.** `bun build
  --splitting` emits its exports twice — `SyntaxError: Duplicate export of 'browseCommand'`, and again for
  `SkillBrowser` twenty minutes later — and **`bun test` passes straight through it, because tests import
  source and the failure is in the bundle.** Splitting is not droppable: it is what keeps `import("ink")`
  off the startup path. So `boundaries.test.ts` bans the mixing from the source text (`import type` is
  exempt — erased, no edge), and `bundle.test.ts` starts the binary. Both are needed: the binary test
  cannot reach the rich-path chunks, which is the whole point of the lazy boundary. **Run the built
  binary after any change to how a module is imported.**
- **A view never mounts itself and never calls `useApp().exit()`.** It reports through `onDone`; the host
  unmounts (a command) or closes the pane (the chat). And `focused` gates its `useInput`, because Ink
  fires **every** active hook — a pane over a live prompt otherwise has two surfaces reading one
  keystroke, which is not a rendering bug but a wrong action.
- **A pane runs a command as a child process; it never borrows stdout.** Ink owns stdout while a session
  is mounted and writes a frame on every render, so swapping `process.stdout.write` for a collector means
  a frame lands in the collector instead of on screen — silently, intermittently, depending on timing.
  Pass the manifest path explicitly: a child resolves whichever agent the *cwd* suggests otherwise, which
  is a different agent and does not look wrong in the output.
- **`inSession` is required on every `CommandSpec`, and that is the point.** The palette is generated from
  `COMMANDS`, so a flag added to the CLI reaches the TUI with nothing to remember. A command that must not
  run in a session — `stop` would stop the session it was typed into — declares `hidden`. Keeping it out
  by omission from a second hand-written list is the drift `session-commands.ts` exists to end.
- **A slash command takes arguments only after a token that is *exactly* a known command.** The narrow
  lone-word rule still decides everything it can, because `/etc/passwd is world-readable` and `and/or` are
  things people say to an agent. The cost is that `/skils validate` is prose rather than a refusal — the
  cheaper of the two errors, and a mistyped *lone* command is still refused with a suggestion.
- **New CLI surfaces use the TUI kit and the pure-reducer grain.** Tokens/glyphs in
  `lib/theme.ts` (a literal colour name in a component is a review failure), components in
  `components/` are controlled and never call `useInput` — one `useInput` per screen root over a
  pure keymap (`keymap.ts`) and reducer (`lib/wizard.ts`, `lib/select.ts`). Screen roots mount
  via literal `import("ink")` only; boundaries tests enforce all of it.
- **The workspace templates exist twice, and the examples directory is the source.** `init`
  scaffolds from constants embedded in `cli/src/lib/templates.ts` because an installed binary has
  no `examples/` to read; `examples/workspace-template/` is the human-edited original, and
  `cli/test/templates.test.ts` fails on any byte difference. Editing either copy alone is a red
  CI run, not a silent divergence — update both, examples first.
- **`tools --warm` asks the providers with no cache for their slugs too.** They have nothing to fetch,
  but they still answer for `exec` and `file_read` — and without asking, the missing-slug report blames
  every system tool in `pinned` for not being in Composio's catalogue. With several providers the
  question is whether *some* provider has the slug, never whether each one does.
- **Naming a provider is what makes `available()` run, so a provider left commented out is a
  capability the model cannot know it lacks.** Decision 4.53 established this for `system` and it had
  to be learned again for `web`: with the block commented, an agent asked whether it could search the
  web answered that the only route was shell access and `curl` — true of its catalogue, false of the
  runtime, and the worse of the two answers. `init` now names both providers with nothing pinned.
  Pinning would be a grant; naming is only honesty about what exists.
- **The ambient environment beats the `.env` beside the manifest, and now says so.** The layering is
  deliberate — an operator's export has to win, or a container cannot configure the agent it runs —
  but it silently changed which model a sandbox agent ran on, because the binary was launched from a
  project checkout whose own `.env` set `MODEL_ID`. The banner reported the model in use, which is
  correct and useless to someone who has just written a different one two minutes earlier. This
  contamination was already recorded as a *test* hazard, which is exactly how it stayed invisible as a
  runtime one: a hazard filed under "tests" is a hazard nobody looks for in production.
- **Precedence is export → the agent's own `.env` → a `.env` in the cwd, and the last step is CLI
  policy.** `cli/lib/ambient.ts` demotes a cwd variable before core sees an environment at all; core's
  "real environment wins" is untouched, because an embedder's container must keep winning with none of
  this. It was reported twice before being fixed, which is the lesson: a warning explained the
  surprise and did not remove it. The known wrong case — an export byte-identical to the cwd file's
  value, indistinguishable from inside the process — is documented in the module.
- **Every capability the runtime has is in the generated file, named and live; it is no longer a question
  in `init`.** It was a question in every case from the web provider (a standing directive from Moeen) to
  Phase 46, when the approval card made the up-front question redundant: a risky command is agreed to when
  it happens, so `system`, `approvals`, `web`, `composio`, `telegram`, `whatsapp`, `skills`, `daemon` and
  `dirChoice` left `STEP_ORDER` and take `INIT_DEFAULTS` in `complete()` (decision 21.34). What still holds
  from the directive: a capability reachable only by someone who already knows the field names is a
  capability the generated file is hiding, so a new provider gets a flag, a default and a live block, never a
  commented one. A sub-step whose parent a flag can set stays in `STEP_ORDER`, or `--telegram connected`
  writes a bot with no token. The history below is why each one exists. `fetch` and `search`
  are separate answers because their costs differ: one needs no account anywhere, the other needs a
  third-party key. When a new provider lands, it gets a flag, an `INIT_DEFAULTS` entry and a
  live block — not a commented one. `knowledge:` was the third capability caught by
  this and needed no question at all: its note read "create ./knowledge first", which was **true** —
  `loadKnowledge` throws on a missing directory — so the fix is scaffolding `knowledge/.keep` beside
  `skills/.keep` and writing the block live, exactly as skills and memory already do. Not every hidden
  capability wants a question; a switch that is off wants to *exist*. The trap that decides the shape:
  every `*.md` under `knowledge/` is an entry and must declare frontmatter `keywords`, so a `README.md`
  explaining how to author one **fails the load it was written to help with** — the guidance goes in the
  manifest comments, which nothing scans. `schedules` is the fourth, and the first to be *withdrawn*: it
  shipped as a question and was removed after use (Moeen, 2026-08-27), because nobody knows they want a
  schedule at minute two of setting an agent up — they want one three days later, by which point the
  route is `config_set` from a conversation or the block already commented in the file. The flag stays,
  the step does not, and `InitAnswers.schedules` is defaulted **in `complete()`**, which is where the
  comment about `apiKeyEnv` already explains why: a question removed without moving its default is how
  `init` once generated agents with no key configuration at all.
- **Only secrets go through `${VAR}`; a generated manifest writes the model id and base URL
  literally.** A model name is not a secret, and hard rule 10 governs secrets. Behind a variable the
  id cost three things: `readManifestHeader` does not expand — deliberately, so a listing never needs
  credentials — so every sandbox agent listed as `${MODEL_ID}` and the picker could not tell two
  apart; any `.env` on the machine changed the model *and* the resolved `contextWindow`, `thinking`
  and `promptStyle`, all derived from the id; and `validate` checked whichever agent the environment
  described. Expansion still works — it is just not what a generated file should reach for when the
  value is a fact about that agent. Corollary: **before putting a field behind a variable, check
  whether anything reads it unexpanded.**
  The exception is `examples/minimal`, which keeps `${MODEL_ID}` because demonstrating one manifest
  against four endpoints *is* its purpose — and it says so in the file. Read the cost from the other
  side too: with a literal, `MODEL_ID=x <binary> run` overrides nothing, which is exactly the
  no-silent-drift property and is why there is no ad-hoc override for a real agent.
- **Reasoning streams to the screen by default when `capabilities.thinking !== "none"`.** Opt-in was
  wrong: it made a reasoning model look hung for thirty seconds while the only available signal was
  being generated and discarded. Resolved once in `run.ts` and narrowed to a required boolean on
  `Wired`, so no renderer decides it a second time.
- **`editorRows` emitted a heading when the block *changed*, which `renderSettings` documents as the
  wrong thing and had already fixed for itself.** The person-only rows sit at the end of `SETTINGS`,
  so `server.host`/`server.tokenEnv` were a second `server` section all along — invisible until a row
  was inserted between them and `server.port`, at which point the settings editor drew two `server`
  headings. Collect by block; never emit on change. The heading-uniqueness test is what caught it, and
  it will catch the next insertion too.
- **A commented block's heading must not end in a colon.** `# Phase 4 — channels, delivery, and the
  HTTP server:` became a YAML key the moment someone uncommented the block, and the load failed
  complaining about a heading. The generated manifest's whole premise is that uncommenting works.
- **`serve` reads its token from `loaded.env`, never from `ambientEnv`.** `ambientEnv` returns the
  *process* environment; the agent's own `.env` is layered in by `loadManifest`. Reading the wrong
  one made a token sitting beside the manifest invisible, and the banner said "unauthenticated"
  while the file plainly had it. Every credential in this runtime comes from the manifest's live env.
- **Channels start inside `Runtime.create`, so `serve` passes its own bus in.** A listener attached
  to `runtime.bus` afterwards misses every status they emitted on the way up — the boot-warnings
  trap again. `RuntimeOptions.bus` exists for exactly this.
- **`init` puts the host up and pairs through it; a command that pairs in its own process leaves a
  session nothing reads.** `lib/host-actions.ts` is the one copy of ensure-host → adopt → reload →
  wait-for-code, used by `init`, `channels pair` and `restart`. `init` stopped declaring `needsServer`
  because the bootstrap installed a server before the question was asked, which made the answer
  decorative — and `init --daemon service` had installed nothing since 16.4, calling the retired
  per-agent verb with the refusal swallowed. A test-only injection (`installServer`) is what stops
  `bun test` installing a LaunchAgent; a caller with none gets the manual line.
- **Every `${BRAND.slug} <verb>` in the source is checked against `COMMANDS`, and the first run caught
  two.** `web` said `keys new` (the keyboard diagnostic) for `credential create`, and the generated
  manifest said `dispach eval rules` for a `bun run` script — the second already recorded in the plan
  as "documented as a CLI command in four places". A hint naming a command that does not exist is a
  dead end printed at the moment somebody is stuck; the README command table is generated for the
  same reason.
- **`serve` is the only command that starts channels, and `startChannels` decides *whether*, never
  *when*.** `run` builds the same runtime without them: a REPL that quietly began answering Telegram
  while you typed at it would be a surprise, and a one-shot `run --input` that opened a long-poll
  would hang on exit. Nothing connects before `runtime.ready` on either path.
- **Two handlers for one signal means the destructive one wins.** `installGuards` answered SIGTERM
  with `finishNow(EXIT_SIGTERM)` while `serve` registered its own graceful handler; both fired,
  the hard exit won, and `runtime.stop()` never completed — no outbox flush, no clean store close,
  no `provider.stop()`, which is the only reaper for backgrounded `exec` children. Invisible for
  three phases because ctrl-C sends SIGINT, which the guard deliberately ignores, so every
  interactive stop took the right path; SIGTERM is the *only* path a service manager uses. The
  shutdown belongs in the `onExit` teardown list that `finish()` already awaits, and `claimSignals`
  yields the exit code too — a requested stop exits 0, because under `KeepAlive: {Crashed: true}`
  a non-zero exit tells the supervisor to stay down.
- **A fix to a rendering is not a fix to the fact it renders.** Decision 5.17 made slot 2 report
  state, and the *wiring* stayed wrong: `channelsStarted` came from `hub.statusOf(id).length > 0`,
  which is true under `run` as well, since a binding is registered either way and `start()` is what
  differs. So the agent was still being told its channel was connected in a session where nothing
  was listening. Found only by building `/status`, a second consumer of the same fact, and noticing
  the two agreed with each other and disagreed with reality. `hub.started` is the honest signal.
- **A good error message in a file nobody opens is a silent failure.** `~/.openclaw/logs/gateway.err.log`
  is 57 MB of one sentence that names its cause, carries a hint and offers two remedies, written
  every ten seconds for 2,463 restarts. Message quality was never the problem. This is why the
  restart limit is structural — `KeepAlive: {Crashed: true}`, so a configuration fault stops once —
  rather than "we will warn about it", and why `daemon status` exits non-zero and prints the stderr
  tail instead of reporting a stopped job as merely not running.
- **A service is only as durable as the paths baked into it, and `#!/usr/bin/env node` is not one.**
  launchd's PATH is `/usr/bin:/bin:/usr/sbin:/sbin`, which on a machine with a version manager
  contains no `node` — so the obvious plist naming the shim exits 127 forever, into a log nobody
  has been told about. Interpreter and script are both `realpath`'d and written absolutely, the
  manifest too (`resolveAgentRef` is cwd-relative, and launchd's cwd is `/`). Two warnings ride
  along because the paths *can* rot: a binary inside a git checkout, and an interpreter under nvm.
- **`launchctl print` echoes a job's environment in plaintext, so a plist carries no secret.**
  Enforced by a throw in `renderPlist` against a brand-derived allowlist, not by review — the cost
  of getting it wrong is a credential readable by every local process, with nothing about the
  running agent looking wrong. Corollary: `.env` beside the manifest is the *only* credential path
  under a service manager, which is why `init` writes it 0600.
- **`disable` persists across boots; `bootout` does not.** So `daemon stop` is disable + bootout, or
  the agent quietly comes back at the next login — and `install` must `enable` first, or a service
  that was once stopped installs cleanly and silently never starts. Modern verbs only: `bootstrap`,
  `bootout`, `kickstart -k`, `enable`, `disable`, `print`, `print-disabled`. And `launchctl list`'s
  status column is a raw wait status (`256` is exit 1) while `print`'s `last exit code` is already
  decoded — decoding the second turns a failure into a clean stop.
- **`RunAtLoad` starts it; `KeepAlive` starts it *again*.** `KeepAlive: {Crashed: true}` is the
  restart policy and answers nothing about launch, so a plist without `RunAtLoad` installs cleanly,
  runs all day, and silently never comes back at the next login — it loads and waits forever for a
  start condition it does not have. Only observable across a session boundary, which is the test
  easiest to skip. And **`loginwindow`'s pid is the proxy for whether that boundary happened**: every
  LaunchAgent lives in `gui/$UID`, which is torn down with it, so a surviving pid means nothing was
  ever asked to relaunch. `last` and `who` are no use here — they read the same whether a logout was
  cancelled or never attempted, and a logout requested from the terminal running the test cancels
  itself, because Terminal.app with a live child blocks it behind a dialog that times out in 60 s.
- **A stop switch consults two sources, because neither is complete.** `launchctl` knows about
  installed services and nothing about a `serve` started by hand; the lease table knows about any
  live process and nothing about a service that is installed but currently down. `stop` reads both,
  and reporting success while one of them is still running is the only failure it really has. It
  SIGTERMs before it kills — the graceful path is the only one that runs `provider.stop()` and reaps
  backgrounded `exec` children — and it disables as well as unloading, because a safety switch that
  comes back at the next login is not one.
- **A long-running process sets `process.title`, or it is an anonymous `node` in Activity Monitor.**
  `serve` names itself `<slug> <agentId>`, short enough to survive the 16-character `comm`
  truncation intact. The cost is real and worth stating: assigning the title overwrites the argv
  region, so `ps` shows the title instead of the command line — the arguments stay visible through
  `launchctl print` and `daemon status`. It does *not* change the code-signing identity, which is
  Node's, and only shipping our own signed binary would.
- **"Running" and "working" are different questions, and `status` has to answer the second.** A
  freshly installed bot was connected, healthy, and refusing every message from the one person it
  was set up for, because a handle in `allowFrom` had a hyphen where an underscore belonged. The
  refusal names the sender and the exact line to add — into a log file. It is not only *errors*
  that get written where nobody looks, which is the generalisation of the 57 MB lesson.
  `attentionFrom` reads the current run's stdout for up-and-not-working states; scope it to the
  run (slice at the last serving banner) or launchd's appending log reports a fixed problem
  forever.
- **Validate an identifier against the system that issues it, at the moment it is typed.** A
  Telegram username is `[A-Za-z0-9_]{5,32}`, so `@ada-lovelace` cannot exist and matching nobody is
  the only possible outcome. Everything downstream was correct behaviour applied to a wrong fact,
  which is the hardest kind of bug to see: nothing failed anywhere.
- **`git` waits for a credential prompt instead of failing, and did so for two minutes.** `git ls-remote
  https://github.com/github/skills` — a repository that does not exist — hung on a terminal nobody was
  watching, because a 404 on a private-or-absent repo is indistinguishable from "you are not logged in
  yet". Every invocation sets all four controls (`GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS`, `SSH_ASKPASS`,
  ssh `BatchMode=yes`) *and* runs under a wall-clock timeout, because any one left open is the hang.
  Never `GIT_CONFIG_NOSYSTEM`: it drops the credential helper, which is how a private source works.
  Related, and it cost a debugging round: **`timeout` is not a macOS command**, so a probe wrapped in it
  returns 127 for every repository and looks like a total failure.
- **A skill folder is not a leaf.** The catalogue scanner stopped descending at any directory holding a
  `SKILL.md`, to avoid reporting a skill's own `references/` as more skills. `github/awesome-copilot`
  nests skills inside skills — `qdrant-scaling` carries four, one three levels down — so the first real
  run found **410 of 425** and said nothing about the fifteen. Descend always: a false positive shows up
  in a listing where a person can see it, a false negative is a skill that does not exist as far as the
  tool is concerned. The general rule is the useful half — **when a scan of third-party layouts and a
  file count disagree, the scan is wrong until proven otherwise**, and both numbers belong in the output.
- **`lib/spawn.ts` is the only module in the CLI that may import `node:child_process`,** and it got there
  by *moving* rather than by the rule growing an allowlist. `lib/service.ts` held it for `launchctl`;
  `git` was a genuine second caller. An allowlist is what a one-module rule becomes the first time "add a
  caller" is an acceptable answer, and it grows once per phase. Tool-specific knowledge stays with the
  caller — `spawnCapture` returns `notFound` as a field rather than throwing, because a missing `git` and
  a missing `launchctl` need different sentences.
- **A fetch lands in `<name>.partial` and is renamed into place.** `sources update` re-clones rather than
  `fetch` + `reset --hard`, so there is one code path and no half-updated cache to reason about — and the
  rename is what makes a failed update leave the previous catalogue intact and searchable. An interrupted
  *first* fetch leaves no directory rather than an empty repo, which would read as a source with no
  skills in it. Measured: `--depth 1 --single-branch --filter=blob:none --sparse` plus `sparse-checkout
  set <path>` turns 100 MB of `awesome-copilot` into 22 MB in 9 s. Some servers refuse the filter, so a
  failure retries without it — a bigger download is never a failure.
- **A source's identity is a commit, and upstream moves under you.** Two clones of `anthropics/skills`
  twenty minutes apart returned `f6656c1` and `89dcaa3`, the second carrying a skill the first did not.
  So `.origins.json` records the commit beside the skill, `skills list` prints `anthropic@f6656c1`, and a
  count that differs between two runs is news about upstream rather than a bug — check the commit before
  debugging the scanner.
- **A command that undoes a mistake must not sit behind the load the mistake breaks.** `skills install`
  happily copied `skill-creator` (9,065 tokens, over `skills.budget`), which **fails the load** — so
  `list`, `validate` and every turn broke, and `remove`, the only command that could undo it, was behind
  the same `loadSkills` and broke too. Only hand-deleting the directory recovered. `install` checks the
  budget before copying; `new` and `remove` run before the catalogue loads at all, since one writes a
  directory and the other deletes one and neither needs to know what is in it.
- **`setInSource` replaces a key that exists and cannot append a new top-level one.** It never had to —
  every path `config_set` writes has a parent already in the file — so `skills new` on an agent with no
  `skills:` block printed a "here is what to add by hand" message, which is the workaround the command
  exists to remove. It now falls back to uncommenting the line the generated manifest already ships,
  which is that manifest's whole premise. Check the return value: `undefined` means it placed nothing.
- **The answer funnel in `init` is an object literal, so a step it does not list is silently dropped.**
  `--skills "pdf tables"` set the answer to `find` and lost the words; init then reported "no words to
  search for" about a phrase the person had typed one second earlier. No type error, because the return
  type's field is optional. This is the third time this exact shape has cost a debugging round —
  `apiKeyEnv` (whose comment says so), `ChatMessage.toolCalls`, `TurnInput.skills` — and the cheap guard
  is the same one every time: **a test at the end of the pipeline that reads the value out, not at the
  layer that sets it.**
- **A command that resolves a `<source>/<skill>` ref needs the sandbox env, or two callers consult two
  registries.** `skills install` called `loadSources()` with no override while `init` had just searched a
  sandbox, so the install reported `no source called test` for a source plainly in the list it had been
  handed. `SkillsOptions.sandboxEnv` is the `<ENVPREFIX>HOME` override and is **not** the manifest
  environment — that one is `ambientEnv` and answers "which model, which key". Two env concepts in one
  options object want two names.
- **Every manifest load during `init` has to tolerate the key it just wrote as an empty line.** The
  load check always stubbed it; the moment a *second* thing loaded the manifest during setup — installing
  a skill — it failed with `model.main.apiKeyEnv names MODEL_API_KEY, which is not set`: correct, and
  about a key nobody could have filled in yet. `envOverlay` carries the stub, hoisted out of the check
  block so both paths share one derivation.
- **A wizard option list's order and its fallback are different decisions, and separating them is what
  makes an expensive default safe.** *(History: the skills question was withdrawn by decision 21.34; the rule
  holds for any option list still asked.)* The skills question lists "search the catalogues (~40 MB, once)"
  first, because pressing enter on a labelled cost is consent — and its `fallback` is `starter`, so
  `--yes` and every non-interactive run reach no network (measured: 0.13 s, no cache directory created).
  Write the fallback as a *name*, never `"1"`, or the two are the same thing forever. And a new text step
  needs a fallback that exists: an empty one makes enter-through stall, which is the one thing a default
  must never do — this one defaults to the purpose, and an empty phrase means "do not search" and says so.
- **`raw.githubusercontent.com` rate-limits, whatever a reference implementation says.** 26 parallel
  reads returned `429: Too Many Requests` with a 199-byte error body — and a catalogue built on that
  degrades to *silently partial*, which in a browse list is indistinguishable from a small catalogue.
  One `git clone --depth 1 --filter=blob:none --sparse` per source is atomic, cached, and works behind
  the user's own credential helper. When a transport's failure mode is "fewer results", prefer the one
  whose failure mode is "an error".
- **A spec limit that upstream violates is a warning, never a load failure.** `anthropics/skills`'
  `claude-api` carries a **1,068**-character description against the spec's 1,024, and `awesome-copilot`
  writes `allowed-tools` as a YAML list in six skills where the spec says string. Both were refusals, so
  both quietly dropped real skills — one of them Anthropic's own — for shapes that break nothing.
  **Refuse what the runtime cannot use; warn about what a different client might reject.** A list of
  scalars is joined for display and a *nested* one still fails, so nothing becomes `[object Object]`.
- **Space ticks, enter confirms — never the other way round.** Enter-on-a-highlighted-row is a strong
  enough habit that the reverse binding makes people submit with one item ticked and never discover the
  rest of the list. And a cursor must skip unselectable rows (group headings) in the direction it was
  moving, bounded by the row count: a cursor parked on a heading where enter does nothing reads as a
  broken keyboard, and an unbounded skip walk hangs the process on a list with no selectable rows.
- **A browse list and a search see different catalogues on purpose.** Curation is a recommendation, so
  it filters *browsing*; `sources search` reaches everything, because a search that could not find a
  skill somebody named would make curation a restriction. Two questions — "what should I look at" and
  "is this thing here" — and one filter applied in the wrong place answers neither.
- **Verify an allowlist against the remote by hand, and say so in the file.** 1 of 38 drafted curated
  names did not exist upstream, and a name that matches no folder is **silently absent** from the list
  rather than an error. The test asserts the list's *shape*, never the remote: a test that fetched would
  start failing when somebody else renames a directory, which is a fact about GitHub and not about this
  code.
- **When a pure module cannot host a screen, move the screen — not the question.** `init`'s skills step
  was implemented as a text box asking what the agent does often, because `nextQuestion` is a pure
  synchronous reducer over static option tables and a fetched list does not fit it. That is a true fact
  about the wizard and not a reason to ask a worse question: the catalogue picker existed in the same
  commit. The fix touches the reducer not at all — the answer stays a static three-way choice and `find`
  mounts the existing checklist *after* the files are written. Two sequential Ink mounts in one command is
  already the pattern `run` uses (picker, then the chat app).
- **A wizard answer that costs money or time gets its own screen, and its scripted twin needs a
  different mechanism.** `--skills "<phrase>"` survives as a flag-only answer precisely because a picker
  cannot run in CI, so the interactive path and the scripted path reach the same catalogue by different
  routes — and the step is removed from `STEP_ORDER` while staying in `InitAnswers`, which is how a
  flag-only answer is spelled here.
- **`skills` has no token budget, and must not grow one back.** `skills.budget` refused at install, at load
  and mid-turn, and its first real use turned eleven ticked skills into **"9 of 11 installed"** — `pptx` at
  5,441 tokens and `skill-creator` at 9,065 against a 5,000 default nobody chose. `maxActive` already bounds
  a turn to one body, so the second limit only ever converted the right procedure into no procedure. The
  replacement is **show the size where the choice is made**: every catalogue row prints its token count, and
  `skills validate` warns above the spec's advised 5,000. Same shape as `exec` having no `env` and
  `memory_write` no file argument — the field looks like protection and is a refusal.
- **A row that wraps is a broken list, and the width arithmetic belongs in a pure module.** Handing a name,
  a size and a full description to Ink in one `<Text>` wrapped every long row onto two or three lines and
  destroyed the checkbox alignment. `lib/rows.ts` clips each column, and **name and meta shrink before the
  description** — otherwise the fixed part of the row exceeds the terminal on its own (at 40 columns with a
  34-character name it came to 60, so every row wrapped whatever the description did). `wrap="truncate"` is
  a backstop, not a layout. Verify by character count, never with `awk`: `…` and `·` are multi-byte, so
  `length()` reports 69 overlong lines where there are none.
- **A blocking call under a renderer is not slow, it is broken.** `spawnSync` inside Ink froze the app: no
  spinner frame advanced *and* the keys pressed during a twenty-second clone were echoed by the tty instead
  of consumed, printing `^[[B^[[A` into the middle of the output. The fetch path is async throughout, and
  progress is reported through a **callback** — writing to stdout while Ink owns the frame paints over it.
- **A per-item report is right at one and wrong at eleven, so the caller decides.** Eleven ticked skills
  printed eleven `from / installed / this installed code / next` blocks, with 130 script paths inside them.
  `quiet` suppresses the narrative, `collect` returns what happened, and the batch prints one summary with a
  count and a pointer to `skills show`. Disclosure by count plus a way to see the names discloses *more*
  than 130 lines nobody reads.
- **"In the flow" means between two questions, not after the last one.** *(History: the interlude was deleted
  with the skills question in Phase 46; `skills <agent>` is the picker.)* The catalogue was mounted after the
  wizard completed — questions, files written, then a list — and that is still a separate screen. It is an
  interlude in the wizard root now, and the pure reducer never changed: `nextQuestion` returns static options
  only, and the root holds the fetch and the selection because those are the two things a pure synchronous
  function cannot do. Trigger off the answer **log**, not `partialOf`, or a `--skills find` flag opens the
  picker before the first question.
- **A landing state is a collapsed header, not a second layout — and the brand's row *allowance* is not its
  *height*.** Three separately-reported chat bugs (`/exit` never showing its confirmation, `/help` and
  `/restart` wiping the landing screen) were one defect: two branches, so anything added to one was silently
  missing from the other and any transcript write swapped the whole branch out. There is now one frame whose
  wordmark collapses on the first message sent; palette, confirm line and composer are rendered once,
  unconditionally. The arithmetic trap sits next to it: `ChatFrame.brand` is what the mark is *permitted*,
  because the budget must be decided before anything is drawn, so the caller has to charge the conversation
  `mark.lines.length` via `transcriptRowsAfterBrand` — charging the allowance instead sent eleven rows nowhere
  on a 30-row terminal and scrolled the banner to a mid-wrap fragment while a third of the screen sat blank.
- **A handler that reads `editor.value` reads the buffer from *before* the submit.** `/restart` looked broken
  for a round: the runtime really did rebuild, and then the pre-submit closure carried `/restart` back into the
  new buffer and re-opened the palette over the fresh banner, so the screen looked untouched. Anything that
  survives a submit — a restart, a session switch — takes the **residual** buffer as an argument
  (`onSubmit(committed.text, committed.state.value)`), never the captured one.
- **A bounded window that renders `wrap="truncate"` and wraps nothing is truncating, and Ink measures the
  box from its *content*.** `LineCursor` did both halves of that, so a long message made the composer wider
  than the terminal and the wrapping became whichever terminal was running it: at 100 columns VS Code cut
  the line at the border and took the caret with it — you could not see what you were typing — while Warp
  wrapped the over-wide row onto the right-hand border. One cause, two symptoms, neither reproducible in the
  other terminal, which is why it was reported as two bugs. Give a box an explicit `width` and wrap the text
  yourself. Two details that are not optional: the wrap has to report **source offsets**, because a row's
  text is not a slice of its line — a break consumes the space and a hanging indent is re-applied to rows
  that never held one — so a caret cannot be placed from the finished strings; and it wraps to `columns - 1`,
  because the caret is an inverse cell and needs a cell at the end of a row that exactly fills the window.
- **`ROLE_PREFIX` is a hanging indent, so a long label makes the longest item the narrowest.** The reasoning
  prefix was fourteen columns, re-applied to every row after the first, on the one item that is routinely
  forty rows long — 86 columns of a 100-column terminal. The label belongs on a row of its own. And a 23-row
  reasoning block for a one-sentence answer fills a thirty-row terminal on its own, so it folds to a count
  with ⌥r to open it: folding is applied when items become **rows**, never when they are committed, or
  `--show-reasoning` stops being honourable after the fact.
- **`live` accumulates across steps, so committing it once at `turn.end` destroys the turn's chronology.**
  A multi-step turn came out "every tool row, then all the reasoning, then all the text" — the reasoning
  that *decided* to call a tool printed below that tool's result, and step one's reasoning concatenated onto
  step two's with nothing marking the join (`…look for it in my workspace.The user is asking me to…`).
  `model.result` fires once per model call and is therefore the boundary; no new event was needed. Related:
  the turn's stats then need a `turnFrom` floor recorded at `turn.start`, or a turn that produced no text
  hangs its cost on the *previous* turn's reply and that reply reads as having cost twice.
- **When a constraint is lifted, the code written around it does not announce itself.** `tool.result`
  appended a second item because `<Static>` had already written the first and editing a written node
  silently does nothing — and the comment said exactly that, a phase after `<Static>` was removed. Four rows
  per tool call where one would do. Grep for the comment explaining a workaround, not for the workaround.
  Pair a result to its call on `callId`: calls overlap, so "the last tool row" is not the row it belongs to.
- **Ink 8 drops every mouse report before `useInput`, so the chat reads them off stdin itself.** Under Ink 7 a
  wheel notch reached the insert branch as text, so the keymap claimed every report; under Ink 8 the same keymap
  would simply never scroll again, silently. `App` attaches a `data` listener while the composer has the screen
  (it fires inside Ink's `read()` with the raw bytes) and feeds `moveView`, the function the scroll keys use, so
  there is one answer to what a drag selected. Two facts carried over: a flick coalesces several notches into one
  chunk and they are summed, and a raw chunk always carries its escape (the bare form was Ink 7 stripping one).
  X10 is a stated ceiling, not decoded: Ink types its three payload bytes whatever we do, so decoding would
  scroll and type at once (decision 21.33). Tracking still takes the terminal's own selection away while a
  session is mounted; shift bypasses it in every terminal worth naming. The guard is the App wheel test in
  `roots.test.tsx`, which goes red with the listener removed.
- **Read the raw bytes off the pty, not only the rendered screen.** `DISABLE_MOUSE` shipped with its second
  escape as the literal text `ESC`, because a substitution had caught one per string and not both. Every
  symptom is silent: the sequence is *printed* somewhere in the frame, the terminal is left in an encoding
  nobody asked for, and the wheel still appears to work because the parser accepts both encodings. A
  rendered grid cannot show it; `repr()` of the last few hundred bytes shows it immediately. A test now
  asserts each constant holds exactly two escape **bytes** and no `ESC` letters.
- **The `flexGrow` spacer goes above the composer in every state, and the blank rows under it were never
  the problem.** This was the other way round for three phases (decision 11.98) on a real measurement —
  twelve blank rows between the banner and the input on a thirty-row terminal — and the wrong conclusion
  from it. A bottom-anchored input is where the eye already rests, so those rows read as a prompt waiting;
  the reference CLI puts roughly twenty-five there and its frame has no landing branch at all, just one
  growing region and a `flexShrink={0}` bottom that "never moves". What the old arrangement actually cost
  was that the composer *moved*: drawn under whatever content existed, it walked down the screen as the
  first messages arrived. `roomy` went with the reversal — its padding and margin existed only to keep the
  border off the banner it used to sit against. **Two guards for this could not fail**, which is the
  transferable half: the first looped over `freshSession` with a fixture containing a `user` message, so
  `landing` was false in both arms and the working screen was asserted twice; the second reverted the
  spacer to the wrong *side* of the composer, which changes no layout at all. Trailing blank rows are
  trimmed from a frame, so "the last line is the status bar" is true either way — the assertion that
  fails is *no blank row between the box and the last line*. In the same frame the banner's first row
  duplicated the sticky header exactly, brand, version, agent and model, three rows apart: the rich path
  drops it and anything genuinely absent from the header (`window`) moves down a line. The plain path
  keeps the row, because it has no header and that is the only place the version appears — so the fix
  belongs at the `seed()` call, not in the line builder both paths share.
- **The store, the logs and the launchd label are keyed by the manifest `id`; the directory is keyed by
  its own name.** They are usually equal and need not be. Two directories with one id share one
  conversation history — `listAgents` already warned about it, and it is why `remove` *refuses* rather
  than deleting: the delete would take the other agent's sessions and memory and report success. Any new
  command that touches an agent's data has to decide which of the two names it means.
- **A destructive command's confirmation must be the same code path as its `--dry-run`.** Two
  derivations of "what would go" is how a confirmation comes to describe something other than what
  happens — and for an irreversible command that means the person read it, agreed, and got something
  else. `remove-plan.ts` renders one listing and both callers print it. Related: the bar is the agent's
  name typed back (`askExactly`), not `y`, because a keypress against the wrong listing is one keystroke
  from deleting conversations nothing recovers — and the listing is only worth printing if something
  makes somebody read it. Not a TTY means no in both prompts, so a piped run without `--yes` is a no-op.
- **A command that deletes takes a *ref*, never a path.** `run ./somewhere/agent.yaml` is a real thing
  to want; `remove ./somewhere` is one bad tab-completion from recursively deleting whatever was on the
  command line. `remove` refuses a path by name and points at `rm -rf` as the honest alternative.
- **Deletion order is the safety, and the irreplaceable thing goes last.** Stop the process (the
  graceful path is the only one that reaps backgrounded `exec` children), unload *and disable* the
  service, purge rows, delete logs, delete the directory. Every step but the last is recoverable — an
  agent whose rows are gone still loads and still runs — so a failure part-way leaves something that
  works. The reverse order leaves a manifest-less agent whose data is unreachable and whose name
  nothing can name. `removalSteps` is pure so the order is asserted without performing it.
- **`process.exitCode` plus a drained loop is not an exit, and the loop does not drain.** `finish` set the code
  and returned, on the correct rule that `process.exit` discards unflushed piped output. But a command that
  boots a runtime leaves a keep-alive TLS socket to `backend.composio.dev:443` in Node's **global `fetch`
  pool** — opened by the post-readiness refresh, ref'd, and closable through no public API. Measured: still
  alive **180 s** after `/exit`; the `tools` command killed at 30 s; `tools --json | jq` would have waited
  forever. It was reported as the TUI getting stuck and had nothing to do with Ink — `^C` only appeared to
  work because SIGINT is deliberately unhandled, so the *default action* killed the process, and the second
  press was the whole tell. So the entry point calls `finishNow`. The other half is that the drain has to be
  real: `writableNeedDrain` is only true *over* the high-water mark, so `flush` was a no-op in the common
  case, and a zero-length write's callback is the receipt because `Writable` calls back in write order — 10 MB
  survives a sleeping reader, where an immediate exit delivered **65,536 bytes**, one pipe buffer. The wait is
  unbounded on purpose: a timeout would trade silent truncation for a bounded exit, and truncation is worse.
  Corollary for verification: **a keystroke written in the same chunk as its line is the paste path**, which
  composes rather than sends — the pty run that "proved" `/exit` still hung was typing `/exit\r` in one write,
  the trap already recorded two bullets up, walked into again while checking the fix for it.
- **`init`'s answer funnels are object literals in *two* files, and a step missing from either is
  silently dropped.** `--schedules daily` was accepted and lost — once in the answers literal in
  `init.ts`, three lines above its own comment describing this exact defect, and once in the flag
  dispatch in `index.ts`. Both type-checked. Fifth instance of this shape here (`apiKeyEnv`,
  `ChatMessage.toolCalls`, `TurnInput.skills`, `ToolContext.readArtifact`, `ToolContext.memoryDir`),
  and the guard is the same one every time: **a test at the far end that reads the value out of the
  generated file**, never at the layer that sets it.
- **A CLI must not write what reconciliation will undo.** `schedules --disable` on a manifest-owned
  schedule wrote the store, printed success, and was reverted at the next boot — the manifest owns
  the schedules it declares, `enabled` included. It refuses now and names the line to edit. Naming an
  edit beats performing one here: `manifest/edit.ts` is deliberately the one writer, and a schedule
  lives in a sequence whose index the command has no business knowing.
- **A declared CLI flag that nothing reads is accepted, documented, and inert.** Sixth instance of the
  object-literal funnel (`apiKeyEnv`, `ChatMessage.toolCalls`, `TurnInput.skills`,
  `ToolContext.readArtifact`, `ToolContext.memoryDir`, `init --schedules daily`). The cure is finally
  structural rather than one test per field: `boundaries.test.ts` walks every `CommandSpec` flag and
  requires it to be named inside that command's **own** `case` block in `index.ts`. One guard, and a
  new flag is covered with nothing to remember.
- **A renderer that follows a turn by session key must follow the key the turn runs in, not the one it
  sent.** Under `sessions.scope: owner` the server moves a terminal's `local:` key to `owner:<P>`, and
  `run --plain` filtered every event of its own reply out, printing only the stats line — shipped in 0.2.2
  and invisible in tests, which all used `channel-peer` or named the owner key. The CLI resolves once,
  before the turn (`AgentSource.resolveSessionKey`; attached, `POST …/sessions/resolve`, the server's own
  `sessionFor`), rather than copying the rule: a second copy of `resolveSessionKey` is a second answer.
- **A reported symptom can be true with a false mechanism, and fixing the mechanism you assumed leaves
  the cause running.** "`init` always creates the agent inside the codebase" was accurate and had
  nothing to do with the default: driven under a pty against the *installed* binary, the wizard offers
  `~/<stateDir>/agents/<slug>` and `--yes` writes there. The cause was the **positional** — `init milo`
  read as the agent's name and meant the directory `./milo`, written silently into whatever checkout
  you were standing in, after which the agent has no bare name and every later command needs a path.
  It is `--dir` now, and a positional is refused by `CommandSpec.unexpectedArgHint`, which exists
  because the parser refuses *before* any `case` block runs — a check in `index.ts` would be
  unreachable, and the generic "Unexpected: milo. Quote a value containing spaces" is advice for a typo
  this was not. Two things ride along. `QuestionDefaults.agentDirBase` was **optional**, so absence
  fell back to a cwd-relative `./<slug>`: a second live default guarded only by every caller
  remembering the first, and *two tests asserted both of them* — documenting the hazard as supported
  behaviour is what stops it being deleted. And `insideSandbox` must `resolve` before comparing and
  require a `sep` after the base, or `agents-backup` reads as inside `agents`; the test written for
  that used `join`, **which normalises its arguments**, so it passed with the `resolve` reverted. The
  walk has to arrive as text, the way a `--dir` value does.
- **`SelectItem.hint` existed for phases with no `Question` supplying one, so every option folded its
  reason into the label — and the location menu's first row came to 79 columns.** At 100 it fitted; at
  **80 it wrapped**, onto a continuation line with no pointer and no number, which reads as a fourth
  item in a three-item list. Same shape as the status line one component over, and the check that
  missed it was a capture at a single width. `wrap="truncate"` on the row is the fix; splitting label
  from `hint` is what keeps the reason legible instead of clipped. The guard took three attempts and
  each failure is worth more than the fix: `overflowing(frame, columns)` is **not** the invariant,
  because Ink *wraps* rather than overflowing, so every continuation line is within the width and the
  check is green on a visibly broken list — the invariant is that the border encloses exactly four
  non-empty lines. Read a row's number **past** the pointer, not by character position. And loop the
  widths: 60, 80, 100.
- **A step that stops being asked must move its default to `complete()`, which is the funnel both the
  wizard and the flags pass through.** Since decision 21.34 neither `dir` nor `dirChoice` is asked: `--dir`
  sets the path, and otherwise `complete()` derives it through `dirFor` from `INIT_DEFAULTS.dirChoice`
  (`sandbox`), one pure function shared with the confirm screen — a second derivation is how a summary
  comes to name a directory other than the one written. The same move made every capability withdrawn
  in that phase safe: each default sits at the funnel, never as a step fallback.
- **A path a test can redirect is a path the code must not compute itself.** `provisionAgent` called
  `agentsDir()` rather than the injected `defaults.agentDirBase`, and wrote three agents into the
  author's real `~/.dispach`. The tests did not fail — the *second* run did, on a collision, a day
  later and in a different file. That is the whole reason `lib/sandbox.ts` takes an env override and
  the reason `QuestionDefaults.agentDirBase` is required: the guard is an assertion that the result
  is **inside the base that was handed in**, not that a directory was created somewhere.
- **`launchctl list` omits a disabled job, so it cannot answer "what units exist".** Which is the
  worst possible gap, because a *disabled* unit is exactly the one worth retiring: its `disable` row
  persists across boots, no verb deletes it, and a future job with that label then installs cleanly
  and silently never starts. Read the plist directory too — the filesystem is authoritative for "a
  definition exists" and the list for "it is loaded", and retirement needs the union. Found by
  running the real install against a real `~/Library/LaunchAgents`; the daemon tests drive a fake
  `Exec` and could not have seen it.
- **`launchctl bootout` returns before the job is gone, so a `bootstrap` straight after races it.**
  Both return 0 and nothing is loaded — the command reports "service installed" while
  `launchctl print` cannot find the service at all. A first install has nothing to wait for, so the
  bug needs an existing *running* job and never appears in a test. Wait for the unload, and then
  **verify**: "installed" is a claim about a running job, and this project's whole objection to the
  service it replaces is that nobody was ever told.
- **A test that spawns the real binary can install a background service on the machine running it.**
  It did: `start` declares `needsServer`, the first spawn found no live host, and a LaunchAgent
  pointing at a temp store was left loaded after the suite. `CI` suppresses the bootstrap and is
  absent locally, which is exactly backwards — the runner is disposable and a developer's machine
  keeps the wreckage. Every such test sets `<PREFIX>NO_BOOTSTRAP`, and a boundaries test fails when
  one forgets. The detector needs a real spawn **and** a reference to the built entry: matching the
  path alone fires on fixture strings, and matching the spawn alone fires on a test that spawns
  `node -e` as something to signal.
- **A lease says who is serving an agent now; it cannot say whether anybody should.** Conflating
  the two is why `stop <agent>` killed a process: right while a process served one agent, and since
  16.2a it takes every other agent in that process down. The durable answer is a row (`agent_state`),
  and the live one is an HTTP request naming the agent — a signal cannot name one. Three things that
  are easy to get wrong around it. The address `stop` posts to comes off the **lease**, published
  after the bind, because `--port 0` means the port does not exist until the socket does and a
  manifest's `server.port` is only what the file asked for; and a takeover must **clear** the
  inherited address, or `stop` posts at a dead process or at whatever now owns that port. `start`
  cannot look for "the host holding this agent" — the stop released that lease — so it asks any live
  host. And the switch is read where the *host* is, never inside `Runtime.create`: a read-only
  command builds a runtime too, so filtering there would refuse to inspect the agent somebody just
  switched off in order to go and look at it.
- **A durable switch is only defensible where the thing it switches off says so.** launchd's
  `disable` persists across boots and no verb deletes the row, which is how a job installs cleanly,
  reports success and silently never starts. So every surface that could be asked "why is this not
  running" answers it: the `serve` banner names each stopped agent and the command that reverses it,
  `daemon status` prints them even though they have neither a service label nor a lease, and
  `GET /v1/agents` carries a thin `disabled` row rather than omitting one — the same reason
  `listAgents` shows a broken directory. Its resource still answers 404, and the asymmetry is the
  point: the listing says what exists, the resource says what is running.
- **A bind is not an address, and a laptop cannot show you the difference.** `web url` printed
  `http://0.0.0.0:7420/` from inside the container — every interface, and a link nothing can click.
  `claimUrl` had made that substitution since Phase 13; the new builder took the lease's published
  `base_url` verbatim. A `serve` on a laptop binds `127.0.0.1`, so the substitution never fires and
  the defect is invisible in the one place it is not deployed. `browsableHost` is now the single
  copy — and extracting it from the two inline ones in `keys.ts` immediately found a second defect
  neither had: `URL.hostname` returns IPv6 **bracketed**, so a host read back out of a URL is `[::]`
  while a manifest's bind is `::`, and comparing only the bare spelling let the v6 wildcard through.
- **A browser is a convenience; the URL is the deliverable.** `lib/browser.ts` treats every refusal
  as an outcome rather than a failure, because the most important one is structural: **a container
  has no `xdg-open` and never will**, so that path says *"no browser here — open this from a machine
  that has one"* instead of reporting a fault an operator would go looking for. No TTY means no
  window, since a scripted run must not sprout one on somebody's screen. Every branch prints the
  URL, success included — a browser that opened behind another window looks like nothing happened,
  and a terminal reached over SSH is one where the link is the only usable half.
- **`run` is a view, not an owner — it attaches to a live host and never builds a runtime beside
  one.** `components/App` takes an `AgentSource` (`lib/source.ts`), implemented twice; the lease
  decides which, and a published `base_url` is what makes attaching possible at all. **Nothing falls
  back from attached to embedded**: a host that holds the lease and cannot be reached is a fault to
  report, because quietly starting a second runtime is the state this removes and it would look like
  success. Four things around it are easy to get wrong. `send` resolves with a `TurnOutcome` rather
  than `void`, because the plain path prints `endNote` and decides its exit status from it —
  attached, every field comes off `turn.end` and the `error` event. **Cancellation is a request**,
  since turns are detached from the client connection, and an abort in the window *before* the send
  has returned a turn id is remembered and applied when it arrives, or the cancel key visibly does
  nothing. **One SSE stream serves every subscriber**, or every token crosses the wire twice. And an
  attached view **opens no database** — a stale `--store` would show a different conversation than
  the one being appended to, with both looking correct. `/status` has a *second implementation*
  rather than blanked fields: "connected in this session" and "NOT bound here" are both lies about an
  agent hosted elsewhere, which is decision 5.17 one process boundary out.
- **A command handled on one output path and not the other is invisible, and `/restart` proved it
  again.** The rich path reloaded the host; the plain path still returned `"restart"`, re-bannered,
  and printed *"the configuration on disk is now the one in force"* — a sentence about a rebuild that
  never happened, which is worse than doing nothing because somebody would believe it. Found by
  running it, not by reading it. `boundaries.test.ts` polices this for *events*; commands have no
  such guard, so the rule is to change both paths in the same edit.
- **Check a name a plugin can supply where the thing is built, never in a CLI pre-load.** A channel
  type or provider id may come from a plugin that is not imported yet, so a CLI pass that validated
  `channels[].type` before loading plugins refused correct manifests with `channel_type_unknown`
  (`defineChannel` was unreachable until 0.1.1). The pre-load and its two-pass fix are gone:
  `buildChannels` and `buildProviders` check at construction and degrade what they cannot build to a
  warning (`serve.ts`, the comment in the manifest loop). Do not add a manifest check against the
  CLI's own tables back.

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

- **`bun link` points at the checkout, and `bin` points at `dist/`.** So a collaborator must build
  *before* linking or the symlink dangles, and `bun run build` must build every workspace package the
  binary imports or the command runs yesterday's provider code from a stale `dist`. Both were
  undocumented until the README grew a setup section; the second is already a recorded hazard, and it
  presents as "your change is correct, the test fails, and the stack trace points into `dist`".

- **npm installs an optional dependency it cannot find as nothing, and exits 0.** Measured on npm 11
  and bun 1.4.5 alike. The four `sandhold-<os>-<arch>` pins are optional, because each machine
  installs only the one matching its `os` and `cpu`. So a release whose platform packages did not
  publish, or whose pins name another version, ships green with no sandbox in it. The CLI then falls
  back to Python on Linux and refuses `confine` on macOS. Three things hold this:
  `package.test.ts` pins the versions together, `verify:package --sandhold` installs the wrapper
  tarball **beside** the CLI's (the only way to satisfy the pin before publishing), and release.yml's
  `npm-installs` installs from the registry on three platforms and resolves the package the way
  tools-system does. The standalone builder strips whichever `sandhold-*` npm installed for the
  builder, because one install serves four targets. **Homebrew hits the same hole on purpose:** it
  runs npm with `--min-release-age=1`, so for a day after each release the pin is too young and is
  skipped. The formula therefore installs sandhold from its own `resource`, never from the pin.
