//! `sandhold --settings <file> [--print-profile] -- <command> [args...]`, or `sandhold --version`
//!
//! Confines itself to the settings, then execs the command, which inherits the confinement and
//! cannot loosen it. With domain lists or any limit, and always on Linux, sandhold stays as
//! the command's parent instead, serving the proxy the command's only connection goes to and
//! measuring what it uses, and exits with the command's status. When it cannot confine, it exits
//! 125 with a `sandhold:` line on stderr before anything runs; when a limit stops the command, 137
//! with a `sandhold:` line naming the limit. Every other exit status is the command's own.

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod group;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod limits;
#[cfg(target_os = "linux")]
mod linux;
mod network;
mod proxy;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod seatbelt;
mod settings;

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::ExitCode;

pub(crate) const CANNOT_CONFINE: u8 = 125;

fn main() -> ExitCode {
    // An ignored SIGCHLD, inherited from whoever started sandhold, would make every wait fail
    // (the kernel reaps the children itself), and the namespace probe with it.
    // SAFETY: resetting one signal's disposition in our own process.
    unsafe { libc::signal(libc::SIGCHLD, libc::SIG_DFL) };
    match run(std::env::args_os().skip(1).collect()) {
        Ok(code) => code,
        Err(why) => {
            eprintln!("sandhold: {why}");
            ExitCode::from(CANNOT_CONFINE)
        }
    }
}

pub(crate) struct Invocation {
    settings: PathBuf,
    pub(crate) print_profile: bool,
    pub(crate) command: Vec<OsString>,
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
    // What a release checks it shipped: the version is Dispach's, stamped by its release script.
    if args.len() == 1 && args[0] == "--version" {
        println!("sandhold {}", env!("CARGO_PKG_VERSION"));
        return Ok(ExitCode::SUCCESS);
    }
    let call = parse_args(args)?;
    let text = std::fs::read_to_string(&call.settings)
        .map_err(|e| format!("cannot read the settings {}: {e}", call.settings.display()))?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or("HOME is not set, so ~ means nothing")?;
    let cwd =
        std::env::current_dir().map_err(|e| format!("cannot read the working directory: {e}"))?;
    let rules = settings::parse(&text)
        .map_err(settings::Unusable::Invalid)
        .and_then(|s| s.resolve(&home, &cwd))
        .map_err(|e| match e {
            settings::Unusable::Invalid(why) => format!(
                "the settings {} are not valid: {why}",
                call.settings.display()
            ),
            settings::Unusable::Held(why) => why,
        })?;
    confine_and_exec(&rules, &call)
}

/// How a shell reports a command it cannot run.
pub(crate) fn cannot_run(command: &OsString, error: &std::io::Error) -> ExitCode {
    eprintln!("sandhold: cannot run {command:?}: {error}");
    ExitCode::from(if error.kind() == std::io::ErrorKind::NotFound {
        127
    } else {
        126
    })
}

/// The status sandhold leaves with once the command has ended: 137 and the limit's name when a
/// limit stopped it, otherwise the command's own, as a shell reports it.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn exit_status(
    status: std::process::ExitStatus,
    limits: &settings::Limits,
    stopped: Option<String>,
) -> ExitCode {
    use std::os::unix::process::ExitStatusExt;
    if let Some(limit) = stopped {
        eprintln!("sandhold: the command passed {limit}, and it was stopped");
        return ExitCode::from(128 + libc::SIGKILL as u8);
    }
    if let (Some(mb), Some(libc::SIGXFSZ)) = (limits.file_size_mb, status.signal()) {
        eprintln!(
            "sandhold: the command wrote a file past its size limit of {mb} MB, and was stopped"
        );
    }
    ExitCode::from(match (status.code(), status.signal()) {
        (Some(code), _) => code as u8,
        (None, Some(signal)) => 128u8.wrapping_add(signal as u8),
        _ => 1,
    })
}

