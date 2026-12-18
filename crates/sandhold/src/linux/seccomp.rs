//! The system calls Landlock does not see, closed with a seccomp filter, and the supervisor that
//! makes every connection the command asks for.
//!
//! Landlock's TCP rule names a port and never an address, so on its own "only the proxy" means
//! "anything listening on the proxy's port number", anywhere. With domain lists, every `connect`
//! is therefore handed to sandhold (seccomp user notification): sandhold dials its own proxy
//! itself, puts that socket in place of the command's, and refuses every other destination. The
//! command's own `connect` never runs, so there is nothing to race. The filter also closes what
//! Landlock leaves open on kernels before 7.2: UDP, SCTP and MPTCP, TCP Fast Open (a `sendto`
//! that connects), and Unix sockets (a pathname socket such as `docker.sock` or the ssh agent is
//! reachable whatever the filesystem rules say before Landlock ABI 9; a datagram `socketpair`
//! reaches one through `sendto`), and `listen` (without `bind`, it takes a port on every address
//! where Landlock's bind rule never sees it). And whatever the network: io_uring (which bypasses
//! seccomp's view of sockets), typing into the terminal with `TIOCSTI`, making namespaces or
//! mounts, which could undo the mount layer, and a seccomp notifier of the command's own.

use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Net {
    /// Nothing: no socket that can reach anything.
    None,
    /// Anything, as the macOS profile's `network*`.
    Any,
    /// TCP, with every `connect` decided by the supervisor.
    Proxy,
}

#[cfg(target_arch = "x86_64")]
const ARCH: u32 = 0xC000_003E;
#[cfg(target_arch = "aarch64")]
const ARCH: u32 = 0xC000_00B7;

const ALLOW: u32 = libc::SECCOMP_RET_ALLOW;
const KILL: u32 = libc::SECCOMP_RET_KILL_PROCESS;
const NOTIFY: u32 = libc::SECCOMP_RET_USER_NOTIF;
const fn errno(e: i32) -> u32 {
    libc::SECCOMP_RET_ERRNO | e as u32
}
const MSG_FASTOPEN: u32 = 0x2000_0000;
const TIOCSTI: u32 = 0x5412;
const TIOCLINUX: u32 = 0x541C;
/// The namespace flags in `clone`'s first argument, as Docker's own profile masks them.
const CLONE_NAMESPACES: u32 = 0x7E02_0000;

const NR: u32 = 0;
const ARCH_AT: u32 = 4;
/// The low half of argument `i`: the kernel truncates an `int` argument to it, so that is the
/// value it acts on, whatever the high half says.
const fn arg(i: u32) -> u32 {
    16 + 8 * i
}

