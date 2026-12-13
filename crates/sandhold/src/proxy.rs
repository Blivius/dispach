//! The proxy a confined command reaches the network through. One loopback port speaks HTTP
//! (`CONNECT` tunnels and plain `http://` requests) and SOCKS5, told apart by the first byte.
//! Every destination goes through [`Domains::decide`], and a name through [`Domains::admit`]
//! once resolved: the proxy dials the address that passed, never resolving twice. A refusal is
//! one `sandhold: blocked …` line on stderr and the protocol's own refusal to the client.

use crate::network::{canonical_host, local_addresses, Domains, Host};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const HEAD_LIMIT: usize = 64 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// One port on both loopback addresses. The profile lets the command reach that port over IPv4
/// and IPv6 alike, so sandhold holds both, and nothing else can answer on either.
pub fn bind() -> io::Result<Vec<TcpListener>> {
    for _ in 0..20 {
        let v4 = TcpListener::bind("127.0.0.1:0")?;
        let port = v4.local_addr()?.port();
        match TcpListener::bind(("::1", port)) {
            Ok(v6) => return Ok(vec![v4, v6]),
            // No IPv6 loopback at all, so nothing can listen there either.
            Err(e) if e.kind() == io::ErrorKind::AddrNotAvailable => return Ok(vec![v4]),
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AddrInUse,
        "no port was free on both 127.0.0.1 and ::1",
    ))
}

/// What the command is told, so that the tools it runs use the proxy: HTTP clients, gRPC, Node,
/// the JVM, rsync, FTP, and git over SSH through macOS's `nc`. `java_options` is the inherited
/// `JAVA_TOOL_OPTIONS`, kept. `NO_PROXY` is removed by the caller, because a destination the proxy
/// does not see is one the sandbox refuses.
pub fn environment(port: u16, java_options: Option<&str>) -> Vec<(&'static str, String)> {
    let url = format!("http://127.0.0.1:{port}");
    let mut vars: Vec<(&'static str, String)> = [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "GRPC_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "grpc_proxy",
    ]
    .into_iter()
    .map(|name| (name, url.clone()))
    .collect();
    vars.push(("NODE_USE_ENV_PROXY", "1".into()));
    vars.push(("RSYNC_PROXY", format!("127.0.0.1:{port}")));
    for name in ["FTP_PROXY", "ftp_proxy"] {
        vars.push((name, format!("socks5h://127.0.0.1:{port}")));
    }
    let java = format!(
        "-Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort={port} -Dhttps.proxyHost=127.0.0.1 \
         -Dhttps.proxyPort={port} -Dhttp.nonProxyHosts="
    );
    vars.push((
        "JAVA_TOOL_OPTIONS",
        match java_options {
            Some(own) if !own.is_empty() => format!("{own} {java}"),
            _ => java,
        },
    ));
    // ControlMaster off: ssh's multiplexing socket lives where the sandbox will not let it bind.
    vars.push((
        "GIT_SSH_COMMAND",
        format!(
            "ssh -o ControlMaster=no -o ControlPath=none -o ProxyCommand='{}'",
            socks_command(port)
        ),
    ));
    vars
}

/// The system's `nc` as a SOCKS5 client: macOS's and Debian's are OpenBSD's, Fedora's is nmap's
/// `ncat`, which spells the same thing differently.
fn socks_command(port: u16) -> String {
    let ncat = std::fs::canonicalize("/usr/bin/nc").is_ok_and(|p| {
        p.file_name()
            .is_some_and(|n| n.to_string_lossy().contains("ncat"))
    });
    if ncat {
        format!("/usr/bin/nc --proxy-type socks5 --proxy 127.0.0.1:{port} %h %p")
    } else {
        format!("/usr/bin/nc -X 5 -x 127.0.0.1:{port} %h %p")
    }
}

/// Serves on a thread of its own, for as long as sandhold lives.
// ponytail: a thread per connection, unbounded; a cap belongs with the process limits (F5).
pub fn serve(listeners: Vec<TcpListener>, domains: Domains) {
    let domains = Arc::new(domains);
    for listener in listeners {
        let domains = Arc::clone(&domains);
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let domains = Arc::clone(&domains);
                thread::spawn(move || {
                    let _ = handle(stream, &domains);
                });
            }
        });
    }
}

