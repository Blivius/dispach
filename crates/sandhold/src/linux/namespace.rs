//! What Landlock cannot say: paths inside a write root that must not be written or read.
//!
//! Where an unprivileged process may make a user and mount namespace, the command gets one, in
//! which each protected path is bound read-only onto itself, each read-denied one is covered (an
//! empty tmpfs nobody may list on a folder, an empty file nobody may open on a file), and every
//! folder between a write root and such a path is bound onto itself. A mount point cannot be
//! renamed or removed, so none of them can be moved aside and rebuilt without the mount: the
//! rename-and-rebuild that a mount alone would allow (`mv .git g2 && cp -a g2 .git`).
//! A protected name that does not exist yet gets an empty placeholder sandhold creates before
//! the command starts and removes after it, as srt does: git's `hooks`, `commondir` and
//! `config.worktree`, a missing literal deny, and the shell's startup files at a write root that
//! is a home folder (nothing outside a home reads them, and anywhere else they would be clutter
//! in `git status`). A placeholder is locked for as long as any run covers it, so one run never
//! removes what another is still holding.
//!
//! Without the namespace (Docker's default seccomp, Ubuntu 24.04's AppArmor), a deny the user put
//! inside a write root is refused rather than ignored, and the built-in protections are a ceiling.

use crate::settings::{Glob, Rules};
use std::ffi::CString;
use std::fs::File;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

/// The shell's and git's startup files, kept unwritable at a home write root whether or not they
/// exist yet.
const PLACEHOLDER_FILES: &[&str] = &[
    ".gitconfig",
    ".bashrc",
    ".bash_profile",
    ".bash_login",
    ".profile",
    ".zshrc",
    ".zshenv",
    ".zprofile",
    ".zlogin",
];

/// Set on a placeholder, so a later run can tell it from the user's own empty file.
const MARK: &std::ffi::CStr = c"user.sandhold";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    /// Bound read-only onto itself.
    ReadOnly,
    /// A write root inside a read-only one, writable again: the deepest entry wins.
    Writable,
    /// A folder covered by an empty, read-only tmpfs nobody may list.
    Hide,
    /// A file covered by an empty one nobody may open.
    Null,
    /// A private tmpfs, for `/dev/shm`.
    Fresh,
    /// Bound onto itself, still writable inside, so that it cannot be renamed or removed.
    Pin,
}

#[derive(Debug)]
pub struct Mount {
    pub path: PathBuf,
    pub kind: Kind,
}

/// What the write roots hold that Landlock cannot protect, found by walking them.
#[derive(Debug, Default)]
pub struct Found {
    pub mounts: Vec<Mount>,
    /// Paths to hold before the command starts and remove after, if sandhold made them: a
    /// folder, or a file with this content.
    pub placeholders: Vec<(PathBuf, Option<&'static str>)>,
    /// The user's own literal denies that fall inside a write root, for the refusal without a
    /// namespace.
    pub user_denies: Vec<PathBuf>,
}

fn inside(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|r| path.starts_with(r))
}

/// Missing, or a placeholder some run left: either way sandhold holds its place.
fn vacant(path: &Path) -> bool {
    path.symlink_metadata().is_err() || marked(path)
}

fn marked(path: &Path) -> bool {
    let Ok(name) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: a size query on a NUL-terminated path.
    unsafe { libc::lgetxattr(name.as_ptr(), MARK.as_ptr(), std::ptr::null_mut(), 0) >= 0 }
}

/// A folder someone logs in to, whose startup files a shell reads.
fn is_home(root: &Path) -> bool {
    let home = std::env::var_os("HOME").and_then(|h| Path::new(&h).canonicalize().ok());
    home.as_deref() == Some(root)
        || root == Path::new("/root")
        || root.parent() == Some(Path::new("/home"))
}

/// Holds the place of a missing literal deny: the path itself, or the first folder on the way
/// to it that does not exist yet, so nothing can be made there.
fn hold_place(path: &Path, found: &mut Found) {
    let mut first = path;
    while let Some(parent) = first.parent() {
        if parent.symlink_metadata().is_ok() {
            break;
        }
        first = parent;
    }
    let content = (first == path).then_some("");
    found.placeholders.push((first.to_path_buf(), content));
}

