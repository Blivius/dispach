# CLAUDE.md — scripts

Gotchas for the repository scripts (`scripts/`), the brand rename above all. Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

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
