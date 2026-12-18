//! The macOS backend: the rules as a Seatbelt profile, applied to this process before it execs.
//!
//! Three facts about Seatbelt shape every line below, each measured with `sandbox-exec` on macOS 27:
//! - Among rules for the same operation, the last match wins.
//! - A rule naming a specific operation (`file-write-unlink`) beats a wildcard (`file-write*`)
//!   whatever their order. So every write rule carries a twin for unlink and create in the same
//!   direction, or an earlier specific rule would outlive a later wildcard one.
//! - A read deny does not stop a rename: `mv .env x && cat x` works wherever the directory is
//!   writable. So a read-denied path refuses unlink and create, and so do the directories above
//!   every denied path, which stops `mv sub sub2` carrying a denied file out from under its rule.

use crate::settings::{Network, Rules};
use std::collections::BTreeSet;
use std::path::Path;

/// Everything a program needs that is not a file or the network, after Chrome's, Codex's and
/// srt's base policies. Apple Events are absent, so `osascript` cannot ask another app to run a
/// command outside the sandbox.
const BASE: &str = r#"(version 1)
(deny default)

(allow process-exec)
(allow process-fork)
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow mach-priv-task-port (target same-sandbox))
(allow user-preference-read)

(allow mach-lookup
  (global-name "com.apple.audio.systemsoundserver")
  (global-name "com.apple.distributed_notifications@Uv3")
  (global-name "com.apple.FontObjectsServer")
  (global-name "com.apple.fonts")
  (global-name "com.apple.logd")
  (global-name "com.apple.lsd.mapdb")
  (global-name "com.apple.PowerManagement.control")
  (global-name "com.apple.system.logger")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.opendirectoryd.membership")
  (global-name "com.apple.bsd.dirhelper")
  (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.coreservices.launchservicesd"))

(allow ipc-posix-shm)
(allow ipc-posix-sem)
(allow iokit-open
  (iokit-registry-entry-class "IOSurfaceRootUserClient")
  (iokit-registry-entry-class "RootDomainUserClient")
  (iokit-user-client-class "IOSurfaceSendRight"))
(allow iokit-get-properties)
(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))
(allow distributed-notification-post)

; Named sysctls only, as srt and Chrome allow them.
(allow sysctl-read
  (sysctl-name "hw.activecpu")
  (sysctl-name "hw.byteorder")
  (sysctl-name "hw.cachelinesize_compat")
  (sysctl-name "hw.cpufamily")
  (sysctl-name "hw.cpufrequency")
  (sysctl-name "hw.cputype")
  (sysctl-name "hw.logicalcpu")
  (sysctl-name "hw.logicalcpu_max")
  (sysctl-name "hw.machine")
  (sysctl-name "hw.memsize")
  (sysctl-name "hw.ncpu")
  (sysctl-name "hw.nperflevels")
  (sysctl-name "hw.pagesize")
  (sysctl-name "hw.pagesize_compat")
  (sysctl-name "hw.physicalcpu")
  (sysctl-name "hw.physicalcpu_max")
  (sysctl-name "hw.tbfrequency_compat")
  (sysctl-name "hw.vectorunit")
  (sysctl-name "kern.argmax")
  (sysctl-name "kern.hostname")
  (sysctl-name "kern.maxfiles")
  (sysctl-name "kern.maxfilesperproc")
  (sysctl-name "kern.maxproc")
  (sysctl-name "kern.ngroups")
  (sysctl-name "kern.osproductversion")
  (sysctl-name "kern.osrelease")
  (sysctl-name "kern.ostype")
  (sysctl-name "kern.osvariant_status")
  (sysctl-name "kern.osversion")
  (sysctl-name "kern.secure_kernel")
  (sysctl-name "kern.usrstack64")
  (sysctl-name "kern.version")
  (sysctl-name "machdep.cpu.brand_string")
  (sysctl-name "machdep.ptrauth_enabled")
  (sysctl-name "security.mac.lockdown_mode_state")
  (sysctl-name "sysctl.proc_cputype")
  (sysctl-name "vm.loadavg")
  (sysctl-name-prefix "hw.optional.")
  (sysctl-name-prefix "hw.perflevel")
  (sysctl-name-prefix "kern.proc.pgrp.")
  (sysctl-name-prefix "kern.proc.pid.")
  (sysctl-name-prefix "machdep.cpu."))

(allow file-ioctl
  (literal "/dev/null")
  (literal "/dev/zero")
  (literal "/dev/random")
  (literal "/dev/urandom")
  (literal "/dev/dtracehelper")
  (literal "/dev/tty"))
(allow file-read-data file-write-data
  (require-all (literal "/dev/null") (vnode-type CHARACTER-DEVICE)))
"#;

/// `proxy` is the port sandhold's proxy listens on, when the settings give domain lists. The
/// command may connect to that port on loopback and nowhere else; it cannot resolve a name
/// either, so every connection it makes goes through the proxy, which decides.
pub fn profile(rules: &Rules, proxy: Option<u16>) -> String {
    let mut out = String::from(BASE);
    out.push_str("\n; network\n");
    // Certificate checks: Go asks trustd.agent, the Security framework (Apple's curl and git) asks
    // TrustEvaluationAgent; without them HTTPS fails with "unable to get local issuer certificate".
    // ponytail: trustd fetches the revocation and issuer URLs a certificate names, outside the
    // proxy, so a command can make it fetch a URL that carries data. srt calls this "weaker network
    // isolation" and leaves it off; Moeen chose working HTTPS, 2026-12-13 (21.38).
    let trustd = "(allow mach-lookup (global-name \"com.apple.trustd.agent\") \
                  (global-name \"com.apple.TrustEvaluationAgent\"))\n";
    match (&rules.network, proxy) {
        (Network::Any, _) => {
            out.push_str("(allow network*)\n");
            out.push_str(trustd);
        }
        (Network::Domains(_), Some(port)) => {
            out.push_str(&format!(
                "(allow network-outbound (remote tcp \"localhost:{port}\"))\n"
            ));
            out.push_str(trustd);
        }
        _ => {}
    }

    let boundaries = rules.boundaries();
    let read_globs: Vec<String> = rules
        .deny_read_globs
        .iter()
        .map(|g| regex(&g.regex))
        .collect();
    let write_globs: Vec<String> = rules
        .deny_write_globs
        .iter()
        .map(|g| regex(&g.regex))
        .collect();

    out.push_str("\n; reads: allowed, then each boundary shallowest first, then the glob denies\n");
    out.push_str("(allow file-read*)\n");
    for b in &boundaries {
        out.push_str(&rule(b.readable, "file-read*", &subpath(&b.path)));
    }
    if !read_globs.is_empty() {
        out.push_str(&rule(false, "file-read*", &read_globs.join(" ")));
    }
    if !rules.readable(Path::new("/")) {
        // dyld reads "/" itself before the program starts; listing it exposes names, not contents.
        out.push_str("(allow file-read* (literal \"/\"))\n");
    }
    if !rules.deny_read.is_empty() || !read_globs.is_empty() {
        // realpath() stats every directory on the way down, the denied ones included.
        out.push_str("(allow file-read-metadata (vnode-type DIRECTORY))\n");
    }

    out.push_str("\n; writes: refused by default, each boundary with its unlink-and-create twin\n");
    for b in &boundaries {
        let filter = subpath(&b.path);
        out.push_str(&rule(b.writable, "file-write*", &filter));
        out.push_str(&rule(b.writable && b.readable, MOVE, &filter));
    }
    if !write_globs.is_empty() {
        let filters = write_globs.join(" ");
        out.push_str(&rule(false, "file-write*", &filters));
        out.push_str(&rule(false, MOVE, &filters));
    }
    if !read_globs.is_empty() {
        out.push_str(&rule(false, MOVE, &read_globs.join(" ")));
    }
    let pinned: Vec<String> = rules.pinned_globs.iter().map(|g| regex(&g.regex)).collect();
    if !pinned.is_empty() {
        out.push_str(&rule(false, MOVE, &pinned.join(" ")));
    }

    // The directories above every denied path keep their place, or a rename carries the path out.
    let mut pins = BTreeSet::new();
    let denied = boundaries
        .iter()
        .filter(|b| !b.readable || !b.writable)
        .map(|b| b.path.as_path());
    let glob_bases = rules
        .deny_read_globs
        .iter()
        .chain(&rules.deny_write_globs)
        .map(|g| g.base.as_path());
    for path in denied.chain(glob_bases) {
        // A glob's base is itself a directory its matches live under, so it is pinned too.
        let start = if glob_base(rules, path) {
            Some(path)
        } else {
            path.parent()
        };
        for ancestor in start.into_iter().flat_map(Path::ancestors) {
            pins.insert(ancestor.to_path_buf());
        }
    }
    if !pins.is_empty() {
        let filters: Vec<String> = pins
            .iter()
            .map(|p| format!("(literal {})", quote(&p.to_string_lossy())))
            .collect();
        out.push_str(&rule(false, MOVE, &filters.join(" ")));
    }
    out
}

const MOVE: &str = "file-write-unlink file-write-create";

fn glob_base(rules: &Rules, path: &Path) -> bool {
    rules
        .deny_read_globs
        .iter()
        .chain(&rules.deny_write_globs)
        .any(|g| g.base == path)
}

fn rule(allow: bool, ops: &str, filters: &str) -> String {
    format!(
        "({} {ops} {filters})\n",
        if allow { "allow" } else { "deny" }
    )
}

fn subpath(path: &Path) -> String {
    format!("(subpath {})", quote(&path.to_string_lossy()))
}

fn regex(pattern: &str) -> String {
    format!("(regex {})", quote(pattern))
}

/// An SBPL string literal.
fn quote(text: &str) -> String {
    format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
}

#[cfg(target_os = "macos")]
mod ffi {
    use std::ffi::{c_char, c_int};
    extern "C" {
        pub fn sandbox_init(
            profile: *const c_char,
            flags: u64,
            errorbuf: *mut *mut c_char,
        ) -> c_int;
        pub fn sandbox_free_error(errorbuf: *mut c_char);
    }
}

/// Confines this process, and so everything it execs, to `profile`. Irreversible.
#[cfg(target_os = "macos")]
pub fn apply(profile: &str) -> Result<(), String> {
    use std::ffi::{CStr, CString};
    let text = CString::new(profile).map_err(|_| "the profile contains a NUL byte".to_string())?;
    let mut error: *mut std::ffi::c_char = std::ptr::null_mut();
    // SAFETY: a valid C string and an out-pointer libsandbox fills or leaves null.
    let status = unsafe { ffi::sandbox_init(text.as_ptr(), 0, &mut error) };
    if status == 0 {
        return Ok(());
    }
    let why = if error.is_null() {
        "no reason given".to_string()
    } else {
        // SAFETY: libsandbox set a NUL-terminated message that we free once, after copying it.
        let message = unsafe { CStr::from_ptr(error) }
            .to_string_lossy()
            .into_owned();
        unsafe { ffi::sandbox_free_error(error) };
        message
    };
    Err(format!("Seatbelt refused the profile: {why}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::parse;

    fn build(json: &str) -> String {
        profile(
            &parse(json)
                .unwrap()
                .resolve(Path::new("/h"), Path::new("/w"))
                .unwrap(),
            Some(4242),
        )
    }

    #[test]
    fn a_writable_but_read_denied_path_refuses_rename() {
        let p = build(r#"{"write":["/h/a"],"denyRead":["/h/a/.env"]}"#);
        assert!(p.contains("(allow file-write* (subpath \"/h/a\"))"));
        assert!(p.contains("(allow file-write* (subpath \"/h/a/.env\"))"));
        assert!(p.contains("(deny file-write-unlink file-write-create (subpath \"/h/a/.env\"))"));
        let pins = p.lines().last().unwrap();
        assert!(
            pins.contains("(literal \"/h/a\")")
                && pins.contains("(literal \"/h\")")
                && pins.contains("(literal \"/\")")
        );
        assert!(!pins.contains("(literal \"/h/a/.env\")"));
    }

    #[test]
    fn every_write_rule_has_a_twin_in_the_same_direction() {
        let p = build(r#"{"write":["/h/a"],"denyWrite":["/h/a/D.md"]}"#);
        let wild = p
            .lines()
            .filter(|l| l.contains("file-write* (subpath"))
            .count();
        let twins = p
            .lines()
            .filter(|l| l.contains("file-write-create (subpath"))
            .count();
        assert_eq!((wild, twins), (2, 2));
        let order: Vec<&str> = p
            .lines()
            .filter(|l| l.contains("file-write") && l.contains("(subpath \"/h/a/D.md\")"))
            .collect();
        assert!(order.iter().all(|l| l.starts_with("(deny")));
    }

    #[test]
    fn the_network_is_closed_except_to_the_proxy_unless_any() {
        let none = build("{}");
        assert!(!none.contains("network*") && !none.contains("network-outbound"));
        assert!(build(r#"{"network":"any"}"#).contains("(allow network*)"));
        let proxied = build(r#"{"network":{"allowedDomains":["example.com"]}}"#);
        let net: Vec<&str> = proxied
            .lines()
            .filter(|l| l.starts_with("(allow network"))
            .collect();
        assert_eq!(
            net,
            ["(allow network-outbound (remote tcp \"localhost:4242\"))"]
        );
    }

    #[test]
    fn quoting_escapes_backslashes_and_quotes() {
        assert_eq!(quote(r#"a"b\c"#), r#""a\"b\\c""#);
    }
}
