//! The settings file, and what it decides for any path.
//!
//! Reads are allowed everywhere except under `denyRead`; `read` re-opens a region inside one.
//! Writes are refused everywhere except under `write`; `denyWrite` closes a region inside one.
//! Between a path's allow and deny entries the **deepest one wins**, the same rule for reads and
//! writes, so `write: [~/x]` with `denyWrite: [~/x/y]` and the reverse both say what they mean.
//! (srt lets `denyWrite` win at any depth; the difference shows only when an allow sits inside a deny.)
//! A deny entry may be a glob (`*`, `?`, `**`), and a glob deny always wins over a literal allow.

use crate::network::Domains;
use serde::Deserialize;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    pub read: Vec<String>,
    #[serde(default)]
    pub deny_read: Vec<String>,
    #[serde(default)]
    pub write: Vec<String>,
    #[serde(default)]
    pub deny_write: Vec<String>,
    /// Lets a command write `.git/config` inside the writable roots (`git init`, `git clone` and
    /// `git remote add` need it). The hooks directory and the shell's startup files stay closed.
    #[serde(default)]
    pub allow_git_config: bool,
    /// `"none"` (the default), `"any"`, or `{allowedDomains, deniedDomains}` for the proxy.
    #[serde(default)]
    pub network: serde_json::Value,
    #[serde(default)]
    pub limits: Limits,
}

/// What the command and everything it starts may use, together. Each is optional, and none is
/// zero: a limit of nothing would refuse to run the command at all.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Limits {
    /// Private memory held at once, in MB (2^20 bytes).
    pub memory_mb: Option<u64>,
    /// Processes and threads alive at once, the command included, as Linux counts them.
    pub processes: Option<u64>,
    /// CPU time used in all, by every process, those that have ended included.
    pub cpu_seconds: Option<u64>,
    /// Time since the command started.
    pub wall_seconds: Option<u64>,
    /// The largest file a write may make, in MB.
    pub file_size_mb: Option<u64>,
}

impl Limits {
    fn check(&self) -> Result<(), String> {
        let named = [
            ("memoryMb", self.memory_mb),
            ("processes", self.processes),
            ("cpuSeconds", self.cpu_seconds),
            ("wallSeconds", self.wall_seconds),
            ("fileSizeMb", self.file_size_mb),
        ];
        for (name, value) in named {
            if value == Some(0) {
                return Err(format!("limits.{name} is 0; leave it out for no limit"));
            }
        }
        Ok(())
    }
}

/// What the command may reach: nothing, anything, or what the domain lists let the proxy dial.
#[derive(Debug, PartialEq, Eq)]
pub enum Network {
    None,
    Any,
    Domains(Domains),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DomainLists {
    allowed_domains: Vec<String>,
    #[serde(default)]
    denied_domains: Vec<String>,
}

fn network(value: &serde_json::Value) -> Result<Network, String> {
    use serde_json::Value;
    match value {
        Value::Null => Ok(Network::None),
        Value::String(mode) if mode == "none" => Ok(Network::None),
        Value::String(mode) if mode == "any" => Ok(Network::Any),
        Value::Object(_) => {
            let lists = DomainLists::deserialize(value).map_err(|e| format!("network: {e}"))?;
            Domains::parse(&lists.allowed_domains, &lists.denied_domains)
                .map(Network::Domains)
                .map_err(|e| format!("network: {e}"))
        }
        _ => Err(
            r#"network is "none", "any" or {"allowedDomains": [...], "deniedDomains": [...]}"#
                .into(),
        ),
    }
}

/// A deny glob, as a regex over canonical paths, and the literal directory it starts from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Glob {
    pub regex: String,
    pub base: PathBuf,
    /// The part after `base`, as written: Linux matches it against real paths itself.
    pub pattern: String,
    /// Whether a match also covers everything below it.
    pub subtree: bool,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
impl Glob {
    /// Whether `path` is a match itself (not something below one), by the same reading of
    /// `*`, `?` and `**` as the regex macOS is given.
    pub fn matches(&self, path: &Path) -> bool {
        // The last part names the entry itself unless `**` lets it reach across folders:
        // checking it first turns away nearly every path a walk offers without allocating.
        let last = self.pattern.rsplit('/').next().unwrap_or_default();
        if !last.contains("**") {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            if !glob_match(last, &name) {
                return false;
            }
        }
        path.strip_prefix(&self.base)
            .is_ok_and(|rest| glob_match(&self.pattern, &rest.to_string_lossy()))
    }

