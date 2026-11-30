# CLAUDE.md — .github

Gotchas for the CI workflows (`.github/`). Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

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
