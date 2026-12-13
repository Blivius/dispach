//! `sandhold --settings <file> [--print-profile] -- <command> [args...]`
//!
//! Confines itself to the settings, then execs the command, which inherits the confinement and
//! cannot loosen it. With domain lists, sandhold stays as the command's parent instead, serving the
//! proxy the command's only connection goes to, and exits with the command's status. When it
//! cannot confine, it exits 125 with a `sandhold:` line on stderr before anything runs; every other
//! exit status is the command's own.

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod network;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod proxy;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod seatbelt;
mod settings;

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::ExitCode;

const CANNOT_CONFINE: u8 = 125;

fn main() -> ExitCode {
    match run(std::env::args_os().skip(1).collect()) {
        Ok(code) => code,
        Err(why) => {
            eprintln!("sandhold: {why}");
            ExitCode::from(CANNOT_CONFINE)
        }
    }
}

struct Invocation {
    settings: PathBuf,
    print_profile: bool,
    command: Vec<OsString>,
}

fn parse_args(args: Vec<OsString>) -> Result<Invocation, String> {
    let usage = "usage: sandhold --settings <file> [--print-profile] -- <command> [args...]";
    let mut settings = None;
    let mut print_profile = false;
    let mut rest = args.into_iter();
    while let Some(arg) = rest.next() {
        match arg.to_str() {
            Some("--settings") => settings = Some(PathBuf::from(rest.next().ok_or(usage)?)),
            Some("--print-profile") => print_profile = true,
            Some("--") => break,
            _ => return Err(format!("unexpected argument {arg:?}; {usage}")),
        }
    }
    let command: Vec<OsString> = rest.collect();
    if command.is_empty() && !print_profile {
        return Err(format!("no command given; {usage}"));
    }
    Ok(Invocation {
        settings: settings.ok_or(usage)?,
        print_profile,
        command,
    })
}

fn run(args: Vec<OsString>) -> Result<ExitCode, String> {
    let call = parse_args(args)?;
    let text = std::fs::read_to_string(&call.settings)
        .map_err(|e| format!("cannot read the settings {}: {e}", call.settings.display()))?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or("HOME is not set, so ~ means nothing")?;
    let cwd =
        std::env::current_dir().map_err(|e| format!("cannot read the working directory: {e}"))?;
    let rules = settings::parse(&text)
        .and_then(|s| s.resolve(&home, &cwd))
        .map_err(|e| {
            format!(
                "the settings {} are not valid: {e}",
                call.settings.display()
            )
        })?;
    confine_and_exec(&rules, &call)
}

/// How a shell reports a command it cannot run.
fn cannot_run(command: &OsString, error: &std::io::Error) -> ExitCode {
    eprintln!("sandhold: cannot run {command:?}: {error}");
    ExitCode::from(if error.kind() == std::io::ErrorKind::NotFound {
        127
    } else {
        126
    })
}

#[cfg(target_os = "macos")]
fn confine_and_exec(rules: &settings::Rules, call: &Invocation) -> Result<ExitCode, String> {
    use std::os::unix::process::CommandExt;
    if let settings::Network::Domains(domains) = &rules.network {
        return confine_behind_proxy(rules, domains.clone(), call);
    }
    let profile = seatbelt::profile(rules, None);
    if call.print_profile {
        print!("{profile}");
        return Ok(ExitCode::SUCCESS);
    }
    seatbelt::apply(&profile)?;
    let error = std::process::Command::new(&call.command[0])
        .args(&call.command[1..])
        .exec();
    // Only reached when exec failed. The sandbox is already on, so this is the command's failure.
    Ok(cannot_run(&call.command[0], &error))
}

/// Binds the proxy, starts the command confined to reaching it alone, serves it, and waits.
#[cfg(target_os = "macos")]
fn confine_behind_proxy(
    rules: &settings::Rules,
    domains: network::Domains,
    call: &Invocation,
) -> Result<ExitCode, String> {
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    let listeners = proxy::bind().map_err(|e| format!("cannot start the network proxy: {e}"))?;
    let port = listeners[0]
        .local_addr()
        .map_err(|e| format!("cannot start the network proxy: {e}"))?
        .port();
    let profile = seatbelt::profile(rules, Some(port));
    if call.print_profile {
        print!("{profile}");
        return Ok(ExitCode::SUCCESS);
    }
    let mut command = std::process::Command::new(&call.command[0]);
    command
        .args(&call.command[1..])
        .envs(proxy::environment(
            port,
            std::env::var("JAVA_TOOL_OPTIONS").ok().as_deref(),
        ))
        .env_remove("NO_PROXY")
        .env_remove("no_proxy")
        // A group of its own, so that everything it leaves behind can be killed with it.
        .process_group(0);
    // SAFETY: runs in the child between fork and exec. sandhold has started no thread yet, so
    // allocating here is safe; on failure the child reports and leaves without running anything.
    unsafe {
        command.pre_exec(move || {
            if let Err(why) = seatbelt::apply(&profile) {
                let line = format!("sandhold: {why}\n");
                libc::write(2, line.as_ptr().cast(), line.len());
                libc::_exit(i32::from(CANNOT_CONFINE));
            }
            Ok(())
        });
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Ok(cannot_run(&call.command[0], &error)),
    };
    let terminal = group::lead(child.id());
    proxy::serve(listeners, domains);
    let status = child.wait();
    // Whatever the command left running keeps its grant to the proxy's port, and would reach
    // whatever binds that port next: it ends with the command.
    // ponytail: a process that left the group with setsid() survives this, and so does the
    // group when sandhold itself is SIGKILLed; Dispach sends SIGTERM first, which sandhold
    // passes on and enforces within a second.
    group::end(child.id(), terminal);
    let status = status.map_err(|e| format!("lost track of the command: {e}"))?;
    Ok(ExitCode::from(match (status.code(), status.signal()) {
        (Some(code), _) => code as u8,
        (None, Some(signal)) => 128u8.wrapping_add(signal as u8),
        _ => 1,
    }))
}

/// The command's process group: sandhold hands it the terminal, passes signals on to it, and
/// kills what is left of it at the end.
#[cfg(target_os = "macos")]
mod group {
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
                libc::signal(signal, forward as libc::sighandler_t);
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

    pub fn end(pid: u32, terminal: bool) {
        // SAFETY: killing the command's own group, then taking the terminal back.
        unsafe {
            libc::killpg(pid as i32, libc::SIGKILL);
            if terminal {
                libc::tcsetpgrp(0, libc::getpgrp());
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn confine_and_exec(_: &settings::Rules, _: &Invocation) -> Result<ExitCode, String> {
    // ponytail: Linux (Landlock) is the next step of phase 45; until then this refuses rather
    // than runs unconfined.
    Err(format!(
        "there is no {} backend yet; only macOS is built",
        std::env::consts::OS
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    #[test]
    fn the_command_follows_the_double_dash_and_may_itself_start_with_one() {
        let call = parse_args(args(&["--settings", "s.json", "--", "-x", "--settings"])).unwrap();
        assert_eq!(call.settings, PathBuf::from("s.json"));
        assert_eq!(call.command, args(&["-x", "--settings"]));
    }

    #[test]
    fn a_missing_settings_file_or_command_is_refused() {
        assert!(parse_args(args(&["--", "ls"])).is_err());
        assert!(parse_args(args(&["--settings", "s.json", "--"])).is_err());
        assert!(parse_args(args(&["--settings", "s.json", "ls"])).is_err());
    }
}
