//! Resource limits. The kernel holds the ones it can count for the command alone: the size of a
//! file a write makes and, in a user namespace on Linux, the processes and threads alive at once.
//! The rest span every process the command starts, which no per-process limit can, so sandhold
//! measures the whole tree every 50 ms, every 2 ms while it is starting processes, and kills it once
//! it passes one.
//!
//! ponytail: a poll overshoots by what the command can do between two; `evals/sandhold/` measures
//! how far. A cgroup would hold memory and processes exactly, and none is writable in a container.

use crate::settings::Limits;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(50);
/// While the number of processes and threads is rising: a fork bomb doubles in well under 50 ms.
const FAST_POLL: Duration = Duration::from_millis(2);
/// What a stop on the wall clock allows before the kill, as sandhold's own stop does.
const GRACE: Duration = Duration::from_secs(1);
const MB: u64 = 1 << 20;

/// Whether any limit needs the tree measured, which is what starts the measuring thread.
pub fn polled(limits: &Limits, kernel_processes: bool) -> bool {
    limits.memory_mb.is_some()
        || limits.cpu_seconds.is_some()
        || limits.wall_seconds.is_some()
        || (limits.processes.is_some() && !kernel_processes)
}

/// What `--print-profile` says about the limits, one line each.
pub fn describe(limits: &Limits, kernel_processes: bool) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(mb) = limits.memory_mb {
        lines.push(format!(
            "limit memory {mb} MB for the whole tree (measured)"
        ));
    }
    if let Some(n) = limits.processes {
        let how = if kernel_processes {
            "RLIMIT_NPROC in the user namespace"
        } else {
            "measured"
        };
        lines.push(format!("limit processes {n}, threads included ({how})"));
    }
    if let Some(s) = limits.cpu_seconds {
        lines.push(format!("limit cpu {s} s for the whole tree (measured)"));
    }
    if let Some(s) = limits.wall_seconds {
        lines.push(format!("limit wall {s} s"));
    }
    if let Some(mb) = limits.file_size_mb {
        lines.push(format!("limit file size {mb} MB per file (RLIMIT_FSIZE)"));
    }
    lines
}

