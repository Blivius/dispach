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
    /// The device and inode of a place held open for the command, when the rule is on one.
    pub held: Option<(u64, u64)>,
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
    for rule in &mut out {
        rule.held = rules.held.iter().find(|h| h.0 == rule.path).map(|h| h.1);
    }
    for device in DEVICES {
        out.push(Rule {
            path: PathBuf::from(device),
            rights: all,
            held: None,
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
                held: None,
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
            // Spelled as the kernel spells it, as the boundaries are: on a case-blind filesystem
            // the listing and the kernel's name can differ in case. One that has moved since it
            // was listed keeps its listed name, and `allow` skips it.
            let path = crate::settings::kernel_name(&path, false)
                .filter(|k| k.parent() == path.parent())
                .unwrap_or(path);
            if below.iter().any(|b| b.starts_with(&path)) {
                self.visit(&path, out);
            } else {
                let rights = self.rights(&path) & !kept;
                if rights != 0 {
                    out.push(Rule {
                        path,
                        rights,
                        held: None,
                    });
                }
            }
        }
    }
}

/// A Landlock ruleset built in sandhold, before the command exists; the command restricts
/// itself to it with `restrict` between fork and exec.
pub struct Ruleset {
    fd: OwnedFd,
    /// The rules not added: their place is gone, or moved within its folder.
    pub skipped: Vec<PathBuf>,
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
        let mut ruleset = Ruleset {
            fd: unsafe { OwnedFd::from_raw_fd(fd as i32) },
            skipped: Vec::new(),
        };
        for rule in rules {
            if !ruleset.allow(&rule.path, rule.rights & fs, rule.held)? {
                ruleset.skipped.push(rule.path.clone());
            }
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

    /// Adds the rule for `path`, or says it was skipped because nothing is there to grant.
    fn allow(&self, path: &Path, rights: u64, held: Option<(u64, u64)>) -> Result<bool, String> {
        let Ok(name) = CString::new(path.as_os_str().as_bytes()) else {
            return Ok(false);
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
            return Ok(false);
        }
        // SAFETY: the descriptor just opened.
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        // SAFETY: fstat into a zeroed stat buffer.
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) } != 0 {
            return Ok(false);
        }
        let granted = match held {
            // A held place is the one held, wherever its name leads now: two real folders
            // exchanged above it leave every name the same and the place a different one.
            Some(id) if id != (stat.st_dev, stat.st_ino) => return Err(moved(path)),
            Some(_) => true,
            None => {
                let at = std::fs::read_link(format!("/proc/self/fd/{}", fd.as_raw_fd()));
                named(path, stat.st_nlink == 0, at)?
            }
        };
        if !granted {
            return Ok(false);
        }
        let rights = if stat.st_mode & libc::S_IFMT == libc::S_IFDIR {
            rights
        } else {
            rights & FILE_RIGHTS
        };
        if rights == 0 {
            return Ok(true);
        }
        let rule = PathBeneath {
            allowed_access: rights,
            parent_fd: fd.as_raw_fd(),
        };
        self.add(
            RULE_PATH_BENEATH,
            &rule as *const PathBeneath as *const libc::c_void,
        )
        .map_err(|e| format!("{e} ({})", path.display()))?;
        Ok(true)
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

