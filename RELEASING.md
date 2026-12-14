# Releasing

One package, one number, one tag. Semver. Short bullets in `CHANGELOG.md`; the reasoning lives in
`docs/00-DECISIONS.md`.

1. **Draft the notes**: `bun run changelog:draft` writes the `feat`, `fix` and `perf` commits since
   the last release under `## Unreleased` in `CHANGELOG.md` (git-cliff, `cliff.toml`). Edit them into
   short bullets for someone installing the release: what changed, one line each, **Breaking**
   marked. No reasons: those go in `docs/00-DECISIONS.md`.
2. **Cut it** from a clean, up-to-date `development` (the default branch):

   ```bash
   bun run release 0.2.0
   ```

   A new minor (or major) also needs every first-party plugin's `dispachApi` moved to admit it: a
   caret range on 0.x stops at the next minor, and `plugin-conformance.test.ts` fails until it is. Say in
   the changelog whether the plugin API changed, so third-party authors know what to widen.

   Writes the version into `packages/cli/package.json`, `packages/core/src/version.ts`, the
   lockfile and the generated API reference, dates the changelog section, runs the gate (`build`,
   `test`, `typecheck`, `lint`, `docs:check`, `verify:package`), and prints the git commands. It commits nothing.
3. **Review the diff, commit, push.** Then merge `development` into `main` and tag `main`; the tag
   is what publishes.
4. **Watch the workflow.** `release.yml` tests and builds sandhold on four platforms (`sandhold.yml`), publishes its four platform packages and then `dispach` to npm, installs that from the registry on Linux x64, Linux arm64 and macOS to prove each finds its sandhold, publishes the `sandhold` crate to crates.io (not for a pre-release), creates the GitHub Release with the
   changelog section as its body, commits the formula to `blivius/homebrew-tap` (with sandhold's four platform tarballs as resources, since Homebrew's npm skips a pin younger than a day), builds the
   four standalone archives from the published tarball, each with its own platform's sandhold, installs them on Linux and macOS, attaches
   them, the four `sandhold-<os>-<arch>.tar.gz` binaries, `SHA256SUMS` and `install.sh` to the release, pushes the image to GHCR and to Docker Hub (`docker.io/moeenmahmud007/dispach`), and opens a pull request on `blivius/dispach-plugins` with the plugin's regenerated CLI reference and the new version (merge it to ship the plugin). It needs five secrets:
   `NPM_TOKEN`, `TAP_TOKEN` (a fine-grained PAT with contents:write on the tap), `DOCKERHUB_TOKEN`, `PLUGINS_TOKEN` (a fine-grained PAT with contents and pull-requests write on `blivius/dispach-plugins`) and `CARGO_REGISTRY_TOKEN` (a crates.io token with publish-update on `sandhold`). Any one missing **fails the job by name** rather than skipping.

   sandhold carries Dispach's version: `bun run release` writes it into `crates/sandhold/Cargo.toml`, `Cargo.lock`, the four `crates/sandhold/npm/*/package.json` and the CLI's pins on them. The npm token must be able to publish the four `sandhold-*` names as well as `dispach`.
5. **Check the four installs**:

   ```bash
   npm view dispach version
   npm view sandhold-linux-x64 version
   cargo search sandhold --limit 1
   brew update && brew info blivius/tap/dispach
   docker pull ghcr.io/blivius/dispach:0.2.0
   curl -fsSL https://github.com/blivius/dispach/releases/latest/download/install.sh | sh
   ```

   `bun scripts/build-standalone.ts --targets darwin-arm64` builds one archive locally (packing the
   tree) and runs it; add `--sandhold crates/sandhold/npm` after copying a release build of sandhold to
   `crates/sandhold/npm/darwin-arm64/bin/sandhold`; a manual run of `release.yml` builds all four and tests both installs without
   publishing anything.

## Canary

A build of `development` for trying before a release: Actions → **canary** → Run workflow, from
`development` (any other branch is refused). It stamps `<next patch>-canary.<run number>`
(`0.2.14` → `0.2.15-canary.42`, `scripts/canary.ts`) inside the job, commits nothing, and publishes:

- npm under the `canary` dist-tag: `npm i -g dispach@canary`, with sandhold's four platform packages at the same version and tag;
- the image at that version and at `canary`, on GHCR and Docker Hub.

The run's summary (`scripts/canary-summary.ts`) names the exact version, the store schema next to the
last release's (equal means that release still boots on a volume the canary has run on; higher means
it refuses with `store_version_ahead`), and the Unreleased changelog the canary carries.

Never `latest`, never the Homebrew tap, never crates.io, no GitHub Release, no changelog section needed. It needs
`NPM_TOKEN` and `DOCKERHUB_TOKEN`.

A release that failed part-way: fix, cut the *next* patch number. npm versions are immutable, and
the workflow refuses a tag whose version the registry already serves.
