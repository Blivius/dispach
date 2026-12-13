# sandhold

Runs a command inside a sandbox described by a settings file. The command, and everything it starts,
can read, write and connect only where the settings allow, and cannot loosen that.

```sh
sandhold --settings settings.json -- git status
sandhold --settings settings.json --print-profile    # the macOS profile it would apply
```

Built so far: **macOS**, the filesystem and the network. A Seatbelt profile is applied with
`sandbox_init` before the command is exec'd, and a domain allowlist is enforced by a proxy sandhold
serves. Linux (Landlock) and resource limits come next. On other platforms it refuses rather than
runs unconfined.

## Exit status

- **125**, with a `sandhold:` line on stderr: it could not confine (bad arguments, an unreadable or
  invalid settings file, a profile Seatbelt rejects). Nothing ran.
- **126 / 127**: the sandbox was on but the command could not be started, or was not found.
- Anything else is the command's own. With domain lists sandhold stays as the command's parent and
  exits with its status, or 128 plus the signal that ended it.

With domain lists the command runs in a process group of its own, which gets the terminal when
sandhold has it, so Ctrl-C and terminal input reach the command as usual. sandhold passes `SIGTERM`,
`SIGHUP`, `SIGINT` and `SIGQUIT` on to the group. After `SIGTERM` or `SIGHUP` it kills the group a
second later, inside the two seconds Dispach waits before its own `SIGKILL`. When the command exits,
whatever it left running is killed, because a leftover process keeps its grant to the proxy's port and
would reach whatever binds that port next. A process that leaves the group with `setsid()` survives
this, and so does the group if sandhold itself is `SIGKILL`ed. Ctrl-Z is not supported.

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
| `network` | `"none"` (default), `"any"`, or `{"allowedDomains": [...], "deniedDomains": [...]}`. |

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

## Network

`"none"` refuses every connection and `"any"` refuses none. With domain lists, written as srt writes
them, sandhold serves a proxy on a loopback port, and the command can connect to that port and
nowhere else. It cannot resolve a name either, so every connection goes through the proxy, which
decides:

```json
"network": {
  "allowedDomains": ["github.com", "*.github.com", "registry.npmjs.org", "localhost:11434"],
  "deniedDomains": ["gist.github.com"]
}
```

- An entry is a name, `*.name` (subdomains only, and never as broad as `*.com`), `localhost`, an IPv4
  address or a bracketed IPv6 one, each optionally with `:port`. `deniedDomains` also takes `*`.
- A denied entry beats an allowed one, and anything neither names is refused.
- A name is resolved once, by the proxy, and the address that passed is the one dialed. An allowed
  name may not resolve to this machine (loopback or any of its own addresses), `0.0.0.0`, link-local
  space, multicast, broadcast or a cloud metadata address, unless that address is itself listed. That
  includes their IPv6 forms that carry an IPv4 address. `localhost` reaches loopback and nothing
  else. Private ranges such as `10.0.0.0/8` stay reachable, as an intranet name is a fair thing to
  allow.
- A host whose last label starts with a digit must be a whole dotted-quad address. `127.1`,
  `2130706433` and `0x7f.1` all mean 127.0.0.1 to the system resolver, so they are refused rather
  than decoded.
- The proxy speaks HTTP (`CONNECT` and plain `http://` requests) and SOCKS5 on one port, which it
  holds on both `127.0.0.1` and `::1`. The profile allows TCP to that port and nothing else, UDP
  included. A plain `http://` request is one per connection, and both its request head and the
  response head say `Connection: close`, so a client never sends a request for another host down a
  connection already dialed.
- The command gets `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `GRPC_PROXY` and `FTP_PROXY` (and their
  lowercase forms), `NODE_USE_ENV_PROXY=1`, the JVM's proxy properties in `JAVA_TOOL_OPTIONS` (added
  to any already set), `RSYNC_PROXY`, and a `GIT_SSH_COMMAND` that sends ssh through SOCKS5 with
  macOS's `nc`. `NO_PROXY` is removed, because a destination the proxy does not see is refused.
- Each refusal is one line on stderr, such as `sandhold: blocked example.org:443 (not in
  allowedDomains)`, and the protocol's own refusal to the client (HTTP 403, or SOCKS reply 2).

**Ceilings.** Certificate checks need macOS's trust services (Go asks `trustd.agent`, Apple's curl
and git ask `TrustEvaluationAgent`), and trustd fetches the revocation and issuer URLs a certificate
names outside the proxy. A command could make it fetch a URL that carries data. srt keeps them closed
unless told otherwise, which breaks HTTPS for Apple's curl, git and every Go program, so sandhold opens
them. The proxy starts a thread per connection, with no cap until resource limits land. A connection
that goes around the proxy (`curl --noproxy '*'`) fails with the client's own error, and no
`sandhold:` line, as Seatbelt refuses it before the proxy sees it.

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
SANDHOLD_NET=1 cargo test -p sandhold --test escape                             # adds the cases that need the internet
```

The escape suite (`tests/escape.rs`) builds a fake machine (a home with keys in it, a runtime with its
store, two agents, a git workspace) and runs each case three ways:
1. unconfined, where every attack must succeed, or the case would pass with no sandbox at all;
2. under sandhold;
3. under srt when `SANDHOLD_SRT` names its binary.

A case where sandhold and srt disagree fails unless `EXPLAINED` in the suite says why.
`SANDHOLD_ESCAPE_VERBOSE=1` prints each run's stderr.