    /// Refuses a root that `rules` grant and the kernel still will not open under the ruleset.
    /// A stacking filesystem that checks every access again on a lower path of its own, as Docker
    /// Desktop's mounts from the host (`fakeowner`) do, is one Landlock refuses whatever rule is
    /// on it, and the command would fail there with only `Permission denied` to go on.
    pub fn reachable<'a>(
        &self,
        rules: &[Rule],
        roots: impl Iterator<Item = &'a PathBuf>,
    ) -> Result<(), String> {
        use std::os::unix::fs::OpenOptionsExt;
        let open = |path: &Path, flags| {
            std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(flags)
                .open(path)
        };
        let mut probes = Vec::new();
        for root in roots {
            let Ok(meta) = std::fs::metadata(root) else {
                continue;
            };
            let (flags, right) = if meta.is_dir() {
                (libc::O_DIRECTORY, READ_DIR)
            } else if meta.is_file() {
                (libc::O_NONBLOCK | libc::O_NOCTTY, READ_FILE)
            } else {
                continue;
            };
            // Only what a rule really grants: a read root with a deny below it is unlistable on
            // purpose, and one the user's own permissions refuse says nothing about Landlock.
            let granted = rules.iter().any(|r| {
                r.rights & right != 0
                    && root.starts_with(&r.path)
                    && !self.skipped.contains(&r.path)
            });
            if granted && open(root, flags).is_ok() {
                probes.push((root, flags));
            }
        }
        if probes.is_empty() {
            return Ok(());
        }
        let ruleset = self.raw();
        // Landlock confines the thread that asks and nothing else, so a thread of its own tries
        // the opens and sandhold is left as it was. A thread that cannot start (no processes left)
        // skips the probe: the command's own fork then fails there, aloud.
        let refused = std::thread::scope(|s| {
            std::thread::Builder::new()
                .spawn_scoped(s, || {
                    restrict(ruleset).ok()?;
                    probes
                        .iter()
                        .find(|(root, flags)| {
                            open(root, *flags)
                                .is_err_and(|e| e.raw_os_error() == Some(libc::EACCES))
                        })
                        .map(|(root, _)| *root)
                })
                .ok()?
                .join()
                .ok()
                .flatten()
        });
        match refused {
            None => Ok(()),
            Some(root) => Err(format!(
                "{} cannot be reached inside the sandbox: its filesystem checks each access again \
                 on a path of its own that no Landlock rule can name, as Docker Desktop's mounts \
                 from the host (fakeowner) do, so every command touching it would get Permission \
                 denied; put it on a named Docker volume instead of a host bind mount, or leave it \
                 out of confine",
                root.display()
            )),
        }
    }
}

/// Whether the place opened as `path`, which the kernel names `at` and which has no links left
/// when `unlinked`, is the place at `path`: `Ok(true)` grants it, `Ok(false)` skips it as gone,
/// `Err` refuses the run.
/// Only what is at `path` itself is granted. A folder above it swapped for a link after the path
/// was resolved would open somewhere else; that is refused rather than dropped, because a dropped
/// rule fails the command later with nothing to say why.
fn named(path: &Path, unlinked: bool, at: std::io::Result<PathBuf>) -> Result<bool, String> {
    match at {
        Ok(at) if at == path => Ok(true),
        // Removed since it was opened. Only with the kernel's own mark: some FUSE filesystems
        // report no links for a live file.
        Ok(at) if unlinked && at.as_os_str().as_bytes().ends_with(b" (deleted)") => Ok(false),
        // Renamed or moved within its own folder (an editor's atomic save, a `mv` into a
        // subfolder): the same as when the move lands before the open, nothing at `path` to
        // grant. A skip grants nothing; a folder above swapped for a link leads outside it.
        Ok(at) if path.parent().is_some_and(|p| at.starts_with(p)) => Ok(false),
        // Without /proc there is nothing to ask. A place too deep to name is refused below.
        Err(e) if e.raw_os_error() != Some(libc::ENAMETOOLONG) => Ok(true),
        _ => Err(moved(path)),
    }
}

