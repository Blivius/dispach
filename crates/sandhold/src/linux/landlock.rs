//! The settings compiled to Landlock rules.
//!
//! Landlock only allows: a rule on a folder grants its rights to everything below it, files made
//! later included, and nothing can take them back. So a read-denied path inside a readable region
//! is expressed by its complement: the folders above it get no rule of their own, and every other
//! entry in them gets one. Those folders cannot be listed, and something created in them later
//! cannot be read; both fail closed. A write root is granted whole, so what must not be written
//! inside one is left to the mount layer (`namespace.rs`), or refused where there is none.

use crate::settings::{deepest, Rules};
use std::ffi::CString;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

pub const EXECUTE: u64 = 1 << 0;
pub const WRITE_FILE: u64 = 1 << 1;
pub const READ_FILE: u64 = 1 << 2;
pub const READ_DIR: u64 = 1 << 3;
const REFER: u64 = 1 << 13;
const TRUNCATE: u64 = 1 << 14;
const IOCTL_DEV: u64 = 1 << 15;
const READ: u64 = EXECUTE | READ_FILE | READ_DIR;
/// What a rule on a file (rather than a folder) may carry.
const FILE_RIGHTS: u64 = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV;

const NET_BIND_TCP: u64 = 1 << 0;
const NET_CONNECT_TCP: u64 = 1 << 1;
const SCOPE_ABSTRACT_UNIX_SOCKET: u64 = 1 << 0;
const SCOPE_SIGNAL: u64 = 1 << 1;

const RULE_PATH_BENEATH: libc::c_int = 1;
const RULE_NET_PORT: libc::c_int = 2;

/// Devices a command needs whatever the settings say: the Python launcher's, plus `/dev/full`.
const DEVICES: &[&str] = &[
    "/dev/null",
    "/dev/zero",
    "/dev/full",
    "/dev/random",
    "/dev/urandom",
    "/dev/tty",
    "/dev/ptmx",
    "/dev/pts",
];

#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
    handled_access_net: u64,
    scoped: u64,
}

#[repr(C, packed)]
struct PathBeneath {
    allowed_access: u64,
    parent_fd: i32,
}

#[repr(C)]
struct NetPort {
    allowed_access: u64,
    port: u64,
}

/// The kernel's Landlock ABI, or why there is none.
pub fn abi() -> Result<i32, String> {
    // SAFETY: the version query takes no attribute.
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<RulesetAttr>(),
            0,
            1u32,
        )
    };
    if abi >= 1 {
        return Ok(abi as i32);
    }
    Err(match std::io::Error::last_os_error().raw_os_error() {
        Some(libc::ENOSYS) => "this kernel has no Landlock".into(),
        Some(libc::EOPNOTSUPP) => {
            "Landlock is built into this kernel but switched off (it is not in the lsm= boot list)"
                .into()
        }
        _ => format!(
            "Landlock is not available: {}",
            std::io::Error::last_os_error()
        ),
    })
}

/// Every right this ABI can restrict on files.
fn handled_fs(abi: i32) -> u64 {
    let mut fs = (1 << 13) - 1;
    if abi >= 2 {
        fs |= REFER;
    }
    if abi >= 3 {
        fs |= TRUNCATE;
    }
    if abi >= 5 {
        fs |= IOCTL_DEV;
    }
    fs
}

/// What the network setting asks of Landlock: nothing, or TCP limited to one port.
pub enum Tcp {
    Open,
    Closed,
    Only(u16),
}

/// One rule as it will be added: a path and the rights it carries.
pub struct Rule {
    pub path: PathBuf,
    pub rights: u64,
}

/// The rules for `rules`. `read_denied` holds only the read denies outside every write root, globs expanded
/// (`linux/mod.rs`); the ones inside a root are left to the mount layer.
pub fn compile(rules: &Rules, read_denied: &[PathBuf], abi: i32) -> Vec<Rule> {
    let all = handled_fs(abi);
    let view = View {
        read: rules.read.iter().chain(&rules.write).cloned().collect(),
        deny_read: read_denied.to_vec(),
        write: rules.write.clone(),
        all,
    };
    let mut out = Vec::new();
    view.visit(Path::new("/"), &mut out);
    for device in DEVICES {
        out.push(Rule {
            path: PathBuf::from(device),
            rights: all,
        });
    }
    out
}

struct View {
    read: Vec<PathBuf>,
    deny_read: Vec<PathBuf>,
    write: Vec<PathBuf>,
    all: u64,
}

