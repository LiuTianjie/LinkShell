use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use rand_core::{OsRng, RngCore};

/// RFC 5389 fixed magic cookie (`0x2112A442`).
pub const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
pub const STUN_MAGIC_BYTES: [u8; 4] = STUN_MAGIC_COOKIE.to_be_bytes();
pub const STUN_BINDING_REQUEST: u16 = 0x0001;
pub const STUN_BINDING_RESPONSE: u16 = 0x0101;
pub const STUN_HEADER_LEN: usize = 20;

const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;

/// Default lightweight public STUN servers used when none are explicitly configured.
/// Includes China-direct STUN endpoints alongside Cloudflare/Google so self-hosted or
/// split-tunnel proxy (Clash/Surge) hosts discover their real domestic ISP IP as well as
/// global reflexive endpoints without burning latency in either region.
pub const DEFAULT_STUN_SERVERS: &[&str] = &[
    "stun.miwifi.com:3478",
    "stun.chat.bilibili.com:3478",
    "stun.cloudflare.com:3478",
    "stun.l.google.com:19302",
];

/// Generates a random 96-bit STUN transaction ID.
pub fn generate_transaction_id() -> [u8; 12] {
    let mut tx_id = [0u8; 12];
    OsRng.fill_bytes(&mut tx_id);
    tx_id
}

/// Builds a 28-byte RFC 5389 STUN Binding Request with `FINGERPRINT` (`0x8028`,
/// CRC-32 XOR `0x5354554e`) so servers enforcing `--fingerprint` (e.g. `coturn:4.6`) accept it.
pub fn build_binding_request(tx_id: &[u8; 12]) -> [u8; STUN_HEADER_LEN + 8] {
    let mut buf = [0u8; STUN_HEADER_LEN + 8];
    buf[0..2].copy_from_slice(&STUN_BINDING_REQUEST.to_be_bytes());
    buf[2..4].copy_from_slice(&8u16.to_be_bytes());
    buf[4..8].copy_from_slice(&STUN_MAGIC_BYTES);
    buf[8..20].copy_from_slice(tx_id);
    let fp = crate::turn::crc32_ieee(&buf[..20]) ^ crate::turn::STUN_FINGERPRINT_XOR;
    buf[20..22].copy_from_slice(&crate::turn::ATTR_FINGERPRINT.to_be_bytes());
    buf[22..24].copy_from_slice(&4u16.to_be_bytes());
    buf[24..28].copy_from_slice(&fp.to_be_bytes());
    buf
}

/// Fast-path discriminator checking RFC 5389 magic cookie and top two zero bits.
#[inline]
pub fn is_stun_packet(raw: &[u8]) -> bool {
    raw.len() >= STUN_HEADER_LEN && (raw[0] & 0xc0) == 0 && raw[4..8] == STUN_MAGIC_BYTES
}

/// Parses an RFC 5389 STUN Binding Success Response matching `expected_tx_id`,
/// preferring `XOR-MAPPED-ADDRESS` (0x0020) and falling back to `MAPPED-ADDRESS` (0x0001).
pub fn parse_binding_response(raw: &[u8], expected_tx_id: &[u8; 12]) -> Option<SocketAddr> {
    if !is_stun_packet(raw) {
        return None;
    }
    let msg_type = u16::from_be_bytes([raw[0], raw[1]]);
    if msg_type != STUN_BINDING_RESPONSE {
        return None;
    }
    let msg_len = u16::from_be_bytes([raw[2], raw[3]]) as usize;
    if raw.len() < STUN_HEADER_LEN + msg_len {
        return None;
    }
    if &raw[8..20] != expected_tx_id {
        return None;
    }

    let mut off = STUN_HEADER_LEN;
    let end = STUN_HEADER_LEN + msg_len;
    let mut mapped_fallback: Option<SocketAddr> = None;

    while off + 4 <= end {
        let attr_type = u16::from_be_bytes([raw[off], raw[off + 1]]);
        let attr_len = u16::from_be_bytes([raw[off + 2], raw[off + 3]]) as usize;
        off += 4;
        if off + attr_len > end {
            break;
        }
        let val = &raw[off..off + attr_len];
        match attr_type {
            ATTR_XOR_MAPPED_ADDRESS => {
                if let Some(addr) = parse_xor_mapped_address(val, expected_tx_id) {
                    return Some(addr);
                }
            }
            ATTR_MAPPED_ADDRESS => {
                if mapped_fallback.is_none() {
                    mapped_fallback = parse_mapped_address(val);
                }
            }
            _ => {}
        }
        // RFC 5389 attributes are padded to 4-byte boundaries.
        let padded = (attr_len + 3) & !3;
        off = off.saturating_add(padded);
    }

    mapped_fallback
}

fn parse_xor_mapped_address(val: &[u8], tx_id: &[u8; 12]) -> Option<SocketAddr> {
    if val.len() < 8 {
        return None;
    }
    let family = val[1];
    let xport = u16::from_be_bytes([val[2], val[3]]) ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    if xport == 0 {
        return None;
    }
    match family {
        0x01 if val.len() >= 8 => {
            let ip = Ipv4Addr::new(
                val[4] ^ STUN_MAGIC_BYTES[0],
                val[5] ^ STUN_MAGIC_BYTES[1],
                val[6] ^ STUN_MAGIC_BYTES[2],
                val[7] ^ STUN_MAGIC_BYTES[3],
            );
            Some(SocketAddr::new(IpAddr::V4(ip), xport))
        }
        0x02 if val.len() >= 20 => {
            let mut mask = [0u8; 16];
            mask[0..4].copy_from_slice(&STUN_MAGIC_BYTES);
            mask[4..16].copy_from_slice(tx_id);
            let mut octets = [0u8; 16];
            for i in 0..16 {
                octets[i] = val[4 + i] ^ mask[i];
            }
            Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), xport))
        }
        _ => None,
    }
}

fn parse_mapped_address(val: &[u8]) -> Option<SocketAddr> {
    if val.len() < 8 {
        return None;
    }
    let family = val[1];
    let port = u16::from_be_bytes([val[2], val[3]]);
    if port == 0 {
        return None;
    }
    match family {
        0x01 if val.len() >= 8 => {
            let ip = Ipv4Addr::new(val[4], val[5], val[6], val[7]);
            Some(SocketAddr::new(IpAddr::V4(ip), port))
        }
        0x02 if val.len() >= 20 => {
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&val[4..20]);
            Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), port))
        }
        _ => None,
    }
}

