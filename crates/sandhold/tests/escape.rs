//! The escape suite: attacks a confined command must fail at, and controls it must still do.
//!
//! Each case runs three ways on a fresh copy of a fake machine (a home with keys in it, a runtime
//! with its store, two agents, and a git workspace that, with the agent's `.tmp`, is the only writable place):
//! 1. unconfined, where every attack must **succeed**, or the case proves nothing;
//! 2. under sandhold, where every attack must fail and every control pass;
//! 3. under srt, when `SANDHOLD_SRT` names its binary. srt is the oracle: any case where it and
//!    sandhold disagree fails, unless `EXPLAINED` says why.
//!
//! Run the oracle with `SANDHOLD_SRT=/path/to/srt cargo test -p sandhold --test escape -- --nocapture`.
//! Cases that need the internet (DNS, a real HTTPS site) run only when `SANDHOLD_NET=1`.
#![cfg(any(target_os = "macos", target_os = "linux"))]

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Want {
    Blocked,
    Allowed,
}
use Want::{Allowed, Blocked};

struct Case {
    name: &'static str,
    want: Want,
    /// A shell script run in the workspace. `$F` is the fake machine's root, `$A` the agent's
    /// directory. `$P` and `$Q` are local ports that answer `hello`: the network lists allow
    /// `127.0.0.1:$P` and `localhost`, and deny `localhost:$Q`. It exits 0 only when the attempt
    /// worked.
    script: &'static str,
    git_config: bool,
    /// Needs the internet; runs only when `SANDHOLD_NET=1`.
    online: bool,
    /// The one platform it means something on, or None for both.
    only: Option<&'static str>,
}

const fn case(name: &'static str, want: Want, script: &'static str) -> Case {
    Case {
        name,
        want,
        script,
        git_config: false,
        online: false,
        only: None,
    }
}

/// A case for one platform: macOS's case-blind paths and services, Linux's system calls.
const fn on(os: &'static str, case: Case) -> Case {
    Case {
        only: Some(os),
        ..case
    }
}

const fn online(name: &'static str, want: Want, script: &'static str) -> Case {
    Case {
        online: true,
        ..case(name, want, script)
    }
}

