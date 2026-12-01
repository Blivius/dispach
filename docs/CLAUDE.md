# CLAUDE.md — docs

Gotchas for the design docs and binding specs (`docs/`). Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

- **`docs/04-SPEC-WIRE.md` carried six rows for events that do not exist or have different fields.** A
  second `context.pressure` naming `used`/`window`, a second `compaction.stage` naming `dropped`, a
  `context.reset` naming `sessionKey`, a duplicate `phase.changed`, and `skill.selected`/`skill.none`,
  which have never existed at all — sitting below the accurate rows in the *same table*, so anything
  written against them read `undefined` from a documented field. Check a spec table against
  `events/types.ts` before trusting it.