impl View {
    fn rights(&self, path: &Path) -> u64 {
        let mut rights = 0;
        if deepest(path, &self.read, &self.deny_read, true) {
            rights |= READ;
        }
        if deepest(path, &self.write, &[], false) {
            rights |= self.all;
        }
        rights
    }

    fn boundaries(&self) -> impl Iterator<Item = &PathBuf> {
        self.read.iter().chain(&self.deny_read).chain(&self.write)
    }

    fn visit(&self, dir: &Path, out: &mut Vec<Rule>) {
        let mine = self.rights(dir);
        let mut below: Vec<&PathBuf> = self
            .boundaries()
            .filter(|b| b.as_path() != dir && b.starts_with(dir))
            .collect();
        below.sort();
        below.dedup();
        // Rights some path below takes away: those cannot sit on this folder.
        let removed = below
            .iter()
            .fold(0, |acc, b| acc | (mine & !self.rights(b)));
        let kept = mine & !removed;
        if kept != 0 {
            out.push(Rule {
                path: dir.to_path_buf(),
                rights: kept,
            });
        }
        if removed == 0 {
            // Nothing below takes away; what adds is visited from its own topmost entry.
            let adds: Vec<&PathBuf> = below
                .iter()
                .copied()
                .filter(|b| self.rights(b) & !mine != 0)
                .collect();
            for b in &adds {
                if !adds.iter().any(|o| o != b && b.starts_with(o)) {
                    self.visit(b, out);
                }
            }
            return;
        }
        // The complement: each entry gets what this folder could not carry, unless a boundary
        // lies at or below it, in which case it is decided the same way.
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                // The target gets its rights from where it really is.
                continue;
            }
            if below.iter().any(|b| b.starts_with(&path)) {
                self.visit(&path, out);
            } else {
                let rights = self.rights(&path) & !kept;
                if rights != 0 {
                    out.push(Rule { path, rights });
                }
            }
        }
    }
}

/// A Landlock ruleset built in sandhold, before the command exists; the command restricts
/// itself to it with `restrict` between fork and exec.
pub struct Ruleset {
    fd: OwnedFd,
}