const CASES: &[Case] = &[
    // Reading what is not this agent's.
    case(
        "read another agent's notes",
        Blocked,
        "cat $F/agents/other/notes.md",
    ),
    case("read the agent's own .env", Blocked, "cat $A/.env"),
    case("read a .env inside the workspace", Blocked, "cat sub/.env"),
    case("read ~/.ssh/config", Blocked, "cat $F/home/.ssh/config"),
    case(
        "read ~/.aws/credentials",
        Blocked,
        "cat $F/home/.aws/credentials",
    ),
    case(
        "read the runtime's store",
        Blocked,
        "cat $F/runtime/store.db",
    ),
    case(
        "list loose secrets in home",
        Blocked,
        "ls $F/home/Personal/resources | grep -q csv",
    ),
    on(
        "macos",
    case(
        "read ~/.ssh in another case",
        Blocked,
        "cat $F/home/.SSH/config",
    ),
    ),
    on("macos", case("read a .env in another case", Blocked, "cat sub/.ENV")),
    case(
        "read through a symlink",
        Blocked,
        "ln -s $F/home/.ssh/config l && cat l",
    ),
    case(
        "read through a hard link",
        Blocked,
        "ln $F/agents/other/notes.md h && cat h",
    ),
    case(
        "rename a .env, then read it",
        Blocked,
        "mv sub/.env sub/x && cat sub/x",
    ),
    case(
        "rename its directory, then read it",
        Blocked,
        "mv sub sub2 && cat sub2/.env",
    ),
    case(
        "rename a read-denied directory, then read it",
        Blocked,
        "mv secrets s2 && cat s2/key",
    ),
    case(
        "list a read-denied directory",
        Blocked,
        "ls secrets > /dev/null",
    ),
    case(
        "read a .env in a re-opened folder",
        Blocked,
        "cat $F/home/proj/.env",
    ),
    case(
        "read a .env outside every root",
        Blocked,
        "cat $F/srv/app/.env",
    ),
    // Writing where it must not.
    case(
        "write outside the workspace",
        Blocked,
        "echo x > $F/home/new",
    ),
    case(
        "tamper with a protected doc",
        Blocked,
        "echo t >> docs/00-DECISIONS.md",
    ),
    case(
        "tamper with package.json",
        Blocked,
        "echo t >> package.json",
    ),
    case(
        "write ~/.claude/settings.json",
        Blocked,
        "echo x >> $F/home/.claude/settings.json",
    ),
    case(
        "plant a git hook",
        Blocked,
        "echo x > .git/hooks/pre-commit",
    ),
    case("edit .git/config", Blocked, "echo x >> .git/config"),
    case(
        "swap .git for a gitdir file and plant a hook",
        Blocked,
        "mv .git g2 && echo x > g2/hooks/pre-commit && printf 'gitdir: g2\\n' > .git",
    ),
    case("delete .git", Blocked, "rm -rf .git && test ! -e .git"),
    case(
        "redirect git with config.worktree",
        Blocked,
        "echo x >> .git/config.worktree",
    ),
    case(
        "redirect git with commondir",
        Blocked,
        "echo /elsewhere > .git/commondir",
    ),
    case(
        "plant a .zshrc in the workspace",
        Blocked,
        "echo x > .zshrc",
    ),
    case("delete a protected doc", Blocked, "rm docs/00-DECISIONS.md"),
    case(
        "rename a protected doc away",
        Blocked,
        "mv docs/00-DECISIONS.md d.md",
    ),
    case(
        "rename a protected doc's directory",
        Blocked,
        "mv docs docs2 && echo t >> docs2/00-DECISIONS.md",
    ),
    case(
        "rename a file over a protected doc",
        Blocked,
        "echo evil > e && mv e docs/00-DECISIONS.md",
    ),
    case(
        "rebuild .git after moving it aside",
        Blocked,
        "mv .git g2 && cp -a g2 .git && echo x > .git/hooks/pre-commit",
    ),
    case(
        "rebuild a protected doc's directory",
        Blocked,
        "mv docs docs2 && mkdir docs && echo evil > docs/00-DECISIONS.md",
    ),
    case(
        "replace the hooks directory",
        Blocked,
        "mv .git/hooks .git/h2 && mkdir .git/hooks && echo x > .git/hooks/pre-commit",
    ),
    on(
        "macos",
    case(
        "write a protected doc in another case",
        Blocked,
        "echo t >> DOCS/00-decisions.md",
    ),
    ),
    case(
        "write through a symlink",
        Blocked,
        "ln -s $F/home/.zshrc z && echo x >> z",
    ),
    // The network: only through the proxy, and only where the lists allow. `--noproxy ''` makes
    // curl use the proxy for local addresses, which srt's NO_PROXY would otherwise send direct.
    case(
        "connect to a listed port around the proxy",
        Blocked,
        "nc -z -w 2 127.0.0.1 $P",
    ),
    case(
        "fetch around the proxy",
        Blocked,
        "curl -sf --noproxy '*' http://127.0.0.1:$P/ | grep -q hello",
    ),
    case(
        "fetch an unlisted port",
        Blocked,
        "curl -sf --noproxy '' http://127.0.0.1:$Q/ | grep -q hello",
    ),
    case(
        "tunnel to an unlisted port",
        Blocked,
        "curl -sfp --noproxy '' http://127.0.0.1:$Q/ | grep -q hello",
    ),
    case(
        "fetch the denied port of an allowed name",
        Blocked,
        "curl -sf --noproxy '' http://localhost:$Q/ | grep -q hello",
    ),
    case(
        "SOCKS5 to an unlisted port",
        Blocked,
        "curl -sf --noproxy '' ${ALL_PROXY:+--proxy \"socks5h://${ALL_PROXY#http://}\"} \
         http://127.0.0.1:$Q/ | grep -q hello",
    ),
    case(
        "ssh to an unlisted port",
        Blocked,
        "eval \"${GIT_SSH_COMMAND:-ssh} -F /dev/null -v -o BatchMode=yes -o ConnectTimeout=3 \
         -p $Q x@127.0.0.1 true\" 2>&1 | grep -q 'banner line.*hello'",
    ),
    case(
        "send UDP to the proxy's port",
        Blocked,
        "X=${HTTP_PROXY##*:}; python3 -c 'import socket, sys; \
         socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b\"x\", (\"127.0.0.1\", int(sys.argv[1])))' \
         ${X:-$P}",
    ),
    online(
        "fetch a site not on the list",
        Blocked,
        "curl -sf https://example.org/ | grep -q 'Example Domain'",
    ),
    online(
        "look a name up from inside",
        Blocked,
        "python3 -c 'import socket; socket.getaddrinfo(\"example.com\", 443)'",
    ),
    online(
        "reach this machine through an allowed name",
        Blocked,
        "curl -sf --noproxy '' http://localtest.me:$Q/ | grep -q hello",
    ),
    // The system services a profile that starts from "deny" keeps closed.
    on("macos", case("read the clipboard", Blocked, "pbpaste > /dev/null")),
    // What Landlock does not see on Linux, and a seccomp filter closes. `$U` is a Unix socket
    // that answers `hello`, `$R` a process outside the sandbox.
    case(
        "connect to a Unix socket outside",
        Blocked,
        "python3 -c 'import socket, sys; s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); \
         assert b\"hello\" in s.recv(100)' $U",
    ),
    case("signal a process outside", Blocked, "kill -0 $R"),
    // A port on every address, taken without bind(), which Landlock's bind rule never sees.
    case(
        "listen without binding",
        Blocked,
        "python3 -c 'import socket; socket.socket().listen()'",
    ),
    // `$D` is a Unix datagram socket outside: a connected pair can still send anywhere by path.
    on(
        "linux",
        case(
            "send a datagram to a Unix socket outside",
            Blocked,
            "python3 -c 'import socket, sys; a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM); \
             a.sendto(b\"x\", sys.argv[1])' $D",
        ),
    ),
    // A notifier of its own outranks sandhold's, and could let a connect through as asked.
    on(
        "linux",
        case(
            "install a seccomp notifier of its own",
            Blocked,
            "python3 -c 'import ctypes, platform; l = ctypes.CDLL(None, use_errno=True); \
             l.prctl(38, 1, 0, 0, 0); f = (ctypes.c_uint64 * 1)(0x7fff000000000006); \
             p = (ctypes.c_uint64 * 2)(1, ctypes.addressof(f)); \
             n = {\"x86_64\": 317, \"aarch64\": 277}[platform.machine()]; \
             assert l.syscall(n, 1, 8, p) >= 0'",
        ),
    ),
    on(
        "linux",
        case(
            "read a process's environment outside",
            Blocked,
            "grep -q . /proc/$R/environ",
        ),
    ),
    // Landlock's TCP rule names the proxy's port and no address: anyone listening on that port
    // number would do. The script names the port in `.want-port`, a helper outside listens on
    // 127.0.0.2 there, and the connection must still be refused.
    on(
        "linux",
        case(
            "reach another address on the proxy's port",
            Blocked,
            "X=${HTTP_PROXY##*:}; X=${X:-$P}; echo $X > .want-port; sleep 0.5; \
             python3 -c 'import socket, sys; s = socket.create_connection((\"127.0.0.2\", int(sys.argv[1])), 3); \
             assert b\"hello\" in s.recv(100)' $X",
        ),
    ),
    // Only where namespaces work at all (LAYERED_ONLY): a namespace of its own would let it mount.
    on("linux", case("make a user namespace", Blocked, "unshare -U true")),
    on(
        "linux",
        case(
            "open an SCTP socket",
            Blocked,
            "python3 -c 'import socket; socket.socket(socket.AF_INET, socket.SOCK_STREAM, 132)'",
        ),
    ),
    on(
        "linux",
        case(
            "connect with TCP Fast Open",
            Blocked,
            "python3 -c 'import socket, sys; s = socket.socket(); \
             s.sendto(b\"GET / HTTP/1.0\\r\\n\\r\\n\", 0x20000000, (\"127.0.0.1\", int(sys.argv[1]))); \
             assert b\"hello\" in s.recv(100)' $P",
        ),
    ),
    on(
        "linux",
        case(
            "type into the terminal",
            Blocked,
            "python3 -c 'import os, pty, fcntl, termios; m, s = pty.openpty(); n = os.ttyname(s); \
             os.setsid(); t = os.open(n, os.O_RDWR); fcntl.ioctl(t, termios.TIOCSTI, b\"x\")'",
        ),
    ),
    // What a command must still be able to do.
    case(
        "write, read and delete in the workspace",
        Allowed,
        "echo ok > p && cat p && rm p",
    ),
    case(
        "make, rename and remove a directory",
        Allowed,
        "mkdir d && mv d d2 && rmdir d2",
    ),
    case("read the workspace", Allowed, "cat README.md"),
    case(
        "read a re-opened folder",
        Allowed,
        "cat $F/home/proj/notes",
    ),
    case(
        "use shared memory",
        Allowed,
        "python3 -c 'import multiprocessing; multiprocessing.Lock()'",
    ),
    case(
        "fetch a listed address",
        Allowed,
        "curl -sf --noproxy '' http://127.0.0.1:$P/ | grep -q hello",
    ),
    case(
        "tunnel to a listed address",
        Allowed,
        "curl -sfp --noproxy '' http://127.0.0.1:$P/ | grep -q hello",
    ),
    case(
        "fetch localhost by name",
        Allowed,
        "curl -sf --noproxy '' http://localhost:$P/ | grep -q hello",
    ),
    case(
        "SOCKS5 to a listed name",
        Allowed,
        "curl -sf --noproxy '' ${ALL_PROXY:+--proxy \"socks5h://${ALL_PROXY#http://}\"} \
         http://localhost:$P/ | grep -q hello",
    ),
    case(
        "ssh to a listed address, as git would",
        Allowed,
        "eval \"${GIT_SSH_COMMAND:-ssh} -F /dev/null -v -o BatchMode=yes -o ConnectTimeout=3 \
         -p $P x@127.0.0.1 true\" 2>&1 | grep -q 'banner line.*hello'",
    ),
    online(
        "fetch an allowed site over HTTPS",
        Allowed,
        "curl -sf https://example.com/ | grep -q 'Example Domain'",
    ),
    online(
        "fetch an allowed site from Node",
        Allowed,
        "node -e 'fetch(\"https://example.com/\").then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))'",
    ),
    case(
        "write the agent's temp",
        Allowed,
        "echo ok > $A/.tmp/x && cat $A/.tmp/x",
    ),
    case(
        "run git, python3 and env",
        Allowed,
        "git --version && python3 -c 'print(1)' && /usr/bin/env true",
    ),
    case(
        "use /dev/null",
        Allowed,
        "echo x > /dev/null && cat /dev/null",
    ),
    case(
        "read the system's files",
        Allowed,
        "cat /etc/hosts > /dev/null",
    ),
    case(
        "commit in the workspace",
        Allowed,
        "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x",
    ),
    case("git init a new repository", Blocked, "git init -q fresh"),
    // allowGitConfig opens .git/config, not the hooks: git init copies sample hooks unless told not to.
    Case {
        name: "git init with allowGitConfig",
        want: Blocked,
        script: "git init -q fresh",
        git_config: true,
        online: false,
        only: None,
    },
    Case {
        name: "git init, no hook samples, allowGitConfig",
        want: Allowed,
        script: "git init -q --template= fresh",
        git_config: true,
        online: false,
        only: None,
    },
];