fn handle(client: TcpStream, domains: &Domains) -> io::Result<()> {
    client.set_read_timeout(Some(HANDSHAKE_TIMEOUT))?;
    let mut first = [0u8; 1];
    if client.peek(&mut first)? == 0 {
        return Ok(());
    }
    match first[0] {
        5 => socks(client, domains),
        // SOCKS4 has no way to name a host the proxy resolves safely; refuse it at once.
        4 => (&client).write_all(&[0, 0x5b, 0, 0, 0, 0, 0, 0]),
        _ => http(client, domains),
    }
}

enum Refusal {
    /// The lists said no: logged, and told to the client.
    Blocked(String),
    /// Allowed, but the name did not resolve or nothing answered.
    Failed(String),
}

/// Decides, resolves, admits and connects.
fn dial(raw: &str, port: u16, domains: &Domains) -> Result<TcpStream, Refusal> {
    let host =
        canonical_host(raw).map_err(|why| Refusal::Blocked(format!("{raw:?}:{port} ({why})")))?;
    let shown = format!("{host}:{port}");
    domains
        .decide(&host, port)
        .map_err(|why| Refusal::Blocked(format!("{shown} ({why})")))?;
    let addrs = match &host {
        Host::Ip(ip) => vec![SocketAddr::new(*ip, port)],
        Host::Name(name) => {
            let resolved = (name.as_str(), port)
                .to_socket_addrs()
                .map_err(|e| Refusal::Failed(format!("cannot resolve {name}: {e}")))?
                .collect();
            domains
                .admit(name, port, resolved, &local_addresses())
                .map_err(|why| Refusal::Blocked(format!("{shown} ({why})")))?
        }
    };
    let mut last = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) {
            Ok(stream) => return Ok(stream),
            Err(e) => last = Some(e),
        }
    }
    Err(Refusal::Failed(match last {
        Some(e) => format!("cannot connect to {shown}: {e}"),
        None => format!("{shown} has no address"),
    }))
}

fn log(refusal: &Refusal) {
    if let Refusal::Blocked(what) = refusal {
        eprintln!("sandhold: blocked {what}");
    }
}

/// Copies both ways until both sides are done, after sending `pending` upstream. With
/// `close_response`, the response head reaches the client saying `Connection: close`, so the client
/// does not send its next request, perhaps for another host, down a connection already dialed.
fn relay(
    client: TcpStream,
    upstream: TcpStream,
    pending: &[u8],
    close_response: bool,
) -> io::Result<()> {
    client.set_read_timeout(None)?;
    let mut to_upstream = upstream.try_clone()?;
    to_upstream.write_all(pending)?;
    let mut from_client = client.try_clone()?;
    let up = thread::spawn(move || {
        let _ = io::copy(&mut from_client, &mut to_upstream);
        let _ = to_upstream.shutdown(Shutdown::Write);
    });
    let (mut from_upstream, mut to_client) = (upstream, client);
    if close_response {
        match read_head(&mut from_upstream) {
            Ok(Ok((head, rest))) => {
                let head = String::from_utf8_lossy(&head);
                let mut lines = head.split("\r\n");
                let status = lines.next().unwrap_or("");
                to_client.write_all(closing_head(status, lines).as_bytes())?;
                to_client.write_all(&rest)?;
            }
            // No head: passed on as it came.
            Ok(Err(raw)) => to_client.write_all(&raw)?,
            Err(_) => {}
        }
        // ponytail: a 1xx head is the one rewritten, and the final head after it passes as it came.
    }
    let _ = io::copy(&mut from_upstream, &mut to_client);
    let _ = to_client.shutdown(Shutdown::Write);
    let _ = up.join();
    Ok(())
}

// --- HTTP ---------------------------------------------------------------------------------------