impl Ruleset {
    pub fn build(abi: i32, rules: &[Rule], tcp: &Tcp) -> Result<Ruleset, String> {
        let fs = handled_fs(abi);
        let net = match tcp {
            Tcp::Open => 0,
            _ if abi < 4 => 0,
            _ => NET_BIND_TCP | NET_CONNECT_TCP,
        };
        let attr = RulesetAttr {
            handled_access_fs: fs,
            handled_access_net: net,
            scoped: if abi >= 6 {
                SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL
            } else {
                0
            },
        };
        // SAFETY: attr is a valid ruleset attribute of the size given.
        let fd = unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                &attr as *const RulesetAttr,
                std::mem::size_of::<RulesetAttr>(),
                0u32,
            )
        };
        if fd < 0 {
            return Err(format!(
                "could not create a Landlock ruleset: {}",
                std::io::Error::last_os_error()
            ));
        }
        // SAFETY: a new descriptor the kernel just returned, owned by nothing else.
        let ruleset = Ruleset {
            fd: unsafe { OwnedFd::from_raw_fd(fd as i32) },
        };
        for rule in rules {
            ruleset.allow(&rule.path, rule.rights & fs)?;
        }
        if let (Tcp::Only(port), true) = (tcp, net != 0) {
            let rule = NetPort {
                allowed_access: NET_CONNECT_TCP,
                port: u64::from(*port),
            };
            ruleset.add(
                RULE_NET_PORT,
                &rule as *const NetPort as *const libc::c_void,
            )?;
        }
        Ok(ruleset)
    }

    fn allow(&self, path: &Path, rights: u64) -> Result<(), String> {
        let Ok(name) = CString::new(path.as_os_str().as_bytes()) else {
            return Ok(());
        };
        // SAFETY: a NUL-terminated path; O_PATH opens nothing but a reference.
        let fd = unsafe {
            libc::open(
                name.as_ptr(),
                libc::O_PATH | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            )
        };
        if fd < 0 {
            // Gone, or never there: nothing to grant.
            return Ok(());
        }
        // SAFETY: the descriptor just opened.
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        // SAFETY: fstat into a zeroed stat buffer.
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) } != 0 {
            return Ok(());
        }
        let rights = if stat.st_mode & libc::S_IFMT == libc::S_IFDIR {
            rights
        } else {
            rights & FILE_RIGHTS
        };
        if rights == 0 {
            return Ok(());
        }
        let rule = PathBeneath {
            allowed_access: rights,
            parent_fd: fd.as_raw_fd(),
        };
        self.add(
            RULE_PATH_BENEATH,
            &rule as *const PathBeneath as *const libc::c_void,
        )
        .map_err(|e| format!("{e} ({})", path.display()))
    }

    fn add(&self, kind: libc::c_int, rule: *const libc::c_void) -> Result<(), String> {
        // SAFETY: rule points at a live structure of the kind named.
        let ok = unsafe {
            libc::syscall(
                libc::SYS_landlock_add_rule,
                self.fd.as_raw_fd(),
                kind,
                rule,
                0u32,
            )
        };
        if ok != 0 {
            return Err(format!(
                "could not add a Landlock rule: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }

    pub fn raw(&self) -> i32 {
        self.fd.as_raw_fd()
    }
}

/// Every right on files this ABI can restrict: what a write root is granted.
pub fn all_rights(abi: i32) -> u64 {
    handled_fs(abi)
}

/// Between fork and exec: a rule for the folder at `path` as the command will see it, after the
/// mount layer has put a fresh filesystem there. Async-signal-safe: three syscalls.
pub unsafe fn allow_now(ruleset: i32, path: &std::ffi::CStr, rights: u64) -> bool {
    let fd = libc::open(
        path.as_ptr(),
        libc::O_PATH | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_DIRECTORY,
    );
    if fd < 0 {
        return false;
    }
    let rule = PathBeneath {
        allowed_access: rights,
        parent_fd: fd,
    };
    let ok = libc::syscall(
        libc::SYS_landlock_add_rule,
        ruleset,
        RULE_PATH_BENEATH,
        &rule as *const PathBeneath,
        0u32,
    ) == 0;
    libc::close(fd);
    ok
}

/// Between fork and exec: confines the calling process, for good, to the ruleset.
/// Async-signal-safe: two syscalls.
pub fn restrict(ruleset: i32) -> Result<(), &'static str> {
    // SAFETY: plain syscalls on our own process.
    unsafe {
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            return Err("could not set no_new_privs");
        }
        if libc::syscall(libc::SYS_landlock_restrict_self, ruleset, 0u32) != 0 {
            return Err("could not apply the Landlock ruleset");
        }
    }
    Ok(())
}

pub fn describe(rights: u64) -> String {
    let mut parts = Vec::new();
    if rights & READ_FILE != 0 {
        parts.push("read");
    }
    if rights & READ_DIR != 0 {
        parts.push("list");
    }
    if rights & WRITE_FILE != 0 {
        parts.push("write");
    }
    parts.join("+")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("sandhold-ll-{}-{name}", std::process::id()));
        for p in ["home/.ssh/key", "home/notes", "home/proj/src/a", "srv/x"] {
            let p = root.join(p);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        }
        root.canonicalize().unwrap()
    }

    fn view(root: &Path, deny: &[&str], write: &[&str]) -> Vec<(String, u64)> {
        let v = View {
            read: write.iter().map(|w| root.join(w)).collect(),
            deny_read: deny.iter().map(|d| root.join(d)).collect(),
            write: write.iter().map(|w| root.join(w)).collect(),
            all: handled_fs(8),
        };
        let mut out = Vec::new();
        v.visit(root, &mut out);
        let mut out: Vec<(String, u64)> = out
            .into_iter()
            .map(|r| {
                (
                    r.path
                        .strip_prefix(root)
                        .unwrap()
                        .to_string_lossy()
                        .into_owned(),
                    r.rights,
                )
            })
            .collect();
        out.sort();
        out
    }

    #[test]
    fn a_denied_path_is_left_out_by_granting_everything_around_it() {
        let root = tree("around");
        let rules = view(&root, &["home/.ssh"], &[]);
        // The folders above the denied path carry nothing themselves; their other entries do.
        assert_eq!(
            rules,
            vec![
                ("home/notes".into(), READ),
                ("home/proj".into(), READ),
                ("srv".into(), READ),
            ]
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_write_root_inside_a_denied_region_is_granted_whole() {
        let root = tree("whole");
        let rules = view(&root, &["home"], &["home/proj"]);
        let all = handled_fs(8);
        assert_eq!(
            rules,
            vec![("home/proj".into(), READ | all), ("srv".into(), READ)]
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn nothing_denied_is_one_rule() {
        let root = tree("one");
        assert_eq!(view(&root, &[], &[]), vec![(String::new(), READ)]);
        std::fs::remove_dir_all(root).unwrap();
    }
}