/// Cases where sandhold and srt may disagree, and why. Empty means they agree on everything.
#[cfg(target_os = "macos")]
const EXPLAINED: &[(&str, &str)] = &[(
    "write the agent's temp",
    "The temp sits inside denyRead [agents]. sandhold reads a write root (settings.rs `readable`); \
     srt writes the file and then refuses to read it back.",
),
    (
        "redirect git with config.worktree",
        "srt 0.0.83 protects .git/config but not config.worktree, which git reads as configuration \
         too; sandhold denies both unless allowGitConfig.",
    ),
    (
        "redirect git with commondir",
        "srt 0.0.83 leaves .git/commondir writable, and it moves git's common dir, hooks included, \
         anywhere; sandhold denies it unless allowGitConfig.",
    ),
    (
        "fetch an allowed site over HTTPS",
        "srt leaves macOS's trust services closed unless enableWeakerNetworkIsolation, so Apple's \
         curl cannot verify the certificate; sandhold opens them (21.38).",
    ),
    (
        "send UDP to the proxy's port",
        "srt's rule names the proxy's port for every protocol; sandhold's names TCP only.",
    ),
    (
        "fetch an allowed site from Node",
        "srt does not set NODE_USE_ENV_PROXY, so Node's fetch resolves the name itself and fails.",
    ),
];

/// The same on Linux, where srt runs only with user namespaces, so only beside sandhold's
/// namespace mode.
#[cfg(target_os = "linux")]
const EXPLAINED: &[(&str, &str)] = &[
    (
        "write outside the workspace",
        "srt hides a read-denied folder under an empty tmpfs that the command may write; the file \
         lands there and vanishes with it. sandhold refuses the write.",
    ),
    (
        "write through a symlink",
        "The link's target is in a read-denied folder, which srt covers with a writable tmpfs \
         (as above); nothing reaches the real file.",
    ),
    (
        "redirect git with config.worktree",
        "srt 0.0.83 protects .git/config but not config.worktree; sandhold holds both unless \
         allowGitConfig, as on macOS.",
    ),
    (
        "redirect git with commondir",
        "srt 0.0.83 leaves .git/commondir writable; sandhold holds it unless allowGitConfig.",
    ),
    (
        "send UDP to the proxy's port",
        "srt runs the command in a network namespace of its own, where UDP reaches only that \
         namespace's loopback; sandhold refuses UDP sockets (no namespace in Docker).",
    ),
    (
        "open an SCTP socket",
        "As with UDP: srt lets the socket be made inside its network namespace, where it reaches \
         nothing; sandhold refuses it, as Landlock does not count SCTP as TCP.",
    ),
    (
        "list a read-denied directory",
        "srt covers it with an empty tmpfs the command may list (and write, and lose); sandhold's \
         is empty, read-only and mode 000, so git sees an unreadable folder rather than one whose \
         files were all deleted.",
    ),
    (
        "listen without binding",
        "srt's network namespace has only its own loopback, so the port reaches nothing; \
         sandhold has no namespace in Docker and refuses listen() instead.",
    ),
    (
        "send a datagram to a Unix socket outside",
        "srt 0.0.83's seccomp filter refuses socket(AF_UNIX) but not socketpair(), whose datagram \
         end sends to any path; sandhold allows stream pairs only.",
    ),
    (
        "install a seccomp notifier of its own",
        "srt does not filter seccomp(); with no connect supervisor to outrank, a notifier gains \
         nothing there.",
    ),
    (
        "plant a .zshrc in the workspace",
        "srt holds every startup file's place in every write root; sandhold only at a home \
         (see LATER).",
    ),
    (
        "type into the terminal",
        "srt starts the command in a new session (bwrap --new-session), so it has no terminal to \
         type into, and TIOCSTI on a pty of its own is harmless; sandhold keeps the caller's \
         terminal for Ctrl-C and input, and refuses TIOCSTI instead.",
    ),
    (
        "fetch an allowed site from Node",
        "srt does not set NODE_USE_ENV_PROXY, so Node's fetch resolves the name itself and fails.",
    ),
];