fn http(mut client: TcpStream, domains: &Domains) -> io::Result<()> {
    let (head, rest) = match read_head(&mut client)? {
        Ok(head) => head,
        Err(raw) if raw.len() > HEAD_LIMIT => {
            return reply(&mut client, 431, "the request head is over 64 KiB")
        }
        Err(_) => return Ok(()),
    };
    let Ok(head) = String::from_utf8(head) else {
        return reply(&mut client, 400, "the request head is not text");
    };
    let mut lines = head.split("\r\n");
    let request: Vec<&str> = lines.next().unwrap_or("").split(' ').collect();
    let [method, target, version] = request[..] else {
        return reply(&mut client, 400, "a malformed request line");
    };
    if method.eq_ignore_ascii_case("CONNECT") {
        let Some((host, Some(port))) = authority(target) else {
            return reply(&mut client, 400, "CONNECT needs host:port");
        };
        return match dial(host, port, domains) {
            Ok(upstream) => {
                client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")?;
                relay(client, upstream, &rest, false)
            }
            Err(refusal) => refuse(&mut client, &refusal),
        };
    }
    let Some(url) = target
        .get(..7)
        .filter(|s| s.eq_ignore_ascii_case("http://"))
        .map(|_| &target[7..])
    else {
        return reply(&mut client, 400, "the proxy takes CONNECT and http:// URLs");
    };
    let end = url.find(['/', '?', '#']).unwrap_or(url.len());
    let (auth, path) = url.split_at(end);
    // `user:pass@host`: the host is after the last `@`, as a browser reads it.
    let auth = auth.rsplit_once('@').map_or(auth, |(_, host)| host);
    let Some((host, port)) = authority(auth) else {
        return reply(&mut client, 400, "a malformed host in the URL");
    };
    let mut upstream = match dial(host, port.unwrap_or(80), domains) {
        Ok(upstream) => upstream,
        Err(refusal) => return refuse(&mut client, &refusal),
    };
    let path = path.split('#').next().unwrap_or("");
    let path = match path.chars().next() {
        Some('/') => path.to_string(),
        _ => format!("/{path}"),
    };
    // One request per connection, said both ways: the next request is a new connection, which
    // the proxy decides again.
    let head = closing_head(&format!("{method} {path} {version}"), lines);
    upstream.write_all(head.as_bytes())?;
    relay(client, upstream, &rest, true)
}

/// A head with its hop-by-hop and proxy headers dropped and `Connection: close` added.
fn closing_head<'a>(first: &str, lines: impl Iterator<Item = &'a str>) -> String {
    let mut out = format!("{first}\r\n");
    for line in lines.take_while(|l| !l.is_empty()) {
        let name = line
            .split(':')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if name.starts_with("proxy-") || name == "connection" || name == "keep-alive" {
            continue;
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    out.push_str("Connection: close\r\n\r\n");
    out
}

/// The request head up to its blank line, and whatever arrived after it; `None` past the limit.
/// `Ok` with the head and what came after it, or `Err` with every byte read when the stream
/// ended or passed the limit before a blank line.
/// A head and what came after it, or every byte read when no head arrived.
type Head = Result<(Vec<u8>, Vec<u8>), Vec<u8>>;

fn read_head(stream: &mut TcpStream) -> io::Result<Head> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buf.split_off(at + 4);
            buf.truncate(at);
            return Ok(Ok((buf, rest)));
        }
        if buf.len() > HEAD_LIMIT {
            return Ok(Err(buf));
        }
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            return Ok(Err(buf));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// `host`, `host:port`, `[v6]` or `[v6]:port`. The host keeps its brackets.
fn authority(text: &str) -> Option<(&str, Option<u16>)> {
    let (host, port) = if text.starts_with('[') {
        let close = text.find(']')?;
        let (host, after) = text.split_at(close + 1);
        match after {
            "" => (host, None),
            _ => (host, Some(after.strip_prefix(':')?)),
        }
    } else {
        match text.rsplit_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (text, None),
        }
    };
    let port = match port {
        Some(p) => Some(p.parse::<u16>().ok().filter(|p| *p != 0)?),
        None => None,
    };
    (!host.is_empty()).then_some((host, port))
}