fn moved(path: &Path) -> String {
    format!(
        "{} moved, or a folder above it changed, while sandhold was reading it, so it is not \
         granted; run the command again, and if this repeats, check what else writes the \
         folders above it",
        path.display()
    )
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
    fn a_rule_reached_through_a_link_above_its_path_is_refused() {
        use std::os::unix::process::CommandExt;
        let root = tree("link");
        std::fs::create_dir(root.join("srv/d")).unwrap();
        // What a folder above the path looks like once swapped for a link after it was resolved.
        std::os::unix::fs::symlink(root.join("srv"), root.join("via")).unwrap();
        // Past what the kernel will name: twenty folders of 250-byte names, reached the same way.
        let name = "n".repeat(250);
        let half = [name.as_str(); 10].join("/");
        std::fs::create_dir_all(root.join(&half)).unwrap();
        std::os::unix::fs::symlink(root.join(&half), root.join("mid")).unwrap();
        std::fs::create_dir_all(root.join("mid").join(&half)).unwrap();
        let abi = abi().unwrap();
        let build = |rule: PathBuf, rights: u64| {
            let rules = [
                Rule {
                    path: "/".into(),
                    rights: READ,
                    held: None,
                },
                Rule {
                    path: rule,
                    rights,
                    held: None,
                },
            ];
            Ruleset::build(abi, &rules, &Tcp::Open)
        };
        // The control: a rule on the path itself, and the command writes through it.
        let fd = build(root.join("srv/d"), handled_fs(abi)).unwrap();
        let raw = fd.raw();
        let mut sh = std::process::Command::new("sh");
        sh.args(["-c", "echo x > srv/d/f"]).current_dir(&root);
        // SAFETY: two syscalls between fork and exec.
        unsafe {
            sh.pre_exec(move || {
                restrict(raw).map_err(|_| std::io::Error::from_raw_os_error(libc::EPERM))
            })
        };
        assert!(
            sh.status().unwrap().success(),
            "the control could not write"
        );
        // Moved, it is refused aloud, whatever the rule grants: a write root, or the read a
        // complement hands an entry of a crawled folder.
        for rule in [root.join("via/d"), root.join("mid").join(&half)] {
            for rights in [handled_fs(abi), READ] {
                match build(rule.clone(), rights) {
                    Ok(_) => panic!("{} was granted", rule.display()),
                    Err(why) => assert!(why.contains("moved, or a folder above"), "{why}"),
                }
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Whether `script` succeeds under `ruleset`.
    fn runs(ruleset: &Ruleset, script: &str) -> bool {
        use std::os::unix::process::CommandExt;
        let raw = ruleset.raw();
        let mut sh = std::process::Command::new("sh");
        sh.args(["-c", script]).stderr(std::process::Stdio::null());
        // SAFETY: two syscalls between fork and exec.
        unsafe {
            sh.pre_exec(move || {
                restrict(raw).map_err(|_| std::io::Error::from_raw_os_error(libc::EPERM))
            })
        };
        sh.status().unwrap().success()
    }

    #[test]
    fn a_held_place_exchanged_for_another_folder_is_refused() {
        use std::os::fd::AsRawFd;
        let root = tree("swap");
        let (mine, other) = (root.join("srv/mine"), root.join("srv/other"));
        std::fs::create_dir(&mine).unwrap();
        std::fs::create_dir(&other).unwrap();
        let held = std::fs::File::open(&mine).unwrap();
        let rules = crate::settings::parse(&format!(
            r#"{{"write":["/proc/self/fd/{}"]}}"#,
            held.as_raw_fd()
        ))
        .unwrap()
        .resolve(Path::new("/h"), Path::new("/w"))
        .unwrap();
        let abi = abi().unwrap();
        // The control: nothing moved, and the held place is granted.
        let compiled = compile(&rules, &[], abi);
        let ruleset = Ruleset::build(abi, &compiled, &Tcp::Open).unwrap();
        assert!(runs(&ruleset, &format!("echo x > {}/f", mine.display())));
        // Two real folders exchanged after the place was read: every name is as it was, and
        // `mine` now leads to the other folder.
        std::fs::rename(&mine, root.join("srv/t")).unwrap();
        std::fs::rename(&other, &mine).unwrap();
        std::fs::rename(root.join("srv/t"), &other).unwrap();
        match Ruleset::build(abi, &compiled, &Tcp::Open) {
            Ok(_) => panic!("the other folder was granted in the held place's name"),
            Err(why) => assert!(why.contains("moved, or a folder above it changed"), "{why}"),
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Runs where `SANDHOLD_CASEFOLD` names a writable folder on vfat (a loop mount); skipped
    /// otherwise. vfat stores `Proj.` as `Proj` while the kernel keeps the spelling it was made
    /// with, so a listing and the kernel disagree on the name, as they do on any case-blind
    /// filesystem looked up in another case, without needing to remount it.
    #[test]
    fn on_vfat_a_crawled_entry_is_spelled_as_the_kernel_spells_it() {
        let Some(dir) = std::env::var_os("SANDHOLD_CASEFOLD") else {
            return;
        };
        let root = PathBuf::from(dir)
            .canonicalize()
            .unwrap()
            .join(format!("crawl{}", std::process::id()));
        for p in ["Proj./a", "notes.txt.", "secret./k"] {
            let p = root.join(p);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        }
        let rules = crate::settings::parse(&format!(
            r#"{{"read":["/"],"denyRead":["{}/secret"]}}"#,
            root.display()
        ))
        .unwrap()
        .resolve(Path::new("/h"), Path::new("/w"))
        .unwrap();
        let abi = abi().unwrap();
        let ruleset =
            Ruleset::build(abi, &compile(&rules, &rules.deny_read, abi), &Tcp::Open).unwrap();
        let r = root.display();
        assert!(
            runs(&ruleset, &format!("cat {r}/Proj/a {r}/notes.txt")),
            "an entry beside the deny was lost"
        );
        assert!(
            !runs(&ruleset, &format!("cat {r}/secret/k")),
            "the deny was read"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    /// As above, for a `denyRead` glob: the crawl that expands it lists `Proj`, the crawl that
    /// grants around it spells `Proj.`, and the two must agree or the folder is granted whole.
    #[test]
    fn on_vfat_a_glob_deny_holds_under_a_folder_the_kernel_spells_otherwise() {
        let Some(dir) = std::env::var_os("SANDHOLD_CASEFOLD") else {
            return;
        };
        let root = PathBuf::from(dir)
            .canonicalize()
            .unwrap()
            .join(format!("glob{}", std::process::id()));
        for p in ["Proj./a", "Proj./secret/k"] {
            let p = root.join(p);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        }
        let rules = crate::settings::parse(&format!(
            r#"{{"read":["/"],"denyRead":["{}/*/secret"]}}"#,
            root.display()
        ))
        .unwrap()
        .resolve(Path::new("/h"), Path::new("/w"))
        .unwrap();
        let abi = abi().unwrap();
        let denied = super::super::read_denied(&rules).unwrap();
        let ruleset = Ruleset::build(abi, &compile(&rules, &denied, abi), &Tcp::Open).unwrap();
        let r = root.display();
        assert!(
            runs(&ruleset, &format!("cat {r}/Proj/a")),
            "an entry beside the deny was lost"
        );
        assert!(
            !runs(&ruleset, &format!("cat {r}/Proj/secret/k")),
            "the glob deny was read"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_a_folder_above_that_changed_refuses_and_a_rename_beside_it_skips() {
        let p = Path::new("/w/lnk/r");
        let at = |s: &str| Ok(PathBuf::from(s));
        let errno = |n| Err(std::io::Error::from_raw_os_error(n));
        assert_eq!(named(p, false, at("/w/lnk/r")), Ok(true));
        // A FUSE filesystem reporting no links for a live place still grants it.
        assert_eq!(named(p, true, at("/w/lnk/r")), Ok(true));
        // Removed since it was opened, or moved within its own folder: skipped, as if gone.
        assert_eq!(named(p, true, at("/w/lnk/r (deleted)")), Ok(false));
        assert_eq!(named(p, true, at("/elsewhere/r (deleted)")), Ok(false));
        assert_eq!(named(p, false, at("/w/lnk/r.tmp")), Ok(false));
        assert_eq!(named(p, false, at("/w/lnk/sub/r")), Ok(false));
        // No /proc to ask: granted, as before the check.
        assert_eq!(named(p, false, errno(libc::ENOENT)), Ok(true));
        // A folder above it changed, or it is too deep to name: refused aloud.
        for refused in [
            named(p, false, at("/z/r")),
            named(p, true, at("/z/r")),
            named(p, false, errno(libc::ENAMETOOLONG)),
        ] {
            let why = refused.unwrap_err();
            assert!(
                why.starts_with("/w/lnk/r moved, or a folder above it changed, while sandhold"),
                "{why}"
            );
        }
    }

    #[test]
    fn nothing_denied_is_one_rule() {
        let root = tree("one");
        assert_eq!(view(&root, &[], &[]), vec![(String::new(), READ)]);
        std::fs::remove_dir_all(root).unwrap();
    }
}
