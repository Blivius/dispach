//! Which destinations the proxy dials: `network.allowedDomains` and `network.deniedDomains`, in
//! srt's syntax and with srt's rules, and the addresses an allowed name may not resolve to.
//!
//! An entry is `example.com`, `*.example.com` (strict subdomains only), `localhost`, an IPv4
//! address, a bracketed IPv6 address, or any of those with `:port`. `deniedDomains` also takes
//! `*`. A denied entry beats an allowed one; a destination neither list names is refused.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

#[derive(Debug, Clone, PartialEq, Eq)]
enum HostPattern {
    /// `*`: every destination. Only `deniedDomains` takes it.
    Any,
    Name(String),
    /// `*.example.com`, kept as `.example.com`.
    Suffix(String),
    Ip(IpAddr),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Pattern {
    raw: String,
    host: HostPattern,
    port: Option<u16>,
}

/// A destination as the proxy will dial it: a lowercase name without a trailing dot, or an address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Host {
    Name(String),
    Ip(IpAddr),
}

impl std::fmt::Display for Host {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Host::Name(name) => f.write_str(name),
            Host::Ip(IpAddr::V6(ip)) => write!(f, "[{ip}]"),
            Host::Ip(ip) => write!(f, "{ip}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Domains {
    allowed: Vec<Pattern>,
    denied: Vec<Pattern>,
}

impl Domains {
    pub fn parse(allowed: &[String], denied: &[String]) -> Result<Domains, String> {
        let list = |name: &str, list: &[String], star: bool| -> Result<Vec<Pattern>, String> {
            list.iter()
                .map(|raw| pattern(raw, star).map_err(|why| format!("{name} entry {raw:?} {why}")))
                .collect()
        };
        Ok(Domains {
            allowed: list("allowedDomains", allowed, false)?,
            denied: list("deniedDomains", denied, true)?,
        })
    }

    /// Whether the lists let the proxy dial `host:port` at all. The addresses a name resolves to
    /// are judged afterwards, by [`Domains::admit`].
    pub fn decide(&self, host: &Host, port: u16) -> Result<(), String> {
        if let Some(entry) = self.denied.iter().find(|p| p.matches(host, port)) {
            return Err(format!("deniedDomains has {:?}", entry.raw));
        }
        if self.allowed.iter().any(|p| p.matches(host, port)) {
            return Ok(());
        }
        Err("not in allowedDomains".into())
    }