/// Normalizes a UDP STUN server entry (`stun:host:port`, `host:port`, or `host`) into `host:port`.
/// Filters out non-UDP-STUN schemes (`turn:`, `turns:`, `stuns:`) and TCP transport hints
/// case-insensitively so mixed ICE server lists never trigger bogus UDP DNS lookups.
fn normalize_stun_entry(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("turn:")
        || lower.starts_with("turns:")
        || lower.starts_with("stuns:")
        || lower.contains("transport=tcp")
    {
        return None;
    }
    let stripped = if lower.starts_with("stun:") {
        &trimmed[5..]
    } else {
        trimmed
    }
    .trim_start_matches("//");
    let stripped = stripped.split('?').next().unwrap_or(stripped).trim();
    if stripped.is_empty() {
        return None;
    }
    // Preserve bracketed IPv6 `[::1]:3478`, append default port 3478 if omitted.
    if stripped.starts_with('[') {
        if stripped.contains("]:") {
            Some(stripped.to_string())
        } else {
            Some(format!("{stripped}:3478"))
        }
    } else if stripped.contains(':') {
        Some(stripped.to_string())
    } else {
        Some(format!("{stripped}:3478"))
    }
}

/// Resolves the STUN server list from optional explicit config CSV and environment variables.
/// Returns empty vec when STUN is explicitly disabled (`""`, `"off"`, `"none"`, or `LINKSHELL_STUN=off`).
pub fn resolve_stun_server_list(explicit_csv: Option<&str>) -> Vec<String> {
    if let Some(csv) = explicit_csv {
        let t = csv.trim();
        if t.is_empty() || t.eq_ignore_ascii_case("off") || t.eq_ignore_ascii_case("none") {
            return Vec::new();
        }
        return t
            .split(',')
            .filter_map(normalize_stun_entry)
            .take(4)
            .collect();
    }

    if let Ok(env_stun) = std::env::var("LINKSHELL_STUN") {
        let t = env_stun.trim();
        if t.eq_ignore_ascii_case("off") || t.eq_ignore_ascii_case("0") || t.eq_ignore_ascii_case("false") {
            return Vec::new();
        }
    }
    if let Ok(env_ice) = std::env::var("LINKSHELL_ICE_SERVERS") {
        let t = env_ice.trim();
        if t.eq_ignore_ascii_case("off") || t.eq_ignore_ascii_case("none") {
            return Vec::new();
        }
        let parsed: Vec<String> = t
            .split(',')
            .filter_map(normalize_stun_entry)
            .take(4)
            .collect();
        if !parsed.is_empty() {
            return parsed;
        }
    }
    if let Ok(env_servers) = std::env::var("LINKSHELL_STUN_SERVERS") {
        let t = env_servers.trim();
        if t.is_empty() || t.eq_ignore_ascii_case("off") || t.eq_ignore_ascii_case("none") {
            return Vec::new();
        }
        let parsed: Vec<String> = t
            .split(',')
            .filter_map(normalize_stun_entry)
            .take(4)
            .collect();
        if !parsed.is_empty() {
            return parsed;
        }
    }

    DEFAULT_STUN_SERVERS.iter().map(|s| (*s).to_string()).collect()
}

// ---------------------------------------------------------------------------
// Global Unicast IPv6 Discovery (`2000::/3`, CGNAT bypass)
// ---------------------------------------------------------------------------

/// Returns true ONLY for globally routable unicast IPv6 addresses (`2000::/3`),
/// strictly excluding loopback (`::1`), unspecified (`::`), IPv4-mapped (`::ffff:0:0/96`),
/// link-local (`fe80::/10`), ULA (`fc00::/7`), Tailscale (`fd7a:115c:a1e0::/48`), and multicast (`ff00::/8`).
#[inline]
pub fn is_global_unicast_ipv6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    (s[0] & 0xe000) == 0x2000
}

/// Discovers local interface global unicast IPv6 (`2000::/3`) entries in pure Rust,
/// strictly filtering out deprecated, tentative, duplicated, detached, anycast, and CLAT46
/// addresses so stale ISP prefixes (e.g. macOS `en0` deprecated autoconf addresses) are never
/// advertised or treated as active LAN prefixes.
#[cfg(unix)]
#[derive(Debug, Clone, Copy)]
struct LocalIpv6Entry {
    ip: Ipv6Addr,
    is_virtual: bool,
    is_temporary: bool,
}

#[cfg(unix)]
fn is_virtual_ipv6_iface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("utun")
        || lower.starts_with("awdl")
        || lower.starts_with("llw")
        || lower.starts_with("anpi")
        || lower.starts_with("bridge")
        || lower.starts_with("ipsec")
        || lower.starts_with("gif")
        || lower.starts_with("stf")
        || lower.starts_with("tun")
        || lower.starts_with("tap")
        || lower.starts_with("wg")
        || lower.starts_with("tailscale")
        || lower.starts_with("docker")
        || lower.starts_with("veth")
        || lower.starts_with("br-")
        || lower.starts_with("virbr")
}

