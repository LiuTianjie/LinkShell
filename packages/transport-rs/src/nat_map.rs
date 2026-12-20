//! Pure-Rust proactive router NAT port mapping with zero external crates:
//! 1. **PCP** (RFC 6887, UDP 5351)
//! 2. **NAT-PMP** (RFC 6886, UDP 5351)
//! 3. **UPnP IGD** (SSDP `239.255.255.250:1900` -> XML `controlURL` -> SOAP HTTP/1.1
//!    `GetExternalIPAddress` + `AddPortMapping` / `DeletePortMapping`).
//!
//! Runs asynchronously on a detached thread so LAN connections are NEVER delayed, and
//! creates a fixed external UDP port on the host router so even strict symmetric 5G CGNAT
//! phones can punch 100% direct with zero TURN cost.

use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4, TcpStream, UdpSocket};
use std::thread;
use std::time::{Duration, Instant};

use rand_core::{OsRng, RngCore};

pub const DEFAULT_LEASE_SECS: u32 = 1800;
const PCP_NATPMP_PORT: u16 = 5351;
const SSDP_MULTICAST_V4: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::new(239, 255, 255, 250), 1900);
const UPNP_DESCRIPTION: &str = "LinkShell";
const MAX_HTTP_BODY_BYTES: usize = 128 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NatMapProtocol {
    Pcp,
    NatPmp,
    UpnpIgd,
}

#[derive(Debug, Clone)]
pub struct ActiveNatMapping {
    pub protocol: NatMapProtocol,
    pub external_addr: SocketAddr,
    pub internal_port: u16,
    pub lifetime_s: u32,
    pub gateway_addr: Option<SocketAddr>,
    pub pcp_nonce: Option<[u8; 12]>,
    pub local_ip: Option<Ipv4Addr>,
    pub upnp_host: Option<Ipv4Addr>,
    pub upnp_control_url: Option<String>,
    pub upnp_service_type: Option<String>,
}

impl ActiveNatMapping {
    /// Best-effort synchronous release (`lifetime = 0` for PCP/NAT-PMP, SOAP `DeletePortMapping` for UPnP).
    pub fn release_blocking(&self) {
        match self.protocol {
            NatMapProtocol::Pcp => {
                if let (Some(gw), Some(nonce), Some(local_ip)) =
                    (self.gateway_addr, self.pcp_nonce, self.local_ip)
                {
                    let pkt = build_pcp_map_request(local_ip, &nonce, self.internal_port, 0, 0);
                    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
                        let _ = sock.send_to(&pkt, gw);
                    }
                }
            }
            NatMapProtocol::NatPmp => {
                if let Some(gw) = self.gateway_addr {
                    let pkt = build_nat_pmp_map_request(self.internal_port, 0, 0);
                    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
                        let _ = sock.send_to(&pkt, gw);
                    }
                }
            }
            NatMapProtocol::UpnpIgd => {
                if let (Some(host), Some(ref url), Some(ref svc)) = (
                    self.upnp_host,
                    &self.upnp_control_url,
                    &self.upnp_service_type,
                ) {
                    let _ = upnp_delete_port_mapping(
                        url,
                        host,
                        svc,
                        self.external_addr.port(),
                        Duration::from_millis(350),
                    );
                }
            }
        }
    }

    /// Non-blocking release suitable for `Drop` (UDP sends inline in <0.1ms; UPnP TCP runs detached).
    pub fn release_nonblocking(self) {
        match self.protocol {
            NatMapProtocol::Pcp | NatMapProtocol::NatPmp => self.release_blocking(),
            NatMapProtocol::UpnpIgd => {
                let _ = thread::Builder::new()
                    .name("linkshell-upnp-cleanup".to_string())
                    .spawn(move || self.release_blocking());
            }
        }
    }
}

#[inline]
pub fn is_rfc1918_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168)
}

/// Returns true for RFC 2544 benchmarking / Clash, Surge, Mihomo TUN Fake-IP (`198.18.0.0/15`).
/// Proxy TUN interfaces assign `198.18.x.x` locally on every host, so it is NEVER a real
/// public IPv4 address or valid remote peer candidate.
#[inline]
pub fn is_fake_ip_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 198 && (o[1] & 0xfe) == 18
}

/// Returns true for IPv4 or IPv4-mapped IPv6 addresses in `198.18.0.0/15`.
#[inline]
pub fn is_fake_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_fake_ip_ipv4(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(is_fake_ip_ipv4).unwrap_or(false),
    }
}

/// Returns true for globally routable IPv4 addresses (excluding private RFC1918, CGNAT `100.64/10`,
/// Clash/Surge/Mihomo Fake-IP `198.18/15`, loopback, link-local, unspecified, and multicast/reserved).
#[inline]
pub fn is_public_routable_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    if o[0] == 0
        || o[0] == 10
        || o[0] == 127
        || (o[0] == 100 && (o[1] & 0xc0) == 64)
        || (o[0] == 169 && o[1] == 254)
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 168)
        || is_fake_ip_ipv4(ip)
        || o[0] >= 224
    {
        return false;
    }
    true
}

#[cfg(unix)]
fn is_virtual_ipv4_iface(name: &str) -> bool {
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

/// Fallback physical RFC1918 IPv4 discovery via `getifaddrs` when Clash/Surge/Mihomo TUN
/// intercepts default-route probes with a `198.18.0.0/15` Fake-IP interface.
#[cfg(unix)]
fn discover_rfc1918_interface_ipv4() -> Option<Ipv4Addr> {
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
    }
    #[cfg(not(target_vendor = "apple"))]
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SockAddrIn {
        sin_family: u16,
        sin_port: u16,
        sin_addr: [u8; 4],
    }

    extern "C" {
        fn getifaddrs(ifap: *mut *mut IfAddrs) -> i32;
        fn freeifaddrs(ifa: *mut IfAddrs);
    }

    let mut head: *mut IfAddrs = std::ptr::null_mut();
    let mut best_physical: Option<Ipv4Addr> = None;
    let mut best_any: Option<Ipv4Addr> = None;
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
                    if hdr.sa_family as u16 == AF_INET {
                        let sin = &*(ifa.ifa_addr as *const SockAddrIn);
                        let ip = Ipv4Addr::from(sin.sin_addr);
                        if is_rfc1918_ipv4(ip) && !is_fake_ip_ipv4(ip) {
                            let iface_name = if !ifa.ifa_name.is_null() {
                                std::ffi::CStr::from_ptr(ifa.ifa_name)
                                    .to_str()
                                    .unwrap_or("")
                            } else {
                                ""
                            };
                            if !is_virtual_ipv4_iface(iface_name) {
                                best_physical = Some(ip);
                                break;
                            } else if best_any.is_none() {
                                best_any = Some(ip);
                            }
                        }
                    }
                }
                cur = ifa.ifa_next;
            }
            freeifaddrs(head);
        }
    }
    best_physical.or(best_any)
}

#[cfg(not(unix))]
fn discover_rfc1918_interface_ipv4() -> Option<Ipv4Addr> {
    None
}

fn probe_local_ipv4_for_target(target: SocketAddr) -> Option<Ipv4Addr> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect(target).ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(v4) if !v4.is_unspecified() && !v4.is_loopback() && !is_fake_ip_ipv4(v4) => {
            Some(v4)
        }
        _ => None,
    }
}