enum Op {
    Load(u32),
    And(u32),
    Jeq(u32, &'static str),
    Jset(u32, &'static str),
    #[cfg_attr(not(target_arch = "x86_64"), allow(dead_code))]
    Jge(u32, &'static str),
    Ret(u32),
    Label(&'static str),
}
use Op::*;

/// Assembles `ops`: a conditional jump goes to its label when true and falls through otherwise.
fn assemble(ops: &[Op]) -> Vec<libc::sock_filter> {
    let mut at = std::collections::HashMap::new();
    let mut n = 0usize;
    for op in ops {
        match op {
            Label(name) => {
                at.insert(*name, n);
            }
            _ => n += 1,
        }
    }
    let mut out = Vec::with_capacity(n);
    for op in ops {
        let here = out.len();
        let jump = |label: &str| -> u8 {
            u8::try_from(at[label] - here - 1).expect("a jump longer than 255")
        };
        let ins = |code: u16, jt: u8, jf: u8, k: u32| libc::sock_filter { code, jt, jf, k };
        out.push(match op {
            Label(_) => continue,
            Load(off) => ins(0x20, 0, 0, *off),
            And(k) => ins(0x54, 0, 0, *k),
            Jeq(k, to) => ins(0x15, jump(to), 0, *k),
            Jset(k, to) => ins(0x45, jump(to), 0, *k),
            Jge(k, to) => ins(0x35, jump(to), 0, *k),
            Ret(k) => ins(0x06, 0, 0, *k),
        });
    }
    out
}

fn sys(nr: libc::c_long) -> u32 {
    nr as u32
}

/// The filter for `net`.
pub fn program(net: Net) -> Vec<libc::sock_filter> {
    let mut ops = vec![
        Load(ARCH_AT),
        Jeq(ARCH, "native"),
        Ret(KILL),
        Label("native"),
        Load(NR),
    ];
    // x32's calls are the x86_64 numbers with this bit set; nothing here expects them.
    #[cfg(target_arch = "x86_64")]
    ops.extend([Jge(0x4000_0000, "kill")]);
    for nr in [
        libc::SYS_io_uring_setup,
        libc::SYS_io_uring_enter,
        libc::SYS_io_uring_register,
        libc::SYS_clone3,
    ] {
        // ENOSYS: callers fall back (glibc's clone3 to clone, runtimes off io_uring).
        ops.push(Jeq(sys(nr), "enosys"));
    }
    for nr in [
        libc::SYS_unshare,
        libc::SYS_setns,
        libc::SYS_mount,
        libc::SYS_umount2,
        libc::SYS_pivot_root,
        libc::SYS_open_tree,
        libc::SYS_move_mount,
        libc::SYS_fsopen,
        libc::SYS_fsconfig,
        libc::SYS_fsmount,
        libc::SYS_fspick,
        libc::SYS_mount_setattr,
    ] {
        ops.push(Jeq(sys(nr), "eperm"));
    }
    ops.extend([
        Jeq(sys(libc::SYS_clone), "clone"),
        Jeq(sys(libc::SYS_ioctl), "ioctl"),
        // A notifier of its own would outrank sandhold's and let a connect through as asked.
        Jeq(sys(libc::SYS_seccomp), "seccomp"),
    ]);
    if net != Net::Any {
        ops.extend([
            Jeq(sys(libc::SYS_socket), "socket"),
            // A datagram pair can still send to any socket path named in sendto.
            Jeq(sys(libc::SYS_socketpair), "pair"),
            // listen() without bind() takes a port on every address, past Landlock's bind rule.
            Jeq(sys(libc::SYS_listen), "eperm"),
            Jeq(sys(libc::SYS_sendto), "flags3"),
            Jeq(sys(libc::SYS_sendmmsg), "flags3"),
            Jeq(sys(libc::SYS_sendmsg), "flags2"),
        ]);
    }
    if net == Net::Proxy {
        ops.push(Jeq(sys(libc::SYS_connect), "notify"));
    }
    ops.extend([
        Ret(ALLOW),
        Label("clone"),
        Load(arg(0)),
        Jset(CLONE_NAMESPACES, "eperm"),
        Ret(ALLOW),
        Label("ioctl"),
        Load(arg(1)),
        Jeq(TIOCSTI, "eperm"),
        Jeq(TIOCLINUX, "eperm"),
        Ret(ALLOW),
        Label("seccomp"),
        Load(arg(1)),
        Jset(libc::SECCOMP_FILTER_FLAG_NEW_LISTENER as u32, "eperm"),
        Ret(ALLOW),
        Label("pair"),
        Load(arg(1)),
        And(0xf),
        Jeq(libc::SOCK_STREAM as u32, "allow"),
        Jeq(libc::SOCK_SEQPACKET as u32, "allow"),
        Ret(errno(libc::EACCES)),
        Label("flags3"),
        Load(arg(3)),
        Jset(MSG_FASTOPEN, "eperm"),
        Ret(ALLOW),
        Label("flags2"),
        Load(arg(2)),
        Jset(MSG_FASTOPEN, "eperm"),
        Ret(ALLOW),
        // socket(domain, type, protocol): routing netlink (interface lists) always; TCP over
        // IPv4 or IPv6 only through the proxy; nothing else.
        Label("socket"),
        Load(arg(0)),
        Jeq(libc::AF_NETLINK as u32, "netlink"),
    ]);
    if net == Net::Proxy {
        ops.extend([
            Jeq(libc::AF_INET as u32, "inet"),
            Jeq(libc::AF_INET6 as u32, "inet"),
        ]);
    }
    ops.extend([
        Ret(errno(libc::EACCES)),
        Label("netlink"),
        Load(arg(2)),
        Jeq(libc::NETLINK_ROUTE as u32, "allow"),
        Ret(errno(libc::EACCES)),
        Label("inet"),
        Load(arg(1)),
        And(0xf),
        Jeq(libc::SOCK_STREAM as u32, "stream"),
        Ret(errno(libc::EACCES)),
        Label("stream"),
        Load(arg(2)),
        Jeq(0, "allow"),
        Jeq(libc::IPPROTO_TCP as u32, "allow"),
        Ret(errno(libc::EACCES)),
        Label("allow"),
        Ret(ALLOW),
        // BPF jumps only forward, so every shared answer sits at the end.
        Label("kill"),
        Ret(KILL),
        Label("enosys"),
        Ret(errno(libc::ENOSYS)),
        Label("eperm"),
        Ret(errno(libc::EPERM)),
        Label("notify"),
        Ret(NOTIFY),
    ]);
    assemble(&ops)
}

/// Between fork and exec: installs the filter; with `listener`, sends the notification
/// descriptor to sandhold over it. Async-signal-safe.
pub fn install(program: &[libc::sock_filter], listener: Option<RawFd>) -> Result<(), &'static str> {
    let prog = libc::sock_fprog {
        len: program.len() as u16,
        filter: program.as_ptr() as *mut libc::sock_filter,
    };
    let flags = if listener.is_some() {
        libc::SECCOMP_FILTER_FLAG_NEW_LISTENER
    } else {
        0
    };
    // SAFETY: prog points at the filter, alive for the call; no_new_privs is already set.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_seccomp,
            libc::SECCOMP_SET_MODE_FILTER,
            flags,
            &prog as *const libc::sock_fprog,
        )
    };
    if fd < 0 {
        return Err("could not install the seccomp filter");
    }
    if let Some(socket) = listener {
        // SAFETY: send_fd only makes syscalls.
        if !unsafe { send_fd(socket, fd as RawFd) } {
            return Err("could not hand the connection supervisor its descriptor");
        }
        // SAFETY: our own descriptors.
        unsafe {
            libc::close(fd as RawFd);
            libc::close(socket);
        }
    }
    Ok(())
}

#[repr(C, align(8))]
struct Control([u8; 64]);

unsafe fn send_fd(socket: RawFd, fd: RawFd) -> bool {
    let mut byte = [0u8; 1];
    let mut iov = libc::iovec {
        iov_base: byte.as_mut_ptr().cast(),
        iov_len: 1,
    };
    let mut control = Control([0; 64]);
    let mut msg: libc::msghdr = std::mem::zeroed();
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control.0.as_mut_ptr().cast();
    msg.msg_controllen = libc::CMSG_SPACE(4) as _;
    let cmsg = libc::CMSG_FIRSTHDR(&msg);
    (*cmsg).cmsg_level = libc::SOL_SOCKET;
    (*cmsg).cmsg_type = libc::SCM_RIGHTS;
    (*cmsg).cmsg_len = libc::CMSG_LEN(4) as _;
    std::ptr::write_unaligned(libc::CMSG_DATA(cmsg).cast::<RawFd>(), fd);
    libc::sendmsg(socket, &msg, 0) == 1
}

/// In sandhold: the notification descriptor the command sent, or None if it never did (it
/// failed to confine and has said why).
pub fn receive_fd(socket: &OwnedFd) -> Option<OwnedFd> {
    // SAFETY: recvmsg into buffers that live for the call.
    unsafe {
        let mut byte = [0u8; 1];
        let mut iov = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut control = Control([0; 64]);
        let mut msg: libc::msghdr = std::mem::zeroed();
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1;
        msg.msg_control = control.0.as_mut_ptr().cast();
        msg.msg_controllen = control.0.len() as _;
        if libc::recvmsg(socket.as_raw_fd(), &mut msg, libc::MSG_CMSG_CLOEXEC) != 1 {
            return None;
        }
        let cmsg = libc::CMSG_FIRSTHDR(&msg);
        if cmsg.is_null() || (*cmsg).cmsg_type != libc::SCM_RIGHTS {
            return None;
        }
        let fd = std::ptr::read_unaligned(libc::CMSG_DATA(cmsg).cast::<RawFd>());
        Some(OwnedFd::from_raw_fd(fd))
    }
}

/// Where a `connect` may go: the proxy, by either loopback address.
pub fn allowed(address: &std::net::SocketAddr, proxy: u16) -> bool {
    let ip = match address.ip() {
        std::net::IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map_or(std::net::IpAddr::V6(v6), std::net::IpAddr::V4),
        v4 => v4,
    };
    address.port() == proxy
        && (ip == std::net::Ipv4Addr::LOCALHOST || ip == std::net::Ipv6Addr::LOCALHOST)
}

fn sockaddr(bytes: &[u8]) -> Option<std::net::SocketAddr> {
    let family = u16::from_ne_bytes([*bytes.first()?, *bytes.get(1)?]);
    let port = u16::from_be_bytes([*bytes.get(2)?, *bytes.get(3)?]);
    match i32::from(family) {
        libc::AF_INET => {
            let ip: [u8; 4] = bytes.get(4..8)?.try_into().ok()?;
            Some((std::net::Ipv4Addr::from(ip), port).into())
        }
        libc::AF_INET6 => {
            let ip: [u8; 16] = bytes.get(8..24)?.try_into().ok()?;
            Some((std::net::Ipv6Addr::from(ip), port).into())
        }
        _ => None,
    }
}

/// Answers every `connect` the command and its children make, until they are all gone.
pub fn supervise(listener: OwnedFd, proxy: u16) {
    loop {
        // SAFETY: a zeroed notification the kernel fills.
        let mut request: libc::seccomp_notif = unsafe { std::mem::zeroed() };
        let got = unsafe {
            libc::ioctl(
                listener.as_raw_fd(),
                libc::SECCOMP_IOCTL_NOTIF_RECV as _,
                &mut request,
            )
        };
        if got != 0 {
            match io::Error::last_os_error().raw_os_error() {
                // Interrupted, or the caller died before it was read.
                Some(libc::EINTR) | Some(libc::ENOENT) => continue,
                _ => return,
            }
        }
        let (value, error) = answer(&listener, &request, proxy);
        let mut response = libc::seccomp_notif_resp {
            id: request.id,
            val: value,
            error: -error,
            flags: 0,
        };
        // SAFETY: a response for the request just read; ENOENT (the caller died) is fine.
        unsafe {
            libc::ioctl(
                listener.as_raw_fd(),
                libc::SECCOMP_IOCTL_NOTIF_SEND as _,
                &mut response,
            );
        }
    }
}

/// `connect(fd, address, length)`, decided: the value and errno the caller gets.
fn answer(listener: &OwnedFd, request: &libc::seccomp_notif, proxy: u16) -> (i64, i32) {
    if request.data.nr != sys(libc::SYS_connect) as i32 {
        return (-1, libc::EPERM);
    }
    let pid = request.pid;
    let [fd, address, length, ..] = request.data.args;
    let mut bytes = vec![0u8; (length as usize).min(128)];
    let read = std::fs::File::open(format!("/proc/{pid}/mem"))
        .and_then(|mem| std::os::unix::fs::FileExt::read_exact_at(&mem, &mut bytes, address));
    // The request must still be the one read: a pid can be reused once its process is gone.
    let mut id = request.id;
    let valid = unsafe {
        libc::ioctl(
            listener.as_raw_fd(),
            libc::SECCOMP_IOCTL_NOTIF_ID_VALID as _,
            &mut id,
        )
    } == 0;
    if !valid {
        return (-1, libc::EACCES);
    }
    if read.is_err() {
        // A process that made itself non-dumpable keeps its memory from sandhold too.
        eprintln!(
            "sandhold: blocked a connection from pid {pid}, whose memory sandhold cannot read \
             (a non-dumpable process) to see where it goes"
        );
        return (-1, libc::EACCES);
    }
    let Some(destination) = sockaddr(&bytes) else {
        // A Unix or other socket that came from outside (socket() refuses them inside).
        return (-1, libc::EACCES);
    };
    if !allowed(&destination, proxy) {
        eprintln!("sandhold: blocked {destination} (every connection goes through the proxy)");
        return (-1, libc::ECONNREFUSED);
    }
    match dial(destination, pid, fd as RawFd) {
        Ok((socket, cloexec)) => {
            let add = libc::seccomp_notif_addfd {
                id: request.id,
                flags: libc::SECCOMP_ADDFD_FLAG_SETFD as u32,
                srcfd: socket.as_raw_fd() as u32,
                newfd: fd as u32,
                newfd_flags: if cloexec { libc::O_CLOEXEC as u32 } else { 0 },
            };
            // SAFETY: puts our connected socket at the caller's descriptor number.
            let placed = unsafe {
                libc::ioctl(
                    listener.as_raw_fd(),
                    libc::SECCOMP_IOCTL_NOTIF_ADDFD as _,
                    &add,
                )
            };
            if placed < 0 {
                (-1, libc::ECONNREFUSED)
            } else {
                (0, 0)
            }
        }
        Err(_) => (-1, libc::ECONNREFUSED),
    }
}

/// sandhold's own connection to its proxy, with the flags the caller's socket had.
fn dial(to: std::net::SocketAddr, pid: u32, fd: RawFd) -> io::Result<(OwnedFd, bool)> {
    let info = std::fs::read_to_string(format!("/proc/{pid}/fdinfo/{fd}"))?;
    let flags = info
        .lines()
        .find_map(|l| l.strip_prefix("flags:"))
        .and_then(|f| i32::from_str_radix(f.trim(), 8).ok())
        .unwrap_or(0);
    let stream = std::net::TcpStream::connect_timeout(&to, std::time::Duration::from_secs(5))?;
    stream.set_nonblocking(flags & libc::O_NONBLOCK != 0)?;
    Ok((OwnedFd::from(stream), flags & libc::O_CLOEXEC != 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_proxy_on_loopback_is_reachable() {
        let ok = |s: &str| allowed(&s.parse().unwrap(), 4242);
        assert!(ok("127.0.0.1:4242"));
        assert!(ok("[::1]:4242"));
        assert!(ok("[::ffff:127.0.0.1]:4242"));
        assert!(!ok("127.0.0.1:4243"), "another local port");
        assert!(!ok("127.0.0.2:4242"));
        assert!(!ok("93.184.215.14:4242"), "anyone else on the proxy's port");
        assert!(!ok("[::ffff:10.0.0.1]:4242"));
    }

    #[test]
    fn a_sockaddr_is_read_in_network_order() {
        let mut v4 = vec![0u8; 16];
        v4[..2].copy_from_slice(&(libc::AF_INET as u16).to_ne_bytes());
        v4[2..4].copy_from_slice(&4242u16.to_be_bytes());
        v4[4..8].copy_from_slice(&[127, 0, 0, 1]);
        assert_eq!(sockaddr(&v4), Some("127.0.0.1:4242".parse().unwrap()));
        assert_eq!(sockaddr(&[1, 0, 0]), None, "short, or a Unix address");
    }

    #[test]
    fn every_jump_lands_inside_the_program() {
        for net in [Net::None, Net::Any, Net::Proxy] {
            let p = program(net);
            for (i, ins) in p.iter().enumerate() {
                if ins.code & 0x07 == 0x05 {
                    assert!(i + 1 + (ins.jt.max(ins.jf) as usize) < p.len());
                }
            }
            assert_eq!(p.last().unwrap().code, 0x06, "ends in a return");
            assert!(p.len() < 255, "every jump fits in a byte");
        }
    }
}
