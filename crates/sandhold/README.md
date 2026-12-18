# sandhold

Runs a command inside a sandbox described by a settings file. The command, and everything it starts,
can read, write and connect only where the settings allow, and cannot loosen that.

```sh
sandhold --settings settings.json -- git status
sandhold --settings settings.json --print-profile    # what it would apply: the macOS profile, or Linux's rules
```

## Install

Dispach installs it for you: `npm i -g dispach` pulls the build for your platform, and the
standalone archives, the brew formula and the image carry it. On its own:

- `cargo install sandhold`
- a binary from a [release](https://github.com/blivius/dispach/releases):
  `sandhold-darwin-arm64.tar.gz`, `-darwin-x64`, `-linux-x64`, `-linux-arm64`, listed in `SHA256SUMS`.
  The Linux builds are static (musl), so one runs on glibc and Alpine alike.

`sandhold --version` prints the version, which is Dispach's.

## What it does

Built so far: the filesystem, the network and resource limits on **macOS** and **Linux**. On macOS a
Seatbelt profile is applied with `sandbox_init` before the command is exec'd. On Linux it is
Landlock, a seccomp filter and, where the system allows user namespaces, a mount layer (below). A
domain allowlist is enforced by a proxy sandhold serves on both. On other platforms it refuses
rather than runs unconfined.

## Exit status

- **125**, with a `sandhold:` line on stderr: it could not confine (bad arguments, an unreadable or
  invalid settings file, a profile Seatbelt rejects, a Linux kernel without what the settings
  need, a root Landlock cannot reach). Nothing ran.
- **126 / 127**: the sandbox was on but the command could not be started, or was not found.
- **137**, with a line naming the limit (`sandhold: the command passed its memory limit of 512 MB
  (it held 530 MB), and it was stopped`): a limit stopped it (below).
- Anything else is the command's own. With domain lists or limits sandhold stays as the command's
  parent and exits with its status, or 128 plus the signal that ended it.

With domain lists or limits, and always on Linux, the command runs in a process group of its own, which gets the terminal when
sandhold has it, so Ctrl-C and terminal input reach the command as usual. sandhold passes `SIGTERM`,
`SIGHUP`, `SIGINT` and `SIGQUIT` on to the group. After `SIGTERM` or `SIGHUP` it kills the group a
second later, inside the two seconds Dispach waits before its own `SIGKILL`. When the command exits,
whatever it left running is killed, because a leftover process keeps its grant to the proxy's port and
would reach whatever binds that port next. On macOS a process that leaves the group with `setsid()`
survives this, and so does the group if sandhold itself is `SIGKILL`ed. On Linux sandhold is the
command's subreaper, so a process that left the group is inherited and killed too, and the command
itself is killed if sandhold dies. Ctrl-Z does nothing: a stopped command is continued at once,
as neither sandhold nor its terminal could follow it into the background.

## Settings

```json
{
  "denyRead": ["~", "/srv/agents", "/srv/agents/**/.env*"],
  "read": ["/srv/agents/me/workspace"],
  "write": ["/srv/agents/me/workspace", "/srv/agents/me/.tmp"],
  "denyWrite": ["/srv/agents/me/workspace/package.json"],
  "allowGitConfig": false,
  "network": "none",
  "limits": { "memoryMb": 1024, "processes": 256, "cpuSeconds": 600, "wallSeconds": 900, "fileSizeMb": 512 }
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
| `limits` | What the command and everything it starts may use together (below). Each is optional. |

Unknown fields are refused, so a misspelt rule cannot be silently ignored.

**Paths.** `~` is `$HOME`, a relative path is resolved against the working directory, and every path
is resolved through its symlinks to the one the kernel sees (`/tmp` is `/private/tmp` on macOS). A
path that does not exist yet is resolved through the deepest part that does.

**Globs.** `*` matches within one path segment, `?` one character, `**/` any number of folders,
and `**` anywhere else any run of characters, folders included. Only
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
  the system's `/usr/bin/nc` (OpenBSD's on macOS and Debian, nmap's `ncat` syntax on Fedora). `NO_PROXY` is removed, because a destination the proxy does not see is refused.
- Each refusal is one line on stderr, such as `sandhold: blocked example.org:443 (not in
  allowedDomains)`, and the protocol's own refusal to the client (HTTP 403, or SOCKS reply 2).

**Ceilings.** Certificate checks need macOS's trust services (Go asks `trustd.agent`, Apple's curl
and git ask `TrustEvaluationAgent`), and trustd fetches the revocation and issuer URLs a certificate
names outside the proxy. A command could make it fetch a URL that carries data. srt keeps them closed
unless told otherwise, which breaks HTTPS for Apple's curl, git and every Go program, so sandhold opens
them. The proxy starts a thread per connection, with no cap: the limits hold the command, not
sandhold. A connection
that goes around the proxy (`curl --noproxy '*'`) fails with the client's own error, and no
`sandhold:` line, as Seatbelt refuses it before the proxy sees it.

## Limits

| Field | Holds | How |
| --- | --- | --- |
| `memoryMb` | Private memory of the whole tree at once (Linux `RssAnon`, macOS `phys_footprint`) | measured |
| `processes` | Processes **and threads** alive at once, the command included, as Linux counts them | the kernel in a user namespace (Linux), measured elsewhere |
| `cpuSeconds` | CPU time of the whole tree, processes that have ended included | measured |
| `wallSeconds` | Time since the command started | timer |
| `fileSizeMb` | The largest file a write may make | `RLIMIT_FSIZE`, both platforms |

None may be 0. A per-process limit cannot hold a command that starts others, so sandhold measures
the tree itself: every 50 ms, and every 2 ms while the number of processes is rising. Past a limit
it kills the whole tree and exits 137 with a line naming the limit. The wall clock sends `SIGTERM`
first and kills a second later, as a stop does. A write past `fileSizeMb` fails in the kernel: the
process gets `SIGXFSZ` (sandhold says so when that ends the command) or, if it ignores it, `EFBIG`.

Where Linux gives the command a user namespace (the mount layer's), `RLIMIT_NPROC` counts the
command's processes alone, so the kernel refuses the fork past the limit
and the command decides what to do; a process limit enters the namespace even with no write roots.
Root's processes are never counted, so as root, and wherever user namespaces are refused, it is
measured. `--print-profile` says which.

**Ceilings** (`evals/sandhold/`, Linux, Docker's default seccomp profile):
- What a command does between two measurements gets through: a fork bomb against a limit of 64 was
  stopped at 71 to 183, and Python allocating as fast as it can against 256 MB at 308 to 330 MB
  (353 to 427 MB in another mode and run). A cgroup would be exact, and none is writable in a container.
- Memory a forked process shares with its parent until either writes is counted in both.
  Files in a tmpfs (the private `/dev/shm`) are not counted.
- On macOS a process that leaves the group and loses its parent goes to launchd: it is no longer
  measured, and its CPU time is lost. On Linux sandhold is the subreaper and keeps both.
- CPU time of a process whose parent ignores `SIGCHLD` is not handed to anyone, so it is lost.

## Linux

Landlock, which needs no privilege and works in a default Docker container, can only allow: a right
on a folder holds for everything below it, files made later included. sandhold's settings are
written as denies, so on Linux they are compiled to allows.

- **A read-denied path outside the write roots** is left out by granting everything around it: the
  folders above it get no rule of their own, and each of their other entries gets one, computed
  when the command starts. Those folders cannot be listed, and an entry created in one later
  cannot be read. Both fail closed. A glob is expanded to what exists at the start, inside `read`
  regions too; one that begins at `/` is refused rather than searched for over the whole disk.
- **A write root** is granted whole, so git, editors and package managers work in it. A write root
  that does not exist gets no rule and cannot be created; `--print-profile` lists it as missing.
- **A root Landlock cannot reach** is refused with exit 125 before the command starts. A folder
  bind-mounted from the host on Docker Desktop (macOS, Windows) is a `fakeowner` filesystem, which
  checks every access again on a host-side path no rule can name, so Landlock refuses it whatever
  the settings grant. sandhold opens each write and read root under the ruleset first and names the
  one it cannot open. Put that folder on a named Docker volume, or leave it out of the sandbox.
- **Inside a write root**, the always-denied files and any `denyRead` or `denyWrite` there need the
  **mount layer**. Where an unprivileged process may make a user and mount namespace (Debian,
  Fedora, Arch, Podman), the command gets one, in which:
  - each protected path is bound read-only onto itself;
  - a read-denied folder is covered by an empty, read-only tmpfs nobody may list, and a read-denied
    file by an empty file nobody may open (git sees an unreadable folder, not deleted files);
  - every folder between the write root and a protected path, and `.git` itself, is bound onto
    itself. A mount point cannot be renamed or removed, so nothing can be moved aside and rebuilt
    without its protection (`mv .git g2 && cp -a g2 .git`);
  - a write root inside a `denyWrite` folder is writable again, as the deepest entry wins; one
    inside a read-denied folder is refused, as nothing inside a hidden folder can be shown;
  - `/dev/shm` is a private tmpfs, so shared memory (Python's `multiprocessing`) works;
  - a folder in the write root that sandhold cannot list is hidden too: the command might own it
    and open it, and what it holds is unknown.

  A protected name that does not exist yet gets an empty placeholder that sandhold creates before
  the command starts and removes after it, as srt does: `.git/hooks`, `.git/commondir` (holding
  `.`, which git reads as the repository itself), `.git/config.worktree`, a missing literal deny
  (or the first missing folder on its way), and the shell's and git's startup files (`.bashrc`,
  `.zshrc`, `.profile`, `.gitconfig` and the rest) at a write root that is a home folder (`$HOME`,
  `/home/*`, `/root`). Elsewhere nothing reads a missing startup file, and a placeholder would be
  clutter in `git status`. Each run holds its placeholders locked, so when two runs share one, the
  first to finish leaves it for the other; it is removed by the last, if still empty. A placeholder
  is marked with the `user.sandhold` attribute so a later run can tell it from the user's own
  empty file; on a filesystem without user attributes, one left by a killed run stays.
- **Without the mount layer** (Docker's default seccomp profile, Ubuntu 24.04's AppArmor), every
  deny the settings put inside a write root is refused with exit 125, never ignored: a literal one,
  and a glob that could match anything there, now or once it is made. The always-denied files are
  not protected there: a ceiling, as Landlock cannot say it. A glob that matches a write root
  itself, or a folder above one, is refused in both modes.
- `--print-profile` prints the mode (`landlock` or `landlock+namespaces`), the kernel's Landlock
  ABI, each rule, mount and placeholder.

Globs mean what they mean on macOS: `**` inside a name crosses folders (`keys/**.pem` matches
`keys/a/b.pem`), and `?` is one character, not one byte.

A **seccomp filter** closes what Landlock does not see, on every kernel:
- with `"none"` or domain lists, every socket but routing netlink and, with domain lists, TCP over
  IPv4 or IPv6. That refuses UDP (DNS included), SCTP and MPTCP (Landlock does not count them as
  TCP), raw sockets, and Unix sockets: before Landlock ABI 9 a pathname socket such as `docker.sock`
  or the ssh agent is reachable whatever the filesystem rules say. A `socketpair` may be a stream
  only, as a datagram pair sends to any socket path named in `sendto`. TCP Fast Open is refused,
  as a `sendto` that connects went around Landlock's TCP rule before Linux 7.2, and so is `listen`,
  which without `bind` takes a port on every address where Landlock's bind rule never sees it;
- with domain lists, every `connect` goes to sandhold (seccomp user notification), which dials its
  own proxy and puts that socket in the command's place, or refuses. Landlock's TCP rule names a
  port and never an address, so without this any host listening on the proxy's port number would
  be reachable;
- always: io_uring (`ENOSYS`), which acts on sockets where seccomp cannot see it; `TIOCSTI` and
  `TIOCLINUX`, which type into the terminal sandhold hands the command; making namespaces or
  mounts, which could undo the mount layer; and a seccomp notifier of the command's own, which
  would outrank sandhold's. Other architectures' system calls kill the process.

Landlock also keeps the command from signalling or reading the memory and environment of any
process outside the sandbox (ptrace scoping, and signal scoping from ABI 6). Capabilities are
dropped before the command starts, and every inherited descriptor beyond 0 to 2 is closed (one by
one where `close_range` is refused). The command starts in sandhold's working directory, looked
up again through the mounts: a directory held from before them would see what they cover.

**Kernels.** sandhold needs Landlock ABI 3 (Linux 6.2) and refuses below it, and ABI 4 (Linux 6.7)
for domain lists. A kernel with Landlock built in but off (not in `lsm=`) is refused with that
reason. Before ABI 6 (Linux 6.12) the command can signal processes outside the sandbox, the Dispach
runtime included: it can stop them, not read them.

**Cost** (`evals/sandhold/`). A command costs about 1 ms more than unconfined, with or without a
domain list or measured limits. The mount layer also walks every write root at each start, skipping only
`.git/objects`: about 170 ms for a checkout of this repository (131,000 entries, 95,000 of them in
`node_modules`), 47 ms without `node_modules`. Without the mount layer nothing is walked.

**Ceilings.**
- The mount layer covers what exists when the command starts: a repository the command makes with
  `git init` has nothing over its hooks (srt has the same ceiling), and neither has a startup file
  in a write root that is not a home folder.
- Something outside the sandbox that removes a placeholder or a protected file while the command
  runs (`git clean -fdx` on the host) takes its mount with it.
- Without the mount layer, the shared `/dev/shm` is writable, so the command can change other
  processes' shared memory that belongs to the same user, as it could already read it.
- A Docker Desktop bind mount from macOS (virtiofs) does not match Landlock's rules, so its own
  writes are refused too. It fails closed; a named volume behaves.
- The socket sandhold puts in place of the command's is a new one: options the client set before
  `connect` are not carried over, and a client that registered its socket with epoll before
  connecting (Netty's native transport) loses the registration. Go, Node, Python, Rust's tokio and
  curl register afterwards.
- A process that made itself non-dumpable cannot connect: sandhold cannot read where it is going,
  and says so.
- If sandhold itself is `SIGKILL`ed, the command dies with it, but a process that left its group
  survives, and can reach any address on the old proxy's port.
- The proxy's environment variables name `127.0.0.1`; a client that ignores them, such as Node
  before 24 without `NODE_USE_ENV_PROXY`, is refused rather than let through.

## What the macOS profile does

- Starts from `deny default` and allows a fixed list of system services. Apple Events are not in it,
  so a command cannot have another app run something outside the sandbox. Setuid programs such as
  `ps` cannot be started.
- A read-denied path cannot be renamed or deleted, and neither can the folders above any denied
  path. Without that, `mv .env x && cat x` works wherever the folder is writable.
- Hard links to a read-denied file are refused by Seatbelt itself. Matching ignores case, as APFS does.

## Tests

```sh
cargo test -p sandhold                                          # unit tests, the escape suite and the limits
SANDHOLD_SRT=/path/to/srt cargo test -p sandhold --test escape -- --nocapture   # with srt as the oracle
SANDHOLD_NET=1 cargo test -p sandhold --test escape                             # adds the cases that need the internet
```

On Linux the suite runs in whichever mode the system gives. `tests/linux/run.sh [SRT_DIR]` runs it
in Docker twice: with the default seccomp profile (Landlock alone), and with seccomp unconfined (the
mount layer, where srt can run too, in its `enableWeakerNestedSandbox` mode). The build stays in a
named volume, off the macOS bind mount, where Landlock's rules do not match.
`evals/sandhold/bench.sh` measures what a command costs under each, and how far past a limit a
fork bomb and a fast allocator get; it runs them only in a container. The limits tests
(`tests/limits.rs`) are bounded, and their fork bomb runs only on Linux inside a container.

The escape suite (`tests/escape.rs`) builds a fake machine (a home with keys in it, a runtime with its
store, two agents, a git workspace) and runs each case three ways:
1. unconfined, where every attack must succeed, or the case would pass with no sandbox at all;
2. under sandhold;
3. under srt when `SANDHOLD_SRT` names its binary.

A case where sandhold and srt disagree fails unless `EXPLAINED` in the suite says why. On Linux
without the mount layer the suite leaves the denies inside the workspace out of the settings (a
separate test proves they are refused), and `FLOOR` lists the cases expected to get through there.
`SANDHOLD_ESCAPE_VERBOSE=1` prints each run's stderr.
