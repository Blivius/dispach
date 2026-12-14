//! Resource limits: each one stops what passes it, counts the whole tree rather than one process,
//! and leaves a command under it alone. Every workload is bounded; the fork bomb runs only on Linux
//! inside a container, because one that outlived sandhold filled a Mac's process table.
#![cfg(any(target_os = "macos", target_os = "linux"))]

use std::path::PathBuf;
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const STOPPED: i32 = 137;
/// 128 plus SIGXFSZ, 25 on Linux and macOS alike.
const TOO_BIG: i32 = 153;

fn scratch() -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!(
        "sandhold-limits-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

/// Runs `script` under sh with `limits`, writable in a scratch folder it starts in.
fn run(limits: &str, script: &str) -> (Output, Duration, PathBuf) {
    let dir = scratch();
    let settings = dir.join("settings.json");
    std::fs::write(
        &settings,
        format!(r#"{{"write":["{}"],"limits":{limits}}}"#, dir.display()),
    )
    .unwrap();
    let start = Instant::now();
    let out = Command::new(env!("CARGO_BIN_EXE_sandhold"))
        .arg("--settings")
        .arg(&settings)
        .args(["--", "sh", "-c", script])
        .current_dir(&dir)
        .output()
        .unwrap();
    (out, start.elapsed(), dir)
}

fn stopped_for(out: &Output, limit: &str) -> bool {
    let stderr = String::from_utf8_lossy(&out.stderr);
    out.status.code() == Some(STOPPED) && stderr.contains(&format!("passed its {limit}"))
}

fn show(out: &Output) -> String {
    format!(
        "status {:?}\nstdout {}\nstderr {}",
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

/// Holds `mb` MB, written so every page is resident, for `secs` seconds.
fn hold(mb: u32, secs: f32) -> String {
    format!(
        "python3 -c 'import time; b = bytearray({mb} << 20); b[::4096] = b\"x\" * len(b[::4096]); time.sleep({secs})'"
    )
}

#[test]
fn memory_is_counted_for_the_whole_tree() {
    let (out, _, _) = run(
        r#"{"memoryMb":200}"#,
        &format!("{} & {} & wait; echo both", hold(150, 3.0), hold(150, 3.0)),
    );
    assert!(
        stopped_for(&out, "memory limit of 200 MB"),
        "{}",
        show(&out)
    );
    assert!(!String::from_utf8_lossy(&out.stdout).contains("both"));
}

#[test]
fn memory_under_the_limit_is_left_alone() {
    let (out, _, _) = run(r#"{"memoryMb":200}"#, &format!("{}; exit 3", hold(60, 0.3)));
    assert_eq!(out.status.code(), Some(3), "{}", show(&out));
    assert!(out.stderr.is_empty(), "{}", show(&out));
}

/// Linux only: on macOS a process that leaves the group and loses its parent goes to launchd.
#[cfg(target_os = "linux")]
#[test]
fn memory_held_by_a_process_that_left_the_group_still_counts() {
    let (out, _, _) = run(
        r#"{"memoryMb":200}"#,
        &format!("setsid {} & sleep 4; echo parent-done", hold(300, 5.0)),
    );
    assert!(
        stopped_for(&out, "memory limit of 200 MB"),
        "{}",
        show(&out)
    );
}

#[test]
fn processes_alive_at_once_are_held_to_the_limit() {
    // Forks until it cannot, and says how many it got: the kernel refuses past the limit inside
    // a user namespace, and elsewhere sandhold stops the tree.
    let (out, _, _) = run(
        r#"{"processes":20}"#,
        "python3 -c '
import os, time
n = 0
for _ in range(40):
    try:
        if os.fork() == 0:
            time.sleep(3); os._exit(0)
        n += 1
    except OSError:
        break
print(n); time.sleep(3)'",
    );
    let forked: Option<u32> = String::from_utf8_lossy(&out.stdout).trim().parse().ok();
    let held = out.status.success() && forked.is_some_and(|n| n < 20);
    assert!(
        held || stopped_for(&out, "process limit of 20"),
        "{}",
        show(&out)
    );
}

#[test]
fn threads_count_as_processes() {
    let (out, _, _) = run(
        r#"{"processes":20}"#,
        "python3 -c '
import threading, time
n = 0
for _ in range(40):
    try:
        threading.Thread(target=time.sleep, args=(3,), daemon=True).start()
        n += 1
    except RuntimeError:
        break
print(n); time.sleep(3)'",
    );
    let started: Option<u32> = String::from_utf8_lossy(&out.stdout).trim().parse().ok();
    let held = out.status.success() && started.is_some_and(|n| n < 20);
    assert!(
        held || stopped_for(&out, "process limit of 20"),
        "{}",
        show(&out)
    );
}

#[test]
fn processes_under_the_limit_are_left_alone() {
    let (out, _, _) = run(
        r#"{"processes":20}"#,
        "for i in 1 2 3 4 5; do sleep 0.3 & done; wait; echo ran",
    );
    assert!(out.status.success(), "{}", show(&out));
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "ran");
}

/// Spins for `secs` seconds of CPU time.
fn spin(secs: f32) -> String {
    format!("python3 -c 'import time; e = time.process_time() + {secs}\nwhile time.process_time() < e: pass'")
}

#[test]
fn cpu_is_summed_over_processes_running_together() {
    // Neither passes 1 s alone; together they do.
    let (out, _, _) = run(
        r#"{"cpuSeconds":1}"#,
        &format!("{} & {} & wait; echo finished", spin(0.8), spin(0.8)),
    );
    assert!(stopped_for(&out, "CPU limit of 1 s"), "{}", show(&out));
}

#[test]
fn cpu_of_processes_that_have_ended_still_counts() {
    let (out, _, _) = run(
        r#"{"cpuSeconds":1}"#,
        &format!(
            "for i in 1 2 3 4 5 6; do {}; done; echo finished",
            spin(0.3)
        ),
    );
    assert!(stopped_for(&out, "CPU limit of 1 s"), "{}", show(&out));
}

/// Linux only: an orphan is collected by sandhold, its subreaper, and its time is sandhold's
/// children's from then on. On macOS it goes to launchd, and its time with it.
#[cfg(target_os = "linux")]
#[test]
fn cpu_of_an_orphan_that_ended_still_counts() {
    let (out, _, _) = run(
        r#"{"cpuSeconds":1}"#,
        &format!("({} &); sleep 1.5; {}; echo finished", spin(0.7), spin(0.6)),
    );
    assert!(stopped_for(&out, "CPU limit of 1 s"), "{}", show(&out));
}

#[test]
fn the_wall_clock_stops_a_command_and_one_that_ignores_sigterm() {
    let (out, took, _) = run(r#"{"wallSeconds":1}"#, "sleep 30");
    assert!(stopped_for(&out, "time limit of 1 s"), "{}", show(&out));
    assert!(took < Duration::from_secs(10), "{took:?}");
    let (out, took, _) = run(r#"{"wallSeconds":1}"#, "trap '' TERM; sleep 30");
    assert!(stopped_for(&out, "time limit of 1 s"), "{}", show(&out));
    assert!(took < Duration::from_secs(10), "{took:?}");
}

#[test]
fn a_file_cannot_grow_past_its_size_limit() {
    let (out, _, dir) = run(
        r#"{"fileSizeMb":1}"#,
        "exec head -c 3000000 /dev/zero > big",
    );
    assert_eq!(out.status.code(), Some(TOO_BIG), "{}", show(&out));
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("size limit of 1 MB"),
        "{}",
        show(&out)
    );
    assert_eq!(std::fs::metadata(dir.join("big")).unwrap().len(), 1 << 20);
}

#[test]
fn a_command_under_every_limit_keeps_its_own_status() {
    let (out, _, _) = run(
        r#"{"memoryMb":512,"processes":64,"cpuSeconds":30,"wallSeconds":30,"fileSizeMb":10}"#,
        "echo fine; exit 3",
    );
    assert_eq!(out.status.code(), Some(3), "{}", show(&out));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "fine\n");
    assert!(out.stderr.is_empty(), "{}", show(&out));
}

/// Linux, in a container only. The bomb is stopped by the process limit where sandhold measures
/// it, and by the wall clock where the kernel holds it (its forks fail and it keeps trying), and
/// nothing of it is left once sandhold returns.
#[cfg(target_os = "linux")]
#[test]
fn a_fork_bomb_is_stopped_and_leaves_nothing_behind() {
    if !std::path::Path::new("/.dockerenv").exists() {
        eprintln!("skipped: the fork bomb runs only in a container");
        return;
    }
    let (out, _, _) = run(
        r#"{"processes":64,"wallSeconds":5}"#,
        "b() { b | b & }; b; sleep 30",
    );
    assert!(
        stopped_for(&out, "process limit of 64") || stopped_for(&out, "time limit of 5 s"),
        "{}",
        show(&out)
    );
    let left = Command::new("pgrep")
        .args(["-c", "-f", r"b \| b"])
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&left.stdout).trim(), "0");
}