    /// The addresses `name` resolved to that the proxy may dial. Whoever controls an allowed
    /// name's DNS decides what it resolves to, so a name never reaches this machine, the cloud
    /// metadata service or another refused class, unless the address itself is allowed. An
    /// address an IP entry of `deniedDomains` names is refused for every name. `localhost` and
    /// names under `.localhost` reach loopback and nothing else. Private ranges stay reachable,
    /// because allowing an intranet name is a legitimate thing to ask for.
    pub fn admit(
        &self,
        name: &str,
        port: u16,
        resolved: Vec<SocketAddr>,
        local: &[IpAddr],
    ) -> Result<Vec<SocketAddr>, String> {
        let loopback_name = name == "localhost" || name.ends_with(".localhost");
        let mut refused = Vec::new();
        let mut kept = Vec::new();
        for addr in resolved {
            let ip = canonical_ip(addr.ip());
            let named = |list: &[Pattern], ip: IpAddr| {
                list.iter()
                    .any(|p| matches!(p.host, HostPattern::Ip(_)) && p.matches(&Host::Ip(ip), port))
            };
            // The IPv4 address an IPv6 answer carries can add a refusal, never earn an allowance.
            let carried = match ip {
                IpAddr::V6(v6) => embedded_v4(v6).map(IpAddr::V4),
                IpAddr::V4(_) => None,
            };
            let why =
                if named(&self.denied, ip) || carried.is_some_and(|v4| named(&self.denied, v4)) {
                    Some("a deny-listed address")
                } else if named(&self.allowed, ip) {
                    None
                } else if loopback_name {
                    (!is_loopback(ip)).then_some("a non-loopback address")
                } else {
                    refused_class(ip, local)
                };
            match why {
                None => kept.push(SocketAddr::new(ip, addr.port())),
                Some(why) => refused.push(why),
            }
        }
        if kept.is_empty() {
            refused.sort_by_key(|why| REASON_ORDER.iter().position(|r| r == why));
            return Err(match refused.first() {
                Some(why) => format!("{name} resolved to {why}"),
                None => format!("{name} resolved to no address"),
            });
        }
        Ok(kept)
    }
}

impl Pattern {
    fn matches(&self, host: &Host, port: u16) -> bool {
        if self.port.is_some_and(|p| p != port) {
            return false;
        }
        match (&self.host, host) {
            (HostPattern::Any, _) => true,
            (HostPattern::Name(a), Host::Name(b)) => a == b,
            (HostPattern::Suffix(s), Host::Name(b)) => b.ends_with(s.as_str()),
            (HostPattern::Ip(a), Host::Ip(b)) => a == b,
            _ => false,
        }
    }
}

/// One list entry, with srt's validation: no scheme, path or bare wildcard, a wildcard only as
/// `*.` over at least two labels, an IPv6 address only in brackets.
fn pattern(raw: &str, star: bool) -> Result<Pattern, String> {
    let (host, port) = split_port(raw)?;
    let host = match host {
        "*" if star => HostPattern::Any,
        "*" => return Err("would allow everything; use \"any\" for that".into()),
        // An IPv4-mapped entry is its IPv4 address, as a requested host is.
        _ if raw.starts_with('[') => HostPattern::Ip(canonical_ip(IpAddr::V6(
            host.parse::<Ipv6Addr>()
                .map_err(|_| "is not an IPv6 address".to_string())?,
        ))),
        _ => match host.strip_prefix("*.") {
            Some(rest) => {
                // Spelled as canonical_host spells a requested name, or `*.EXAMPLE.com` in
                // deniedDomains would never match and deny nothing.
                let lower = rest.to_ascii_lowercase();
                let rest = name(lower.strip_suffix('.').unwrap_or(&lower))
                    .map_err(|why| format!("{why} after \"*.\""))?;
                if !rest.contains('.') {
                    return Err("is too broad: a wildcard needs two labels after it".into());
                }
                HostPattern::Suffix(format!(".{rest}"))
            }
            None => match canonical_host(host)? {
                Host::Ip(ip) => HostPattern::Ip(ip),
                Host::Name(n) if n == "localhost" || n.contains('.') => HostPattern::Name(n),
                Host::Name(_) => return Err("is not a domain: it has no dot".into()),
            },
        },
    };
    Ok(Pattern {
        raw: raw.to_string(),
        host,
        port,
    })
}

/// `host`, `host:443`, `[::1]` or `[::1]:443`. Two colons outside brackets are refused, because
/// `::1:443` is itself an address and could not say which part is the port.
fn split_port(raw: &str) -> Result<(&str, Option<u16>), String> {
    if let Some(rest) = raw.strip_prefix('[') {
        let (inside, after) = rest.split_once(']').ok_or("has \"[\" without \"]\"")?;
        return match after {
            "" => Ok((inside, None)),
            _ => match after.strip_prefix(':') {
                Some(port) => Ok((inside, Some(parse_port(port)?))),
                None => Err("has text after \"]\"".into()),
            },
        };
    }
    match raw.matches(':').count() {
        0 => Ok((raw, None)),
        1 => {
            let (host, port) = raw.split_once(':').unwrap();
            Ok((host, Some(parse_port(port)?)))
        }
        _ => Err("is an IPv6 address without brackets: write [addr] or [addr]:port".into()),
    }
}

fn parse_port(text: &str) -> Result<u16, String> {
    let ok = !text.is_empty()
        && !text.starts_with('0')
        && text.len() <= 5
        && text.bytes().all(|b| b.is_ascii_digit());
    text.parse::<u16>()
        .ok()
        .filter(|_| ok)
        .ok_or_else(|| format!("has a port {text:?} that is not 1-65535"))
}

/// A requested host as the proxy will dial it, or why it will not. A name whose last label
/// starts with a digit must be a whole dotted-quad address: `127.1`, `2130706433` and `0x7f.1`
/// are all 127.0.0.1 to the system resolver, so matching them as names would let them past a
/// denied address. They are refused instead of decoded.
pub fn canonical_host(raw: &str) -> Result<Host, String> {
    let bare = raw
        .strip_prefix('[')
        .and_then(|r| r.strip_suffix(']'))
        .unwrap_or(raw);
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return Ok(Host::Ip(canonical_ip(ip)));
    }
    if raw.starts_with('[') {
        return Err(format!("{raw:?} is not an IPv6 address"));
    }
    let lower = raw.to_ascii_lowercase();
    let name = lower.strip_suffix('.').unwrap_or(&lower);
    let name = self::name(name).map_err(|why| format!("{raw:?} {why}"))?;
    if name
        .rsplit('.')
        .next()
        .is_some_and(|last| last.starts_with(|c: char| c.is_ascii_digit()))
    {
        return Err(format!(
            "{raw:?} is not a name and not a dotted-quad address"
        ));
    }
    Ok(Host::Name(name.to_string()))
}