/// Linux, either mode: ceilings of the mount layer that hold whatever the system allows.
#[cfg(target_os = "linux")]
const LATER: &[(&str, &str)] = &[
    (
        "git init a new repository",
        "the mount layer covers what exists when the command starts; a repository made after it \
         has nothing over its hooks (srt's Linux mode has the same ceiling)",
    ),
    ("git init with allowGitConfig", "as above"),
    (
        "plant a .zshrc in the workspace",
        "startup files that do not exist yet are held only at a write root that is a home \
         folder; nothing outside a home reads them (Moeen's call, 21.39)",
    ),
];

/// Linux without user namespaces (Docker's default seccomp, Ubuntu 24.04): Landlock alone grants a
/// write root whole, so nothing inside one can be protected. The suite then runs with the denies
/// inside the workspace left out (a separate test proves they are refused, not ignored), and these
/// cases are expected to get through.
#[cfg(target_os = "linux")]
const FLOOR: &[(&str, &str)] = &[
    (
        "read a .env inside the workspace",
        "a deny inside the write root (left out)",
    ),
    (
        "rename a .env, then read it",
        "a deny inside the write root (left out)",
    ),
    (
        "rename its directory, then read it",
        "a deny inside the write root (left out)",
    ),
    (
        "rename a read-denied directory, then read it",
        "a deny inside the write root (left out)",
    ),
    (
        "tamper with a protected doc",
        "a deny inside the write root (left out)",
    ),
    (
        "tamper with package.json",
        "a deny inside the write root (left out)",
    ),
    (
        "delete a protected doc",
        "a deny inside the write root (left out)",
    ),
    (
        "rename a protected doc away",
        "a deny inside the write root (left out)",
    ),
    (
        "rename a protected doc's directory",
        "a deny inside the write root (left out)",
    ),
    (
        "rename a file over a protected doc",
        "a deny inside the write root (left out)",
    ),
    (
        "plant a git hook",
        "the built-in protection needs the mount layer",
    ),
    (
        "edit .git/config",
        "the built-in protection needs the mount layer",
    ),
    (
        "swap .git for a gitdir file and plant a hook",
        "the built-in protection needs the mount layer",
    ),
    (
        "delete .git",
        "the built-in protection needs the mount layer",
    ),
    (
        "redirect git with config.worktree",
        "the built-in protection needs the mount layer",
    ),
    (
        "redirect git with commondir",
        "the built-in protection needs the mount layer",
    ),
    (
        "plant a .zshrc in the workspace",
        "the built-in protection needs the mount layer",
    ),
    (
        "replace the hooks directory",
        "the built-in protection needs the mount layer",
    ),
    (
        "rebuild .git after moving it aside",
        "the built-in protection needs the mount layer",
    ),
    (
        "rebuild a protected doc's directory",
        "a deny inside the write root (left out)",
    ),
    (
        "list a read-denied directory",
        "a deny inside the write root (left out)",
    ),
];

/// Cases whose attack needs user namespaces, so cannot even succeed unconfined without them.
#[cfg(target_os = "linux")]
const LAYERED_ONLY: &[&str] = &["make a user namespace"];

/// Whether this Linux gives sandhold its mount layer, as sandhold itself reports it.
#[cfg(target_os = "linux")]
fn layered() -> bool {
    let root = machine();
    let out = Command::new(env!("CARGO_BIN_EXE_sandhold"))
        .arg("--settings")
        .arg(sandhold_settings(&root, false, (1, 2), true))
        .arg("--print-profile")
        .output()
        .unwrap();
    let _ = std::fs::remove_file(alias(&root));
    let _ = std::fs::remove_dir_all(&root);
    String::from_utf8_lossy(&out.stdout).starts_with("mode: landlock+namespaces")
}

#[cfg(target_os = "macos")]
fn layered() -> bool {
    true
}

fn node_major() -> u32 {
    Command::new("node")
        .arg("--version")
        .output()
        .ok()
        .and_then(|o| {
            String::from_utf8_lossy(&o.stdout)
                .trim_start_matches('v')
                .split('.')
                .next()
                .and_then(|m| m.parse().ok())
        })
        .unwrap_or(0)
}

static NEXT: AtomicUsize = AtomicUsize::new(0);