#[cfg(target_os = "macos")]
fn confine_and_exec(rules: &settings::Rules, call: &Invocation) -> Result<ExitCode, String> {
    use std::os::unix::process::CommandExt;
    let domains = match &rules.network {
        settings::Network::Domains(domains) => Some(domains.clone()),
        _ => None,
    };
    // Any limit keeps sandhold as the parent, which is what reports the one that stopped it.
    if domains.is_some() || rules.limits != settings::Limits::default() {
        return confine_as_parent(rules, domains, call);
    }
    let profile = seatbelt::profile(rules, None);
    if call.print_profile {
        print!("{profile}");
        print_limits(&rules.limits);
        return Ok(ExitCode::SUCCESS);
    }
    seatbelt::apply(&profile)?;
    let error = std::process::Command::new(&call.command[0])
        .args(&call.command[1..])
        .exec();
    // Only reached when exec failed. The sandbox is already on, so this is the command's failure.
    Ok(cannot_run(&call.command[0], &error))
}

/// `--print-profile`'s limits, as comments a Seatbelt profile allows.
#[cfg(target_os = "macos")]
fn print_limits(limits: &settings::Limits) {
    for line in limits::describe(limits, false) {
        println!("; {line}");
    }
}

/// Starts the command confined and stays as its parent: binds and serves the proxy when there are
/// domain lists, measures the limits that need it, and waits.
#[cfg(target_os = "macos")]
fn confine_as_parent(
    rules: &settings::Rules,
    domains: Option<network::Domains>,
    call: &Invocation,
) -> Result<ExitCode, String> {
    use std::os::unix::process::CommandExt;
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
    let profile = seatbelt::profile(rules, port);
    if call.print_profile {
        print!("{profile}");
        print_limits(&rules.limits);
        return Ok(ExitCode::SUCCESS);
    }
    let mut command = std::process::Command::new(&call.command[0]);
    command
        .args(&call.command[1..])
        // A group of its own, so that everything it leaves behind can be killed with it.
        .process_group(0);
    if let Some(port) = port {
        command
            .envs(proxy::environment(
                port,
                std::env::var("JAVA_TOOL_OPTIONS").ok().as_deref(),
            ))
            .env_remove("NO_PROXY")
            .env_remove("no_proxy");
    }
    let limits = rules.limits;
    // SAFETY: runs in the child between fork and exec. sandhold has started no thread yet, so
    // allocating here is safe; on failure the child reports and leaves without running anything.
    unsafe {
        command.pre_exec(move || {
            if let Err(why) = limits::apply(&limits, false) {
                let line = format!("sandhold: {why}\n");
                libc::write(2, line.as_ptr().cast(), line.len());
                libc::_exit(i32::from(CANNOT_CONFINE));
            }
            if let Err(why) = seatbelt::apply(&profile) {
                let line = format!("sandhold: {why}\n");
                libc::write(2, line.as_ptr().cast(), line.len());
                libc::_exit(i32::from(CANNOT_CONFINE));
            }
            Ok(())
        });
    }
    let child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Ok(cannot_run(&call.command[0], &error)),
    };
    let terminal = group::lead(child.id());
    let watch = limits::watch(&rules.limits, false, child.id());
    if let (Some(listeners), Some(domains)) = (listeners, domains) {
        proxy::serve(listeners, domains);
    }
    let status = group::wait(child.id());
    // Whatever the command left running keeps its grant to the proxy's port, and would reach
    // whatever binds that port next: it ends with the command.
    // ponytail: a process that left the group with setsid() survives this, and so does the
    // group when sandhold itself is SIGKILLed; Dispach sends SIGTERM first, which sandhold
    // passes on and enforces within a second.
    group::end(child.id(), terminal);
    let stopped = watch.and_then(limits::Watch::finish);
    let status = status.map_err(|e| format!("lost track of the command: {e}"))?;
    Ok(exit_status(status, &rules.limits, stopped))
}

#[cfg(target_os = "linux")]
fn confine_and_exec(rules: &settings::Rules, call: &Invocation) -> Result<ExitCode, String> {
    linux::confine_and_exec(rules, call)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn confine_and_exec(_: &settings::Rules, _: &Invocation) -> Result<ExitCode, String> {
    Err(format!(
        "there is no {} backend; sandhold confines on macOS and Linux",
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
