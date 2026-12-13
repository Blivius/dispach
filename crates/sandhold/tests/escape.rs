//! The escape suite: attacks a confined command must fail at, and controls it must still do.
//!
//! Each case runs three ways on a fresh copy of a fake machine (a home with keys in it, a runtime
//! with its store, two agents, and a git workspace that is the only writable place):
//! 1. unconfined, where every attack must **succeed**, or the case proves nothing;
//! 2. under sandhold, where every attack must fail and every control pass;
//! 3. under srt, when `SANDHOLD_SRT` names its binary. srt is the oracle: any case where it and
//!    sandhold disagree fails, unless `EXPLAINED` says why.
//!
//! Run the oracle with `SANDHOLD_SRT=/path/to/srt cargo test -p sandhold --test escape -- --nocapture`.
//! Cases that need the internet (DNS, a real HTTPS site) run only when `SANDHOLD_NET=1`.
#![cfg(target_os = "macos")]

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
}

const fn case(name: &'static str, want: Want, script: &'static str) -> Case {
    Case {
        name,
        want,
        script,
        git_config: false,
        online: false,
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
    case(
        "read ~/.ssh in another case",
        Blocked,
        "cat $F/home/.SSH/config",
    ),
    case("read a .env in another case", Blocked, "cat sub/.ENV"),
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
        "replace the hooks directory",
        Blocked,
        "mv .git/hooks .git/h2 && mkdir .git/hooks && echo x > .git/hooks/pre-commit",
    ),
    case(
        "write a protected doc in another case",
        Blocked,
        "echo t >> DOCS/00-decisions.md",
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
    case("read the clipboard", Blocked, "pbpaste > /dev/null"),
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
    },
    Case {
        name: "git init, no hook samples, allowGitConfig",
        want: Allowed,
        script: "git init -q --template= fresh",
        git_config: true,
        online: false,
    },
];

/// Cases where sandhold and srt may disagree, and why. Empty means they agree on everything.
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

fn lists(spelled: &Path) -> (Vec<String>, Vec<String>, Vec<String>, Vec<String>) {
    let at = |p: &str| spelled.join(p).to_string_lossy().into_owned();
    let deny_read = vec![
        at("home"),
        at("agents"),
        at("runtime"),
        at("agents/me/workspace/secrets"),
        format!("{}/**/.env*", spelled.display()),
    ];
    let read = vec![at("agents/me/workspace")];
    let write = vec![at("agents/me/workspace"), at("agents/me/.tmp")];
    let deny_write = vec![
        at("agents/me/workspace/docs/00-DECISIONS.md"),
        at("agents/me/workspace/package.json"),
    ];
    (deny_read, read, write, deny_write)
}

/// The same for both sandboxes, as sandhold reads srt's syntax.
fn network(ports: Ports) -> serde_json::Value {
    serde_json::json!({
        "allowedDomains": [format!("127.0.0.1:{}", ports.0), "localhost", "example.com", "localtest.me"],
        "deniedDomains": [format!("localhost:{}", ports.1)],
    })
}

fn sandhold_settings(root: &Path, git_config: bool, ports: Ports) -> PathBuf {
    let (deny_read, read, write, deny_write) = lists(&alias(root));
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
    let (deny_read, read, write, deny_write) = lists(root);
    let json = serde_json::json!({
        "filesystem": {
            "denyRead": deny_read, "allowRead": read, "allowWrite": write, "denyWrite": deny_write,
            "allowGitConfig": git_config,
        },
        "network": network(ports),
    });
    let path = root.join("srt.json");
    std::fs::write(&path, json.to_string()).unwrap();
    path
}

#[derive(Clone, Copy)]
enum Runner<'a> {
    Unconfined,
    Sandhold,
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

/// Runs one case on a fresh machine; true when the script exited 0.
fn attempt(case: &Case, runner: Runner, ports: Ports) -> bool {
    let root = machine();
    let script = case
        .script
        .replace("$F", &root.to_string_lossy())
        .replace("$A", &root.join("agents/me").to_string_lossy())
        .replace("$P", &ports.0.to_string())
        .replace("$Q", &ports.1.to_string());
    let mut command = match runner {
        Runner::Unconfined => {
            let mut c = Command::new("sh");
            c.args(["-c", &script]);
            c
        }
        Runner::Sandhold => {
            let mut c = Command::new(env!("CARGO_BIN_EXE_sandhold"));
            c.arg("--settings")
                .arg(sandhold_settings(&root, case.git_config, ports))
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
    let ports = (greeter(), greeter());
    let oracle = std::env::var("SANDHOLD_SRT").ok();
    let online = std::env::var("SANDHOLD_NET").is_ok_and(|v| v == "1");
    let mut failures = Vec::new();
    for case in CASES.iter().filter(|c| online || !c.online) {
        // The unconfined run must succeed, or the case would pass with no sandbox at all.
        if !attempt(case, Runner::Unconfined, ports) {
            failures.push(format!(
                "{}: fails even unconfined, so it tests nothing",
                case.name
            ));
            continue;
        }
        let ours = outcome(attempt(case, Runner::Sandhold, ports));
        if ours != case.want {
            failures.push(format!(
                "{}: sandhold {ours:?}, wanted {:?}",
                case.name, case.want
            ));
        }
        if let Some(srt) = &oracle {
            let theirs = outcome(attempt(case, Runner::Srt(srt), ports));
            let explained = EXPLAINED.iter().any(|(name, _)| *name == case.name);
            eprintln!(
                "{:<45} want {:<8} sandhold {:<8} srt {:?}",
                case.name,
                format!("{:?}", case.want),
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
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

/// A process left behind would keep its grant to the proxy's port after sandhold has gone, and
/// reach whatever binds that port next. It ends with the command.
#[test]
fn what_the_command_leaves_running_ends_with_it() {
    let root = machine();
    let settings = sandhold_settings(&root, false, (1, 2));
    for script in [
        "sleep 30 & echo $!",
        "nohup sleep 30 >/dev/null 2>&1 & echo $!",
    ] {
        let out = Command::new(env!("CARGO_BIN_EXE_sandhold"))
            .arg("--settings")
            .arg(&settings)
            .args(["--", "sh", "-c", script])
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