    /// Whether it could match `dir` or anything below it, now or once more is created there.
    pub fn could_match_below(&self, dir: &Path) -> bool {
        if self.base.starts_with(dir) {
            return true;
        }
        dir.strip_prefix(&self.base)
            .is_ok_and(|rest| could_extend(&self.pattern, &rest.to_string_lossy()))
    }
}

/// `pattern` against a path relative to the glob's base: `**/` is any number of folders, `**`
/// anything, `*` anything within one name, `?` one character of one.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn glob_match(pattern: &str, path: &str) -> bool {
    if let Some(rest) = pattern.strip_prefix("**/") {
        return glob_match(rest, path)
            || path
                .match_indices('/')
                .any(|(i, _)| glob_match(rest, &path[i + 1..]));
    }
    if let Some(rest) = pattern.strip_prefix("**") {
        return starts(path, path.len()).any(|i| glob_match(rest, &path[i..]));
    }
    if let Some(rest) = pattern.strip_prefix('*') {
        let end = path.find('/').unwrap_or(path.len());
        return starts(path, end).any(|i| glob_match(rest, &path[i..]));
    }
    let (mut p, mut s) = (pattern.chars(), path.chars());
    match (p.next(), s.next()) {
        (None, None) => true,
        (Some('?'), Some(c)) if c != '/' => glob_match(p.as_str(), s.as_str()),
        (Some(a), Some(b)) if a == b && a != '?' => glob_match(p.as_str(), s.as_str()),
        _ => false,
    }
}

/// Whether `pattern` could match `path` followed by nothing or by more folders.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn could_extend(pattern: &str, path: &str) -> bool {
    if path.is_empty() || pattern.starts_with("**") {
        return true;
    }
    if let Some(rest) = pattern.strip_prefix('*') {
        let end = path.find('/').unwrap_or(path.len());
        return end == path.len() || starts(path, end).any(|i| could_extend(rest, &path[i..]));
    }
    let (mut p, mut s) = (pattern.chars(), path.chars());
    match (p.next(), s.next()) {
        (Some('?'), Some(c)) if c != '/' => could_extend(p.as_str(), s.as_str()),
        (Some(a), Some(b)) if a == b && a != '?' => could_extend(p.as_str(), s.as_str()),
        _ => false,
    }
}

/// The character boundaries of `s` up to `end`, both ends included.
fn starts(s: &str, end: usize) -> impl Iterator<Item = usize> + '_ {
    s[..end].char_indices().map(|(i, _)| i).chain([end])
}

/// The settings with every path made absolute and canonical, ready to become a profile.
#[derive(Debug)]
pub struct Rules {
    pub read: Vec<PathBuf>,
    pub deny_read: Vec<PathBuf>,
    pub deny_read_globs: Vec<Glob>,
    pub write: Vec<PathBuf>,
    pub deny_write: Vec<PathBuf>,
    pub deny_write_globs: Vec<Glob>,
    /// How many of `deny_write_globs`, from the start, are the user's rather than built in.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub user_write_globs: usize,
    /// Paths that may be written inside but never renamed, deleted or created: `.git` itself.
    pub pinned_globs: Vec<Glob>,
    pub network: Network,
    pub limits: Limits,
}

/// Files a command must never write inside a writable root, because something outside the
/// sandbox runs them later: git's hooks and config, and the shell's startup files.
const NEVER_WRITTEN: &[&str] = &[
    "**/.git/hooks",
    "**/.gitconfig",
    "**/.bashrc",
    "**/.bash_profile",
    "**/.bash_login",
    "**/.profile",
    "**/.zshrc",
    "**/.zshenv",
    "**/.zprofile",
    "**/.zlogin",
];

/// What `allowGitConfig` opens: the files that tell git which configuration, and so which hooks, to use.
const GIT_REDIRECTS: &[&str] = &[
    "**/.git/config*",
    "**/.git/commondir",
    "**/.git/worktrees/*/config*",
    "**/.git/worktrees/*/commondir",
];

pub fn parse(text: &str) -> Result<Settings, String> {
    serde_json::from_str(text).map_err(|e| e.to_string())
}