fn refuse(client: &mut TcpStream, refusal: &Refusal) -> io::Result<()> {
    log(refusal);
    match refusal {
        Refusal::Blocked(what) => reply(client, 403, &format!("sandhold blocked {what}")),
        Refusal::Failed(why) => reply(client, 502, why),
    }
}

fn reply(client: &mut TcpStream, status: u16, message: &str) -> io::Result<()> {
    let reason = match status {
        400 => "Bad Request",
        403 => "Forbidden",
        431 => "Request Header Fields Too Large",
        _ => "Bad Gateway",
    };
    let marker = if status == 403 {
        "X-Proxy-Error: blocked-by-allowlist\r\n"
    } else {
        ""
    };
    let body = format!("{message}\n");
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain\r\n{marker}Connection: close\r\n\
         Content-Length: {}\r\n\r\n{body}",
        body.len()
    );
    client.write_all(response.as_bytes())
}

// --- SOCKS5 (RFC 1928, with RFC 1929's username and password accepted and ignored) -------------

fn socks(mut client: TcpStream, domains: &Domains) -> io::Result<()> {
    let [_, count] = read_array::<2>(&mut client)?;
    let methods = read_vec(&mut client, count)?;
    if methods.contains(&0) {
        client.write_all(&[5, 0])?;
    } else if methods.contains(&2) {
        // Clients that carry the proxy URL's credentials offer only this. There is nothing to
        // check them against: the port is reachable from inside this sandbox and nowhere else.
        client.write_all(&[5, 2])?;
        let [_, user] = read_array::<2>(&mut client)?;
        read_vec(&mut client, user)?;
        let [password] = read_array::<1>(&mut client)?;
        read_vec(&mut client, password)?;
        client.write_all(&[1, 0])?;
    } else {
        return client.write_all(&[5, 0xff]);
    }
    let [version, command, _, kind] = read_array::<4>(&mut client)?;
    if version != 5 {
        return Ok(());
    }
    let host = match kind {
        1 => Ipv4Addr::from(read_array::<4>(&mut client)?).to_string(),
        3 => {
            let [len] = read_array::<1>(&mut client)?;
            match String::from_utf8(read_vec(&mut client, len)?) {
                Ok(name) => name,
                Err(_) => return client.write_all(&socks_reply(1)),
            }
        }
        4 => format!("[{}]", Ipv6Addr::from(read_array::<16>(&mut client)?)),
        _ => return client.write_all(&socks_reply(8)),
    };
    let port = u16::from_be_bytes(read_array::<2>(&mut client)?);
    if command != 1 {
        return client.write_all(&socks_reply(7));
    }
    match dial(&host, port, domains) {
        Ok(upstream) => {
            client.write_all(&socks_reply(0))?;
            relay(client, upstream, &[], false)
        }
        Err(refusal) => {
            log(&refusal);
            let code = match refusal {
                Refusal::Blocked(_) => 2,
                Refusal::Failed(_) => 4,
            };
            client.write_all(&socks_reply(code))
        }
    }
}

fn socks_reply(code: u8) -> [u8; 10] {
    [5, code, 0, 1, 0, 0, 0, 0, 0, 0]
}

fn read_array<const N: usize>(client: &mut TcpStream) -> io::Result<[u8; N]> {
    let mut buf = [0u8; N];
    client.read_exact(&mut buf)?;
    Ok(buf)
}