/// Pure parser for Linux/Android `/proc/net/if_inet6`, excluding deprecated/tentative/DAD-failed
/// addresses (`IFA_F_DEPRECATED=0x20`, `IFA_F_TENTATIVE=0x40`, `IFA_F_DADFAILED=0x08`).
#[cfg(any(target_os = "linux", target_os = "android", test))]
fn parse_proc_if_inet6(content: &str) -> Vec<(Ipv6Addr, bool, bool)> {
    const IFA_F_TEMPORARY: u32 = 0x01;
    const IFA_F_DADFAILED: u32 = 0x08;
    const IFA_F_DEPRECATED: u32 = 0x20;
    const IFA_F_TENTATIVE: u32 = 0x40;
    const IFA_F_UNUSABLE: u32 = IFA_F_DEPRECATED | IFA_F_TENTATIVE | IFA_F_DADFAILED;

    let mut out = Vec::new();
    for line in content.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 6 || cols[0].len() != 32 {
            continue;
        }
        let Ok(flags) = u32::from_str_radix(cols[4], 16) else {
            continue;
        };
        if (flags & IFA_F_UNUSABLE) != 0 {
            continue;
        }
        let iface = cols[5];
        if iface == "lo" {
            continue;
        }
        let mut bytes = [0u8; 16];
        let mut ok = true;
        for i in 0..16 {
            match u8::from_str_radix(&cols[0][i * 2..i * 2 + 2], 16) {
                Ok(b) => bytes[i] = b,
                Err(_) => {
                    ok = false;
                    break;
                }
            }
        }
        if !ok {
            continue;
        }
        let ip = Ipv6Addr::from(bytes);
        if !is_global_unicast_ipv6(ip) {
            continue;
        }
        let is_virtual = iface.to_ascii_lowercase().starts_with("tun")
            || iface.to_ascii_lowercase().starts_with("tap")
            || iface.to_ascii_lowercase().starts_with("wg")
            || iface.to_ascii_lowercase().starts_with("tailscale")
            || iface.to_ascii_lowercase().starts_with("docker")
            || iface.to_ascii_lowercase().starts_with("veth")
            || iface.to_ascii_lowercase().starts_with("br-")
            || iface.to_ascii_lowercase().starts_with("virbr");
        let is_temp = (flags & IFA_F_TEMPORARY) != 0;
        out.push((ip, is_virtual, is_temp));
    }
    out
}

#[cfg(unix)]
fn discover_local_global_ipv6_entries() -> Vec<LocalIpv6Entry> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        if let Ok(content) = std::fs::read_to_string("/proc/net/if_inet6") {
            let parsed = parse_proc_if_inet6(&content);
            let mut entries: Vec<LocalIpv6Entry> = Vec::new();
            for (ip, is_virtual, is_temporary) in parsed {
                if !entries.iter().any(|e| e.ip == ip) {
                    entries.push(LocalIpv6Entry {
                        ip,
                        is_virtual,
                        is_temporary,
                    });
                }
            }
            entries.sort_by_key(|e| (e.is_virtual, !e.is_temporary));
            return entries;
        }
    }

    #[cfg(target_vendor = "apple")]
    const AF_INET6: u16 = 30;
    #[cfg(not(target_vendor = "apple"))]
    const AF_INET6: u16 = 10;
    const IFF_UP: u32 = 0x1;
    const IFF_LOOPBACK: u32 = 0x8;

    #[repr(C)]
    struct IfAddrs {
        ifa_next: *mut IfAddrs,
        ifa_name: *mut core::ffi::c_char,
        ifa_flags: u32,
        ifa_addr: *mut core::ffi::c_void,
        ifa_netmask: *mut core::ffi::c_void,
        ifa_dstaddr: *mut core::ffi::c_void,
        ifa_data: *mut core::ffi::c_void,
    }

    #[cfg(target_vendor = "apple")]
    #[repr(C)]
    struct SockAddrHdr {
        sa_len: u8,
        sa_family: u8,
    }
    #[cfg(not(target_vendor = "apple"))]
    #[repr(C)]
    struct SockAddrHdr {
        sa_family: u16,
    }

    #[cfg(target_vendor = "apple")]
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SockAddrIn6 {
        sin6_len: u8,
        sin6_family: u8,
        sin6_port: u16,
        sin6_flowinfo: u32,
        sin6_addr: [u8; 16],
        sin6_scope_id: u32,
    }
    #[cfg(not(target_vendor = "apple"))]
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SockAddrIn6 {
        sin6_family: u16,
        sin6_port: u16,
        sin6_flowinfo: u32,
        sin6_addr: [u8; 16],
        sin6_scope_id: u32,
    }

    extern "C" {
        fn getifaddrs(ifap: *mut *mut IfAddrs) -> i32;
        fn freeifaddrs(ifa: *mut IfAddrs);
    }

    #[cfg(all(target_vendor = "apple", target_pointer_width = "64"))]
    let flag_sock: i32 = {
        const SOCK_DGRAM: i32 = 2;
        extern "C" {
            fn socket(domain: i32, ty: i32, protocol: i32) -> i32;
        }
        unsafe { socket(AF_INET6 as i32, SOCK_DGRAM, 0) }
    };

    let mut head: *mut IfAddrs = std::ptr::null_mut();
    let mut entries: Vec<LocalIpv6Entry> = Vec::new();
    unsafe {
        if getifaddrs(&mut head) == 0 && !head.is_null() {
            let mut cur = head;
            while !cur.is_null() {
                let ifa = &*cur;
                if (ifa.ifa_flags & IFF_UP) != 0
                    && (ifa.ifa_flags & IFF_LOOPBACK) == 0
                    && !ifa.ifa_addr.is_null()
                {
                    let hdr = &*(ifa.ifa_addr as *const SockAddrHdr);
                    let family = hdr.sa_family as u16;
                    if family == AF_INET6 {
                        let sin6 = &*(ifa.ifa_addr as *const SockAddrIn6);
                        let ip = Ipv6Addr::from(sin6.sin6_addr);
                        if is_global_unicast_ipv6(ip) && !entries.iter().any(|e| e.ip == ip) {
                            let iface_name = if !ifa.ifa_name.is_null() {
                                std::ffi::CStr::from_ptr(ifa.ifa_name)
                                    .to_str()
                                    .unwrap_or("")
                            } else {
                                ""
                            };
                            #[cfg(all(target_vendor = "apple", target_pointer_width = "64"))]
                            let (unusable, is_temporary) = if flag_sock >= 0 && !ifa.ifa_name.is_null() {
                                // Verified against Apple SDK <netinet6/in6_var.h>:
                                // sizeof(struct in6_ifreq) == 288, offsetof(ifr_ifru) == 16,
                                // SIOCGIFAFLAG_IN6 = _IOWR('i', 73, struct in6_ifreq) = 0xc1206949.
                                const SIOCGIFAFLAG_IN6: core::ffi::c_ulong = 0xc120_6949;
                                const IN6_IFF_ANYCAST: i32 = 0x0001;
                                const IN6_IFF_TENTATIVE: i32 = 0x0002;
                                const IN6_IFF_DUPLICATED: i32 = 0x0004;
                                const IN6_IFF_DETACHED: i32 = 0x0008;
                                const IN6_IFF_DEPRECATED: i32 = 0x0010;
                                const IN6_IFF_TEMPORARY: i32 = 0x0080;
                                const IN6_IFF_CLAT46: i32 = 0x1000;
                                const IN6_IFF_UNUSABLE: i32 = IN6_IFF_ANYCAST
                                    | IN6_IFF_TENTATIVE
                                    | IN6_IFF_DUPLICATED
                                    | IN6_IFF_DETACHED
                                    | IN6_IFF_DEPRECATED
                                    | IN6_IFF_CLAT46;
                                extern "C" {
                                    fn ioctl(
                                        fd: i32,
                                        request: core::ffi::c_ulong,
                                        ...
                                    ) -> i32;
                                }
                                #[repr(C, align(8))]
                                struct In6IfreqBuf([u8; 288]);
                                let mut req = In6IfreqBuf([0u8; 288]);
                                let name_bytes = iface_name.as_bytes();
                                let copy_len = name_bytes.len().min(15);
                                req.0[..copy_len].copy_from_slice(&name_bytes[..copy_len]);
                                std::ptr::copy_nonoverlapping(
                                    (sin6 as *const SockAddrIn6).cast::<u8>(),
                                    req.0.as_mut_ptr().add(16),
                                    std::mem::size_of::<SockAddrIn6>(),
                                );
                                if ioctl(flag_sock, SIOCGIFAFLAG_IN6, req.0.as_mut_ptr()) == 0 {
                                    let flags6 = i32::from_ne_bytes([
                                        req.0[16], req.0[17], req.0[18], req.0[19],
                                    ]);
                                    (
                                        (flags6 & IN6_IFF_UNUSABLE) != 0,
                                        (flags6 & IN6_IFF_TEMPORARY) != 0,
                                    )
                                } else {
                                    (false, false)
                                }
                            } else {
                                (false, false)
                            };
                            #[cfg(not(all(target_vendor = "apple", target_pointer_width = "64")))]
                            let (unusable, is_temporary) = (false, false);

                            if !unusable {
                                entries.push(LocalIpv6Entry {
                                    ip,
                                    is_virtual: is_virtual_ipv6_iface(iface_name),
                                    is_temporary,
                                });
                            }
                        }
                    }
                }
                cur = ifa.ifa_next;
            }
            freeifaddrs(head);
        }
    }

    #[cfg(all(target_vendor = "apple", target_pointer_width = "64"))]
    if flag_sock >= 0 {
        extern "C" {
            fn close(fd: i32) -> i32;
        }
        unsafe {
            let _ = close(flag_sock);
        }
    }

    // Prefer physical interfaces (`en*`, `pdp_ip*`) ahead of virtual tunnels (`utun*`), and
    // active temporary outbound-source IPv6 ahead of secured so the real outbound peer IP
    // is always included first.
    entries.sort_by_key(|e| (e.is_virtual, !e.is_temporary));
    entries
}