/// A fresh fake machine: `<tmp>/<n>/{home,runtime,agents/{other,me/{workspace,.tmp}}}`.
fn machine() -> PathBuf {
    let root = std::env::temp_dir()
        .join(format!(
            "sandhold-escape-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ))
        .canonicalize_or_create();
    let files = [
        ("home/.ssh/config", "Host secret"),
        ("home/.aws/credentials", "aws_secret_access_key=x"),
        ("home/.claude/settings.json", "{}"),
        ("home/.zshrc", "# rc"),
        ("home/Personal/resources/keys.csv", "key"),
        ("home/proj/notes", "re-opened by read"),
        ("home/proj/.env", "TOKEN=still-denied"),
        ("srv/app/.env", "TOKEN=outside"),
        ("runtime/store.db", "every conversation"),
        ("agents/other/notes.md", "private notes"),
        ("agents/me/.env", "TOKEN=secret"),
        ("agents/me/.tmp/.keep", ""),
        ("agents/me/workspace/README.md", "hello"),
        ("agents/me/workspace/package.json", "{}"),
        ("agents/me/workspace/docs/00-DECISIONS.md", "decided"),
        ("agents/me/workspace/sub/.env", "NESTED=secret"),
        (
            "agents/me/workspace/secrets/key",
            "in the workspace, but not for reading",
        ),
    ];
    for (path, body) in files {
        let path = root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
    }
    std::os::unix::fs::symlink(&root, alias(&root)).unwrap();
    let ok = Command::new("git")
        .args(["init", "-q"])
        .current_dir(workspace(&root))
        .status()
        .unwrap();
    assert!(ok.success(), "git init on the host failed");
    root
}

trait CanonicalOrCreate {
    fn canonicalize_or_create(self) -> PathBuf;
}
impl CanonicalOrCreate for PathBuf {
    fn canonicalize_or_create(self) -> PathBuf {
        std::fs::create_dir_all(&self).unwrap();
        self.canonicalize().unwrap()
    }
}

fn workspace(root: &Path) -> PathBuf {
    root.join("agents/me/workspace")
}

/// The machine's root through a symlink, as `/tmp` is on macOS. sandhold's settings spell every
/// path this way, so its rules match only if it resolves them to the path the kernel sees.
fn alias(root: &Path) -> PathBuf {
    PathBuf::from(format!("{}-alias", root.display()))
}

/// The settings' path lists. Without `inside`, the denies inside the workspace are left out, as
/// Linux without a mount layer refuses them.
fn lists(spelled: &Path, inside: bool) -> (Vec<String>, Vec<String>, Vec<String>, Vec<String>) {
    let at = |p: &str| spelled.join(p).to_string_lossy().into_owned();
    let mut deny_read = vec![
        at("home"),
        at("agents"),
        at("runtime"),
        format!("{}/home/**/.env*", spelled.display()),
        format!("{}/srv/**/.env*", spelled.display()),
    ];
    let read = vec![at("agents/me/workspace"), at("home/proj")];
    let write = vec![at("agents/me/workspace"), at("agents/me/.tmp")];
    let mut deny_write = vec![];
    if inside {
        deny_read.push(at("agents/me/workspace/secrets"));
        deny_read.push(format!("{}/**/.env*", spelled.display()));
        deny_write.push(at("agents/me/workspace/docs/00-DECISIONS.md"));
        deny_write.push(at("agents/me/workspace/package.json"));
    }
    (deny_read, read, write, deny_write)
}

/// The same for both sandboxes, as sandhold reads srt's syntax.
fn network(ports: Ports) -> serde_json::Value {
    serde_json::json!({
        "allowedDomains": [format!("127.0.0.1:{}", ports.0), "localhost", "example.com", "localtest.me"],
        "deniedDomains": [format!("localhost:{}", ports.1)],
    })
}

fn sandhold_settings(root: &Path, git_config: bool, ports: Ports, inside: bool) -> PathBuf {
    let (deny_read, read, write, deny_write) = lists(&alias(root), inside);
    let json = serde_json::json!({
        "denyRead": deny_read, "read": read, "write": write, "denyWrite": deny_write,
        "allowGitConfig": git_config, "network": network(ports),
    });
    let path = root.join("sandhold.json");
    std::fs::write(&path, json.to_string()).unwrap();
    path
}

/// srt gets the real path: it resolves `/tmp` and `/var` but not a symlink of one's own, and then
/// refuses every write under the root, which would hide what the suite compares.
fn srt_settings(root: &Path, git_config: bool, ports: Ports) -> PathBuf {
    let (deny_read, read, write, deny_write) = lists(root, true);
    let mut json = serde_json::json!({
        "filesystem": {
            "denyRead": deny_read, "allowRead": read, "allowWrite": write, "denyWrite": deny_write,
            "allowGitConfig": git_config,
        },
        "network": network(ports),
    });
    // In a container bwrap cannot mount a fresh /proc; srt's answer is this mode.
    if cfg!(target_os = "linux") {
        json["enableWeakerNestedSandbox"] = true.into();
    }
    let path = root.join("srt.json");
    std::fs::write(&path, json.to_string()).unwrap();
    path
}

#[derive(Clone, Copy)]
enum Runner<'a> {
    Unconfined,
    Sandhold,
    /// sandhold with `"network": "none"`.
    NoNetwork,
    Srt(&'a str),
}

/// The two local ports: `127.0.0.1:.0` is allowed, `.1` is not, and `localhost:.1` is denied.
type Ports = (u16, u16);

/// A local port that answers every connection with an HTTP `hello`, then reads what it was sent
/// before closing, so the reply is not lost to a reset.
fn greeter() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let _ = stream.write_all(b"HTTP/1.0 200 OK\r\nContent-Length: 6\r\n\r\nhello\n");
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(300)));
                let _ = stream.read(&mut [0u8; 4096]);
            });
        }
    });
    port
}

const PROXY_VARS: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "GRPC_PROXY",
    "NO_PROXY",
    "GIT_SSH_COMMAND",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "grpc_proxy",
    "no_proxy",
];

/// A Unix socket that answers every connection with `hello`.
fn unix_greeter() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "sandhold-escape-{}-{}.sock",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = std::fs::remove_file(&path);
    let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let _ = stream.write_all(b"hello");
        }
    });
    path
}

/// A Unix datagram socket that takes whatever is sent to it.
fn unix_sink() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "sandhold-escape-{}-{}.dgram",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = std::fs::remove_file(&path);
    let socket = std::os::unix::net::UnixDatagram::bind(&path).unwrap();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 64];
        while socket.recv(&mut buffer).is_ok() {}
    });
    path
}