/// The user's denies inside the write roots, and, with the mount layer, everything to cover.
pub fn scan(rules: &Rules, layered: bool) -> Result<Found, String> {
    let mut found = Found::default();
    for path in rules.deny_read.iter().filter(|p| inside(p, &rules.write)) {
        found.user_denies.push(path.clone());
        if !layered {
            continue;
        }
        if rules.read.iter().any(|r| r.starts_with(path) && r != path) {
            return Err(format!(
                "{} is read-denied inside a write root and re-opened below it with read, which \
                 Linux cannot show (nothing can be seen inside a hidden folder); drop the read \
                 entry, or deny the paths beside it instead",
                path.display()
            ));
        }
        match std::fs::symlink_metadata(path) {
            Ok(meta) if !marked(path) => found.mounts.push(Mount {
                path: path.clone(),
                kind: if meta.is_dir() {
                    Kind::Hide
                } else {
                    Kind::Null
                },
            }),
            _ => hold_place(path, &mut found),
        }
    }
    for path in rules.deny_write.iter().filter(|p| inside(p, &rules.write)) {
        found.user_denies.push(path.clone());
        if !layered {
            continue;
        }
        if vacant(path) {
            hold_place(path, &mut found);
        } else {
            found.mounts.push(Mount {
                path: path.clone(),
                kind: Kind::ReadOnly,
            });
        }
    }
    if !layered {
        return Ok(found);
    }
    for root in rules.write.iter().filter(|r| r.is_dir()) {
        if is_home(root) {
            for name in PLACEHOLDER_FILES {
                let path = root.join(name);
                if vacant(&path) {
                    found.placeholders.push((path, Some("")));
                }
            }
        }
        walk(root, rules, &mut found);
    }
    // A write root inside a read-only path is written all the same, as the deepest entry wins;
    // inside a hidden one it cannot be seen at all.
    for root in &rules.write {
        let mut writable = false;
        for m in found
            .mounts
            .iter()
            .filter(|m| root.starts_with(&m.path) && *root != m.path)
        {
            match m.kind {
                Kind::Hide | Kind::Null => {
                    return Err(format!(
                        "the write root {} is inside {}, which is read-denied; Linux hides a \
                         denied folder whole, so drop one of the two",
                        root.display(),
                        m.path.display()
                    ))
                }
                Kind::ReadOnly => writable = true,
                _ => {}
            }
        }
        if writable {
            found.mounts.push(Mount {
                path: root.clone(),
                kind: Kind::Writable,
            });
        }
    }
    // Nothing needs covering inside a hidden folder, and nothing could be mounted there.
    let hidden: Vec<PathBuf> = found
        .mounts
        .iter()
        .filter(|m| m.kind == Kind::Hide)
        .map(|m| m.path.clone())
        .collect();
    let below_hidden = |p: &Path| hidden.iter().any(|h| p.starts_with(h) && p != h);
    found.mounts.retain(|m| !below_hidden(&m.path));
    found.placeholders.retain(|(p, _)| !below_hidden(p));
    // Every folder between a root and what is covered in it, so none can be moved aside.
    let targets: Vec<PathBuf> = found
        .mounts
        .iter()
        .map(|m| m.path.clone())
        .chain(found.placeholders.iter().map(|(p, _)| p.clone()))
        .collect();
    for target in &targets {
        let Some(root) = rules
            .write
            .iter()
            .filter(|r| target.starts_with(r))
            .min_by_key(|r| r.components().count())
        else {
            continue;
        };
        for folder in target.ancestors().skip(1) {
            if folder == root || !folder.starts_with(root) {
                break;
            }
            found.mounts.push(Mount {
                path: folder.to_path_buf(),
                kind: Kind::Pin,
            });
        }
    }
    if Path::new("/dev/shm").is_dir() {
        found.mounts.push(Mount {
            path: PathBuf::from("/dev/shm"),
            kind: Kind::Fresh,
        });
    }
    sort(&mut found.mounts);
    Ok(found)
}

/// Outer mounts first, so none hides one made before it; one per path, a pin only where
/// nothing else is (any mount point already cannot be moved).
fn sort(mounts: &mut Vec<Mount>) {
    mounts.sort_by(|a, b| {
        (a.path.components().count(), &a.path, a.kind).cmp(&(
            b.path.components().count(),
            &b.path,
            b.kind,
        ))
    });
    mounts.dedup_by(|later, earlier| later.path == earlier.path);
}

fn matches(globs: &[Glob], path: &Path) -> bool {
    globs.iter().any(|g| g.matches(path))
}