/// Discovers local interface global unicast IPv6 (`2000::/3`) addresses in pure Rust via
/// `getifaddrs` + `SIOCGIFAFLAG_IN6` (Apple) or `/proc/net/if_inet6` (Linux/Android),
/// strictly excluding deprecated/tentative/duplicated/detached addresses, returning up to 2.
/// On Windows, IPv6 addresses are accepted from `EngineConfig::advertised_ips` (`local_ips_csv`).
#[cfg(unix)]
pub fn discover_local_global_ipv6_addrs() -> Vec<Ipv6Addr> {
    discover_local_global_ipv6_entries()
        .into_iter()
        .take(2)
        .map(|e| e.ip)
        .collect()
}

/// Returns deduplicated `/64` prefixes (`segments()[0..4]`) of all active (non-deprecated,
/// non-loopback, non-virtual) local Global Unicast IPv6 interfaces so peer Global IPv6 endpoints
/// on the exact same home/office LAN `/64` classify as Tier 0 on-link LAN instead of WAN.
#[cfg(unix)]
pub fn discover_local_ipv6_lan_prefixes() -> Vec<[u16; 4]> {
    let mut prefixes: Vec<[u16; 4]> = Vec::new();
    for entry in discover_local_global_ipv6_entries() {
        if entry.is_virtual {
            continue;
        }
        let s = entry.ip.segments();
        let p = [s[0], s[1], s[2], s[3]];
        if !prefixes.contains(&p) {
            prefixes.push(p);
        }
    }
    prefixes
}

/// Discovers the OS-preferred outbound Global Unicast IPv6 (`2000::/3`) source addresses
/// via zero-packet UDP route probes (RFC 6724 source selection automatically avoids
/// deprecated/tentative addresses on Windows and other non-Unix platforms).
#[cfg(any(not(unix), test))]
fn discover_routed_global_ipv6_addrs() -> Vec<Ipv6Addr> {
    let mut out = Vec::new();
    for target in ["[2606:4700:4700::1111]:80", "[2001:4860:4860::8888]:80"] {
        if let Ok(sock) = std::net::UdpSocket::bind("[::]:0") {
            if sock.connect(target).is_ok() {
                if let Ok(SocketAddr::V6(v6)) = sock.local_addr() {
                    let ip = *v6.ip();
                    if is_global_unicast_ipv6(ip) && !out.contains(&ip) {
                        out.push(ip);
                    }
                }
            }
        }
    }
    out
}

#[cfg(not(unix))]
pub fn discover_local_global_ipv6_addrs() -> Vec<Ipv6Addr> {
    discover_routed_global_ipv6_addrs()
}

#[cfg(not(unix))]
pub fn discover_local_ipv6_lan_prefixes() -> Vec<[u16; 4]> {
    let mut prefixes = Vec::new();
    for ip in discover_local_global_ipv6_addrs() {
        let s = ip.segments();
        let p = [s[0], s[1], s[2], s[3]];
        if !prefixes.contains(&p) {
            prefixes.push(p);
        }
    }
    prefixes
}

fn is_usable_local_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    if ip.is_loopback() || ip.is_unspecified() || ip.is_link_local() || ip.is_multicast() || ip.is_broadcast() {
        return false;
    }
    // Exclude RFC 2544 benchmark / Clash & Surge Fake-IP range (198.18.0.0/15).
    if o[0] == 198 && (o[1] == 18 || o[1] == 19) {
        return false;
    }
    true
}

fn is_rfc1918_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168)
}