/// A DNS name: letters, digits, `-` and `_`, in non-empty labels of at most 63, 253 in all.
fn name(text: &str) -> Result<&str, String> {
    let ok = !text.is_empty()
        && text.len() <= 253
        && text.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        });
    if ok {
        Ok(text)
    } else {
        Err("is not a valid host name".into())
    }
}

/// An IPv4-mapped IPv6 address is the IPv4 address it carries; anything else is itself.
fn canonical_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => ip,
        },
        v4 => v4,
    }
}

const REASON_ORDER: &[&str] = &[
    "a deny-listed address",
    "a loopback address",
    "an unspecified address",
    "a link-local address",
    "a multicast address",
    "the broadcast address",
    "a cloud metadata address",
    "one of this machine's addresses",
    "a non-loopback address",
];

/// Instance-metadata and platform endpoints outside link-local space, as srt lists them.
const CLOUD_METADATA_V4: &[Ipv4Addr] = &[
    Ipv4Addr::new(100, 100, 100, 200), // Alibaba Cloud
    Ipv4Addr::new(168, 63, 129, 16),   // Azure WireServer
    Ipv4Addr::new(192, 0, 0, 192),     // Oracle Cloud Infrastructure Classic
];
const CLOUD_METADATA_V6: &[Ipv6Addr] = &[
    Ipv6Addr::new(0xfd20, 0xce, 0, 0, 0, 0, 0, 0x254), // Google Cloud
    Ipv6Addr::new(0xfd00, 0xc1, 0, 0, 0, 0, 0xa9fe, 0xa9fe), // Oracle
    Ipv6Addr::new(0xfd00, 0x42, 0, 0, 0, 0, 0, 0x42),  // Scaleway
    Ipv6Addr::new(0xfd00, 0xa9fe, 0xa9fe, 0, 0, 0, 0, 1), // Akamai / Linode
    Ipv6Addr::new(0xfd00, 0x100, 0, 0, 0, 0, 0x100, 0x200), // Alibaba Cloud
];

fn is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback() || embedded_v4(v6).is_some_and(|v4| v4.is_loopback()),
    }
}

