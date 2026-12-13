# sandhold

Runs a command inside a sandbox described by a settings file. The command, and everything it starts,
can read and write only what the settings allow, and cannot loosen that.

```sh
sandhold --settings settings.json -- git status
sandhold --settings settings.json --print-profile    # the macOS profile it would apply
```

Built so far: **macOS filesystem** (a Seatbelt profile, applied with `sandbox_init` before the
command is exec'd). A network domain allowlist, Linux (Landlock), and resource limits come next. On
other platforms it refuses rather than runs unconfined.

## Exit status

- **125**, with a `sandhold:` line on stderr: it could not confine (bad arguments, an unreadable or
  invalid settings file, a profile Seatbelt rejects). Nothing ran.
- **126 / 127**: the sandbox was on but the command could not be started, or was not found.
- Anything else is the command's own.

## Settings

```json
{
  "denyRead": ["~", "/srv/agents", "/srv/agents/**/.env*"],
  "read": ["/srv/agents/me/workspace"],
  "write": ["/srv/agents/me/workspace", "/srv/agents/me/.tmp"],
  "denyWrite": ["/srv/agents/me/workspace/package.json"],
  "allowGitConfig": false,
  "network": "none"
}
```

| Field | Meaning |
| --- | --- |
| `denyRead` | Regions that cannot be read. Reads are allowed everywhere else. |
| `read` | Regions inside a `denyRead` that can be read again. |
| `write` | The only places that can be written. Each is readable too. |
| `denyWrite` | Places inside a `write` root that cannot be written, renamed or deleted. |
| `allowGitConfig` | Lets `.git/config` be written inside the write roots (default `false`). |
| `network` | `"none"` (default) or `"any"`. |

Unknown fields are refused, so a misspelt rule cannot be silently ignored.

**Paths.** `~` is `$HOME`, a relative path is resolved against the working directory, and every path
is resolved through its symlinks to the one the kernel sees (`/tmp` is `/private/tmp` on macOS). A
path that does not exist yet is resolved through the deepest part that does.

**Globs.** `*` matches within one path segment, `?` one character, `**/` any number of folders. Only
`denyRead` and `denyWrite` take globs, and a glob matches the path and everything below it.

**Precedence.** Between a path's allow and deny entries the deepest one wins, for reads and writes
alike, and a tie goes to the deny. A glob deny always wins. srt differs in two places: its
`denyWrite` wins at any depth, and its write roots inside a `denyRead` can be written but not read.

**Always denied** inside every write root: writes to `.git/hooks`, `.gitconfig`, `.bashrc`,
`.bash_profile`, `.bash_login`, `.profile`, `.zshrc`, `.zshenv`, `.zprofile`, `.zlogin`. Each is run
later by something outside the sandbox. Unless `allowGitConfig`, also everything that tells git which
configuration to use, since a configuration can point at any hooks: `.git/config*`, `.git/commondir`
and their copies under `.git/worktrees/*/`. `.git` itself cannot be renamed, deleted or created then,
because `mv .git g2` plus a one-line `.git` file (`gitdir: g2`) would hand the host's git a hooks folder
nothing protects. `git init` and `git clone` write sample hooks, so they need `--template=` (no
samples) as well as `allowGitConfig`.

## What the macOS profile does

- Starts from `deny default` and allows a fixed list of system services. Apple Events are not in it,
  so a command cannot have another app run something outside the sandbox. Setuid programs such as
  `ps` cannot be started.
- A read-denied path cannot be renamed or deleted, and neither can the folders above any denied
  path. Without that, `mv .env x && cat x` works wherever the folder is writable.
- Hard links to a read-denied file are refused by Seatbelt itself. Matching ignores case, as APFS does.

## Tests

```sh
cargo test -p sandhold                                          # unit tests and the escape suite
SANDHOLD_SRT=/path/to/srt cargo test -p sandhold --test escape -- --nocapture   # with srt as the oracle
```

The escape suite (`tests/escape.rs`) builds a fake machine (a home with keys in it, a runtime with its
store, two agents, a git workspace) and runs each case three ways:
1. unconfined, where every attack must succeed, or the case would pass with no sandbox at all;
2. under sandhold;
3. under srt when `SANDHOLD_SRT` names its binary.

A case where sandhold and srt disagree fails unless `EXPLAINED` in the suite says why.
`SANDHOLD_ESCAPE_VERBOSE=1` prints each run's stderr.