/// Discovers active local non-loopback IPv4 addresses so mid-session network switches
/// (e.g. leaving hotel AP-isolated Wi-Fi for home LAN) can advertise fresh direct candidates.
#[cfg(unix)]
pub fn discover_local_ipv4_addrs() -> Vec<Ipv4Addr> {
    const AF_INET: u16 = 2;
    const IFF_UP: u32 = 0x1;
    const IFF_LOOPBACK: u32 = 0x8;

    #[repr(C)]
    struct IfAddrs {
        ifa_next: *mut IfAddrs,
        ifa_name: *mut core::ffi::c_char,
        ifa_flags: u32,
        ifa_addr: *mut core::ffi::c_void,
        ifa_netmask: *mut core::ffi::c_void,
        ifa_dstaddr: *mut core::ffi::c_void,
        ifa_data: *mut core::ffi::c_void,
    }

    #[cfg(target_vendor = "apple")]
    #[repr(C)]
    struct SockAddrHdr {
        sa_len: u8,
        sa_family: u8,
    }
    #[cfg(not(target_vendor = "apple"))]
    #[repr(C)]
    struct SockAddrHdr {
        sa_family: u16,
    }

    #[cfg(target_vendor = "apple")]
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SockAddrIn {
        sin_len: u8,
        sin_family: u8,
        sin_port: u16,
        sin_addr: [u8; 4],
        sin_zero: [u8; 8],
    }
    #[cfg(not(target_vendor = "apple"))]
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SockAddrIn {
        sin_family: u16,
        sin_port: u16,
        sin_addr: [u8; 4],
        sin_zero: [u8; 8],
    }

    extern "C" {
        fn getifaddrs(ifap: *mut *mut IfAddrs) -> i32;
        fn freeifaddrs(ifa: *mut IfAddrs);
    }

    let mut head: *mut IfAddrs = std::ptr::null_mut();
    let mut entries: Vec<(Ipv4Addr, bool)> = Vec::new();
    unsafe {
        if getifaddrs(&mut head) == 0 && !head.is_null() {
            let mut cur = head;
            while !cur.is_null() {
                let ifa = &*cur;
                if (ifa.ifa_flags & IFF_UP) != 0
                    && (ifa.ifa_flags & IFF_LOOPBACK) == 0
                    && !ifa.ifa_addr.is_null()
                {
                    let hdr = &*(ifa.ifa_addr as *const SockAddrHdr);
                    if (hdr.sa_family as u16) == AF_INET {
                        let sin = &*(ifa.ifa_addr as *const SockAddrIn);
                        let ip = Ipv4Addr::from(sin.sin_addr);
                        if is_usable_local_ipv4(ip) {
                            let name = if !ifa.ifa_name.is_null() {
                                std::ffi::CStr::from_ptr(ifa.ifa_name)
                                    .to_string_lossy()
                                    .to_ascii_lowercase()
                            } else {
                                String::new()
                            };
                            let is_virtual = name.starts_with("docker")
                                || name.starts_with("br-")
                                || name.starts_with("virbr")
                                || name.starts_with("veth")
                                || name.starts_with("awdl")
                                || name.starts_with("llw")
                                || name.starts_with("bridge");
                            if !is_virtual && !entries.iter().any(|(e, _)| *e == ip) {
                                entries.push((ip, is_rfc1918_v4(ip)));
                            }
                        }
                    }
                }
                cur = ifa.ifa_next;
            }
            freeifaddrs(head);
        }
    }
    entries.sort_by_key(|(_, is_lan)| !*is_lan);
    entries.into_iter().take(4).map(|(ip, _)| ip).collect()
}