fn walk(dir: &Path, rules: &Rules, found: &mut Found) {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
        // Unreadable now, but the command may own it and chmod it open: what it holds is unknown,
        // so it stays shut.
        Err(_) => {
            found.mounts.push(Mount {
                path: dir.to_path_buf(),
                kind: Kind::Hide,
            });
            return;
        }
    };
    let in_git = dir.file_name().is_some_and(|n| n == ".git");
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_symlink() {
            // Writing through it lands where the link points, which Landlock decides.
            continue;
        }
        if matches(&rules.deny_read_globs, &path) {
            let kind = if kind.is_dir() {
                Kind::Hide
            } else {
                Kind::Null
            };
            found.mounts.push(Mount { path, kind });
            continue;
        }
        if matches(&rules.deny_write_globs, &path) {
            found.mounts.push(Mount {
                path: path.clone(),
                kind: Kind::ReadOnly,
            });
        }
        if !kind.is_dir() {
            continue;
        }
        if path.file_name().is_some_and(|n| n == ".git") {
            if matches(&rules.pinned_globs, &path) {
                found.mounts.push(Mount {
                    path: path.clone(),
                    kind: Kind::Pin,
                });
                // Unless allowGitConfig, the files that would point git at another configuration.
                // `.` as the common dir is the repository itself, so the host's git reads the
                // placeholder as no change.
                for (name, content) in [("commondir", "."), ("config.worktree", "")] {
                    let file = path.join(name);
                    if vacant(&file) {
                        found.placeholders.push((file, Some(content)));
                    }
                }
            }
            let hooks = path.join("hooks");
            if vacant(&hooks) {
                found.placeholders.push((hooks, None));
            }
        }
        // A repository's objects hold nothing a rule names, and can be many.
        if in_git && path.file_name().is_some_and(|n| n == "objects") {
            continue;
        }
        // A read-only folder is still walked: a read deny inside it needs its own cover.
        walk(&path, rules, found);
    }
}

/// Whether this process may make a user and mount namespace and mount in it. Asked of a
/// throwaway child, since a namespace cannot be left again.
pub fn available() -> bool {
    let maps = Maps::new();
    // SAFETY: sandhold has started no thread yet; the child makes raw syscalls only and exits.
    unsafe {
        match libc::fork() {
            -1 => false,
            0 => {
                let ok = maps.enter().is_ok()
                    && libc::mount(
                        std::ptr::null(),
                        c"/".as_ptr(),
                        std::ptr::null(),
                        libc::MS_REC | libc::MS_PRIVATE,
                        std::ptr::null(),
                    ) == 0;
                libc::_exit(if ok { 0 } else { 1 });
            }
            pid => {
                let mut status = 0;
                libc::waitpid(pid, &mut status, 0) == pid
                    && libc::WIFEXITED(status)
                    && libc::WEXITSTATUS(status) == 0
            }
        }
    }
}

/// The identity maps, written as the process enters its namespace: itself, and nothing else.
pub struct Maps {
    uid: CString,
    gid: CString,
}

impl Maps {
    pub fn new() -> Maps {
        // SAFETY: plain getters.
        let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
        Maps {
            uid: CString::new(format!("{uid} {uid} 1")).unwrap(),
            gid: CString::new(format!("{gid} {gid} 1")).unwrap(),
        }
    }

    /// Async-signal-safe: syscalls on prepared buffers.
    fn enter(&self) -> Result<(), &'static str> {
        // SAFETY: raw syscalls on our own process with NUL-terminated buffers.
        unsafe {
            if libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS) != 0 {
                return Err("could not make a user and mount namespace");
            }
            if !write_file(c"/proc/self/setgroups", c"deny")
                || !write_file(c"/proc/self/uid_map", &self.uid)
                || !write_file(c"/proc/self/gid_map", &self.gid)
            {
                return Err("could not map the user into its namespace");
            }
        }
        Ok(())
    }
}

unsafe fn write_file(path: &std::ffi::CStr, text: &std::ffi::CStr) -> bool {
    let fd = libc::open(path.as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC);
    if fd < 0 {
        return false;
    }
    let bytes = text.to_bytes();
    let ok = libc::write(fd, bytes.as_ptr().cast(), bytes.len()) == bytes.len() as isize;
    libc::close(fd);
    ok
}

#[repr(C)]
struct MountAttr {
    attr_set: u64,
    attr_clr: u64,
    propagation: u64,
    userns_fd: u64,
}
const MOUNT_ATTR_RDONLY: u64 = 1;
const AT_RECURSIVE: u32 = 0x8000;

