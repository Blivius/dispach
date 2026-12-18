//! Linux: Landlock for the filesystem and TCP, a seccomp filter for the rest of the network and
//! the system calls that could undo either, and a mount layer where namespaces are allowed.
//!
//! sandhold stays as the command's parent on Linux, always: it holds the proxy and the connect
//! supervisor when there are domain lists, measures the limits that need it, removes the mount
//! layer's placeholders afterwards, and kills whatever the command leaves running.

mod landlock;
mod namespace;
mod seccomp;

use crate::settings::{Limits, Network, Rules};
use crate::{group, limits, proxy, Invocation, CANNOT_CONFINE};
use std::ffi::CString;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStringExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

/// Folders a glob deny is never crawled into: they are the kernel's, and endless.
const NOT_CRAWLED: &[&str] = &["/proc", "/sys", "/dev"];

pub fn confine_and_exec(rules: &Rules, call: &Invocation) -> Result<ExitCode, String> {
    let abi = landlock::abi()?;
    if abi < 3 {
        return Err(format!(
            "this kernel's Landlock is ABI {abi}, which cannot stop a file being truncated; \
             sandhold needs ABI 3 (Linux 6.2)"
        ));
    }
    let domains = match &rules.network {
        Network::Domains(d) if abi < 4 => {
            let _ = d;
            return Err(format!(
                "domain lists need Landlock ABI 4 (Linux 6.7) to hold TCP to the proxy, and this \
                 kernel has ABI {abi}; use \"none\" or \"any\", or a newer kernel"
            ));
        }
        Network::Domains(d) => Some(d.clone()),
        _ => None,
    };
    // A user namespace is also what lets the kernel count the command's processes alone, so a
    // process limit enters one even with nothing to write.
    let layered =
        (!rules.write.is_empty() || rules.limits.processes.is_some()) && namespace::available();
    // Root's processes are never counted against RLIMIT_NPROC, in a namespace or not.
    // SAFETY: a plain getter.
    let kernel_processes =
        layered && rules.limits.processes.is_some() && unsafe { libc::geteuid() } != 0;
    let found = namespace::scan(rules, layered)?;
    if !layered {
        if let Some(path) = found.user_denies.first() {
            return Err(format!(
                "{} is denied inside a write root, which Landlock alone cannot hold, and this \
                 system refuses the user namespace sandhold would cover it with (Docker's default \
                 seccomp profile and Ubuntu 24.04 both do); move it out of the write root, or drop \
                 the deny",
                path.display()
            ));
        }
    }
    check_globs(rules, layered)?;
    let read_denied = read_denied(rules)?;
    let compiled = landlock::compile(rules, &read_denied, abi);

    let listeners = match domains {
        Some(_) => Some(proxy::bind().map_err(|e| format!("cannot start the network proxy: {e}"))?),
        None => None,
    };
    let port = match &listeners {
        Some(l) => Some(
            l[0].local_addr()
                .map_err(|e| format!("cannot start the network proxy: {e}"))?
                .port(),
        ),
        None => None,
    };
    let (net, tcp) = match (&rules.network, port) {
        (Network::Any, _) => (seccomp::Net::Any, landlock::Tcp::Open),
        (Network::Domains(_), Some(p)) => (seccomp::Net::Proxy, landlock::Tcp::Only(p)),
        _ => (seccomp::Net::None, landlock::Tcp::Closed),
    };

    let ruleset = landlock::Ruleset::build(abi, &compiled, &tcp)?;
    ruleset.reachable(&compiled, rules.write.iter().chain(&rules.read))?;
    if call.print_profile {
        print_plan(
            abi,
            layered,
            rules,
            &compiled,
            &ruleset.skipped,
            &found,
            port,
        );
        for line in limits::describe(&rules.limits, kernel_processes) {
            println!("{line}");
        }
        return Ok(ExitCode::SUCCESS);
    }

    let filter = seccomp::program(net);
    let mut layer = layered.then(|| namespace::Layer::new(&found));
    if let Some(layer) = &mut layer {
        layer.prepare()?;
    }
    let result = run(
        call,
        &ruleset,
        landlock::all_rights(abi),
        &filter,
        layer.as_ref(),
        listeners,
        domains,
        port,
        (&rules.limits, kernel_processes),
    );
    if let Some(layer) = &mut layer {
        layer.cleanup();
    }
    result
}