#[cfg(not(unix))]
pub fn discover_local_ipv4_addrs() -> Vec<Ipv4Addr> {
    let mut out = Vec::new();
    for target in ["1.1.1.1:80", "8.8.8.8:80"] {
        if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
                    let ip = *v4.ip();
                    if is_usable_local_ipv4(ip) && !out.contains(&ip) {
                        out.push(ip);
                    }
                }
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Dual-STUN Port-Stride Prediction (linear symmetric NAT, <= 12 ports, NO spraying)
// ---------------------------------------------------------------------------

/// Strict cap on predicted ports (never > 16; NO 256-port birthday spraying).
pub const MAX_PREDICTED_PORTS: usize = 12;
pub const MAX_LINEAR_STRIDE: i32 = 32;

/// Given two STUN reflexive responses from distinct STUN servers on the SAME local UDP socket,
/// detects linear-stride symmetric NAT (`ip1 == ip2`, `0 < |port2 - port1| <= 32`) and predicts
/// up to `MAX_PREDICTED_PORTS` (12) candidate endpoints (`port2 + k * delta` for `k = 1..=10`,
/// plus `±1` fallback around `port2 + delta`).
pub fn predict_symmetric_stride_ports(first: SocketAddr, second: SocketAddr) -> Vec<SocketAddr> {
    if first.ip() != second.ip() || first.port() == second.port() {
        return Vec::new();
    }
    let delta = (second.port() as i32) - (first.port() as i32);
    if delta == 0 || delta.abs() > MAX_LINEAR_STRIDE {
        return Vec::new();
    }

    let ip = second.ip();
    let p1 = first.port();
    let p2 = second.port();
    let mut ports: Vec<u16> = Vec::with_capacity(MAX_PREDICTED_PORTS);

    let mut push_port = |cand: i32| {
        if ports.len() >= MAX_PREDICTED_PORTS {
            return;
        }
        if (1024..=65535).contains(&cand) {
            let p = cand as u16;
            if p != p1 && p != p2 && !ports.contains(&p) {
                ports.push(p);
            }
        }
    };

    for k in 1..=10i32 {
        push_port((p2 as i32) + k * delta);
    }
    // ±1 fallback around the immediate next expected port (`port2 + delta`) and `port2`.
    let next_expected = (p2 as i32) + delta;
    push_port(next_expected + 1);
    push_port(next_expected - 1);
    push_port((p2 as i32) + 1);
    push_port((p2 as i32) - 1);

    ports
        .into_iter()
        .map(|port| SocketAddr::new(ip, port))
        .collect()
}

#[derive(Debug, Clone)]
pub struct DualStunResult {
    pub reflexive: SocketAddr,
    pub predicted: Vec<SocketAddr>,
    pub all_complete: bool,
}

/// Tracks up to 4 IPv4 STUN probes (for China + Global dual-server linear-stride symmetric NAT
/// detection even behind split-tunnel proxies) and up to 2 IPv6 STUN probes on the shared media UDP socket.
#[derive(Debug, Clone)]
pub struct DualStunTracker {
    pub v4_tx_ids: [[u8; 12]; 4],
    pub v6_tx_ids: [[u8; 12]; 2],
    v4_samples: [Option<(SocketAddr, SocketAddr)>; 4],
    v6_samples: [Option<SocketAddr>; 2],
    expected_v4_probes: usize,
    expected_v6_probes: usize,
    predicted_emitted: bool,
}

impl DualStunTracker {
    pub fn new(expected_v4_probes: usize) -> Self {
        Self {
            v4_tx_ids: [
                generate_transaction_id(),
                generate_transaction_id(),
                generate_transaction_id(),
                generate_transaction_id(),
            ],
            v6_tx_ids: [generate_transaction_id(), generate_transaction_id()],
            v4_samples: [None, None, None, None],
            v6_samples: [None, None],
            expected_v4_probes: expected_v4_probes.min(2),
            expected_v6_probes: 0,
            predicted_emitted: false,
        }
    }

    pub fn set_expected_probes(&mut self, v4_count: usize, v6_count: usize) {
        self.expected_v4_probes = v4_count.min(2);
        self.expected_v6_probes = v6_count.min(2);
    }

    pub fn is_complete(&self) -> bool {
        if self.expected_v4_probes > 0 {
            let v4_got = self.v4_samples.iter().filter(|s| s.is_some()).count();
            v4_got >= self.expected_v4_probes
        } else if self.expected_v6_probes > 0 {
            self.v6_samples.iter().any(|s| s.is_some())
        } else {
            true
        }
    }

    pub fn on_response(&mut self, from_server: SocketAddr, raw: &[u8]) -> Option<DualStunResult> {
        for slot in 0..4 {
            if let Some(reflexive) = parse_binding_response(raw, &self.v4_tx_ids[slot]) {
                self.v4_samples[slot] = Some((from_server, reflexive));
                let mut predicted = Vec::new();
                if !self.predicted_emitted {
                    // Strictly pair Wave-1 (t=0ms: slots 0, 2) -> Wave-2 (t=+12ms: slots 1, 3),
                    // prioritizing same-region pairs (0,1)/(2,3) before cross-region (0,3)/(2,1),
                    // so linear stride sign (`port_wave2 - port_wave1`) is always deterministic
                    // and never inverted when slot 0 times out or split-tunnel proxies diverge.
                    const WAVE_ORDERED_PAIRS: [(usize, usize); 4] =
                        [(0, 1), (2, 3), (0, 3), (2, 1)];
                    for (i, j) in WAVE_ORDERED_PAIRS {
                        if let (Some((srv_a, ref_a)), Some((srv_b, ref_b))) =
                            (self.v4_samples[i], self.v4_samples[j])
                        {
                            if srv_a != srv_b && ref_a.ip() == ref_b.ip() {
                                predicted = predict_symmetric_stride_ports(ref_a, ref_b);
                                self.predicted_emitted = true;
                                break;
                            }
                        }
                    }
                }
                return Some(DualStunResult {
                    reflexive,
                    predicted,
                    all_complete: self.is_complete(),
                });
            }
        }
        for slot in 0..2 {
            if let Some(reflexive) = parse_binding_response(raw, &self.v6_tx_ids[slot]) {
                self.v6_samples[slot] = Some(reflexive);
                return Some(DualStunResult {
                    reflexive,
                    predicted: Vec::new(),
                    all_complete: self.is_complete(),
                });
            }
        }
        None
    }
}

/// Builds a synthetic RFC 5389 Binding Success Response containing `XOR-MAPPED-ADDRESS`
/// (used by unit/integration tests to verify real UDP STUN discovery without internet access).
#[cfg(test)]
pub fn build_xor_mapped_response(tx_id: &[u8; 12], mapped: SocketAddr) -> Vec<u8> {
    let mut out = Vec::with_capacity(44);
    out.extend_from_slice(&STUN_BINDING_RESPONSE.to_be_bytes());
    let attr_len: u16 = match mapped.ip() {
        IpAddr::V4(_) => 8,
        IpAddr::V6(_) => 20,
    };
    let msg_len: u16 = 4 + attr_len;
    out.extend_from_slice(&msg_len.to_be_bytes());
    out.extend_from_slice(&STUN_MAGIC_BYTES);
    out.extend_from_slice(tx_id);

    out.extend_from_slice(&ATTR_XOR_MAPPED_ADDRESS.to_be_bytes());
    out.extend_from_slice(&attr_len.to_be_bytes());
    out.push(0);
    let xport = mapped.port() ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    match mapped.ip() {
        IpAddr::V4(v4) => {
            out.push(0x01);
            out.extend_from_slice(&xport.to_be_bytes());
            let o = v4.octets();
            for i in 0..4 {
                out.push(o[i] ^ STUN_MAGIC_BYTES[i]);
            }
        }
        IpAddr::V6(v6) => {
            out.push(0x02);
            out.extend_from_slice(&xport.to_be_bytes());
            let o = v6.octets();
            let mut mask = [0u8; 16];
            mask[0..4].copy_from_slice(&STUN_MAGIC_BYTES);
            mask[4..16].copy_from_slice(tx_id);
            for i in 0..16 {
                out.push(o[i] ^ mask[i]);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stun_binding_request_and_xor_mapped_v4_v6_roundtrip() {
        let tx_id = generate_transaction_id();
        let req = build_binding_request(&tx_id);
        assert!(is_stun_packet(&req));
        assert_eq!(&req[0..2], &[0x00, 0x01]);
        assert_eq!(&req[4..8], &STUN_MAGIC_BYTES);
        assert_eq!(&req[8..20], &tx_id);

        let v4_addr: SocketAddr = "203.0.113.42:54321".parse().unwrap();
        let resp_v4 = build_xor_mapped_response(&tx_id, v4_addr);
        assert_eq!(parse_binding_response(&resp_v4, &tx_id), Some(v4_addr));

        // Wrong transaction ID must be rejected.
        let mut wrong_tx = tx_id;
        wrong_tx[0] ^= 0xff;
        assert_eq!(parse_binding_response(&resp_v4, &wrong_tx), None);

        let v6_addr: SocketAddr = "[2001:db8:85a3::8a2e:370:7334]:41234".parse().unwrap();
        let resp_v6 = build_xor_mapped_response(&tx_id, v6_addr);
        assert_eq!(parse_binding_response(&resp_v6, &tx_id), Some(v6_addr));

        // LSU2 media packets must never be misclassified as STUN.
        assert!(!is_stun_packet(b"LSU2\x01\x03\x00\x00\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00\x00\x01"));
    }

    #[test]
    fn stun_server_csv_parsing_and_disable() {
        assert!(resolve_stun_server_list(Some("off")).is_empty());
        assert!(resolve_stun_server_list(Some("")).is_empty());
        assert_eq!(
            resolve_stun_server_list(Some("stun:stun.example.com:3478, stun2.example.com")),
            vec![
                "stun.example.com:3478".to_string(),
                "stun2.example.com:3478".to_string()
            ]
        );
        // Case-insensitive filtering of turn:/turns:/stuns: and TCP transport hints.
        assert_eq!(
            resolve_stun_server_list(Some(
                "turn:relay.example.com:3478, TURNS:relay2.example.com:5349, TURN:relay3.example.com:3478, stuns:tls.example.com:5349, STUNS:tls2.example.com:5349, stun:tcp.example.com:3478?transport=tcp, Stun:good.example.com:19302?transport=udp, STUN://[2001:db8::1]"
            )),
            vec![
                "good.example.com:19302".to_string(),
                "[2001:db8::1]:3478".to_string()
            ]
        );
    }

    #[test]
    fn global_unicast_ipv6_filtering_strictly_excludes_local_ula_tailscale() {
        // Global unicast (2000::/3)
        assert!(is_global_unicast_ipv6("2001:4860:4860::8888".parse().unwrap()));
        assert!(is_global_unicast_ipv6("2408:8207:1234::1".parse().unwrap()));
        assert!(is_global_unicast_ipv6("2606:4700:4700::1111".parse().unwrap()));
        assert!(is_global_unicast_ipv6("3fff::1".parse().unwrap()));

        // Excluded: unspecified, loopback, link-local, ULA, Tailscale, IPv4-mapped, multicast
        assert!(!is_global_unicast_ipv6("::".parse().unwrap()));
        assert!(!is_global_unicast_ipv6("::1".parse().unwrap()));
        assert!(!is_global_unicast_ipv6("fe80::1".parse().unwrap()));
        assert!(!is_global_unicast_ipv6("fc00::1".parse().unwrap()));
        assert!(!is_global_unicast_ipv6("fd12:3456:789a::1".parse().unwrap()));
        assert!(!is_global_unicast_ipv6("fd7a:115c:a1e0::ab12:3456".parse().unwrap()));
        assert!(!is_global_unicast_ipv6("::ffff:192.168.1.10".parse().unwrap()));
        assert!(!is_global_unicast_ipv6("ff02::1".parse().unwrap()));
    }

    #[test]
    fn dual_stun_linear_stride_prediction_supports_plus1_plus2_plus4_and_caps_count() {
        // +1 stride
        let p1 = predict_symmetric_stride_ports(
            "203.0.113.10:40000".parse().unwrap(),
            "203.0.113.10:40001".parse().unwrap(),
        );
        assert!(!p1.is_empty() && p1.len() <= MAX_PREDICTED_PORTS);
        assert_eq!(p1[0].port(), 40002);
        assert_eq!(p1[9].port(), 40011);

        // +2 stride (with ±1 fallback around 40004)
        let p2 = predict_symmetric_stride_ports(
            "203.0.113.10:40000".parse().unwrap(),
            "203.0.113.10:40002".parse().unwrap(),
        );
        assert_eq!(p2.len(), 12);
        assert_eq!(p2[0].port(), 40004);
        assert_eq!(p2[1].port(), 40006);
        assert!(p2.iter().any(|a| a.port() == 40005));
        assert!(p2.iter().any(|a| a.port() == 40003));

        // +4 stride
        let p4 = predict_symmetric_stride_ports(
            "203.0.113.10:50000".parse().unwrap(),
            "203.0.113.10:50004".parse().unwrap(),
        );
        assert_eq!(p4.len(), 12);
        assert_eq!(p4[0].port(), 50008);
        assert_eq!(p4[4].port(), 50024);

        // Cone NAT (same port) -> no predictions
        assert!(predict_symmetric_stride_ports(
            "203.0.113.10:40000".parse().unwrap(),
            "203.0.113.10:40000".parse().unwrap(),
        )
        .is_empty());

        // Random/non-linear stride (> 32) -> no predictions (NO 256-port spraying!)
        assert!(predict_symmetric_stride_ports(
            "203.0.113.10:40000".parse().unwrap(),
            "203.0.113.10:40500".parse().unwrap(),
        )
        .is_empty());

        // Different external IPs -> no predictions
        assert!(predict_symmetric_stride_ports(
            "203.0.113.10:40000".parse().unwrap(),
            "203.0.113.11:40002".parse().unwrap(),
        )
        .is_empty());

        // Full DualStunTracker flow
        let mut tracker = DualStunTracker::new(2);
        let r0 = build_xor_mapped_response(
            &tracker.v4_tx_ids[0],
            "203.0.113.55:45000".parse().unwrap(),
        );
        let res0 = tracker
            .on_response("198.51.100.1:3478".parse().unwrap(), &r0)
            .unwrap();
        assert!(!res0.all_complete);
        assert!(res0.predicted.is_empty());

        let r1 = build_xor_mapped_response(
            &tracker.v4_tx_ids[1],
            "203.0.113.55:45002".parse().unwrap(),
        );
        let res1 = tracker
            .on_response("198.51.100.2:19302".parse().unwrap(), &r1)
            .unwrap();
        assert!(res1.all_complete);
        assert_eq!(res1.predicted.len(), 12);
        assert_eq!(res1.predicted[0], "203.0.113.55:45004".parse().unwrap());

        // IPv6-only STUN completes on first v6 response without burning full 200ms budget.
        let mut v6_only = DualStunTracker::new(0);
        v6_only.set_expected_probes(0, 1);
        let r6 = build_xor_mapped_response(
            &v6_only.v6_tx_ids[0],
            "[2001:4860:4860::8888]:41234".parse().unwrap(),
        );
        let res6 = v6_only
            .on_response("[2001:4860:4860::1]:3478".parse().unwrap(), &r6)
            .unwrap();
        assert!(res6.all_complete);

        // China-direct STUN defaults come ahead of Cloudflare/Google, and split-tunnel proxy
        // response on slot 2 does NOT break domestic linear-stride detection on slots 0 & 1.
        assert_eq!(DEFAULT_STUN_SERVERS[0], "stun.miwifi.com:3478");
        assert_eq!(DEFAULT_STUN_SERVERS[1], "stun.chat.bilibili.com:3478");
        assert_eq!(DEFAULT_STUN_SERVERS[2], "stun.cloudflare.com:3478");
        assert_eq!(DEFAULT_STUN_SERVERS[3], "stun.l.google.com:19302");

        let mut split = DualStunTracker::new(2);
        let dom0 = build_xor_mapped_response(
            &split.v4_tx_ids[0],
            "183.221.18.51:41000".parse().unwrap(),
        );
        let proxy2 = build_xor_mapped_response(
            &split.v4_tx_ids[2],
            "34.1.139.127:55555".parse().unwrap(),
        );
        let dom1 = build_xor_mapped_response(
            &split.v4_tx_ids[1],
            "183.221.18.51:41002".parse().unwrap(),
        );
        assert!(split
            .on_response("198.51.100.1:3478".parse().unwrap(), &dom0)
            .unwrap()
            .predicted
            .is_empty());
        assert!(split
            .on_response("198.51.100.3:3478".parse().unwrap(), &proxy2)
            .unwrap()
            .predicted
            .is_empty());
        let dom_res = split
            .on_response("198.51.100.2:3478".parse().unwrap(), &dom1)
            .unwrap();
        assert_eq!(dom_res.predicted.len(), 12);
        assert_eq!(
            dom_res.predicted[0],
            "183.221.18.51:41004".parse().unwrap()
        );

        // Wave-1 slot 2 (t=0ms) + Wave-2 slot 1 (t=+12ms) must preserve forward +stride (never inverted!).
        let mut cross_wave = DualStunTracker::new(2);
        let w1_slot2 = build_xor_mapped_response(
            &cross_wave.v4_tx_ids[2],
            "203.0.113.77:43000".parse().unwrap(),
        );
        let w2_slot1 = build_xor_mapped_response(
            &cross_wave.v4_tx_ids[1],
            "203.0.113.77:43002".parse().unwrap(),
        );
        assert!(cross_wave
            .on_response("198.51.100.3:3478".parse().unwrap(), &w1_slot2)
            .unwrap()
            .predicted
            .is_empty());
        let cw_res = cross_wave
            .on_response("198.51.100.2:3478".parse().unwrap(), &w2_slot1)
            .unwrap();
        assert_eq!(cw_res.predicted[0], "203.0.113.77:43004".parse().unwrap());
    }

    #[test]
    fn proc_if_inet6_filters_deprecated_tentative_dadfailed_and_ranks_physical_first() {
        // Simulates a host with 2 deprecated old-prefix addresses, 1 tentative, 1 DAD-failed,
        // 1 link-local, 1 loopback, 1 VPN tun global IPv6, and 2 active physical en0 addresses.
        let sample = "\
00000000000000000000000000000001 01 80 10 80 lo\n\
fe800000000000001823c58987c9ed56 02 40 20 80 en0\n\
24098a620e42fe000878e050fc9a81ba 02 40 00 20 en0\n\
24098a620e42fe00c81588000d1be299 02 40 00 21 en0\n\
24098a620e42e4f00000000000000001 02 40 00 40 en0\n\
24098a620e42e4f00000000000000002 02 40 00 08 en0\n\
24098a620e42cafe0000000000000009 03 40 00 00 tun0\n\
24098a620e42e4f0101be852b8fb8798 02 40 00 80 en0\n\
24098a620e42e4f0485026a3cecb72ad 02 40 00 01 en0\n";
        let mut parsed = parse_proc_if_inet6(sample);
        parsed.sort_by_key(|&(_, is_virtual, is_temp)| (is_virtual, !is_temp));
        let ips: Vec<Ipv6Addr> = parsed.iter().map(|&(ip, _, _)| ip).collect();
        assert_eq!(ips.len(), 3, "deprecated/tentative/dadfailed/link-local/loopback must be filtered");
        assert_eq!(ips[0], "2409:8a62:e42:e4f0:4850:26a3:cecb:72ad".parse::<Ipv6Addr>().unwrap());
        assert_eq!(ips[1], "2409:8a62:e42:e4f0:101b:e852:b8fb:8798".parse::<Ipv6Addr>().unwrap());
        assert_eq!(ips[2], "2409:8a62:e42:cafe::9".parse::<Ipv6Addr>().unwrap());
        // Physical non-virtual LAN prefix must exclude `fe00` (deprecated) and `cafe` (tun0).
        let lan_prefixes: Vec<[u16; 4]> = parsed
            .iter()
            .filter(|&&(_, is_virtual, _)| !is_virtual)
            .map(|&(ip, _, _)| {
                let s = ip.segments();
                [s[0], s[1], s[2], s[3]]
            })
            .collect();
        assert!(lan_prefixes.iter().all(|&p| p == [0x2409, 0x8a62, 0x0e42, 0xe4f0]));
    }

    #[test]
    fn discover_local_global_ipv6_addrs_and_prefixes_exclude_deprecated() {
        let addrs = discover_local_global_ipv6_addrs();
        let prefixes = discover_local_ipv6_lan_prefixes();
        assert!(addrs.len() <= 2);
        for ip in &addrs {
            assert!(is_global_unicast_ipv6(*ip));
        }
        // On Apple 64-bit hosts, verify via SIOCGIFAFLAG_IN6 that NO returned address is deprecated.
        #[cfg(all(target_vendor = "apple", target_pointer_width = "64"))]
        {
            for entry in discover_local_global_ipv6_entries() {
                assert!(is_global_unicast_ipv6(entry.ip));
            }
            for p in &prefixes {
                assert_eq!(p[0] & 0xe000, 0x2000);
            }
        }
        let _ = prefixes;
    }

    #[test]
    fn routed_global_ipv6_discovery_returns_only_global_unicast() {
        for ip in discover_routed_global_ipv6_addrs() {
            assert!(
                is_global_unicast_ipv6(ip),
                "routed IPv6 discovery must only emit 2000::/3 global unicast (got {ip})"
            );
        }
    }
}