/// A placeholder this run holds: locked shared, so no other run's cleanup removes it.
struct Held {
    path: PathBuf,
    content: Option<&'static str>,
    file: File,
    made: bool,
}

/// The layer, prepared in sandhold and applied by the command between fork and exec.
pub struct Layer {
    maps: Maps,
    /// A folder above nothing covered, and the cover's path on the tmpfs mounted there.
    scratch: (CString, CString),
    mounts: Vec<(CString, Kind)>,
    placeholders: Vec<(PathBuf, Option<&'static str>)>,
    held: Vec<Held>,
}

impl Layer {
    pub fn new(found: &Found) -> Layer {
        let covered: Vec<&PathBuf> = found
            .mounts
            .iter()
            .map(|m| &m.path)
            .chain(found.placeholders.iter().map(|(p, _)| p))
            .collect();
        let scratch = [
            "/tmp", "/var/tmp", "/mnt", "/media", "/srv", "/opt", "/run", "/home",
        ]
        .iter()
        .map(Path::new)
        .find(|d| d.is_dir() && !covered.iter().any(|c| c.starts_with(d)))
        .unwrap_or(Path::new("/tmp"));
        let cover = scratch.join(".sandhold-hidden");
        let cstring = |p: &Path| CString::new(p.as_os_str().as_bytes()).ok();
        Layer {
            maps: Maps::new(),
            scratch: (cstring(scratch).unwrap(), cstring(&cover).unwrap()),
            mounts: found
                .mounts
                .iter()
                .filter_map(|m| cstring(&m.path).map(|c| (c, m.kind)))
                .collect(),
            placeholders: found.placeholders.clone(),
            held: Vec::new(),
        }
    }

    /// Creates or takes hold of the placeholders, in sandhold, and adds their mounts.
    pub fn prepare(&mut self) -> Result<(), String> {
        for (path, content) in self.placeholders.clone() {
            match hold(&path, content) {
                Ok((file, made)) => self.held.push(Held {
                    path: path.clone(),
                    content,
                    file,
                    made,
                }),
                Err(e) => {
                    self.cleanup();
                    return Err(format!(
                        "cannot hold the placeholder {} for the mount layer: {e}",
                        path.display()
                    ));
                }
            }
            if let Ok(c) = CString::new(path.as_os_str().as_bytes()) {
                self.mounts.push((c, Kind::ReadOnly));
            }
        }
        let mut mounts: Vec<Mount> = self
            .mounts
            .drain(..)
            .map(|(c, kind)| Mount {
                path: PathBuf::from(std::ffi::OsStr::from_bytes(c.as_bytes())),
                kind,
            })
            .collect();
        sort(&mut mounts);
        self.mounts = mounts
            .into_iter()
            .filter_map(|m| {
                CString::new(m.path.as_os_str().as_bytes())
                    .ok()
                    .map(|c| (c, m.kind))
            })
            .collect();
        Ok(())
    }

    /// Removes the placeholders no run holds any more, if they are still as sandhold made them.
    pub fn cleanup(&mut self) {
        for held in self.held.drain(..).rev() {
            // Another run covering it still holds it shared; the last one out removes it.
            if !lock(&held.file, libc::LOCK_EX | libc::LOCK_NB)
                || !(held.made || fmarked(&held.file))
                || !same(&held.file, &held.path)
            {
                continue;
            }
            match held.content {
                None => {
                    let _ = std::fs::remove_dir(&held.path);
                }
                Some(text) => {
                    if std::fs::read(&held.path).is_ok_and(|b| b == text.as_bytes()) {
                        let _ = std::fs::remove_file(&held.path);
                    }
                }
            }
        }
    }