/// What a glob deny says about the write roots, which Landlock grants whole: one that matches a
/// write root or a folder above it is refused (macOS would let the glob win and deny the root),
/// and without the mount layer, so is one that could match anything inside a write root, now or
/// once it is created.
fn check_globs(rules: &Rules, layered: bool) -> Result<(), String> {
    let user_write = &rules.deny_write_globs[..rules.user_write_globs];
    for root in &rules.write {
        for glob in rules.deny_read_globs.iter().chain(&rules.deny_write_globs) {
            if root.ancestors().any(|a| glob.matches(a)) {
                return Err(format!(
                    "the deny glob {} matches the write root {} or a folder above it; on Linux a \
                     write root is granted whole, so drop one of the two",
                    glob.base.join(&glob.pattern).display(),
                    root.display()
                ));
            }
        }
        if layered {
            continue;
        }
        for glob in rules.deny_read_globs.iter().chain(user_write) {
            if glob.could_match_below(root) {
                return Err(format!(
                    "the deny glob {} reaches inside the write root {}, which Landlock alone \
                     cannot hold, and this system refuses the user namespace sandhold would cover \
                     it with (Docker's default seccomp profile and Ubuntu 24.04 both do); narrow \
                     the glob to outside the write root, or drop it",
                    glob.base.join(&glob.pattern).display(),
                    root.display()
                ));
            }
        }
    }
    Ok(())
}

/// The read denies Landlock carries: those outside every write root, with globs expanded to
/// what exists now.
fn read_denied(rules: &Rules) -> Result<Vec<PathBuf>, String> {
    let outside = |p: &Path| !rules.write.iter().any(|r| p.starts_with(r));
    let mut denied: Vec<PathBuf> = rules
        .deny_read
        .iter()
        .filter(|p| outside(p))
        .cloned()
        .collect();
    for glob in &rules.deny_read_globs {
        if glob.base == Path::new("/") {
            return Err(format!(
                "the denyRead glob /{} starts at /, and Linux would have to search the whole disk \
                 for it at every start; begin it with a folder",
                glob.pattern
            ));
        }
        crawl(&glob.base, &mut |path| {
            if glob.matches(path) {
                if outside(path) {
                    // Spelled as the crawl that grants around it spells its entries, or on a
                    // case-blind disk the deny matches nothing there and the folder is granted whole.
                    denied.push(
                        crate::settings::kernel_name(path, false)
                            .unwrap_or_else(|| path.to_path_buf()),
                    );
                }
                return false;
            }
            // Inside a write root the mount layer looks; a denied folder hides all below it,
            // except the way down to a `read` entry that re-opens part of it.
            let reopened = rules
                .read
                .iter()
                .any(|r| r.starts_with(path) || path.starts_with(r));
            outside(path) && (reopened || !rules.deny_read.iter().any(|d| path.starts_with(d)))
        });
    }
    Ok(denied)
}

/// Visits every folder and file below `dir`, not following links, descending where `visit`
/// says so.
fn crawl(dir: &Path, visit: &mut dyn FnMut(&Path) -> bool) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if NOT_CRAWLED.iter().any(|n| path == Path::new(n)) {
            continue;
        }
        let descend = visit(&path);
        if descend && entry.file_type().is_ok_and(|t| t.is_dir()) {
            crawl(&path, visit);
        }
    }
}