/// Why an address a name resolved to is refused, or `None` when it may be dialed.
fn refused_class(ip: IpAddr, local: &[IpAddr]) -> Option<&'static str> {
    let carried = match ip {
        IpAddr::V6(v6) => embedded_v4(v6).map(IpAddr::V4),
        IpAddr::V4(_) => None,
    };
    if local
        .iter()
        .any(|l| canonical_ip(*l) == ip || Some(canonical_ip(*l)) == carried)
    {
        return Some("one of this machine's addresses");
    }
    match ip {
        IpAddr::V4(v4) => refused_v4(v4),
        IpAddr::V6(v6) => {
            let seg = v6.segments();
            let class = if v6.is_loopback() {
                Some("a loopback address")
            } else if v6.is_unspecified() {
                Some("an unspecified address")
            } else if seg[0] & 0xffc0 == 0xfe80 {
                Some("a link-local address")
            } else if seg[0] & 0xff00 == 0xff00 {
                Some("a multicast address")
            } else if (seg[0] == 0xfd00 && seg[1] == 0x0ec2) || CLOUD_METADATA_V6.contains(&v6) {
                Some("a cloud metadata address")
            } else {
                None
            };
            class.or_else(|| embedded_v4(v6).and_then(refused_v4))
        }
    }
}

fn refused_v4(v4: Ipv4Addr) -> Option<&'static str> {
    if v4.is_loopback() {
        Some("a loopback address")
    } else if v4.octets()[0] == 0 {
        Some("an unspecified address")
    } else if v4.is_link_local() {
        Some("a link-local address")
    } else if v4.is_multicast() {
        Some("a multicast address")
    } else if v4.is_broadcast() {
        Some("the broadcast address")
    } else if CLOUD_METADATA_V4.contains(&v4) {
        Some("a cloud metadata address")
    } else {
        None
    }
}

/// The IPv4 address an IPv6 one carries: 6to4 (`2002::/16`), NAT64 (`64:ff9b::/96`),
/// IPv4-compatible (`::a.b.c.d`), IPv4-mapped (`::ffff:a.b.c.d`) and SIIT (`::ffff:0:a.b.c.d`).
fn embedded_v4(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    let g = v6.segments();
    let quad = |hi: u16, lo: u16| {
        let [a, b] = hi.to_be_bytes();
        let [c, d] = lo.to_be_bytes();
        Ipv4Addr::new(a, b, c, d)
    };
    let zero = |from: usize, to: usize| g[from..to].iter().all(|x| *x == 0);
    if g[0] == 0x2002 {
        return Some(quad(g[1], g[2]));
    }
    let low = quad(g[6], g[7]);
    if (g[0] == 0x64 && g[1] == 0xff9b && zero(2, 6))
        || (zero(0, 5) && (g[5] == 0 || g[5] == 0xffff))
        || (zero(0, 4) && g[4] == 0xffff && g[5] == 0)
    {
        return Some(low);
    }
    None
}