    /// Between fork and exec. Async-signal-safe: syscalls on prepared buffers.
    pub fn apply(&self) -> Result<(), &'static str> {
        self.maps.enter()?;
        // SAFETY: raw syscalls with NUL-terminated paths.
        unsafe {
            let null = std::ptr::null::<libc::c_char>();
            let none = std::ptr::null::<libc::c_void>();
            if libc::mount(
                null,
                c"/".as_ptr(),
                null,
                libc::MS_REC | libc::MS_PRIVATE,
                none,
            ) != 0
            {
                return Err("could not make the mounts private");
            }
            // The cover for a hidden file: an empty file nobody may open, made on a tmpfs
            // mounted over a scratch folder only for as long as it takes to bind it.
            let covers = self.mounts.iter().any(|(_, k)| *k == Kind::Null);
            let (scratch, cover) = (self.scratch.0.as_ptr(), self.scratch.1.as_ptr());
            if covers {
                let fd = if libc::mount(c"tmpfs".as_ptr(), scratch, c"tmpfs".as_ptr(), 0, none) == 0
                {
                    libc::open(cover, libc::O_CREAT | libc::O_WRONLY | libc::O_CLOEXEC, 0)
                } else {
                    -1
                };
                if fd < 0 {
                    return Err("could not make the cover for a hidden file");
                }
                libc::close(fd);
            }
            let tmpfs = |path: &CString, flags: libc::c_ulong, options: &std::ffi::CStr| {
                libc::mount(
                    c"tmpfs".as_ptr(),
                    path.as_ptr(),
                    c"tmpfs".as_ptr(),
                    flags | libc::MS_NOSUID | libc::MS_NODEV,
                    options.as_ptr().cast(),
                ) == 0
            };
            let bind = |path: &CString| {
                libc::mount(
                    path.as_ptr(),
                    path.as_ptr(),
                    null,
                    libc::MS_BIND | libc::MS_REC,
                    none,
                ) == 0
            };
            for (path, kind) in &self.mounts {
                let ok = match kind {
                    Kind::Pin => bind(path),
                    Kind::ReadOnly => bind(path) && set_read_only(path, true, AT_RECURSIVE),
                    // Only the root itself: a host mount inside it may be read-only for good.
                    Kind::Writable => bind(path) && set_read_only(path, false, 0),
                    Kind::Hide => tmpfs(path, libc::MS_RDONLY, c"mode=000"),
                    Kind::Null => {
                        libc::mount(cover, path.as_ptr(), null, libc::MS_BIND, none) == 0
                            && set_read_only(path, true, 0)
                    }
                    Kind::Fresh => tmpfs(path, 0, c"mode=1777"),
                };
                if !ok {
                    return Err("could not mount a protected path");
                }
            }
            if covers && libc::umount2(scratch, libc::MNT_DETACH) != 0 {
                return Err("could not remove the cover's tmpfs");
            }
        }
        Ok(())
    }
}

/// Creates the placeholder, or finds it made, and locks it shared: true when this run made it.
fn hold(path: &Path, content: Option<&'static str>) -> std::io::Result<(File, bool)> {
    for _ in 0..5 {
        let made = match content {
            None => std::fs::create_dir(path),
            Some(text) => std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
                .and_then(|mut f| f.write_all(text.as_bytes())),
        };
        let made = match made {
            Ok(()) => true,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
            Err(e) => return Err(e),
        };
        let file = match std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
        {
            Ok(file) => file,
            // Another run's cleanup removed it meanwhile: make it again.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        if made {
            // SAFETY: an attribute on our own descriptor. Where the filesystem refuses it, a run
            // that finds the placeholder later takes it for the user's and leaves it.
            unsafe {
                libc::fsetxattr(file.as_raw_fd(), MARK.as_ptr(), b"1".as_ptr().cast(), 1, 0);
            }
        }
        if !lock(&file, libc::LOCK_SH) {
            return Err(std::io::Error::last_os_error());
        }
        if same(&file, path) {
            return Ok((file, made));
        }
    }
    Err(std::io::Error::other(
        "it kept changing while sandhold took hold of it",
    ))
}

fn lock(file: &File, how: libc::c_int) -> bool {
    // SAFETY: flock on our own descriptor.
    unsafe { libc::flock(file.as_raw_fd(), how) == 0 }
}

fn fmarked(file: &File) -> bool {
    // SAFETY: a size query on our own descriptor.
    unsafe { libc::fgetxattr(file.as_raw_fd(), MARK.as_ptr(), std::ptr::null_mut(), 0) >= 0 }
}