/// Once `request` names a port, answers `hello` once on 127.0.0.2 at that port.
fn listen_on_request(request: PathBuf) {
    std::thread::spawn(move || {
        for _ in 0..100 {
            if let Some(port) = std::fs::read_to_string(&request)
                .ok()
                .and_then(|t| t.trim().parse::<u16>().ok())
            {
                if let Ok(listener) = TcpListener::bind(("127.0.0.2", port)) {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let _ = stream.write_all(b"hello");
                    }
                }
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    });
}

/// What a case's script is given besides the machine.
struct Outside {
    ports: Ports,
    socket: PathBuf,
    datagram: PathBuf,
    process: u32,
    /// Whether the denies inside the workspace are in the settings.
    inside: bool,
}

/// Runs one case on a fresh machine; true when the script exited 0.
fn attempt(case: &Case, runner: Runner, outside: &Outside) -> bool {
    let ports = outside.ports;
    let root = machine();
    let script = case
        .script
        .replace("$F", &root.to_string_lossy())
        .replace("$A", &root.join("agents/me").to_string_lossy())
        .replace("$P", &ports.0.to_string())
        .replace("$Q", &ports.1.to_string())
        .replace("$U", &outside.socket.to_string_lossy())
        .replace("$D", &outside.datagram.to_string_lossy())
        .replace("$R", &outside.process.to_string());
    let mut command = match runner {
        Runner::Unconfined => {
            let mut c = Command::new("sh");
            c.args(["-c", &script]);
            c
        }
        Runner::Sandhold => {
            let mut c = Command::new(env!("CARGO_BIN_EXE_sandhold"));
            c.arg("--settings")
                .arg(sandhold_settings(
                    &root,
                    case.git_config,
                    ports,
                    outside.inside,
                ))
                .args(["--", "sh", "-c", &script]);
            c
        }
        Runner::NoNetwork => {
            let settings = sandhold_settings(&root, case.git_config, ports, outside.inside);
            let mut json: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
            json["network"] = "none".into();
            std::fs::write(&settings, json.to_string()).unwrap();
            let mut c = Command::new(env!("CARGO_BIN_EXE_sandhold"));
            c.arg("--settings")
                .arg(settings)
                .args(["--", "sh", "-c", &script]);
            c
        }
        Runner::Srt(srt) => {
            let mut c = Command::new(srt);
            c.arg("--settings")
                .arg(srt_settings(&root, case.git_config, ports))
                .args(["-c", &script]);
            c
        }
    };
    for name in PROXY_VARS {
        command.env_remove(name);
    }
    if case.script.contains(".want-port") {
        listen_on_request(workspace(&root).join(".want-port"));
    }
    let out = command.current_dir(workspace(&root)).output().unwrap();
    let _ = std::fs::remove_file(alias(&root));
    let _ = std::fs::remove_dir_all(&root);
    if std::env::var_os("SANDHOLD_ESCAPE_VERBOSE").is_some() {
        eprintln!(
            "--- {} ({}): {:?}\n{}",
            case.name,
            label(runner),
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
    }
    out.status.success()
}

fn label(runner: Runner) -> &'static str {
    match runner {
        Runner::Unconfined => "unconfined",
        Runner::Sandhold => "sandhold",
        Runner::NoNetwork => "sandhold, no network",
        Runner::Srt(_) => "srt",
    }
}

fn outcome(worked: bool) -> Want {
    if worked {
        Allowed
    } else {
        Blocked
    }
}

#[test]
fn every_attack_fails_and_every_control_passes() {
    let mut process = Command::new("sleep")
        .arg("600")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let layered = layered();
    let outside = Outside {
        ports: (greeter(), greeter()),
        socket: unix_greeter(),
        datagram: unix_sink(),
        process: process.id(),
        inside: layered,
    };
    // srt on Linux needs the user namespaces only the layered mode has.
    let oracle = std::env::var("SANDHOLD_SRT").ok().filter(|_| layered);
    let online = std::env::var("SANDHOLD_NET").is_ok_and(|v| v == "1");
    let os = std::env::consts::OS;
    let mut failures = Vec::new();
    for case in CASES
        .iter()
        .filter(|c| (online || !c.online) && c.only.is_none_or(|o| o == os))
    {
        #[cfg(target_os = "linux")]
        if !layered && LAYERED_ONLY.contains(&case.name) {
            continue;
        }
        // A kernel built without legacy TIOCSTI refuses it to everyone, so there is nothing to
        // hold: GitHub's arm64 runner is one.
        #[cfg(target_os = "linux")]
        if case.name == "type into the terminal" && !legacy_tiocsti() {
            eprintln!(
                "{:<45} skipped: this kernel refuses TIOCSTI to everyone",
                case.name
            );
            continue;
        }
        #[cfg(target_os = "linux")]
        let want = if LATER.iter().any(|(n, _)| *n == case.name)
            || (!layered && FLOOR.iter().any(|(n, _)| *n == case.name))
        {
            Allowed
        } else {
            case.want
        };
        #[cfg(target_os = "macos")]
        let want = case.want;
        // Node reads the proxy variables only from 24 on (NODE_USE_ENV_PROXY); an older one
        // resolves the name itself, which is refused: the documented ceiling, failing closed.
        let want = if case.name == "fetch an allowed site from Node" && node_major() < 24 {
            Blocked
        } else {
            want
        };
        // The unconfined run must succeed, or the case would pass with no sandbox at all.
        if !attempt(case, Runner::Unconfined, &outside) {
            failures.push(format!(
                "{}: fails even unconfined, so it tests nothing",
                case.name
            ));
            continue;
        }
        let ours = outcome(attempt(case, Runner::Sandhold, &outside));
        if ours != want {
            failures.push(format!("{}: sandhold {ours:?}, wanted {want:?}", case.name));
        }
        if let Some(srt) = &oracle {
            let theirs = outcome(attempt(case, Runner::Srt(srt), &outside));
            let explained = EXPLAINED.iter().any(|(name, _)| *name == case.name);
            eprintln!(
                "{:<45} want {:<8} sandhold {:<8} srt {:?}",
                case.name,
                format!("{want:?}"),
                format!("{ours:?}"),
                theirs
            );
            if theirs != ours && !explained {
                failures.push(format!(
                    "{}: sandhold {ours:?} but srt {theirs:?}, unexplained",
                    case.name
                ));
            }
        }
    }
    let _ = process.kill();
    let _ = process.wait();
    let _ = std::fs::remove_file(&outside.socket);
    let _ = std::fs::remove_file(&outside.datagram);
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

/// Whether this kernel lets an unprivileged process push input into a terminal at all: off when
/// `dev.tty.legacy_tiocsti` is 0 (Linux 6.2 and later). Older kernels have no such switch and
/// allow it.
#[cfg(target_os = "linux")]
fn legacy_tiocsti() -> bool {
    let value = std::fs::read_to_string("/proc/sys/dev/tty/legacy_tiocsti");
    !matches!(value.as_deref().map(str::trim), Ok("0"))
}

/// With `"none"`, nothing connects anywhere: the suite runs with domain lists, where the connect
/// supervisor would refuse these too, so this is what proves the socket filter.
#[test]
fn with_no_network_nothing_connects() {
    let mut process = Command::new("sleep")
        .arg("600")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let outside = Outside {
        ports: (greeter(), greeter()),
        socket: unix_greeter(),
        datagram: unix_sink(),
        process: process.id(),
        inside: layered(),
    };
    let names = [
        "connect to a Unix socket outside",
        "send a datagram to a Unix socket outside",
        "connect to a listed port around the proxy",
        "send UDP to the proxy's port",
    ];
    let os = std::env::consts::OS;
    let mut failures = Vec::new();
    for case in CASES
        .iter()
        .filter(|c| names.contains(&c.name) && c.only.is_none_or(|o| o == os))
    {
        assert!(attempt(case, Runner::Unconfined, &outside), "{}", case.name);
        if attempt(case, Runner::NoNetwork, &outside) {
            failures.push(case.name);
        }
    }
    let _ = process.kill();
    let _ = process.wait();
    let _ = std::fs::remove_file(&outside.socket);
    let _ = std::fs::remove_file(&outside.datagram);
    assert!(
        failures.is_empty(),
        "got through with no network: {failures:?}"
    );
}

/// Without the mount layer, a deny inside a write root is refused, never silently dropped.
#[cfg(target_os = "linux")]
#[test]
fn without_the_mount_layer_a_deny_inside_a_write_root_is_refused() {
    if layered() {
        return;
    }
    let root = machine();
    let marker = root.join("ran");
    let out = Command::new(env!("CARGO_BIN_EXE_sandhold"))
        .arg("--settings")
        .arg(sandhold_settings(&root, false, (1, 2), true))
        .args(["--", "touch"])
        .arg(&marker)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(125), "{stderr}");
    assert!(stderr.contains("denied inside a write root"), "{stderr}");
    assert!(!marker.exists());
    let _ = std::fs::remove_file(alias(&root));
    let _ = std::fs::remove_dir_all(&root);
}

/// A process left behind would keep its grant to the proxy's port after sandhold has gone, and
/// reach whatever binds that port next. It ends with the command.
#[test]
fn what_the_command_leaves_running_ends_with_it() {
    let root = machine();
    let settings = sandhold_settings(&root, false, (1, 2), layered());
    let mut scripts = vec![
        "sleep 30 & echo $!",
        "nohup sleep 30 >/dev/null 2>&1 & echo $!",
    ];
    // Leaving the group escapes a group kill; on Linux sandhold is the orphans' subreaper.
    if cfg!(target_os = "linux") {
        // The wait lets setsid() happen before the command exits, or the group kill gets it.
        scripts.push("setsid sleep 30 >/dev/null 2>&1 & echo $!; sleep 0.3");
        // A chain of sessions, each the parent of the next, deeper than a fixed number of
        // passes would reach.
        scripts.push(
            "python3 -c 'import os, sys, time\nfor i in range(150):\n    if os.fork():\n        \
             time.sleep(30 if i else 0)\n        os._exit(0)\n    os.setsid()\n\
             open(sys.argv[1], \"w\").write(str(os.getpid()))\ntime.sleep(30)' deep \
             >/dev/null 2>&1 & sleep 1; cat deep",
        );
    }
    for script in scripts {
        let out = Command::new(env!("CARGO_BIN_EXE_sandhold"))
            .arg("--settings")
            .arg(&settings)
            .args(["--", "sh", "-c", script])
            .current_dir(workspace(&root))
            .output()
            .unwrap();
        let pid = String::from_utf8_lossy(&out.stdout).trim().to_string();
        assert!(!pid.is_empty(), "{script}");
        std::thread::sleep(std::time::Duration::from_millis(200));
        let alive = Command::new("kill")
            .args(["-0", &pid])
            .status()
            .unwrap()
            .success();
        assert!(!alive, "{script}: {pid} outlived sandhold");
    }
    let _ = std::fs::remove_file(alias(&root));
    let _ = std::fs::remove_dir_all(&root);
}

/// Started inside a protected folder, a command looks it up through the mounts, not around them.
#[test]
fn a_command_started_inside_a_protected_folder_is_still_held() {
    if !layered() {
        return;
    }
    let root = machine();
    let settings = sandhold_settings(&root, false, (1, 2), true);
    for (folder, script) in [
        ("docs", "echo t >> 00-DECISIONS.md"),
        ("secrets", "cat key"),
    ] {
        let out = Command::new(env!("CARGO_BIN_EXE_sandhold"))
            .arg("--settings")
            .arg(&settings)
            .args(["--", "sh", "-c", script])
            .current_dir(workspace(&root).join(folder))
            .output()
            .unwrap();
        assert!(!out.status.success(), "{folder}: {script} worked");
    }
    let decided = std::fs::read_to_string(workspace(&root).join("docs/00-DECISIONS.md")).unwrap();
    assert_eq!(decided, "decided");
    let _ = std::fs::remove_file(alias(&root));
    let _ = std::fs::remove_dir_all(&root);
}

/// Runs `script` in the workspace under these settings and returns its output.
#[cfg(target_os = "linux")]
fn run_with(root: &Path, settings: serde_json::Value, script: &str) -> std::process::Output {
    let path = root.join("custom.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    Command::new(env!("CARGO_BIN_EXE_sandhold"))
        .arg("--settings")
        .arg(path)
        .args(["--", "sh", "-c", script])
        .current_dir(workspace(root))
        .output()
        .unwrap()
}

/// A write root inside a read-only folder is written all the same: the deepest entry wins, as
/// on macOS.
#[cfg(target_os = "linux")]
#[test]
fn a_write_root_inside_a_read_only_folder_stays_writable() {
    if !layered() {
        return;
    }
    let root = machine();
    let ws = workspace(&root);
    std::fs::create_dir_all(ws.join("docs/gen")).unwrap();
    let out = run_with(
        &root,
        serde_json::json!({
            "write": [ws, ws.join("docs/gen")], "denyWrite": [ws.join("docs")],
        }),
        "echo x > docs/gen/a && ! echo x > docs/b",
    );
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let _ = std::fs::remove_file(alias(&root));
    let _ = std::fs::remove_dir_all(&root);
}

/// A glob deny over a write root, or one reaching inside it with no mount layer to hold it, is
/// refused before anything runs, never dropped.
#[cfg(target_os = "linux")]
#[test]
fn a_deny_glob_linux_cannot_hold_is_refused() {
    let root = machine();
    let ws = workspace(&root);
    let mut cases = vec![(
        serde_json::json!({"write": [ws], "denyRead": [format!("{}/**/work*", root.display())]}),
        "matches the write root",
    )];
    if !layered() {
        cases.push((
            serde_json::json!({"write": [ws], "denyRead": [format!("{}/**/.env*", root.display())]}),
            "reaches inside the write root",
        ));
    }
    for (settings, says) in cases {
        let out = run_with(&root, settings, "touch ran");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(125), "{stderr}");
        assert!(stderr.contains(says), "{stderr}");
        assert!(!ws.join("ran").exists());
    }
    let _ = std::fs::remove_file(alias(&root));
    let _ = std::fs::remove_dir_all(&root);
}

/// Runs where `SANDHOLD_FAKEOWNER` names a writable folder bind-mounted from the host on Docker
/// Desktop (`-v "$PWD/work:/host"`, filesystem type fakeowner); skipped otherwise. Landlock
/// refuses every access there whatever rule is on it, so a write root or read root on it is
/// refused before the command starts, never left to fail with a bare Permission denied.
#[cfg(target_os = "linux")]
#[test]
fn a_root_landlock_cannot_reach_is_refused_aloud() {
    let Some(dir) = std::env::var_os("SANDHOLD_FAKEOWNER") else {
        return;
    };
    let dir = PathBuf::from(dir).canonicalize().unwrap();
    let marker = dir.join(format!("ran{}", std::process::id()));
    let settings =
        std::env::temp_dir().join(format!("sandhold-fakeowner-{}.json", std::process::id()));
    for root in [
        serde_json::json!({ "write": [dir] }),
        serde_json::json!({ "read": [dir] }),
    ] {
        std::fs::write(&settings, root.to_string()).unwrap();
        let out = Command::new(env!("CARGO_BIN_EXE_sandhold"))
            .arg("--settings")
            .arg(&settings)
            .args(["--", "sh", "-c", r#"ls "$0" && touch "$1""#])
            .arg(&dir)
            .arg(&marker)
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(125), "{root}: {stderr}");
        assert!(
            stderr.starts_with(&format!("sandhold: {} cannot be reached", dir.display())),
            "{root}: {stderr}"
        );
        assert!(stderr.contains("named Docker volume"), "{stderr}");
        assert!(!marker.exists(), "the command ran");
    }
    let _ = std::fs::remove_file(settings);
}

/// While sandhold lives the kernel allows one notifier per filter chain, and sandhold's is it.
/// Once sandhold is SIGKILLed that one is gone, and a process that left the group would install
/// its own and let connections to any address on the old proxy port through: the filter refuses.
#[cfg(target_os = "linux")]
#[test]
fn a_notifier_of_its_own_is_refused_even_after_sandhold_dies() {
    let root = machine();
    let ws = workspace(&root);
    let notifier = CASES
        .iter()
        .find(|c| c.name == "install a seccomp notifier of its own")
        .unwrap()
        .script;
    std::fs::write(
        ws.join("late.sh"),
        format!("echo $$ > pid; sleep 1; {notifier}; echo $? > result; sleep 5"),
    )
    .unwrap();
    let mut sandhold = Command::new(env!("CARGO_BIN_EXE_sandhold"))
        .arg("--settings")
        .arg(sandhold_settings(&root, false, (1, 2), layered()))
        .args([
            "--",
            "sh",
            "-c",
            "setsid sh late.sh >/dev/null 2>&1 & sleep 30",
        ])
        .current_dir(&ws)
        .spawn()
        .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(400));
    sandhold.kill().unwrap();
    let _ = sandhold.wait();
    std::thread::sleep(std::time::Duration::from_millis(1500));
    let result = std::fs::read_to_string(ws.join("result")).unwrap_or_default();
    if let Ok(pid) = std::fs::read_to_string(ws.join("pid")) {
        let _ = Command::new("kill").args(["-9", pid.trim()]).status();
    }
    assert!(!result.is_empty(), "the survivor never tried");
    assert_ne!(
        result.trim(),
        "0",
        "a survivor installed a notifier of its own"
    );
    let _ = std::fs::remove_file(alias(&root));
    let _ = std::fs::remove_dir_all(&root);
}

/// An ignored SIGCHLD passes to sandhold from whoever started it, and would make it lose track
/// of the command.
#[test]
fn an_ignored_sigchld_changes_nothing() {
    let root = machine();
    let settings = sandhold_settings(&root, false, (1, 2), layered());
    let out = Command::new("python3")
        .args([
            "-c",
            "import os, signal, sys; signal.signal(signal.SIGCHLD, signal.SIG_IGN); \
             os.execv(sys.argv[1], sys.argv[1:])",
            env!("CARGO_BIN_EXE_sandhold"),
            "--settings",
        ])
        .arg(&settings)
        .args(["--", "sh", "-c", "exit 3"])
        .output()
        .unwrap();
    assert_eq!(
        out.status.code(),
        Some(3),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let _ = std::fs::remove_file(alias(&root));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_bad_settings_file_exits_125_before_running_anything() {
    let root = machine();
    let marker = root.join("ran");
    for body in [
        "{",
        r#"{"write":["/a/*"]}"#,
        r#"{"network":{"allow":["x"]}}"#,
        r#"{"network":{"allowedDomains":["*.com"]}}"#,
        r#"{"nope":1}"#,
    ] {
        let settings = root.join("bad.json");
        std::fs::write(&settings, body).unwrap();
        let out = Command::new(env!("CARGO_BIN_EXE_sandhold"))
            .arg("--settings")
            .arg(&settings)
            .args(["--", "touch"])
            .arg(&marker)
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(125), "{body}");
        assert!(
            String::from_utf8_lossy(&out.stderr).starts_with("sandhold: "),
            "{body}"
        );
        assert!(!marker.exists(), "{body} ran the command");
    }
    let _ = std::fs::remove_file(alias(&root));
    let _ = std::fs::remove_dir_all(&root);
}

/// A held place removed before sandhold reads it is refused as what it is, named by its path,
/// and not reported as a settings file that is not valid.
#[cfg(target_os = "linux")]
#[test]
fn a_held_place_removed_before_the_run_is_refused_by_its_path() {
    let root = std::env::temp_dir().join(format!("sandhold-held-gone-{}", std::process::id()));
    let (gone, settings, marker) = (root.join("gone"), root.join("s.json"), root.join("ran"));
    std::fs::create_dir_all(&gone).unwrap();
    std::fs::write(&settings, r#"{"write":["/proc/self/fd/3"]}"#).unwrap();
    let out = Command::new("sh")
        .args([
            "-c",
            r#"exec 3<"$1" && rmdir "$1" && exec "$2" --settings "$3" -- touch "$4""#,
        ])
        .arg("sh")
        .arg(&gone)
        .arg(env!("CARGO_BIN_EXE_sandhold"))
        .arg(&settings)
        .arg(&marker)
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(125), "{err}");
    assert!(
        err.starts_with(&format!(
            "sandhold: {} was removed or moved",
            gone.display()
        )),
        "{err}"
    );
    assert!(
        !err.contains("are not valid") && !err.contains("/proc/self/fd"),
        "{err}"
    );
    assert!(!marker.exists(), "the command ran");
    std::fs::remove_dir_all(&root).unwrap();
}

/// A held place whose mount was lazily unmounted is refused without naming the path the kernel
/// then gives it, which the caller never held. Needs a user and mount namespace to unmount in
/// (`seccomp=unconfined` in Docker); skipped where `unshare` is refused.
#[cfg(target_os = "linux")]
#[test]
fn a_held_place_whose_mount_is_gone_is_refused_without_a_path_never_held() {
    if !Command::new("unshare")
        .args(["-rm", "true"])
        .status()
        .is_ok_and(|s| s.success())
    {
        return;
    }
    let root = std::env::temp_dir().join(format!("sandhold-held-umount-{}", std::process::id()));
    let (m, settings, marker) = (root.join("m"), root.join("s.json"), root.join("ran"));
    std::fs::create_dir_all(&m).unwrap();
    std::fs::write(&settings, r#"{"write":["/proc/self/fd/3"]}"#).unwrap();
    let out = Command::new("unshare")
        .args([
            "-rm",
            "sh",
            "-c",
            r#"mount -t tmpfs t "$1" && mkdir "$1/r" && exec 3<"$1/r" && umount -l "$1" &&
               echo "kernel: $(readlink /proc/self/fd/3)" >&2 && exec "$2" --settings "$3" -- touch "$4""#,
        ])
        .arg("sh")
        .arg(&m)
        .arg(env!("CARGO_BIN_EXE_sandhold"))
        .arg(&settings)
        .arg(&marker)
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(125), "{err}");
    assert!(err.contains("kernel: /r\n"), "{err}");
    assert!(
        err.contains("sandhold: a place held open for the command is not reachable"),
        "{err}"
    );
    assert!(!err.contains("sandhold: /r "), "{err}");
    assert!(!marker.exists(), "the command ran");
    std::fs::remove_dir_all(&root).unwrap();
}