/// Between fork and exec, or just before exec: the limits the kernel holds. Async-signal-safe.
/// A limit is lowered, never raised, so one already tighter than the settings is kept.
pub unsafe fn apply(limits: &Limits, kernel_processes: bool) -> Result<(), &'static str> {
    if let Some(mb) = limits.file_size_mb {
        if !lower(libc::RLIMIT_FSIZE, mb.saturating_mul(MB)) {
            return Err("could not limit the size of a file");
        }
    }
    #[cfg(target_os = "linux")]
    if let (Some(n), true) = (limits.processes, kernel_processes) {
        if !lower(libc::RLIMIT_NPROC, n) {
            return Err("could not limit the number of processes");
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = kernel_processes;
    Ok(())
}

// glibc types the resource as its own enum; musl (the released Linux build) and macOS as an int.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
type Resource = libc::__rlimit_resource_t;
#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
type Resource = libc::c_int;

unsafe fn lower(resource: Resource, value: u64) -> bool {
    let mut now = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    if libc::getrlimit(resource, &mut now) != 0 {
        return false;
    }
    let value = (value as libc::rlim_t).min(now.rlim_max);
    let new = libc::rlimit {
        rlim_cur: value.min(now.rlim_cur),
        rlim_max: value,
    };
    libc::setrlimit(resource, &new) == 0
}

/// The thread measuring the command's tree, and what it stopped the command for, if anything.
pub struct Watch {
    done: Arc<AtomicBool>,
    reason: Arc<Mutex<Option<String>>>,
    thread: std::thread::JoinHandle<()>,
}

/// Starts measuring the tree under sandhold (the command leads `group`), when a limit needs it.
pub fn watch(limits: &Limits, kernel_processes: bool, group: u32) -> Option<Watch> {
    if !polled(limits, kernel_processes) {
        return None;
    }
    let limits = *limits;
    let done = Arc::new(AtomicBool::new(false));
    let reason = Arc::new(Mutex::new(None));
    let thread = {
        let (done, reason) = (done.clone(), reason.clone());
        std::thread::spawn(move || measure(limits, kernel_processes, group as i32, &done, &reason))
    };
    Some(Watch {
        done,
        reason,
        thread,
    })
}

impl Watch {
    /// Stops measuring; what the command was stopped for, as "its … limit of …".
    pub fn finish(self) -> Option<String> {
        self.done.store(true, Ordering::Relaxed);
        // Woken rather than left to finish its sleep, which would hold up sandhold's exit.
        self.thread.thread().unpark();
        let _ = self.thread.join();
        self.reason.lock().ok().and_then(|mut r| r.take())
    }
}

fn measure(
    limits: Limits,
    kernel_processes: bool,
    group: i32,
    done: &AtomicBool,
    reason: &Mutex<Option<String>>,
) {
    let start = Instant::now();
    let ended_before = ended_cpu();
    // When the stop began, and whether it is the wall clock's, which is a SIGTERM first.
    let mut stopping: Option<(Instant, bool)> = None;
    let mut tasks_before = 0;
    while !done.load(Ordering::Relaxed) {
        let tree = tree();
        let tasks: u64 = tree.iter().map(|u| u.tasks).sum();
        let rising = tasks > tasks_before;
        tasks_before = tasks;
        if let Some((since, gentle)) = stopping {
            if !gentle || since.elapsed() >= GRACE {
                kill(group, &tree, libc::SIGKILL);
            }
        } else if let Some((why, gentle)) =
            passed(&limits, kernel_processes, start, ended_before, &tree)
        {
            if let Ok(mut r) = reason.lock() {
                *r = Some(why);
            }
            kill(
                group,
                &tree,
                if gentle { libc::SIGTERM } else { libc::SIGKILL },
            );
            stopping = Some((Instant::now(), gentle));
            continue;
        }
        std::thread::park_timeout(if rising { FAST_POLL } else { POLL });
    }
}

/// The first limit the tree has passed, and whether the stop may be gentle.
fn passed(
    limits: &Limits,
    kernel_processes: bool,
    start: Instant,
    ended_before: Duration,
    tree: &[Usage],
) -> Option<(String, bool)> {
    if let Some(s) = limits.wall_seconds {
        if start.elapsed() >= Duration::from_secs(s) {
            return Some((format!("its time limit of {s} s"), true));
        }
    }
    if let Some(mb) = limits.memory_mb {
        let held: u64 = tree.iter().map(|u| u.memory).sum();
        if held > mb.saturating_mul(MB) {
            return Some((
                format!("its memory limit of {mb} MB (it held {} MB)", held / MB),
                false,
            ));
        }
    }
    if let Some(s) = limits.cpu_seconds {
        let used = ended_cpu().saturating_sub(ended_before) + tree.iter().map(|u| u.cpu).sum();
        if used >= Duration::from_secs(s) {
            return Some((
                format!(
                    "its CPU limit of {s} s (it used {:.1} s)",
                    used.as_secs_f64()
                ),
                false,
            ));
        }
    }
    if let (Some(n), false) = (limits.processes, kernel_processes) {
        let alive: u64 = tree.iter().map(|u| u.tasks).sum();
        if alive > n {
            return Some((
                format!("its process limit of {n} (it ran {alive}, threads included)"),
                false,
            ));
        }
    }
    None
}

fn kill(group: i32, tree: &[Usage], signal: libc::c_int) {
    // SAFETY: signals to the command's group and to sandhold's own descendants.
    // ponytail: a pid read here could end and be reused before the kill; pids are not reused
    // for a long while (pid_max), and a pidfd per process would close that.
    unsafe {
        libc::killpg(group, signal);
        for usage in tree {
            libc::kill(usage.pid, signal);
        }
    }
}

/// One process of the tree: its threads, its private memory, and its CPU time with that of the
/// children it has collected.
struct Usage {
    pid: i32,
    tasks: u64,
    memory: u64,
    cpu: Duration,
}

/// CPU time of every process sandhold has collected, and of what they collected.
fn ended_cpu() -> Duration {
    // SAFETY: getrusage fills the structure.
    let usage = unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        libc::getrusage(libc::RUSAGE_CHILDREN, &mut usage);
        usage
    };
    let time = |t: libc::timeval| Duration::new(t.tv_sec as u64, t.tv_usec as u32 * 1000);
    time(usage.ru_utime) + time(usage.ru_stime)
}