/// Whether `path` still names the file held open.
fn same(file: &File, path: &Path) -> bool {
    match (file.metadata(), path.symlink_metadata()) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

/// Sets or clears a bind mount's read-only flag without touching the flags it inherited, which a
/// remount inside a user namespace may not clear.
unsafe fn set_read_only(path: &CString, on: bool, flags: u32) -> bool {
    let attr = MountAttr {
        attr_set: if on { MOUNT_ATTR_RDONLY } else { 0 },
        attr_clr: if on { 0 } else { MOUNT_ATTR_RDONLY },
        propagation: 0,
        userns_fd: 0,
    };
    libc::syscall(
        libc::SYS_mount_setattr,
        libc::AT_FDCWD,
        path.as_ptr(),
        flags,
        &attr as *const MountAttr,
        std::mem::size_of::<MountAttr>(),
    ) == 0
}

pub fn describe(kind: Kind) -> &'static str {
    match kind {
        Kind::Pin => "pinned",
        Kind::ReadOnly => "read-only",
        Kind::Writable => "writable again",
        Kind::Hide => "hidden (an empty tmpfs nobody may list)",
        Kind::Null => "hidden (an unreadable empty file)",
        Kind::Fresh => "private (a fresh tmpfs)",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings;

    fn tree(name: &str, files: &[&str]) -> PathBuf {
        let root = std::env::temp_dir().join(format!("sandhold-ns-{}-{name}", std::process::id()));
        for p in files {
            let p = root.join(p);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        }
        root.canonicalize().unwrap()
    }

    fn rules(json: String) -> Rules {
        settings::parse(&json)
            .unwrap()
            .resolve(Path::new("/h"), Path::new("/w"))
            .unwrap()
    }

    fn has(found: &Found, path: PathBuf, kind: Kind) -> bool {
        found
            .mounts
            .iter()
            .any(|m| m.path == path && m.kind == kind)
    }

    #[test]
    fn a_root_gets_its_git_pinned_hooks_and_config_read_only_and_placeholders_for_the_rest() {
        let root = tree(
            "git",
            &[".git/hooks/x", ".git/config", "sub/.env", "src/a.rs"],
        );
        let r = root.display();
        let found = scan(
            &rules(format!(
                r#"{{"write":["{r}"],"denyRead":["{r}/**/.env*"],"denyWrite":["{r}/src/a.rs"]}}"#
            )),
            true,
        )
        .unwrap();
        assert!(has(&found, root.join(".git"), Kind::Pin));
        assert!(has(&found, root.join(".git/hooks"), Kind::ReadOnly));
        assert!(has(&found, root.join(".git/config"), Kind::ReadOnly));
        assert!(has(&found, root.join("sub/.env"), Kind::Null));
        assert!(
            has(&found, root.join("sub"), Kind::Pin),
            "the folder above a covered path"
        );
        assert!(has(&found, root.join("src/a.rs"), Kind::ReadOnly));
        assert!(found
            .placeholders
            .contains(&(root.join(".git/commondir"), Some("."))));
        assert!(
            !found
                .placeholders
                .iter()
                .any(|(p, _)| p.ends_with(".bashrc")),
            "not a home, so no startup-file placeholders"
        );
        assert!(
            scan(
                &rules(format!(r#"{{"write":["{r}"],"denyRead":["{r}/sub"]}}"#)),
                false
            )
            .unwrap()
            .mounts
            .is_empty(),
            "without the layer nothing is walked"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_write_root_inside_a_read_only_one_stays_writable_and_inside_a_hidden_one_is_refused() {
        let root = tree("nest", &["docs/gen/a", "secret/w/b", "secret/.git/HEAD"]);
        let r = root.display();
        let found = scan(
            &rules(format!(
                r#"{{"write":["{r}","{r}/docs/gen"],"denyWrite":["{r}/docs"],"denyRead":["{r}/secret"]}}"#
            )),
            true,
        )
        .unwrap();
        assert!(has(&found, root.join("docs/gen"), Kind::Writable));
        assert!(has(&found, root.join("secret"), Kind::Hide));
        assert!(
            !found
                .mounts
                .iter()
                .any(|m| m.path.starts_with(root.join("secret/.git"))),
            "nothing is mounted inside a hidden folder"
        );
        let refused = scan(
            &rules(format!(
                r#"{{"write":["{r}","{r}/secret/w"],"denyRead":["{r}/secret"]}}"#
            )),
            true,
        );
        assert!(refused.unwrap_err().contains("inside"));
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Two runs on one placeholder: the first to finish must leave it for the second.
    #[test]
    fn a_placeholder_outlives_every_run_that_holds_it() {
        let root = tree("hold", &["keep"]);
        let path = root.join(".zshrc");
        let found = Found {
            placeholders: vec![(path.clone(), Some(""))],
            ..Found::default()
        };
        let (mut first, mut second) = (Layer::new(&found), Layer::new(&found));
        first.prepare().unwrap();
        second.prepare().unwrap();
        first.cleanup();
        assert!(path.exists(), "removed while another run still covers it");
        let marks = marked(&path);
        second.cleanup();
        assert!(
            !marks || !path.exists(),
            "the last run out removes a marked placeholder"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