impl Settings {
    pub fn resolve(&self, home: &Path, cwd: &Path) -> Result<Rules, String> {
        let literals = |name: &str, list: &[String]| -> Result<Vec<PathBuf>, String> {
            list.iter()
                .map(|raw| match entry(raw, home, cwd)? {
                    Entry::Path(path) => Ok(path),
                    Entry::Glob(_) => Err(format!(
                        "{name} entry {raw:?} is a glob; only denyRead and denyWrite take globs"
                    )),
                })
                .collect()
        };
        let split = |list: &[String]| -> Result<(Vec<PathBuf>, Vec<Glob>), String> {
            let mut paths = Vec::new();
            let mut globs = Vec::new();
            for raw in list {
                match entry(raw, home, cwd)? {
                    Entry::Path(path) => paths.push(path),
                    Entry::Glob(glob) => globs.push(glob),
                }
            }
            Ok((paths, globs))
        };
        let write = literals("write", &self.write)?;
        let (deny_read, deny_read_globs) = split(&self.deny_read)?;
        let (deny_write, mut deny_write_globs) = split(&self.deny_write)?;
        let user_write_globs = deny_write_globs.len();
        let mut pinned_globs = Vec::new();
        for root in &write {
            for name in NEVER_WRITTEN {
                deny_write_globs.push(glob(root, name));
            }
            if !self.allow_git_config {
                // Each of these points git at another configuration, and a configuration can
                // point at any hooks. `.git` itself is pinned, or `mv .git g2` and a one-line
                // `.git` file (`gitdir: g2`) hand the host's git a hooks folder nothing protects.
                for name in GIT_REDIRECTS {
                    deny_write_globs.push(glob(root, name));
                }
                pinned_globs.push(exact(root, "**/.git"));
            }
        }
        Ok(Rules {
            read: literals("read", &self.read)?,
            deny_read,
            deny_read_globs,
            write,
            deny_write,
            deny_write_globs,
            user_write_globs,
            pinned_globs,
            network: network(&self.network)?,
            limits: {
                self.limits.check()?;
                self.limits
            },
        })
    }
}

/// One boundary where a decision can change, with the decision in force from it downwards.
#[derive(Debug, PartialEq, Eq)]
pub struct Boundary {
    pub path: PathBuf,
    pub readable: bool,
    pub writable: bool,
}

impl Rules {
    /// A write root reads too: a command that cannot read back what it wrote cannot work there.
    pub fn readable(&self, path: &Path) -> bool {
        let allow: Vec<PathBuf> = self.read.iter().chain(&self.write).cloned().collect();
        deepest(path, &allow, &self.deny_read, true)
    }

    pub fn writable(&self, path: &Path) -> bool {
        deepest(path, &self.write, &self.deny_write, false)
    }

    /// Every literal entry, shallowest first, each with the decisions in force at it. Emitted in
    /// this order, Seatbelt's last-match-wins gives every path the decision of its deepest boundary.
    pub fn boundaries(&self) -> Vec<Boundary> {
        let mut paths: Vec<&PathBuf> = self
            .read
            .iter()
            .chain(&self.deny_read)
            .chain(&self.write)
            .chain(&self.deny_write)
            .collect();
        paths.sort_by_key(|p| (depth(p), p.as_os_str().to_owned()));
        paths.dedup();
        paths
            .into_iter()
            .map(|path| Boundary {
                path: path.clone(),
                readable: self.readable(path),
                writable: self.writable(path),
            })
            .collect()
    }
}

fn depth(path: &Path) -> usize {
    path.components().count()
}

/// The deepest entry at or above `path` decides; a tie goes to the deny.
pub(crate) fn deepest(path: &Path, allow: &[PathBuf], deny: &[PathBuf], default: bool) -> bool {
    let best = |list: &[PathBuf]| {
        list.iter()
            .filter(|e| path.starts_with(e))
            .map(|e| depth(e))
            .max()
    };
    match (best(allow), best(deny)) {
        (None, None) => default,
        (Some(_), None) => true,
        (None, Some(_)) => false,
        (Some(a), Some(d)) => a > d,
    }
}

enum Entry {
    Path(PathBuf),
    Glob(Glob),
}

fn entry(raw: &str, home: &Path, cwd: &Path) -> Result<Entry, String> {
    if raw.is_empty() {
        return Err("an entry is empty".into());
    }
    let expanded = if raw == "~" {
        home.to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home.join(rest)
    } else {
        cwd.join(raw)
    };
    let path = lexical(&expanded);
    let parts: Vec<String> = path
        .components()
        .skip(1)
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    match parts.iter().position(|p| p.contains(['*', '?'])) {
        None => Ok(Entry::Path(canonical(&path))),
        Some(at) => {
            let base: PathBuf = std::iter::once("/".to_string())
                .chain(parts[..at].iter().cloned())
                .collect();
            Ok(Entry::Glob(glob(&canonical(&base), &parts[at..].join("/"))))
        }
    }
}

/// `.` and `..` removed without touching the disk; `canonical` follows the links afterwards.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::from("/");
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(name) => out.push(name),
            _ => {}
        }
    }
    out
}