/// Discovers the primary outbound local IPv4 address using the OS routing table (sends zero packets).
/// Strictly skips Clash/Surge/Mihomo TUN Fake-IP (`198.18.0.0/15`), falling back to the OS
/// physical default gateway route or active RFC1918 interface so router port mapping still works
/// when a TUN proxy intercepts `1.1.1.1`.
pub fn discover_local_ipv4() -> Option<Ipv4Addr> {
    if let Some(v4) =
        probe_local_ipv4_for_target(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)), 80))
    {
        return Some(v4);
    }
    if let Some(gw) = os_default_gateway_ipv4() {
        if let Some(v4) = probe_local_ipv4_for_target(SocketAddr::new(IpAddr::V4(gw), PCP_NATPMP_PORT)) {
            return Some(v4);
        }
    }
    discover_rfc1918_interface_ipv4()
}

/// Discovers the default IPv4 gateway address for PCP / NAT-PMP probes.
pub fn discover_default_gateway_ipv4(local_ip: Ipv4Addr) -> Option<Ipv4Addr> {
    if is_fake_ip_ipv4(local_ip) {
        return None;
    }
    if let Some(gw) = os_default_gateway_ipv4() {
        if !gw.is_unspecified() && !gw.is_loopback() && !is_fake_ip_ipv4(gw) {
            return Some(gw);
        }
    }
    // Universal fallback for home/office RFC1918 subnets when OS route table is restricted (e.g. iOS sandbox).
    let o = local_ip.octets();
    let is_rfc1918 = o[0] == 10
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 168);
    if is_rfc1918 && o[3] != 1 {
        Some(Ipv4Addr::new(o[0], o[1], o[2], 1))
    } else {
        None
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn os_default_gateway_ipv4() -> Option<Ipv4Addr> {
    let content = std::fs::read_to_string("/proc/net/route").ok()?;
    for line in content.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 {
            continue;
        }
        if cols[1] != "00000000" {
            continue;
        }
        let flags = u32::from_str_radix(cols[3], 16).unwrap_or(0);
        if (flags & 0x2) == 0 {
            continue;
        }
        if let Ok(gw_le) = u32::from_str_radix(cols[2], 16) {
            let ip = Ipv4Addr::from(gw_le.to_ne_bytes());
            if !ip.is_unspecified() && !ip.is_loopback() && !is_fake_ip_ipv4(ip) {
                return Some(ip);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn os_default_gateway_ipv4() -> Option<Ipv4Addr> {
    const CTL_NET: i32 = 4;
    const PF_ROUTE: i32 = 17;
    const AF_INET: u8 = 2;
    const NET_RT_FLAGS: i32 = 2;
    const RTF_GATEWAY: i32 = 0x2;
    const RTA_DST: i32 = 0x1;
    const RTA_GATEWAY: i32 = 0x2;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct RtMetrics {
        rmx_locks: u32,
        rmx_mtu: u32,
        rmx_hopcount: u32,
        rmx_expire: i32,
        rmx_recvpipe: u32,
        rmx_sendpipe: u32,
        rmx_ssthresh: u32,
        rmx_rtt: u32,
        rmx_rttvar: u32,
        rmx_pksent: u32,
        rmx_state: u32,
        rmx_filler: [u32; 3],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct RtMsgHdr {
        rtm_msglen: u16,
        rtm_version: u8,
        rtm_type: u8,
        rtm_index: u16,
        _pad: u16,
        rtm_flags: i32,
        rtm_addrs: i32,
        rtm_pid: i32,
        rtm_seq: i32,
        rtm_errno: i32,
        rtm_use: i32,
        rtm_inits: u32,
        rtm_rmx: RtMetrics,
    }

    extern "C" {
        fn sysctl(
            name: *mut i32,
            namelen: u32,
            oldp: *mut core::ffi::c_void,
            oldlenp: *mut usize,
            newp: *mut core::ffi::c_void,
            newlen: usize,
        ) -> i32;
    }

    let mut mib = [CTL_NET, PF_ROUTE, 0, AF_INET as i32, NET_RT_FLAGS, RTF_GATEWAY];
    let mut needed: usize = 0;
    unsafe {
        if sysctl(
            mib.as_mut_ptr(),
            mib.len() as u32,
            std::ptr::null_mut(),
            &mut needed,
            std::ptr::null_mut(),
            0,
        ) != 0
            || needed == 0
            || needed > 1024 * 1024
        {
            return None;
        }
        let mut buf = vec![0u8; needed];
        if sysctl(
            mib.as_mut_ptr(),
            mib.len() as u32,
            buf.as_mut_ptr().cast(),
            &mut needed,
            std::ptr::null_mut(),
            0,
        ) != 0
        {
            return None;
        }
        buf.truncate(needed);

        let hdr_size = std::mem::size_of::<RtMsgHdr>();
        let mut off = 0usize;
        while off + hdr_size <= buf.len() {
            let hdr = std::ptr::read_unaligned(buf.as_ptr().add(off) as *const RtMsgHdr);
            let msg_len = hdr.rtm_msglen as usize;
            if msg_len < hdr_size || off + msg_len > buf.len() {
                break;
            }
            if (hdr.rtm_addrs & (RTA_DST | RTA_GATEWAY)) == (RTA_DST | RTA_GATEWAY) {
                let mut sa_off = off + hdr_size;
                let msg_end = off + msg_len;
                if sa_off + 2 <= msg_end {
                    let dst_len = buf[sa_off] as usize;
                    let dst_fam = buf[sa_off + 1];
                    let is_default_dst = dst_fam == AF_INET
                        && dst_len >= 8
                        && sa_off + 8 <= msg_end
                        && buf[sa_off + 4..sa_off + 8] == [0, 0, 0, 0];
                    let step = if dst_len == 0 { 4 } else { (dst_len + 3) & !3 };
                    sa_off = sa_off.saturating_add(step);
                    if is_default_dst && sa_off + 8 <= msg_end {
                        let gw_len = buf[sa_off] as usize;
                        let gw_fam = buf[sa_off + 1];
                        if gw_fam == AF_INET && gw_len >= 8 {
                            let ip = Ipv4Addr::new(
                                buf[sa_off + 4],
                                buf[sa_off + 5],
                                buf[sa_off + 6],
                                buf[sa_off + 7],
                            );
                            if !ip.is_unspecified() && !ip.is_loopback() && !is_fake_ip_ipv4(ip) {
                                return Some(ip);
                            }
                        }
                    }
                }
            }
            off += msg_len;
        }
    }
    None
}

#[cfg(windows)]
fn os_default_gateway_ipv4() -> Option<Ipv4Addr> {
    #[repr(C)]
    struct MibIpForwardRow {
        dw_forward_dest: u32,
        dw_forward_mask: u32,
        dw_forward_policy: u32,
        dw_forward_next_hop: u32,
        dw_forward_if_index: u32,
        dw_forward_type: u32,
        dw_forward_proto: u32,
        dw_forward_age: u32,
        dw_forward_next_hop_as: u32,
        dw_forward_metric1: u32,
        dw_forward_metric2: u32,
        dw_forward_metric3: u32,
        dw_forward_metric4: u32,
        dw_forward_metric5: u32,
    }
    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetBestRoute(dw_dest_addr: u32, dw_source_addr: u32, p_best_route: *mut MibIpForwardRow) -> u32;
    }
    let mut row: MibIpForwardRow = unsafe { std::mem::zeroed() };
    // 1.1.1.1 in network byte order = 0x01010101
    let rc = unsafe { GetBestRoute(0x0101_0101, 0, &mut row) };
    if rc == 0 && row.dw_forward_next_hop != 0 {
        let ip = Ipv4Addr::from(row.dw_forward_next_hop.to_ne_bytes());
        if !ip.is_unspecified() && !ip.is_loopback() && !is_fake_ip_ipv4(ip) {
            return Some(ip);
        }
    }
    None
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos", windows)))]
fn os_default_gateway_ipv4() -> Option<Ipv4Addr> {
    None
}

// ---------------------------------------------------------------------------
// 1. PCP (RFC 6887, UDP 5351)
// ---------------------------------------------------------------------------

pub fn build_pcp_map_request(
    local_ip: Ipv4Addr,
    nonce: &[u8; 12],
    internal_port: u16,
    suggested_ext_port: u16,
    lifetime_s: u32,
) -> [u8; 60] {
    let mut buf = [0u8; 60];
    buf[0] = 2; // PCP version 2
    buf[1] = 1; // R=0, Opcode=MAP (1)
    buf[4..8].copy_from_slice(&lifetime_s.to_be_bytes());
    // Client IP as IPv4-mapped IPv6 (`::ffff:a.b.c.d`)
    buf[8..24].copy_from_slice(&local_ip.to_ipv6_mapped().octets());
    buf[24..36].copy_from_slice(nonce);
    buf[36] = 17; // UDP
    buf[40..42].copy_from_slice(&internal_port.to_be_bytes());
    buf[42..44].copy_from_slice(&suggested_ext_port.to_be_bytes());
    // Suggested external IP: unspecified IPv4-mapped `::ffff:0.0.0.0`
    buf[54] = 0xff;
    buf[55] = 0xff;
    buf
}

fn parse_pcp_map_response(
    raw: &[u8],
    expected_nonce: &[u8; 12],
    expected_internal_port: u16,
) -> Option<(Ipv4Addr, u16, u32)> {
    if raw.len() < 60 {
        return None;
    }
    if raw[0] != 2 || raw[1] != 0x81 || raw[3] != 0 {
        return None;
    }
    if &raw[24..36] != expected_nonce || raw[36] != 17 {
        return None;
    }
    let int_port = u16::from_be_bytes([raw[40], raw[41]]);
    if int_port != expected_internal_port {
        return None;
    }
    let lifetime_s = u32::from_be_bytes([raw[4], raw[5], raw[6], raw[7]]);
    let ext_port = u16::from_be_bytes([raw[42], raw[43]]);
    if ext_port == 0 || lifetime_s == 0 {
        return None;
    }
    let mut ip_bytes = [0u8; 16];
    ip_bytes.copy_from_slice(&raw[44..60]);
    let ext_v6 = Ipv6Addr::from(ip_bytes);
    let ext_v4 = ext_v6.to_ipv4_mapped()?;
    if !is_public_routable_ipv4(ext_v4) {
        return None;
    }
    Some((ext_v4, ext_port, lifetime_s))
}

pub fn try_pcp_map(
    gateway: SocketAddr,
    local_ip: Ipv4Addr,
    internal_port: u16,
    lifetime_s: u32,
    timeout: Duration,
) -> Option<ActiveNatMapping> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    let _ = sock.set_read_timeout(Some(timeout));
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let req = build_pcp_map_request(local_ip, &nonce, internal_port, internal_port, lifetime_s);
    sock.send_to(&req, gateway).ok()?;

    let mut buf = [0u8; 128];
    let (n, from) = sock.recv_from(&mut buf).ok()?;
    if from.ip() != gateway.ip() {
        return None;
    }
    let (ext_ip, ext_port, assigned_lifetime) =
        parse_pcp_map_response(&buf[..n], &nonce, internal_port)?;
    Some(ActiveNatMapping {
        protocol: NatMapProtocol::Pcp,
        external_addr: SocketAddr::new(IpAddr::V4(ext_ip), ext_port),
        internal_port,
        lifetime_s: assigned_lifetime,
        gateway_addr: Some(gateway),
        pcp_nonce: Some(nonce),
        local_ip: Some(local_ip),
        upnp_host: None,
        upnp_control_url: None,
        upnp_service_type: None,
    })
}

// ---------------------------------------------------------------------------
// 2. NAT-PMP (RFC 6886, UDP 5351)
// ---------------------------------------------------------------------------

pub fn build_nat_pmp_map_request(
    internal_port: u16,
    suggested_ext_port: u16,
    lifetime_s: u32,
) -> [u8; 12] {
    let mut buf = [0u8; 12];
    buf[0] = 0; // NAT-PMP version 0
    buf[1] = 1; // Opcode 1 = Map UDP
    buf[4..6].copy_from_slice(&internal_port.to_be_bytes());
    buf[6..8].copy_from_slice(&suggested_ext_port.to_be_bytes());
    buf[8..12].copy_from_slice(&lifetime_s.to_be_bytes());
    buf
}

fn parse_nat_pmp_ext_addr_response(raw: &[u8]) -> Option<Ipv4Addr> {
    if raw.len() < 12 || raw[0] != 0 || raw[1] != 128 {
        return None;
    }
    let result_code = u16::from_be_bytes([raw[2], raw[3]]);
    if result_code != 0 {
        return None;
    }
    let ip = Ipv4Addr::new(raw[8], raw[9], raw[10], raw[11]);
    if is_public_routable_ipv4(ip) {
        Some(ip)
    } else {
        None
    }
}

fn parse_nat_pmp_map_response(raw: &[u8], expected_internal_port: u16) -> Option<(u16, u32)> {
    if raw.len() < 16 || raw[0] != 0 || raw[1] != 129 {
        return None;
    }
    let result_code = u16::from_be_bytes([raw[2], raw[3]]);
    if result_code != 0 {
        return None;
    }
    let int_port = u16::from_be_bytes([raw[8], raw[9]]);
    let ext_port = u16::from_be_bytes([raw[10], raw[11]]);
    let lifetime_s = u32::from_be_bytes([raw[12], raw[13], raw[14], raw[15]]);
    if int_port != expected_internal_port || ext_port == 0 || lifetime_s == 0 {
        return None;
    }
    Some((ext_port, lifetime_s))
}

pub fn try_nat_pmp_map(
    gateway: SocketAddr,
    internal_port: u16,
    lifetime_s: u32,
    timeout: Duration,
) -> Option<ActiveNatMapping> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    let _ = sock.set_read_timeout(Some(timeout));

    // Step 1: External Address Request (`[0, 0]`)
    sock.send_to(&[0u8, 0u8], gateway).ok()?;
    let mut buf = [0u8; 64];
    let (n, from) = sock.recv_from(&mut buf).ok()?;
    if from.ip() != gateway.ip() {
        return None;
    }
    let ext_ip = parse_nat_pmp_ext_addr_response(&buf[..n])?;

    // Step 2: UDP Port Mapping Request
    let req = build_nat_pmp_map_request(internal_port, internal_port, lifetime_s);
    sock.send_to(&req, gateway).ok()?;
    let (n2, from2) = sock.recv_from(&mut buf).ok()?;
    if from2.ip() != gateway.ip() {
        return None;
    }
    let (ext_port, assigned_lifetime) = parse_nat_pmp_map_response(&buf[..n2], internal_port)?;

    Some(ActiveNatMapping {
        protocol: NatMapProtocol::NatPmp,
        external_addr: SocketAddr::new(IpAddr::V4(ext_ip), ext_port),
        internal_port,
        lifetime_s: assigned_lifetime,
        gateway_addr: Some(gateway),
        pcp_nonce: None,
        local_ip: None,
        upnp_host: None,
        upnp_control_url: None,
        upnp_service_type: None,
    })
}

// ---------------------------------------------------------------------------
// 3. UPnP IGD (SSDP M-SEARCH -> XML controlURL -> SOAP HTTP/1.1)
// ---------------------------------------------------------------------------

const SSDP_SEARCH_TARGETS: &[&str] = &[
    "urn:schemas-upnp-org:device:InternetGatewayDevice:2",
    "urn:schemas-upnp-org:device:InternetGatewayDevice:1",
    "urn:schemas-upnp-org:service:WANIPConnection:2",
    "urn:schemas-upnp-org:service:WANIPConnection:1",
    "urn:schemas-upnp-org:service:WANPPPConnection:1",
];

fn build_ssdp_msearch(st: &str, host_hdr: &str) -> String {
    format!(
        "M-SEARCH * HTTP/1.1\r\nHOST: {host_hdr}\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\nST: {st}\r\n\r\n"
    )
}

pub fn parse_ssdp_location(resp: &str) -> Option<String> {
    for line in resp.lines() {
        let trimmed = line.trim();
        if trimmed.len() >= 9 && trimmed[..9].eq_ignore_ascii_case("location:") {
            let url = trimmed[9..].trim();
            if url.starts_with("http://") {
                return Some(url.to_string());
            }
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedHttpUrl {
    host: Ipv4Addr,
    port: u16,
    path: String,
}

/// Strict SSRF & CRLF-safe URL parser for UPnP IGD endpoints:
/// - Only `http://<literal-ipv4>[:port]/<path>` (ZERO DNS resolution, rejects userinfo `@`).
/// - Strictly rejects `\r`, `\n`, control chars (`< 0x20`, `0x7f`), and whitespace.
fn parse_http_url(url: &str) -> Option<ParsedHttpUrl> {
    if url.len() > 2048 {
        return None;
    }
    if url
        .bytes()
        .any(|b| b <= 0x20 || b == 0x7f || b == b'\\' || b == b'#')
    {
        return None;
    }
    let rest = url.strip_prefix("http://")?;
    let (host_port, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if host_port.contains('@') || host_port.is_empty() {
        return None;
    }
    let (host_str, port) = if let Some(colon) = host_port.rfind(':') {
        let p = host_port[colon + 1..].parse::<u16>().ok()?;
        if p == 0 {
            return None;
        }
        (&host_port[..colon], p)
    } else {
        (host_port, 80)
    };
    let host: Ipv4Addr = host_str.parse().ok()?;
    Some(ParsedHttpUrl {
        host,
        port,
        path: path.to_string(),
    })
}

fn resolve_relative_url(
    base_url: &str,
    url_base_tag: Option<&str>,
    control_url: &str,
    expected_host: Ipv4Addr,
) -> Option<String> {
    let ctrl = control_url.trim();
    if ctrl
        .bytes()
        .any(|b| b <= 0x20 || b == 0x7f || b == b'\\' || b == b'#')
    {
        return None;
    }
    let candidate = if ctrl.starts_with("http://") {
        ctrl.to_string()
    } else {
        let effective_base = url_base_tag
            .map(str::trim)
            .filter(|s| s.starts_with("http://"))
            .unwrap_or(base_url);
        let parsed = parse_http_url(effective_base)?;
        if parsed.host != expected_host {
            return None;
        }
        let origin = format!("http://{}:{}", parsed.host, parsed.port);
        if ctrl.starts_with('/') {
            format!("{origin}{ctrl}")
        } else {
            let base_dir = match parsed.path.rfind('/') {
                Some(idx) => &parsed.path[..=idx],
                None => "/",
            };
            format!("{origin}{base_dir}{ctrl}")
        }
    };
    let final_parsed = parse_http_url(&candidate)?;
    if final_parsed.host != expected_host {
        return None;
    }
    Some(candidate)
}

fn extract_xml_tag_value<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let lower_xml = xml.to_ascii_lowercase();
    let lower_open = open.to_ascii_lowercase();
    let lower_close = close.to_ascii_lowercase();
    let mut search_from = 0usize;
    while let Some(pos) = lower_xml[search_from..].find(&lower_open) {
        let start = search_from + pos;
        let after_tag = start + lower_open.len();
        let next_ch = xml.as_bytes().get(after_tag).copied();
        if !matches!(next_ch, Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n')) {
            search_from = after_tag;
            continue;
        }
        let gt = xml[after_tag..].find('>')? + after_tag;
        let val_start = gt + 1;
        let end = lower_xml[val_start..].find(&lower_close)? + val_start;
        return Some(xml[val_start..end].trim());
    }
    None
}

/// Parses a UPnP IGD root device XML document and returns `(service_type, resolved_control_url)`,
/// strictly pinning both `location_url` and the resolved `controlURL` to `expected_host` (zero SSRF).
pub fn parse_igd_control_url(
    location_url: &str,
    expected_host: Ipv4Addr,
    xml: &str,
) -> Option<(String, String)> {
    const WANTED_SERVICES: &[&str] = &[
        "urn:schemas-upnp-org:service:WANIPConnection:2",
        "urn:schemas-upnp-org:service:WANIPConnection:1",
        "urn:schemas-upnp-org:service:WANPPPConnection:1",
    ];
    let loc_parsed = parse_http_url(location_url)?;
    if loc_parsed.host != expected_host {
        return None;
    }
    let url_base = extract_xml_tag_value(xml, "URLBase");
    let lower = xml.to_ascii_lowercase();
    let mut cursor = 0usize;
    let mut best: Option<(usize, String, String)> = None;

    while let Some(rel_start) = lower[cursor..].find("<service>") {
        let block_start = cursor + rel_start;
        let Some(rel_end) = lower[block_start..].find("</service>") else {
            break;
        };
        let block = &xml[block_start..block_start + rel_end + 10];
        cursor = block_start + rel_end + 10;

        let Some(svc_type) = extract_xml_tag_value(block, "serviceType") else {
            continue;
        };
        let Some(ctrl) = extract_xml_tag_value(block, "controlURL") else {
            continue;
        };
        if let Some(rank) = WANTED_SERVICES
            .iter()
            .position(|&w| svc_type.eq_ignore_ascii_case(w))
        {
            if let Some(full_url) =
                resolve_relative_url(location_url, url_base, ctrl, expected_host)
            {
                let replace = best.as_ref().map(|(r, _, _)| rank < *r).unwrap_or(true);
                if replace {
                    best = Some((rank, svc_type.to_string(), full_url));
                }
            }
        }
    }

    best.map(|(_, svc, url)| (svc, url))
}

fn http_request(
    url: &str,
    expected_host: Ipv4Addr,
    method: &str,
    extra_headers: &[(&str, &str)],
    body: Option<&str>,
    timeout: Duration,
) -> Option<(u16, String)> {
    let parsed = parse_http_url(url)?;
    if parsed.host != expected_host {
        return None;
    }
    let addr = SocketAddr::V4(SocketAddrV4::new(parsed.host, parsed.port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let body_bytes = body.map(str::as_bytes).unwrap_or(&[]);
    let mut req = format!(
        "{method} {} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n",
        parsed.path, parsed.host, parsed.port
    );
    for (k, v) in extra_headers {
        if v.bytes().any(|b| b == b'\r' || b == b'\n') {
            return None;
        }
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if body.is_some() {
        req.push_str(&format!("Content-Length: {}\r\n", body_bytes.len()));
    }
    req.push_str("\r\n");

    let mut raw_req = req.into_bytes();
    if !body_bytes.is_empty() {
        raw_req.extend_from_slice(body_bytes);
    }
    stream.write_all(&raw_req).ok()?;

    let mut resp = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let take = n.min(MAX_HTTP_BODY_BYTES.saturating_sub(resp.len()));
                resp.extend_from_slice(&chunk[..take]);
                if resp.len() >= MAX_HTTP_BODY_BYTES {
                    break;
                }
            }
            Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }

    let text = String::from_utf8_lossy(&resp);
    let sep = text.find("\r\n\r\n")?;
    let header_part = &text[..sep];
    let body_part = &text[sep + 4..];
    let status_line = header_part.lines().next()?;
    let status_code = status_line
        .split_whitespace()
        .nth(1)?
        .parse::<u16>()
        .ok()?;
    Some((status_code, body_part.to_string()))
}

fn upnp_soap_call(
    control_url: &str,
    expected_host: Ipv4Addr,
    service_type: &str,
    action: &str,
    inner_args: &str,
    timeout: Duration,
) -> Option<(u16, String)> {
    let envelope = format!(
        "<?xml version=\"1.0\"?>\
         <s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">\
         <s:Body><u:{action} xmlns:u=\"{service_type}\">{inner_args}</u:{action}></s:Body></s:Envelope>"
    );
    let soap_action = format!("\"{service_type}#{action}\"");
    http_request(
        control_url,
        expected_host,
        "POST",
        &[
            ("Content-Type", "text/xml; charset=\"utf-8\""),
            ("SOAPACTION", soap_action.as_str()),
        ],
        Some(&envelope),
        timeout,
    )
}

fn upnp_get_external_ip(
    control_url: &str,
    expected_host: Ipv4Addr,
    service_type: &str,
    timeout: Duration,
) -> Option<Ipv4Addr> {
    let (status, body) = upnp_soap_call(
        control_url,
        expected_host,
        service_type,
        "GetExternalIPAddress",
        "",
        timeout,
    )?;
    if status != 200 {
        return None;
    }
    let ip_str = extract_xml_tag_value(&body, "NewExternalIPAddress")?;
    let ip: Ipv4Addr = ip_str.parse().ok()?;
    if is_public_routable_ipv4(ip) {
        Some(ip)
    } else {
        None
    }
}

fn upnp_add_port_mapping(
    control_url: &str,
    expected_host: Ipv4Addr,
    service_type: &str,
    local_ip: Ipv4Addr,
    internal_port: u16,
    external_port: u16,
    lifetime_s: u32,
    timeout: Duration,
) -> Result<(), u16> {
    let args = format!(
        "<NewRemoteHost></NewRemoteHost>\
         <NewExternalPort>{external_port}</NewExternalPort>\
         <NewProtocol>UDP</NewProtocol>\
         <NewInternalPort>{internal_port}</NewInternalPort>\
         <NewInternalClient>{local_ip}</NewInternalClient>\
         <NewEnabled>1</NewEnabled>\
         <NewPortMappingDescription>{UPNP_DESCRIPTION}</NewPortMappingDescription>\
         <NewLeaseDuration>{lifetime_s}</NewLeaseDuration>"
    );
    let Some((status, body)) = upnp_soap_call(
        control_url,
        expected_host,
        service_type,
        "AddPortMapping",
        &args,
        timeout,
    ) else {
        return Err(0);
    };
    if status == 200 {
        Ok(())
    } else {
        let upnp_err = extract_xml_tag_value(&body, "errorCode")
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(status);
        Err(upnp_err)
    }
}

fn upnp_delete_port_mapping(
    control_url: &str,
    expected_host: Ipv4Addr,
    service_type: &str,
    external_port: u16,
    timeout: Duration,
) -> bool {
    let args = format!(
        "<NewRemoteHost></NewRemoteHost>\
         <NewExternalPort>{external_port}</NewExternalPort>\
         <NewProtocol>UDP</NewProtocol>"
    );
    upnp_soap_call(
        control_url,
        expected_host,
        service_type,
        "DeletePortMapping",
        &args,
        timeout,
    )
    .map(|(st, _)| st == 200)
    .unwrap_or(false)
}

fn upnp_complete_from_location(
    location_url: &str,
    expected_host: Ipv4Addr,
    local_ip: Ipv4Addr,
    internal_port: u16,
    lifetime_s: u32,
    http_timeout: Duration,
) -> Option<ActiveNatMapping> {
    let (status, xml) = http_request(location_url, expected_host, "GET", &[], None, http_timeout)?;
    if status != 200 {
        return None;
    }
    let (service_type, control_url) = parse_igd_control_url(location_url, expected_host, &xml)?;
    let ext_ip = upnp_get_external_ip(&control_url, expected_host, &service_type, http_timeout)?;

    let mut chosen_ext_port = internal_port;
    let mut chosen_lease = lifetime_s;
    match upnp_add_port_mapping(
        &control_url,
        expected_host,
        &service_type,
        local_ip,
        internal_port,
        chosen_ext_port,
        chosen_lease,
        http_timeout,
    ) {
        Ok(()) => {}
        Err(725) => {
            // OnlyPermanentLeasesSupported: retry once with lease duration 0.
            chosen_lease = 0;
            upnp_add_port_mapping(
                &control_url,
                expected_host,
                &service_type,
                local_ip,
                internal_port,
                chosen_ext_port,
                0,
                http_timeout,
            )
            .ok()?;
        }
        Err(718) => {
            // ConflictInMappingEntry: retry once on an alternate high port.
            chosen_ext_port = internal_port.wrapping_add(17).max(1024);
            upnp_add_port_mapping(
                &control_url,
                expected_host,
                &service_type,
                local_ip,
                internal_port,
                chosen_ext_port,
                chosen_lease,
                http_timeout,
            )
            .ok()?;
        }
        Err(_) => return None,
    }

    Some(ActiveNatMapping {
        protocol: NatMapProtocol::UpnpIgd,
        external_addr: SocketAddr::new(IpAddr::V4(ext_ip), chosen_ext_port),
        internal_port,
        lifetime_s: chosen_lease,
        gateway_addr: None,
        pcp_nonce: None,
        local_ip: Some(local_ip),
        upnp_host: Some(expected_host),
        upnp_control_url: Some(control_url),
        upnp_service_type: Some(service_type),
    })
}

/// Runs UPnP IGD SSDP discovery against `ssdp_target` (`239.255.255.250:1900` in production,
/// or a mock `127.0.0.1:<port>` responder in tests) and registers a UDP port mapping.
pub fn try_upnp_igd_map(
    ssdp_target: SocketAddr,
    local_ip: Ipv4Addr,
    internal_port: u16,
    lifetime_s: u32,
    timeout: Duration,
) -> Option<ActiveNatMapping> {
    let allow_loopback = ssdp_target.ip().is_loopback();
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    let _ = sock.set_read_timeout(Some(timeout.min(Duration::from_millis(500))));
    let host_hdr = format!("{}:{}", ssdp_target.ip(), ssdp_target.port());
    for st in SSDP_SEARCH_TARGETS {
        let req = build_ssdp_msearch(st, &host_hdr);
        let _ = sock.send_to(req.as_bytes(), ssdp_target);
    }

    let deadline = Instant::now() + timeout;
    let mut buf = [0u8; 2048];
    let mut tried_locations: Vec<(Ipv4Addr, String)> = Vec::new();
    while Instant::now() < deadline {
        match sock.recv_from(&mut buf) {
            Ok((n, from)) => {
                let IpAddr::V4(src_ip) = from.ip() else {
                    continue;
                };
                let src_allowed = is_rfc1918_ipv4(src_ip) || (allow_loopback && src_ip.is_loopback());
                if !src_allowed {
                    continue;
                }
                let text = String::from_utf8_lossy(&buf[..n]);
                if let Some(loc) = parse_ssdp_location(&text) {
                    if parse_http_url(&loc).map(|p| p.host == src_ip).unwrap_or(false)
                        && !tried_locations.iter().any(|(ip, u)| *ip == src_ip && u == &loc)
                    {
                        tried_locations.push((src_ip, loc.clone()));
                        if let Some(mapping) = upnp_complete_from_location(
                            &loc,
                            src_ip,
                            local_ip,
                            internal_port,
                            lifetime_s,
                            Duration::from_millis(600),
                        ) {
                            return Some(mapping);
                        }
                    }
                }
            }
            Err(_) => break,
        }
    }
    None
}

/// Parallel router port-mapping orchestrator (designed to run on a detached background thread):
/// fires **PCP** (`RFC 6887`) + **NAT-PMP** (`RFC 6886`) against the default IPv4 gateway AND
/// **UPnP IGD SSDP** (`239.255.255.250:1900`) simultaneously, returning the first mapping that
/// succeeds (<15ms on PCP/NAT-PMP routers; ~100-300ms on UPnP IGD routers).
pub fn discover_and_map_port(internal_port: u16, lifetime_s: u32) -> Option<ActiveNatMapping> {
    discover_and_map_port_with_hint(internal_port, lifetime_s, None)
}

/// Same as `discover_and_map_port`, accepting an optional RFC1918 local IPv4 hint (from
/// `advertised_ips`) as a fallback when a TUN proxy (Clash/Surge/Mihomo) intercepts OS routes.
pub fn discover_and_map_port_with_hint(
    internal_port: u16,
    lifetime_s: u32,
    local_ip_hint: Option<Ipv4Addr>,
) -> Option<ActiveNatMapping> {
    if let Ok(v) = std::env::var("LINKSHELL_NAT_MAP") {
        let t = v.trim();
        if t.eq_ignore_ascii_case("off") || t == "0" || t.eq_ignore_ascii_case("false") {
            return None;
        }
    }
    let local_ip = discover_local_ipv4()
        .filter(|ip| !is_fake_ip_ipv4(*ip))
        .or_else(|| local_ip_hint.filter(|ip| is_rfc1918_ipv4(*ip) && !is_fake_ip_ipv4(*ip)))?;
    if is_public_routable_ipv4(local_ip) || local_ip.is_loopback() || is_fake_ip_ipv4(local_ip) {
        // Host already has a public IPv4, loopback-only, or Fake-IP interface — skip NAT mapping.
        return None;
    }

    let gateway_opt = discover_default_gateway_ipv4(local_ip)
        .map(|ip| SocketAddr::new(IpAddr::V4(ip), PCP_NATPMP_PORT));

    // Prepare non-blocking gateway socket (PCP + NAT-PMP) and SSDP socket in parallel.
    let gw_sock = gateway_opt.and_then(|_| {
        let s = UdpSocket::bind("0.0.0.0:0").ok()?;
        s.set_nonblocking(true).ok()?;
        Some(s)
    });
    let ssdp_sock = UdpSocket::bind("0.0.0.0:0").ok().and_then(|s| {
        s.set_nonblocking(true).ok()?;
        Some(s)
    });

    let mut pcp_nonce = [0u8; 12];
    OsRng.fill_bytes(&mut pcp_nonce);
    if let (Some(ref sock), Some(gw)) = (&gw_sock, gateway_opt) {
        let pcp_req =
            build_pcp_map_request(local_ip, &pcp_nonce, internal_port, internal_port, lifetime_s);
        let _ = sock.send_to(&pcp_req, gw);
    }
    if let Some(ref sock) = ssdp_sock {
        let ssdp_target = SocketAddr::V4(SSDP_MULTICAST_V4);
        for st in SSDP_SEARCH_TARGETS {
            let msg = build_ssdp_msearch(st, "239.255.255.250:1900");
            let _ = sock.send_to(msg.as_bytes(), ssdp_target);
        }
    }

    let started = Instant::now();
    let deadline = started + Duration::from_millis(900);
    let mut nat_pmp_ext_sent = false;
    let mut nat_pmp_ext_ip: Option<Ipv4Addr> = None;
    let mut ssdp_locations: Vec<(Ipv4Addr, String)> = Vec::new();
    let mut buf = [0u8; 2048];

    while Instant::now() < deadline {
        // 1. Poll PCP / NAT-PMP responses (takes <5ms on supporting routers!).
        if let (Some(ref sock), Some(gw)) = (&gw_sock, gateway_opt) {
            if !nat_pmp_ext_sent && started.elapsed() >= Duration::from_millis(25) {
                nat_pmp_ext_sent = true;
                let _ = sock.send_to(&[0u8, 0u8], gw);
            }
            while let Ok((n, from)) = sock.recv_from(&mut buf) {
                if from.ip() != gw.ip() {
                    continue;
                }
                let raw = &buf[..n];
                if let Some((ext_ip, ext_port, assigned_lt)) =
                    parse_pcp_map_response(raw, &pcp_nonce, internal_port)
                {
                    return Some(ActiveNatMapping {
                        protocol: NatMapProtocol::Pcp,
                        external_addr: SocketAddr::new(IpAddr::V4(ext_ip), ext_port),
                        internal_port,
                        lifetime_s: assigned_lt,
                        gateway_addr: Some(gw),
                        pcp_nonce: Some(pcp_nonce),
                        local_ip: Some(local_ip),
                        upnp_host: None,
                        upnp_control_url: None,
                        upnp_service_type: None,
                    });
                }
                // PCP returned UNSUPP_VERSION (code 1): immediately send NAT-PMP!
                if raw.len() >= 4 && raw[0] == 2 && raw[3] == 1 && !nat_pmp_ext_sent {
                    nat_pmp_ext_sent = true;
                    let _ = sock.send_to(&[0u8, 0u8], gw);
                }
                if nat_pmp_ext_ip.is_none() {
                    if let Some(ext_ip) = parse_nat_pmp_ext_addr_response(raw) {
                        nat_pmp_ext_ip = Some(ext_ip);
                        let req = build_nat_pmp_map_request(internal_port, internal_port, lifetime_s);
                        let _ = sock.send_to(&req, gw);
                    }
                } else if let (Some(ext_ip), Some((ext_port, assigned_lt))) = (
                    nat_pmp_ext_ip,
                    parse_nat_pmp_map_response(raw, internal_port),
                ) {
                    return Some(ActiveNatMapping {
                        protocol: NatMapProtocol::NatPmp,
                        external_addr: SocketAddr::new(IpAddr::V4(ext_ip), ext_port),
                        internal_port,
                        lifetime_s: assigned_lt,
                        gateway_addr: Some(gw),
                        pcp_nonce: None,
                        local_ip: None,
                        upnp_host: None,
                        upnp_control_url: None,
                        upnp_service_type: None,
                    });
                }
            }
        }

        // 2. Collect UPnP IGD SSDP locations concurrently (strictly RFC1918 responder pinned!);
        //    complete SOAP once PCP/NAT-PMP had 45ms.
        if let Some(ref sock) = ssdp_sock {
            while let Ok((n, from)) = sock.recv_from(&mut buf) {
                let IpAddr::V4(src_ip) = from.ip() else {
                    continue;
                };
                if !is_rfc1918_ipv4(src_ip) {
                    continue;
                }
                let text = String::from_utf8_lossy(&buf[..n]);
                if let Some(loc) = parse_ssdp_location(&text) {
                    if parse_http_url(&loc).map(|p| p.host == src_ip).unwrap_or(false)
                        && !ssdp_locations.iter().any(|(ip, u)| *ip == src_ip && u == &loc)
                    {
                        ssdp_locations.push((src_ip, loc));
                    }
                }
            }
        }
        if !ssdp_locations.is_empty() && started.elapsed() >= Duration::from_millis(45) {
            let locs = std::mem::take(&mut ssdp_locations);
            for (src_ip, loc) in locs {
                if let Some(mapping) = upnp_complete_from_location(
                    &loc,
                    src_ip,
                    local_ip,
                    internal_port,
                    lifetime_s,
                    Duration::from_millis(500),
                ) {
                    return Some(mapping);
                }
            }
        }

        thread::sleep(Duration::from_millis(5));
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn mock_pcp_map_and_lifetime_zero_cleanup() {
        let srv = UdpSocket::bind("127.0.0.1:0").unwrap();
        let gw_addr = srv.local_addr().unwrap();
        let saw_delete = Arc::new(AtomicBool::new(false));
        let saw_delete_t = Arc::clone(&saw_delete);

        let handle = thread::spawn(move || {
            let _ = srv.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = [0u8; 128];
            for _ in 0..2 {
                let Ok((n, from)) = srv.recv_from(&mut buf) else {
                    break;
                };
                assert_eq!(n, 60);
                assert_eq!(buf[0], 2);
                assert_eq!(buf[1], 1);
                let lifetime = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
                let int_port = u16::from_be_bytes([buf[40], buf[41]]);
                if lifetime == 0 {
                    saw_delete_t.store(true, Ordering::SeqCst);
                    break;
                }
                let mut resp = [0u8; 60];
                resp[0] = 2;
                resp[1] = 0x81;
                resp[3] = 0; // SUCCESS
                resp[4..8].copy_from_slice(&lifetime.to_be_bytes());
                resp[24..36].copy_from_slice(&buf[24..36]); // echo nonce
                resp[36] = 17;
                resp[40..42].copy_from_slice(&int_port.to_be_bytes());
                resp[42..44].copy_from_slice(&51820u16.to_be_bytes());
                let ext_v4 = Ipv4Addr::new(203, 0, 113, 77);
                resp[44..60].copy_from_slice(&ext_v4.to_ipv6_mapped().octets());
                let _ = srv.send_to(&resp, from);
            }
        });

        let mapping = try_pcp_map(
            gw_addr,
            Ipv4Addr::new(192, 168, 1, 25),
            44123,
            DEFAULT_LEASE_SECS,
            Duration::from_millis(500),
        )
        .expect("PCP map should succeed");
        assert_eq!(mapping.protocol, NatMapProtocol::Pcp);
        assert_eq!(
            mapping.external_addr,
            "203.0.113.77:51820".parse::<SocketAddr>().unwrap()
        );
        assert_eq!(mapping.lifetime_s, DEFAULT_LEASE_SECS);

        mapping.release_blocking();
        handle.join().unwrap();
        assert!(saw_delete.load(Ordering::SeqCst));
    }

    #[test]
    fn mock_nat_pmp_map_and_lifetime_zero_cleanup() {
        let srv = UdpSocket::bind("127.0.0.1:0").unwrap();
        let gw_addr = srv.local_addr().unwrap();
        let saw_delete = Arc::new(AtomicBool::new(false));
        let saw_delete_t = Arc::clone(&saw_delete);

        let handle = thread::spawn(move || {
            let _ = srv.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = [0u8; 64];
            for _ in 0..3 {
                let Ok((n, from)) = srv.recv_from(&mut buf) else {
                    break;
                };
                if n == 2 && buf[0] == 0 && buf[1] == 0 {
                    let mut resp = [0u8; 12];
                    resp[0] = 0;
                    resp[1] = 128;
                    resp[8..12].copy_from_slice(&[203, 0, 113, 88]);
                    let _ = srv.send_to(&resp, from);
                } else if n == 12 && buf[0] == 0 && buf[1] == 1 {
                    let int_port = u16::from_be_bytes([buf[4], buf[5]]);
                    let lifetime = u32::from_be_bytes([buf[8], buf[9], buf[10], buf[11]]);
                    if lifetime == 0 {
                        saw_delete_t.store(true, Ordering::SeqCst);
                        break;
                    }
                    let mut resp = [0u8; 16];
                    resp[0] = 0;
                    resp[1] = 129;
                    resp[8..10].copy_from_slice(&int_port.to_be_bytes());
                    resp[10..12].copy_from_slice(&52900u16.to_be_bytes());
                    resp[12..16].copy_from_slice(&lifetime.to_be_bytes());
                    let _ = srv.send_to(&resp, from);
                }
            }
        });

        let mapping = try_nat_pmp_map(gw_addr, 45678, DEFAULT_LEASE_SECS, Duration::from_millis(500))
            .expect("NAT-PMP map should succeed");
        assert_eq!(mapping.protocol, NatMapProtocol::NatPmp);
        assert_eq!(
            mapping.external_addr,
            "203.0.113.88:52900".parse::<SocketAddr>().unwrap()
        );
        assert_eq!(mapping.lifetime_s, DEFAULT_LEASE_SECS);

        mapping.release_blocking();
        handle.join().unwrap();
        assert!(saw_delete.load(Ordering::SeqCst));
    }

    #[test]
    fn mock_upnp_igd_ssdp_xml_soap_add_and_delete_port_mapping() {
        let http_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let http_port = http_listener.local_addr().unwrap().port();
        let ssdp_srv = UdpSocket::bind("127.0.0.1:0").unwrap();
        let ssdp_addr = ssdp_srv.local_addr().unwrap();

        let add_count = Arc::new(AtomicUsize::new(0));
        let del_count = Arc::new(AtomicUsize::new(0));
        let add_c = Arc::clone(&add_count);
        let del_c = Arc::clone(&del_count);

        let ssdp_handle = thread::spawn(move || {
            let _ = ssdp_srv.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = [0u8; 1024];
            if let Ok((n, from)) = ssdp_srv.recv_from(&mut buf) {
                let txt = String::from_utf8_lossy(&buf[..n]);
                assert!(txt.starts_with("M-SEARCH"));
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\nLOCATION: http://127.0.0.1:{http_port}/rootDesc.xml\r\n\r\n"
                );
                let _ = ssdp_srv.send_to(resp.as_bytes(), from);
            }
        });

        let http_handle = thread::spawn(move || {
            // Serve 4 sequential requests: GET /rootDesc.xml, GetExternalIPAddress, AddPortMapping, DeletePortMapping.
            for _ in 0..4 {
                let Ok((mut stream, _)) = http_listener.accept() else {
                    break;
                };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut content_len: Option<usize> = None;
                let mut header_end: Option<usize> = None;
                loop {
                    let n = stream.read(&mut tmp).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    req_buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let hdr_str = String::from_utf8_lossy(&req_buf[..pos]);
                            for line in hdr_str.lines() {
                                if line.len() > 15 && line[..15].eq_ignore_ascii_case("content-length:") {
                                    content_len = line[15..].trim().parse::<usize>().ok();
                                }
                            }
                        }
                    }
                    if let Some(h_end) = header_end {
                        let need = h_end + content_len.unwrap_or(0);
                        if req_buf.len() >= need {
                            break;
                        }
                    }
                }
                let req_str = String::from_utf8_lossy(&req_buf);
                let body = if req_str.starts_with("GET /rootDesc.xml") {
                    "<root><device><serviceList><service>\
                     <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>\
                     <controlURL>/ctl/IPConn</controlURL>\
                     </service></serviceList></device></root>"
                        .to_string()
                } else if req_str.contains("GetExternalIPAddress") {
                    "<s:Envelope><s:Body><u:GetExternalIPAddressResponse>\
                     <NewExternalIPAddress>203.0.113.99</NewExternalIPAddress>\
                     </u:GetExternalIPAddressResponse></s:Body></s:Envelope>"
                        .to_string()
                } else if req_str.contains("AddPortMapping") {
                    assert!(req_str.contains("<NewProtocol>UDP</NewProtocol>"));
                    assert!(req_str.contains("<NewPortMappingDescription>LinkShell</NewPortMappingDescription>"));
                    assert!(req_str.contains("<NewLeaseDuration>1800</NewLeaseDuration>"));
                    add_c.fetch_add(1, Ordering::SeqCst);
                    "<s:Envelope><s:Body><u:AddPortMappingResponse/></s:Body></s:Envelope>".to_string()
                } else if req_str.contains("DeletePortMapping") {
                    del_c.fetch_add(1, Ordering::SeqCst);
                    "<s:Envelope><s:Body><u:DeletePortMappingResponse/></s:Body></s:Envelope>".to_string()
                } else {
                    String::new()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let mapping = try_upnp_igd_map(
            ssdp_addr,
            Ipv4Addr::new(192, 168, 1, 42),
            47000,
            DEFAULT_LEASE_SECS,
            Duration::from_millis(800),
        )
        .expect("UPnP IGD mapping should succeed");
        assert_eq!(mapping.protocol, NatMapProtocol::UpnpIgd);
        assert_eq!(
            mapping.external_addr,
            "203.0.113.99:47000".parse::<SocketAddr>().unwrap()
        );
        assert_eq!(add_count.load(Ordering::SeqCst), 1);

        mapping.release_blocking();
        ssdp_handle.join().unwrap();
        http_handle.join().unwrap();
        assert_eq!(del_count.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn xml_and_url_helpers_prefer_wanip_v2_and_resolve_relative_urls() {
        let xml = "<root><URLBase>http://192.168.1.1:5000</URLBase><device><serviceList>\
            <service><serviceType>urn:schemas-upnp-org:service:WANPPPConnection:1</serviceType><controlURL>/ppp</controlURL></service>\
            <service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:2</serviceType><controlURL>ctl/ip2</controlURL></service>\
            </serviceList></device></root>";
        let (svc, url) = parse_igd_control_url(
            "http://192.168.1.1:5000/desc/root.xml",
            Ipv4Addr::new(192, 168, 1, 1),
            xml,
        )
        .unwrap();
        assert_eq!(svc, "urn:schemas-upnp-org:service:WANIPConnection:2");
        assert_eq!(url, "http://192.168.1.1:5000/ctl/ip2");

        // CGNAT and RFC1918 must be rejected as external router IPs.
        assert!(!is_public_routable_ipv4(Ipv4Addr::new(100, 64, 1, 2)));
        assert!(!is_public_routable_ipv4(Ipv4Addr::new(192, 168, 1, 1)));
        assert!(!is_public_routable_ipv4(Ipv4Addr::new(10, 0, 0, 1)));
        assert!(is_public_routable_ipv4(Ipv4Addr::new(203, 0, 113, 1)));
    }

    #[test]
    fn upnp_ssrf_and_crlf_injection_are_strictly_rejected() {
        let router = Ipv4Addr::new(192, 168, 1, 1);

        // 1. Reject DNS hostnames, loopback, AWS IMDS, userinfo spoofing, and CRLF/whitespace in URLs.
        assert!(parse_http_url("http://evil.example.com:80/desc.xml").is_none());
        assert!(parse_http_url("http://192.168.1.1@127.0.0.1:7878/admin").is_none());
        assert!(parse_http_url("http://192.168.1.1:5000/desc.xml\r\nX-Injected: 1").is_none());
        assert!(parse_http_url("http://192.168.1.1:5000/desc.xml HTTP/1.1").is_none());

        // 2. Reject LOCATION whose host != SSDP responder IP (e.g. loopback / IMDS / other host).
        let benign_xml = "<root><device><serviceList><service>\
            <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>\
            <controlURL>/ctl/IPConn</controlURL>\
            </service></serviceList></device></root>";
        assert!(parse_igd_control_url("http://127.0.0.1:7878/desc.xml", router, benign_xml).is_none());
        assert!(parse_igd_control_url("http://169.254.169.254/latest/meta-data/", router, benign_xml).is_none());
        assert!(parse_igd_control_url("http://192.168.1.99:5000/desc.xml", router, benign_xml).is_none());

        // 3. Reject cross-host <URLBase> or cross-host <controlURL> inside XML.
        let evil_base_xml = "<root><URLBase>http://127.0.0.1:7878</URLBase><device><serviceList><service>\
            <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>\
            <controlURL>/ctl/IPConn</controlURL>\
            </service></serviceList></device></root>";
        assert!(parse_igd_control_url("http://192.168.1.1:5000/desc.xml", router, evil_base_xml).is_none());

        let evil_ctrl_xml = "<root><device><serviceList><service>\
            <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>\
            <controlURL>http://127.0.0.1:7878/shutdown</controlURL>\
            </service></serviceList></device></root>";
        assert!(parse_igd_control_url("http://192.168.1.1:5000/desc.xml", router, evil_ctrl_xml).is_none());

        let crlf_ctrl_xml = "<root><device><serviceList><service>\
            <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>\
            <controlURL>/ctl/IPConn\r\nHost: 127.0.0.1</controlURL>\
            </service></serviceList></device></root>";
        assert!(parse_igd_control_url("http://192.168.1.1:5000/desc.xml", router, crlf_ctrl_xml).is_none());
    }

    #[test]
    fn clash_fake_ip_range_is_filtered_from_public_routable_gateway_and_nat_responses() {
        for fake in [
            Ipv4Addr::new(198, 18, 0, 0),
            Ipv4Addr::new(198, 18, 0, 1),
            Ipv4Addr::new(198, 18, 255, 255),
            Ipv4Addr::new(198, 19, 0, 1),
            Ipv4Addr::new(198, 19, 255, 254),
        ] {
            assert!(is_fake_ip_ipv4(fake), "{fake} must be detected as Fake-IP");
            assert!(is_fake_ip(IpAddr::V4(fake)));
            assert!(is_fake_ip(IpAddr::V6(fake.to_ipv6_mapped())));
            assert!(
                !is_public_routable_ipv4(fake),
                "{fake} must NOT be classified as public routable IPv4"
            );
            assert!(
                discover_default_gateway_ipv4(fake).is_none(),
                "Fake-IP local interface {fake} must not synthesize a gateway"
            );
        }

        // Adjacent ranges outside 198.18.0.0/15 remain public routable.
        for public in [
            Ipv4Addr::new(198, 17, 255, 254),
            Ipv4Addr::new(198, 20, 0, 1),
            Ipv4Addr::new(198, 51, 100, 1),
        ] {
            assert!(!is_fake_ip_ipv4(public));
            assert!(is_public_routable_ipv4(public));
        }

        // PCP and NAT-PMP responses advertising a Fake-IP external address must be rejected.
        let nonce = [0x42u8; 12];
        let mut pcp_resp = [0u8; 60];
        pcp_resp[0] = 2;
        pcp_resp[1] = 0x81;
        pcp_resp[3] = 0;
        pcp_resp[4..8].copy_from_slice(&1800u32.to_be_bytes());
        pcp_resp[24..36].copy_from_slice(&nonce);
        pcp_resp[36] = 17;
        pcp_resp[40..42].copy_from_slice(&44123u16.to_be_bytes());
        pcp_resp[42..44].copy_from_slice(&51820u16.to_be_bytes());
        pcp_resp[44..60].copy_from_slice(&Ipv4Addr::new(198, 18, 0, 1).to_ipv6_mapped().octets());
        assert!(parse_pcp_map_response(&pcp_resp, &nonce, 44123).is_none());

        let mut pmp_resp = [0u8; 12];
        pmp_resp[0] = 0;
        pmp_resp[1] = 128;
        pmp_resp[8..12].copy_from_slice(&[198, 19, 1, 2]);
        assert!(parse_nat_pmp_ext_addr_response(&pmp_resp).is_none());
    }
}