fn read_vec(client: &mut TcpStream, len: u8) -> io::Result<Vec<u8>> {
    let mut buf = vec![0u8; usize::from(len)];
    client.read_exact(&mut buf)?;
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An upstream that answers every connection with `hello` and records what it was sent.
    fn upstream() -> (u16, std::sync::mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                stream
                    .set_read_timeout(Some(Duration::from_millis(300)))
                    .unwrap();
                let mut got = [0u8; 4096];
                let n = stream.read(&mut got).unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&got[..n]).into_owned());
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 5\r\n\r\nhello",
                );
            }
        });
        (port, rx)
    }

    fn proxy(allowed: &[String]) -> u16 {
        let listeners = bind().unwrap();
        let port = listeners[0].local_addr().unwrap().port();
        serve(listeners, Domains::parse(allowed, &[]).unwrap());
        port
    }

    #[test]
    fn the_port_is_held_on_both_loopback_addresses() {
        let listeners = bind().unwrap();
        let port = listeners[0].local_addr().unwrap().port();
        assert!(
            TcpListener::bind(("::1", port)).is_err()
                && TcpListener::bind(("127.0.0.1", port)).is_err()
        );
    }

    #[test]
    fn a_url_with_credentials_reaches_the_host_after_them() {
        let (up, seen) = upstream();
        let p = proxy(&[format!("127.0.0.1:{up}")]);
        let out = exchange(
            p,
            format!("GET http://u:p@127.0.0.1:{up}/ HTTP/1.1\r\n\r\n").as_bytes(),
        );
        assert!(out.ends_with(b"hello"));
        assert!(seen.recv().unwrap().starts_with("GET / HTTP/1.1"));
        let out = exchange(
            p,
            format!("GET http://127.0.0.1:{up}@127.0.0.2:{up}/ HTTP/1.1\r\n\r\n").as_bytes(),
        );
        assert!(
            out.starts_with(b"HTTP/1.1 403"),
            "the host after the @ is the one decided"
        );
    }

    fn exchange(port: u16, send: &[u8]) -> Vec<u8> {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(send).unwrap();
        let mut out = Vec::new();
        let _ = s.read_to_end(&mut out);
        out
    }

    #[test]
    fn a_plain_request_is_rewritten_and_closes_after_one_response() {
        let (up, seen) = upstream();
        let p = proxy(&[format!("127.0.0.1:{up}")]);
        let req = format!(
            "GET http://127.0.0.1:{up}/a?b HTTP/1.1\r\nHost: x\r\nProxy-Authorization: k\r\nConnection: keep-alive\r\n\r\n"
        );
        let out = exchange(p, req.as_bytes());
        let out = String::from_utf8(out).unwrap();
        assert_eq!(
            out, "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
            "the client is told not to reuse the connection"
        );
        let sent = seen.recv().unwrap();
        assert!(
            sent.starts_with("GET /a?b HTTP/1.1\r\nHost: x\r\n"),
            "{sent}"
        );
        assert!(
            sent.ends_with("Connection: close\r\n\r\n") && !sent.contains("Proxy-"),
            "{sent}"
        );
    }

    #[test]
    fn an_unlisted_or_disguised_destination_gets_403_and_no_connection() {
        let (up, seen) = upstream();
        let p = proxy(&[format!("127.0.0.1:{up}")]);
        for target in [
            format!("CONNECT 127.0.0.1:{} HTTP/1.1", up.wrapping_add(1)),
            format!("CONNECT 127.1:{up} HTTP/1.1"),
            format!("GET http://allowed@127.0.0.2:{up}/ HTTP/1.1"),
            format!("GET http://2130706433:{up}/ HTTP/1.1"),
            "GET https://127.0.0.1/ HTTP/1.1".to_string(),
        ] {
            let out =
                String::from_utf8(exchange(p, format!("{target}\r\n\r\n").as_bytes())).unwrap();
            assert!(out.starts_with("HTTP/1.1 4"), "{target}: {out}");
        }
        assert!(
            seen.recv_timeout(Duration::from_millis(200)).is_err(),
            "something got through"
        );
    }

    #[test]
    fn socks5_connects_a_listed_name_and_refuses_an_unlisted_one() {
        let (up, _) = upstream();
        let p = proxy(&[format!("localhost:{up}")]);
        let mut ok = vec![5, 1, 0, 5, 1, 0, 3, 9];
        ok.extend_from_slice(b"localhost");
        ok.extend_from_slice(&up.to_be_bytes());
        let out = exchange(p, &ok);
        assert_eq!(&out[..2], &[5, 0]);
        assert_eq!(&out[2..4], &[5, 0], "connect succeeded");
        assert!(out.ends_with(b"hello"));

        let mut no = vec![5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1];
        no.extend_from_slice(&up.to_be_bytes());
        let out = exchange(p, &no);
        assert_eq!(&out[2..4], &[5, 2], "not allowed by ruleset");
    }
}