/// The path the kernel will see: symlinks resolved through the deepest ancestor that exists
/// (`/tmp` is `/private/tmp` on macOS), with the part that does not exist yet appended.
pub fn canonical(path: &Path) -> PathBuf {
    let mut existing = path.to_path_buf();
    let mut rest = Vec::new();
    loop {
        if let Ok(real) = existing.canonicalize() {
            return rest.iter().rev().fold(real, |acc, name| acc.join(name));
        }
        match (
            existing.file_name().map(|n| n.to_owned()),
            existing.parent(),
        ) {
            (Some(name), Some(parent)) => {
                rest.push(name);
                existing = parent.to_path_buf();
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// `pattern` (`*`, `?`, `**`) beneath `base`, as a regex matching the path and everything under it.
fn glob(base: &Path, pattern: &str) -> Glob {
    let mut regex = String::from("^");
    regex.push_str(&escape(&base.to_string_lossy()));
    if !regex.ends_with('/') {
        regex.push('/');
    }
    let mut chars = pattern.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '*' if chars.peek() == Some(&'*') => {
                chars.next();
                if chars.peek() == Some(&'/') {
                    chars.next();
                    regex.push_str("(.*/)?");
                } else {
                    regex.push_str(".*");
                }
            }
            '*' => regex.push_str("[^/]*"),
            '?' => regex.push_str("[^/]"),
            other => regex.push_str(&escape(&other.to_string())),
        }
    }
    regex.push_str("(/.*)?$");
    Glob {
        regex,
        base: base.to_path_buf(),
        pattern: pattern.to_string(),
        subtree: true,
    }
}

/// Like `glob`, but the path itself only, not what is below it.
fn exact(base: &Path, pattern: &str) -> Glob {
    let mut g = glob(base, pattern);
    g.regex.truncate(g.regex.len() - "(/.*)?$".len());
    g.regex.push('$');
    g.subtree = false;
    g
}

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if ".^$|()[]{}+*?\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(json: &str) -> Rules {
        parse(json)
            .unwrap()
            .resolve(Path::new("/h"), Path::new("/w"))
            .unwrap()
    }

    #[test]
    fn the_deepest_entry_decides_and_a_tie_denies() {
        let r = rules(
            r#"{"denyRead":["/nope","/nope/yes/no"],"read":["/nope/yes","/both"],"write":["/both"],"denyWrite":["/both"]}"#,
        );
        assert!(r.readable(Path::new("/elsewhere")));
        assert!(!r.readable(Path::new("/nope/x")));
        assert!(r.readable(Path::new("/nope/yes/x")));
        assert!(!r.readable(Path::new("/nope/yes/no/x")));
        assert!(!r.writable(Path::new("/both/x")));
        assert!(!r.writable(Path::new("/elsewhere")));
        let w = rules(r#"{"write":["/a/tmp"],"denyRead":["/a","/a/tmp/k"]}"#);
        assert!(w.readable(Path::new("/a/tmp/x")) && !w.readable(Path::new("/a/tmp/k")));
    }

    #[test]
    fn paths_expand_home_and_cwd_and_drop_dot_dot() {
        let r = rules(r#"{"write":["~","~/a/../b",".","sub/./c"]}"#);
        let written: Vec<_> = r
            .write
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert_eq!(written, ["/h", "/h/b", "/w", "/w/sub/c"]);
    }

    #[test]
    fn a_glob_becomes_an_anchored_regex_over_the_path_and_its_subtree() {
        let r = rules(r#"{"denyRead":["/a/**/.env*","~/k?y"]}"#);
        let regexes: Vec<_> = r.deny_read_globs.iter().map(|g| g.regex.as_str()).collect();
        assert_eq!(
            regexes,
            [r"^/a/(.*/)?\.env[^/]*(/.*)?$", r"^/h/k[^/]y(/.*)?$"]
        );
        assert_eq!(r.deny_read_globs[0].base, PathBuf::from("/a"));
    }

    #[test]
    fn a_glob_matches_names_with_any_number_of_folders_between() {
        let r = rules(r#"{"denyRead": ["/w/**/.env*", "/w/a/*.pem"]}"#);
        let (env, pem) = (&r.deny_read_globs[0], &r.deny_read_globs[1]);
        assert!(env.matches(Path::new("/w/.env")));
        assert!(env.matches(Path::new("/w/x/y/.env.local")));
        assert!(!env.matches(Path::new("/w/x/env")));
        assert!(!env.matches(Path::new("/elsewhere/.env")));
        assert!(pem.matches(Path::new("/w/a/key.pem")));
        assert!(
            !pem.matches(Path::new("/w/a/b/key.pem")),
            "* stays inside one folder"
        );
    }

    #[test]
    fn only_the_deny_lists_take_globs() {
        let err = parse(r#"{"write":["/a/*"]}"#)
            .unwrap()
            .resolve(Path::new("/h"), Path::new("/w"));
        assert!(err
            .unwrap_err()
            .contains("only denyRead and denyWrite take globs"));
    }

    #[test]
    fn every_write_root_closes_git_hooks_and_shell_startup_files_and_git_config_unless_allowed() {
        let closed = rules(r#"{"write":["/w"]}"#);
        let open = rules(r#"{"write":["/w"],"allowGitConfig":true}"#);
        let has =
            |r: &Rules, needle: &str| r.deny_write_globs.iter().any(|g| g.regex.contains(needle));
        assert!(
            has(&closed, r"\.git/hooks")
                && has(&closed, r"\.zshenv")
                && has(&closed, r"\.git/config")
        );
        assert!(has(&open, r"\.git/hooks") && !has(&open, r"\.git/config"));
        assert!(has(&closed, r"\.git/commondir") && has(&closed, r"worktrees/[^/]*/config"));
        let pinned: Vec<_> = closed
            .pinned_globs
            .iter()
            .map(|g| g.regex.as_str())
            .collect();
        assert_eq!(pinned, [r"^/w/(.*/)?\.git$"]);
        assert!(open.pinned_globs.is_empty());
    }

    #[test]
    fn unknown_fields_and_a_bad_network_are_refused() {
        assert!(parse(r#"{"writes":["/a"]}"#)
            .unwrap_err()
            .contains("unknown field"));
        let net = |json: &str| {
            parse(json)
                .unwrap()
                .resolve(Path::new("/h"), Path::new("/w"))
                .map(|r| r.network)
        };
        assert!(net(r#"{"network":{"allow":["github.com"]}}"#)
            .unwrap_err()
            .contains("unknown field"));
        assert!(net(r#"{"network":{"deniedDomains":[]}}"#)
            .unwrap_err()
            .contains("allowedDomains"));
        assert!(net(r#"{"network":{"allowedDomains":["*"]}}"#).is_err());
        assert!(net(r#"{"network":"some"}"#).is_err());
        assert_eq!(net("{}").unwrap(), Network::None);
        assert_eq!(net(r#"{"network":"none"}"#).unwrap(), Network::None);
        assert_eq!(net(r#"{"network":"any"}"#).unwrap(), Network::Any);
        assert!(matches!(
            net(r#"{"network":{"allowedDomains":["*.github.com"]}}"#).unwrap(),
            Network::Domains(_)
        ));
    }

    #[test]
    fn limits_are_optional_whole_numbers_and_none_is_zero() {
        let limits = |json: &str| {
            parse(json).and_then(|s| {
                s.resolve(Path::new("/h"), Path::new("/w"))
                    .map(|r| r.limits)
            })
        };
        assert_eq!(limits("{}").unwrap(), Limits::default());
        let got = limits(r#"{"limits":{"memoryMb":512,"processes":64,"cpuSeconds":30,"wallSeconds":60,"fileSizeMb":100}}"#).unwrap();
        assert_eq!(
            (
                got.memory_mb,
                got.processes,
                got.cpu_seconds,
                got.wall_seconds,
                got.file_size_mb
            ),
            (Some(512), Some(64), Some(30), Some(60), Some(100))
        );
        assert!(limits(r#"{"limits":{"memory":512}}"#)
            .unwrap_err()
            .contains("unknown field"));
        assert!(limits(r#"{"limits":{"processes":0}}"#)
            .unwrap_err()
            .contains("limits.processes is 0"));
        assert!(limits(r#"{"limits":{"memoryMb":-1}}"#).is_err());
        assert!(limits(r#"{"limits":{"memoryMb":0.5}}"#).is_err());
    }

    #[test]
    fn boundaries_come_shallowest_first_with_the_decision_at_each() {
        let r = rules(
            r#"{"denyRead":["/h"],"read":["/h/ws"],"write":["/h/ws"],"denyWrite":["/h/ws/docs/D.md"]}"#,
        );
        let got: Vec<_> = r
            .boundaries()
            .into_iter()
            .map(|b| {
                (
                    b.path.to_string_lossy().into_owned(),
                    b.readable,
                    b.writable,
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("/h".into(), false, false),
                ("/h/ws".into(), true, true),
                ("/h/ws/docs/D.md".into(), true, false)
            ]
        );
    }
}