/// Every process below sandhold. On Linux sandhold is the subreaper, so that includes what left
/// the command's group and lost its parent; on macOS those go to launchd and are not seen.
#[cfg(target_os = "linux")]
fn tree() -> Vec<Usage> {
    use std::sync::OnceLock;
    static TICK: OnceLock<u64> = OnceLock::new();
    static PAGE: OnceLock<u64> = OnceLock::new();
    // SAFETY: sysconf reads a constant.
    let tick = *TICK.get_or_init(|| unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as u64);
    let page = *PAGE.get_or_init(|| unsafe { libc::sysconf(libc::_SC_PAGESIZE) }.max(1) as u64);
    let mut found = Vec::new();
    let mut next = children(std::process::id() as i32);
    while let Some(pid) = next.pop() {
        // A process that ended between the listing and now is simply not counted.
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            continue;
        };
        // After the command name, which may hold spaces and parentheses: field 3 onwards.
        let fields: Vec<&str> = stat
            .rsplit_once(')')
            .map(|(_, rest)| rest.split_whitespace().collect())
            .unwrap_or_default();
        let field =
            |n: usize| -> u64 { fields.get(n - 3).and_then(|f| f.parse().ok()).unwrap_or(0) };
        let ticks = field(14) + field(15) + field(16) + field(17);
        // Resident minus shared (file-backed and shmem) is RssAnon: what the command allocated.
        let memory = std::fs::read_to_string(format!("/proc/{pid}/statm"))
            .ok()
            .map(|s| {
                let pages: Vec<u64> = s
                    .split_whitespace()
                    .filter_map(|p| p.parse().ok())
                    .collect();
                pages
                    .get(1)
                    .unwrap_or(&0)
                    .saturating_sub(*pages.get(2).unwrap_or(&0))
                    * page
            })
            .unwrap_or(0);
        found.push(Usage {
            pid,
            tasks: field(20).max(1),
            memory,
            cpu: Duration::from_nanos(ticks.saturating_mul(1_000_000_000 / tick)),
        });
        next.extend(children(pid));
    }
    found
}

#[cfg(target_os = "linux")]
fn children(pid: i32) -> Vec<i32> {
    // A child hangs off the thread that started it, so every thread's list is read.
    std::fs::read_dir(format!("/proc/{pid}/task"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|task| std::fs::read_to_string(task.path().join("children")).ok())
        .flat_map(|list| {
            list.split_whitespace()
                .filter_map(|p| p.parse().ok())
                .collect::<Vec<i32>>()
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn tree() -> Vec<Usage> {
    use std::sync::OnceLock;
    // rusage times are in mach ticks, which are not nanoseconds on Apple silicon.
    // libc's binding is deprecated in favour of the mach2 crate; one call does not need a crate.
    #[repr(C)]
    struct Timebase {
        numer: u32,
        denom: u32,
    }
    extern "C" {
        fn mach_timebase_info(info: *mut Timebase) -> libc::c_int;
    }
    static TIMEBASE: OnceLock<(u64, u64)> = OnceLock::new();
    let (numer, denom) = *TIMEBASE.get_or_init(|| {
        let mut info = Timebase { numer: 1, denom: 1 };
        // SAFETY: fills the structure.
        unsafe { mach_timebase_info(&mut info) };
        (u64::from(info.numer), u64::from(info.denom.max(1)))
    });
    let nanos = |ticks: u64| Duration::from_nanos(ticks.saturating_mul(numer) / denom);
    let mut found = Vec::new();
    let mut next = children(std::process::id() as i32);
    while let Some(pid) = next.pop() {
        // SAFETY: both calls fill a structure of the size given, for a process of ours.
        let (usage, threads) = unsafe {
            let mut usage: libc::rusage_info_v2 = std::mem::zeroed();
            if libc::proc_pid_rusage(
                pid,
                libc::RUSAGE_INFO_V2,
                (&mut usage as *mut libc::rusage_info_v2).cast(),
            ) != 0
            {
                continue;
            }
            let mut task: libc::proc_taskinfo = std::mem::zeroed();
            let size = std::mem::size_of::<libc::proc_taskinfo>() as i32;
            let got = libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTASKINFO,
                0,
                (&mut task as *mut libc::proc_taskinfo).cast(),
                size,
            );
            (
                usage,
                if got == size {
                    task.pti_threadnum.max(1) as u64
                } else {
                    1
                },
            )
        };
        found.push(Usage {
            pid,
            tasks: threads,
            memory: usage.ri_phys_footprint,
            cpu: nanos(
                usage.ri_user_time
                    + usage.ri_system_time
                    + usage.ri_child_user_time
                    + usage.ri_child_system_time,
            ),
        });
        next.extend(children(pid));
    }
    found
}

#[cfg(target_os = "macos")]
fn children(pid: i32) -> Vec<i32> {
    let mut room = 256;
    loop {
        let mut pids = vec![0i32; room];
        // SAFETY: fills at most `room` pids into the buffer.
        let n =
            unsafe { libc::proc_listchildpids(pid, pids.as_mut_ptr().cast(), (room * 4) as i32) };
        if n < 0 {
            return Vec::new();
        }
        if (n as usize) < room {
            pids.truncate(n as usize);
            return pids;
        }
        room *= 4;
    }
}
