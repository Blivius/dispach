//! The command's process group: sandhold hands it the terminal, passes signals on to it, and
//! kills what is left of it at the end.

use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::time::Duration;

static GROUP: AtomicI32 = AtomicI32::new(0);
static STOPPING: AtomicBool = AtomicBool::new(false);

extern "C" fn forward(signal: libc::c_int) {
    let group = GROUP.load(Ordering::Relaxed);
    if group > 0 {
        // SAFETY: killpg is async-signal-safe.
        unsafe { libc::killpg(group, signal) };
    }
    if signal == libc::SIGTERM || signal == libc::SIGHUP {
        STOPPING.store(true, Ordering::Relaxed);
    }
}

/// Takes the group the command leads; true when it was given the terminal.
pub fn lead(pid: u32) -> bool {
    let group = pid as i32;
    GROUP.store(group, Ordering::Relaxed);
    // SAFETY: plain libc calls on our own process and the child's group; the handler only
    // reads atomics and calls killpg.
    let terminal = unsafe {
        libc::signal(libc::SIGTTOU, libc::SIG_IGN);
        for signal in [libc::SIGTERM, libc::SIGHUP, libc::SIGINT, libc::SIGQUIT] {
            libc::signal(signal, forward as *const () as libc::sighandler_t);
        }
        // In the terminal's foreground, as a shell does: Ctrl-C then reaches the command.
        // It may already have stopped on reading the terminal before it was handed over.
        let foreground = libc::isatty(0) == 1 && libc::tcgetpgrp(0) == libc::getpgrp();
        if foreground && libc::tcsetpgrp(0, group) == 0 {
            libc::killpg(group, libc::SIGCONT);
            true
        } else {
            false
        }
    };
    // A stop request is enforced: the group is killed a second after SIGTERM or SIGHUP.
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(100));
        if STOPPING.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_secs(1));
            // SAFETY: killing the command's own group.
            unsafe { libc::killpg(group, libc::SIGKILL) };
            return;
        }
    });
    terminal
}

/// Kills the group until nothing is left in it. One kill is not enough: a command forking as fast
/// as it can adds members while the kill goes round, and on macOS those go to launchd with nothing
/// left to end them (a fork bomb left this way filled a Mac's process table).
pub fn end(pid: u32, terminal: bool) {
    let start = std::time::Instant::now();
    // SAFETY: killing the command's own group, collecting sandhold's own children, then taking
    // the terminal back.
    unsafe {
        while libc::killpg(pid as i32, libc::SIGKILL) == 0 {
            // On Linux the dead may be sandhold's, as their subreaper, and stay in the group as
            // zombies until collected; elsewhere launchd or the command's own processes collect them.
            while libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) > 0 {}
            if start.elapsed() > Duration::from_secs(10) {
                eprintln!(
                    "sandhold: what the command left running starts new processes faster than \
                     they can be ended; some may outlive it"
                );
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        if terminal {
            libc::tcsetpgrp(0, libc::getpgrp());
        }
    }
}

/// Waits for the command to end. A stop (Ctrl-Z) is undone at once, rather than left to hang
/// sandhold and the terminal, neither of which can follow it into the background. On Linux every
/// child is collected as it ends, so the orphans sandhold inherits as their subreaper do not pile
/// up as zombies while the command runs.
pub fn wait(pid: u32) -> std::io::Result<std::process::ExitStatus> {
    use std::os::unix::process::ExitStatusExt;
    let pid = pid as i32;
    let target = if cfg!(target_os = "linux") { -1 } else { pid };
    loop {
        let mut status = 0;
        // SAFETY: waiting on our own children.
        let got = unsafe { libc::waitpid(target, &mut status, libc::WUNTRACED) };
        if got < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        if got != pid {
            continue;
        }
        if libc::WIFSTOPPED(status) {
            // SAFETY: continuing the command's own group.
            unsafe { libc::killpg(pid, libc::SIGCONT) };
            continue;
        }
        return Ok(std::process::ExitStatus::from_raw(status));
    }
}

/// Kills the command's orphans that sandhold, as their subreaper, has inherited: those that left
/// the group with `setsid()`, and whatever they started, however deep. Linux only; elsewhere they
/// escape.
#[cfg(target_os = "linux")]
pub fn reap_orphans() {
    let me = std::process::id().to_string();
    let start = std::time::Instant::now();
    loop {
        let mut killed = Vec::new();
        for task in std::fs::read_dir(format!("/proc/{me}/task"))
            .into_iter()
            .flatten()
            .flatten()
        {
            let children =
                std::fs::read_to_string(task.path().join("children")).unwrap_or_default();
            for pid in children
                .split_whitespace()
                .filter_map(|p| p.parse::<i32>().ok())
            {
                // SAFETY: our own child, collected below.
                unsafe { libc::kill(pid, libc::SIGKILL) };
                killed.push(pid);
            }
        }
        if killed.is_empty() {
            return;
        }
        // Once each is collected it has died, and its own children are ours for the next pass.
        for pid in killed {
            // SAFETY: waiting on our own child, which SIGKILL ends.
            unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) };
        }
        if start.elapsed() > std::time::Duration::from_secs(10) {
            eprintln!(
                "sandhold: what the command left running starts new processes faster than they \
                 can be ended; some may outlive it"
            );
            return;
        }
    }
}