fn print_plan(
    abi: i32,
    layered: bool,
    settings: &Rules,
    rules: &[landlock::Rule],
    skipped: &[PathBuf],
    found: &namespace::Found,
    port: Option<u16>,
) {
    println!(
        "mode: {}",
        if layered {
            "landlock+namespaces"
        } else {
            "landlock"
        }
    );
    println!("landlock abi: {abi}");
    if let Some(port) = port {
        println!("proxy: 127.0.0.1:{port}");
    }
    for rule in rules {
        println!(
            "{} {} {}",
            if skipped.contains(&rule.path) {
                "skipped (gone or moved, no rule)"
            } else {
                "allow"
            },
            landlock::describe(rule.rights),
            rule.path.display()
        );
    }
    // Granted in the child once the mounts are made (`allow_now`): the private tmpfs with the
    // mount layer, the system's shared one without it.
    println!(
        "allow {} /dev/shm ({})",
        landlock::describe(landlock::all_rights(abi)),
        if layered { "private" } else { "shared" }
    );
    for root in settings
        .write
        .iter()
        .filter(|r| r.symlink_metadata().is_err())
    {
        // Landlock rules hold open files: one that does not exist gets none, and cannot be made.
        println!("missing (no rule) {}", root.display());
    }
    if layered {
        for m in &found.mounts {
            println!("mount {} {}", namespace::describe(m.kind), m.path.display());
        }
        for (p, content) in &found.placeholders {
            println!(
                "placeholder {} {}",
                if content.is_none() { "folder" } else { "file" },
                p.display()
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run(
    call: &Invocation,
    ruleset: &landlock::Ruleset,
    shm_rights: u64,
    filter: &[libc::sock_filter],
    layer: Option<&namespace::Layer>,
    listeners: Option<Vec<std::net::TcpListener>>,
    domains: Option<crate::network::Domains>,
    port: Option<u16>,
    (limits, kernel_processes): (&Limits, bool),
) -> Result<ExitCode, String> {
    let limits = *limits;
    let mut command = std::process::Command::new(&call.command[0]);
    command.args(&call.command[1..]).process_group(0);
    if let Some(port) = port {
        command
            .envs(proxy::environment(
                port,
                std::env::var("JAVA_TOOL_OPTIONS").ok().as_deref(),
            ))
            .env_remove("NO_PROXY")
            .env_remove("no_proxy");
    }
    // The supervisor's descriptor comes back over this pair; only the command's end is passed.
    let pair = port.map(|_| socket_pair()).transpose()?;
    let child_end = pair.as_ref().map(|(_, c)| c.as_raw_fd());
    let ruleset_fd = ruleset.raw();
    let last_cap = last_capability();
    let open_files = open_file_limit();
    // The command starts where sandhold was started, looked up again once the mounts are in
    // place: a directory held from before them would still see what they cover.
    let cwd = layer.and_then(|_| {
        std::env::current_dir()
            .ok()
            .and_then(|d| CString::new(d.into_os_string().into_vec()).ok())
    });
    // pre_exec wants 'static; both outlive spawn(), which returns only once the command has
    // exec'd or failed.
    let layer = layer.map(|l| l as *const namespace::Layer as usize);
    let (filter, filter_len) = (filter.as_ptr() as usize, filter.len());
    // SAFETY: runs in the child between fork and exec. Only raw syscalls on buffers prepared
    // before the fork; on failure the child reports and leaves without running anything.
    unsafe {
        command.pre_exec(move || {
            // If sandhold dies, so does the command, rather than outliving its proxy.
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
            if let Some(layer) = layer {
                if let Err(why) = (*(layer as *const namespace::Layer)).apply() {
                    fail(why);
                }
            }
            if let Some(dir) = &cwd {
                if libc::chdir(dir.as_ptr()) != 0 {
                    fail("the working directory is read-denied, so the command cannot start in it");
                }
            }
            // Shared memory: the private tmpfs the mount layer made, or the system's.
            landlock::allow_now(ruleset_fd, c"/dev/shm", shm_rights);
            // In the user namespace, where RLIMIT_NPROC counts the command's processes alone.
            if let Err(why) = limits::apply(&limits, kernel_processes) {
                fail(why);
            }
            drop_capabilities(last_cap);
            if let Err(why) = landlock::restrict(ruleset_fd) {
                fail(why);
            }
            let filter = std::slice::from_raw_parts(filter as *const libc::sock_filter, filter_len);
            if let Err(why) = seccomp::install(filter, child_end) {
                fail(why);
            }
            // Nothing sandhold or its caller held open reaches the command: a descriptor opened
            // before the sandbox is not subject to it.
            if libc::syscall(
                libc::SYS_close_range,
                3u32,
                u32::MAX,
                libc::CLOSE_RANGE_CLOEXEC,
            ) != 0
            {
                for fd in 3..open_files {
                    libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
                }
            }
            Ok(())
        });
    }
    // Orphans of the command become sandhold's, so it can end them too.
    // SAFETY: a flag on our own process.
    unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1) };
    let child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Ok(crate::cannot_run(&call.command[0], &error)),
    };
    let terminal = group::lead(child.id());
    let watch = limits::watch(&limits, kernel_processes, child.id());
    if let (Some((mine, theirs)), Some(port)) = (pair, port) {
        drop(theirs);
        if let Some(listener) = seccomp::receive_fd(&mine) {
            std::thread::spawn(move || seccomp::supervise(listener, port));
        }
    }
    if let (Some(listeners), Some(domains)) = (listeners, domains) {
        proxy::serve(listeners, domains);
    }
    let status = group::wait(child.id());
    group::end(child.id(), terminal);
    group::reap_orphans();
    let stopped = watch.and_then(limits::Watch::finish);
    let status = status.map_err(|e| format!("lost track of the command: {e}"))?;
    Ok(crate::exit_status(status, &limits, stopped))
}

/// Between fork and exec: says why on stderr and leaves, before anything ran.
unsafe fn fail(why: &str) -> ! {
    libc::write(2, b"sandhold: ".as_ptr().cast(), 10);
    libc::write(2, why.as_ptr().cast(), why.len());
    libc::write(2, b"\n".as_ptr().cast(), 1);
    libc::_exit(i32::from(CANNOT_CONFINE));
}

fn socket_pair() -> Result<(OwnedFd, OwnedFd), String> {
    let mut fds = [0; 2];
    // SAFETY: socketpair fills the two descriptors.
    if unsafe {
        libc::socketpair(
            libc::AF_UNIX,
            libc::SOCK_STREAM | libc::SOCK_CLOEXEC,
            0,
            fds.as_mut_ptr(),
        )
    } != 0
    {
        return Err(format!(
            "cannot start the connection supervisor: {}",
            std::io::Error::last_os_error()
        ));
    }
    // SAFETY: two new descriptors owned by nothing else.
    Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

/// The descriptor numbers a process may hold, for closing them one by one where close_range is
/// refused.
fn open_file_limit() -> i32 {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: getrlimit fills the structure.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return 1 << 16;
    }
    limit.rlim_cur.min(1 << 20) as i32
}

fn last_capability() -> i32 {
    std::fs::read_to_string("/proc/sys/kernel/cap_last_cap")
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(63)
}

/// Between fork and exec: no capability survives into the command, whether sandhold runs as
/// root or holds them inside its user namespace. no_new_privs keeps them from coming back.
unsafe fn drop_capabilities(last: i32) {
    for cap in 0..=last {
        // EPERM without CAP_SETPCAP, which then means there was nothing to drop.
        libc::prctl(libc::PR_CAPBSET_DROP, cap);
    }
    #[repr(C)]
    struct Header {
        version: u32,
        pid: i32,
    }
    #[repr(C)]
    struct Data {
        effective: u32,
        permitted: u32,
        inheritable: u32,
    }
    let header = Header {
        version: 0x2008_0522,
        pid: 0,
    };
    let data = [
        Data {
            effective: 0,
            permitted: 0,
            inheritable: 0,
        },
        Data {
            effective: 0,
            permitted: 0,
            inheritable: 0,
        },
    ];
    libc::syscall(libc::SYS_capset, &header as *const Header, data.as_ptr());
    libc::prctl(
        libc::PR_CAP_AMBIENT,
        libc::PR_CAP_AMBIENT_CLEAR_ALL,
        0,
        0,
        0,
    );
}
