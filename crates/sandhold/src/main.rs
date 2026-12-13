//! `sandhold --settings <file> [--print-profile] -- <command> [args...]`
//!
//! Confines itself to the settings, then execs the command, which inherits the confinement and
//! cannot loosen it. When it cannot confine, it exits 125 with a `sandhold:` line on stderr before
//! anything runs; every other exit status is the command's own.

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

#[cfg(target_os = "macos")]
fn confine_and_exec(rules: &settings::Rules, call: &Invocation) -> Result<ExitCode, String> {
    use std::os::unix::process::CommandExt;
    let profile = seatbelt::profile(rules);
    if call.print_profile {
        print!("{profile}");
        return Ok(ExitCode::SUCCESS);
    }
    seatbelt::apply(&profile)?;
    let error = std::process::Command::new(&call.command[0])
        .args(&call.command[1..])
        .exec();
    // Only reached when exec failed. The sandbox is already on, so this is the command's failure,
    // reported the way a shell reports a command it cannot run.
    eprintln!("sandhold: cannot run {:?}: {error}", call.command[0]);
    Ok(ExitCode::from(
        if error.kind() == std::io::ErrorKind::NotFound {
            127
        } else {
            126
        },
    ))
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