/// Every address this machine's interfaces hold: a service bound to 0.0.0.0 answers on each of
/// them exactly as on loopback.
pub fn local_addresses() -> Vec<IpAddr> {
    let mut out = Vec::new();
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `list` with a linked list we only read and then free once.
    unsafe {
        if libc::getifaddrs(&mut list) != 0 {
            return out;
        }
        let mut at = list;
        while !at.is_null() {
            let addr = (*at).ifa_addr;
            if !addr.is_null() {
                match i32::from((*addr).sa_family) {
                    libc::AF_INET => {
                        let sin = &*(addr as *const libc::sockaddr_in);
                        out.push(IpAddr::V4(Ipv4Addr::from(u32::from_be(
                            sin.sin_addr.s_addr,
                        ))));
                    }
                    libc::AF_INET6 => {
                        let sin6 = &*(addr as *const libc::sockaddr_in6);
                        out.push(IpAddr::V6(Ipv6Addr::from(sin6.sin6_addr.s6_addr)));
                    }
                    _ => {}
                }
            }
            at = (*at).ifa_next;
        }
        libc::freeifaddrs(list);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn domains(allowed: &[&str], denied: &[&str]) -> Domains {
        let own = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        Domains::parse(&own(allowed), &own(denied)).unwrap()
    }

    fn host(raw: &str) -> Host {
        canonical_host(raw).unwrap()
    }

    #[test]
    fn entries_follow_srts_syntax() {
        for good in [
            "example.com",
            "*.example.com",
            "localhost",
            "127.0.0.1",
            "[::1]",
            "api.github.com:443",
            "[2001:db8::1]:8443",
            "*.example.com:22",
        ] {
            assert!(pattern(good, false).is_ok(), "{good}");
        }
        for bad in [
            "*",
            "*.com",
            "http://example.com",
            "example.com/x",
            "ex*ample.com",
            "com",
            "::1",
            "2001:db8::1:443",
            "example.com:0",
            "example.com:443.evil.com",
            "example.com:65536",
            "[::1]x",
            "127.1",
            "ex ample.com",
        ] {
            assert!(pattern(bad, false).is_err(), "{bad}");
        }
        assert!(pattern("*", true).is_ok());
    }

    #[test]
    fn a_denied_entry_beats_an_allowed_one_and_nothing_unlisted_passes() {
        let d = domains(
            &["*.example.com", "localhost"],
            &["bad.example.com", "localhost:22"],
        );
        assert!(d.decide(&host("a.example.com"), 443).is_ok());
        assert!(d.decide(&host("A.Example.COM."), 443).is_ok());
        assert!(d.decide(&host("bad.example.com"), 443).is_err());
        assert!(d.decide(&host("BAD.example.com."), 443).is_err());
        assert!(
            d.decide(&host("example.com"), 443).is_err(),
            "*. is strict subdomains"
        );
        assert!(d.decide(&host("evilexample.com"), 443).is_err());
        assert!(d.decide(&host("localhost"), 8080).is_ok());
        assert!(d.decide(&host("localhost"), 22).is_err());
        assert!(d.decide(&host("other.org"), 443).is_err());
        let upper = domains(&["*.Example.COM."], &["*.BAD.example.com"]);
        assert!(upper.decide(&host("a.example.com"), 443).is_ok());
        assert!(
            upper.decide(&host("x.bad.example.com"), 443).is_err(),
            "deny is case-blind"
        );
    }

    #[test]
    fn a_port_narrows_an_entry_and_an_address_matches_only_itself() {
        let d = domains(&["127.0.0.1:8080", "[::1]"], &[]);
        assert!(d.decide(&host("127.0.0.1"), 8080).is_ok());
        assert!(d.decide(&host("127.0.0.1"), 8081).is_err());
        assert!(d.decide(&host("[::1]"), 1).is_ok());
        assert!(
            d.decide(&host("[::ffff:127.0.0.1]"), 8080).is_ok(),
            "mapped is the v4 address"
        );
        assert!(d.decide(&host("127.0.0.2"), 8080).is_err());
        let mapped = domains(&["*.example.com"], &["[::ffff:10.0.0.5]"]);
        assert!(
            mapped.decide(&host("10.0.0.5"), 80).is_err(),
            "a mapped entry is its v4 address"
        );
        assert!(mapped
            .admit("a.example.com", 80, addrs(&["10.0.0.5"]), &[])
            .is_err());
    }

    #[test]
    fn short_and_numeric_forms_of_an_address_are_refused_not_decoded() {
        for raw in [
            "127.1",
            "2130706433",
            "0x7f.1",
            "0x7f000001",
            "1.2.3.04x",
            "a.b.1",
        ] {
            assert!(canonical_host(raw).is_err(), "{raw}");
        }
        for raw in [
            "evil.com\0.allowed.com",
            "a..b",
            "",
            "[nope]",
            "a b.com",
            "x.com%25",
        ] {
            assert!(canonical_host(raw).is_err(), "{raw:?}");
        }
        assert_eq!(host("127.0.0.1"), Host::Ip("127.0.0.1".parse().unwrap()));
        assert_eq!(host("Example.COM."), Host::Name("example.com".into()));
    }

    fn addrs(list: &[&str]) -> Vec<SocketAddr> {
        list.iter()
            .map(|ip| SocketAddr::new(ip.parse().unwrap(), 443))
            .collect()
    }

    #[test]
    fn an_allowed_name_may_not_resolve_to_this_machine_or_the_metadata_service() {
        let d = domains(&["*.example.com", "localhost"], &[]);
        let local: Vec<IpAddr> = vec!["192.168.1.7".parse().unwrap()];
        for refused in [
            "127.0.0.1",
            "::1",
            "0.0.0.0",
            "::",
            "169.254.169.254",
            "fe80::1",
            "224.0.0.1",
            "ff02::1",
            "255.255.255.255",
            "100.100.100.200",
            "fd00:ec2::254",
            "::ffff:127.0.0.1",
            "::ffff:0:a9fe:a9fe",
            "64:ff9b::7f00:1",
            "2002:7f00:1::",
            "::127.0.0.1",
            "192.168.1.7",
        ] {
            assert!(
                d.admit("a.example.com", 443, addrs(&[refused]), &local)
                    .is_err(),
                "{refused}"
            );
        }
        for kept in ["93.184.215.14", "10.0.0.5", "192.168.1.8", "2606:2800::1"] {
            assert!(
                d.admit("a.example.com", 443, addrs(&[kept]), &local)
                    .is_ok(),
                "{kept}"
            );
        }
        let mixed = d
            .admit(
                "a.example.com",
                443,
                addrs(&["127.0.0.1", "93.184.215.14"]),
                &local,
            )
            .unwrap();
        assert_eq!(
            mixed,
            addrs(&["93.184.215.14"]),
            "the refused address is dropped, not dialed"
        );
        let why = d
            .admit(
                "a.example.com",
                443,
                addrs(&["169.254.169.254", "127.0.0.1"]),
                &local,
            )
            .unwrap_err();
        assert!(why.ends_with("a loopback address"), "{why}");
    }

    #[test]
    fn localhost_reaches_loopback_and_a_listed_address_is_never_rejudged() {
        let d = domains(
            &["localhost", "*.example.com", "127.0.0.1:8080"],
            &["10.0.0.5"],
        );
        assert!(d.admit("localhost", 80, addrs(&["127.0.0.1"]), &[]).is_ok());
        assert!(d
            .admit("localhost", 80, addrs(&["93.184.215.14"]), &[])
            .is_err());
        let to_listed = vec![SocketAddr::new("127.0.0.1".parse().unwrap(), 8080)];
        assert!(d.admit("a.example.com", 8080, to_listed, &[]).is_ok());
        assert!(d
            .admit("a.example.com", 9090, addrs(&["127.0.0.1"]), &[])
            .is_err());
        let why = d
            .admit("a.example.com", 443, addrs(&["10.0.0.5"]), &[])
            .unwrap_err();
        assert!(why.ends_with("a deny-listed address"), "{why}");
        for carrier in ["64:ff9b::a00:5", "2002:a00:5::", "::ffff:0:a00:5"] {
            let why = d
                .admit("a.example.com", 443, addrs(&[carrier]), &[])
                .unwrap_err();
            assert!(why.ends_with("a deny-listed address"), "{carrier}: {why}");
        }
        let own: Vec<IpAddr> = vec!["192.168.1.7".parse().unwrap()];
        assert!(d
            .admit("a.example.com", 443, addrs(&["64:ff9b::c0a8:107"]), &own)
            .is_err());
    }

    #[test]
    fn this_machine_has_at_least_its_loopback_address() {
        assert!(local_addresses().iter().any(|ip| ip.is_loopback()));
    }
}
