//! Pure-Rust RFC 5766 TURN UDP client targeting `coturn/coturn:4.6` (`--fingerprint`,
//! `--use-auth-secret`, `--realm=linkshell`, `--stale-nonce=600`, `--no-tcp-relay`,
//! `--denied-peer-ip=...`, `--user-quota=12`) with zero additional external crates.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4};

use rand_core::{OsRng, RngCore};

use crate::stun::{STUN_HEADER_LEN, STUN_MAGIC_BYTES, STUN_MAGIC_COOKIE};

// RFC 5389 / 5766 message types
pub const TURN_ALLOCATE_REQUEST: u16 = 0x0003;
pub const TURN_ALLOCATE_SUCCESS: u16 = 0x0103;
pub const TURN_ALLOCATE_ERROR: u16 = 0x0113;

pub const TURN_REFRESH_REQUEST: u16 = 0x0004;
pub const TURN_REFRESH_SUCCESS: u16 = 0x0104;
pub const TURN_REFRESH_ERROR: u16 = 0x0114;

pub const TURN_CREATE_PERM_REQUEST: u16 = 0x0008;
pub const TURN_CREATE_PERM_SUCCESS: u16 = 0x0108;
pub const TURN_CREATE_PERM_ERROR: u16 = 0x0118;

pub const TURN_CHANNEL_BIND_REQUEST: u16 = 0x0009;
pub const TURN_CHANNEL_BIND_SUCCESS: u16 = 0x0109;
pub const TURN_CHANNEL_BIND_ERROR: u16 = 0x0119;

pub const TURN_SEND_INDICATION: u16 = 0x0016;
pub const TURN_DATA_INDICATION: u16 = 0x0017;

// RFC 5389 / 5766 attribute types
pub const ATTR_USERNAME: u16 = 0x0006;
pub const ATTR_MESSAGE_INTEGRITY: u16 = 0x0008;
pub const ATTR_ERROR_CODE: u16 = 0x0009;
pub const ATTR_CHANNEL_NUMBER: u16 = 0x000c;
pub const ATTR_LIFETIME: u16 = 0x000d;
pub const ATTR_XOR_PEER_ADDRESS: u16 = 0x0012;
pub const ATTR_DATA: u16 = 0x0013;
pub const ATTR_REALM: u16 = 0x0014;
pub const ATTR_NONCE: u16 = 0x0015;
pub const ATTR_XOR_RELAYED_ADDRESS: u16 = 0x0016;
pub const ATTR_REQUESTED_TRANSPORT: u16 = 0x0019;
pub const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;
pub const ATTR_FINGERPRINT: u16 = 0x8028;

pub const STUN_FINGERPRINT_XOR: u32 = 0x5354_554e;
const PROTO_UDP: u8 = 17;

const TX_RTO_INITIAL_US: u64 = 250_000;
const TX_MAX_ATTEMPTS: u8 = 4;
const MAX_STALE_RETRIES: u8 = 2;
const CHANNEL_BIND_REFRESH_US: u64 = 240_000_000; // < 300s perm & < 600s channel lifetime
const CHANNEL_BIND_EXPIRY_US: u64 = 570_000_000; // 30s safety margin before 600s RFC 5766 expiry
const PERM_REFRESH_US: u64 = 240_000_000;
const PERM_EXPIRY_US: u64 = 285_000_000; // 15s safety margin before 300s RFC 5766 expiry
const MAX_TURN_PEERS: usize = 32;

// ---------------------------------------------------------------------------
// Inline zero-dep RFC 1321 MD5, FIPS 180-4 SHA-1, RFC 2104 HMAC-SHA1, CRC-32
// ---------------------------------------------------------------------------

pub fn md5(input: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
        0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
        0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
        0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
        0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
        0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
        0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
        0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
        0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
        0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
        0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
        0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
        0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
    ];

    let mut msg = Vec::with_capacity(input.len() + 72);
    msg.extend_from_slice(input);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    let bit_len = (input.len() as u64).wrapping_mul(8);
    msg.extend_from_slice(&bit_len.to_le_bytes());

    let mut a0: u32 = 0x6745_2301;
    let mut b0: u32 = 0xefcd_ab89;
    let mut c0: u32 = 0x98ba_dcfe;
    let mut d0: u32 = 0x1032_5476;

    for chunk in msg.chunks_exact(64) {
        let mut m = [0u32; 16];
        for i in 0..16 {
            let off = i * 4;
            m[i] = u32::from_le_bytes([chunk[off], chunk[off + 1], chunk[off + 2], chunk[off + 3]]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | ((!b) & d), i),
                16..=31 => ((d & b) | ((!d) & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | (!d)), (7 * i) % 16),
            };
            let tmp = d;
            d = c;
            c = b;
            let sum = a.wrapping_add(f).wrapping_add(K[i]).wrapping_add(m[g]);
            b = b.wrapping_add(sum.rotate_left(S[i]));
            a = tmp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}

pub fn sha1(input: &[u8]) -> [u8; 20] {
    let mut msg = Vec::with_capacity(input.len() + 72);
    msg.extend_from_slice(input);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    let bit_len = (input.len() as u64).wrapping_mul(8);
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xefcd_ab89;
    let mut h2: u32 = 0x98ba_dcfe;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xc3d2_e1f0;

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            let off = i * 4;
            w[i] = u32::from_be_bytes([chunk[off], chunk[off + 1], chunk[off + 2], chunk[off + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for i in 0..80 {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ed9_eba1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1b_bcdc_u32),
                _ => (b ^ c ^ d, 0xca62_c1d6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(w[i]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

pub fn hmac_sha1(key: &[u8], data: &[u8]) -> [u8; 20] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let h = sha1(key);
        k_block[..20].copy_from_slice(&h);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Vec::with_capacity(64 + data.len());
    for &b in &k_block {
        inner.push(b ^ 0x36);
    }
    inner.extend_from_slice(data);
    let inner_hash = sha1(&inner);

    let mut outer = [0u8; 84];
    for (i, &b) in k_block.iter().enumerate() {
        outer[i] = b ^ 0x5c;
    }
    outer[64..84].copy_from_slice(&inner_hash);
    sha1(&outer)
}

const fn build_crc32_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xedb8_8320u32;
            } else {
                crc >>= 1;
            }
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
}

const CRC32_TABLE: [u32; 256] = build_crc32_table();

#[inline]
pub fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in data {
        let idx = ((crc as u8) ^ byte) as usize;
        crc = (crc >> 8) ^ CRC32_TABLE[idx];
    }
    !crc
}

pub fn long_term_key(username: &str, realm: &str, password: &str) -> [u8; 16] {
    let mut buf = Vec::with_capacity(username.len() + realm.len() + password.len() + 2);
    buf.extend_from_slice(username.as_bytes());
    buf.push(b':');
    buf.extend_from_slice(realm.as_bytes());
    buf.push(b':');
    buf.extend_from_slice(password.as_bytes());
    md5(&buf)
}

// ---------------------------------------------------------------------------
// coturn --denied-peer-ip filter & URL / JSON parser
// ---------------------------------------------------------------------------

/// Matches `deploy/turn/docker-compose.yml` `--denied-peer-ip` rules so we never waste
/// `CreatePermission` / `ChannelBind` requests on private/CGNAT/loopback/link-local peers.
pub fn is_turn_allowed_peer_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_turn_allowed_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_turn_allowed_v4(v4);
            }
            if v6.is_unspecified() || v6.is_loopback() || v6.is_multicast() {
                return false;
            }
            let s = v6.segments();
            // fc00::/7 (ULA) and fe80::/10 (link-local)
            if (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80 {
                return false;
            }
            true
        }
    }
}

fn is_turn_allowed_v4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    if o[0] == 0
        || o[0] == 10
        || (o[0] == 100 && (o[1] & 0xc0) == 64)
        || o[0] == 127
        || (o[0] == 169 && o[1] == 254)
        || (o[0] == 172 && (o[1] & 0xf0) == 16)
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 198 && (o[1] & 0xfe) == 18)
        || v4.is_multicast()
        || v4.is_broadcast()
    {
        return false;
    }
    true
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnServerSpec {
    pub host_port: String,
    pub username: String,
    pub credential: String,
}

/// Normalizes a single TURN URL, accepting ONLY UDP `turn:` URLs (skipping `turns:`, `stun:`,
/// `stuns:`, and `?transport=tcp` because coturn runs with `--no-tcp-relay`).
pub fn normalize_turn_udp_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("turn:") {
        return None;
    }
    if lower.contains("transport=tcp") {
        return None;
    }
    let after_scheme = trimmed[5..].trim_start_matches("//");
    let host_part = after_scheme.split('?').next().unwrap_or(after_scheme).trim();
    if host_part.is_empty() {
        return None;
    }
    if host_part.starts_with('[') {
        if host_part.contains("]:") {
            Some(host_part.to_string())
        } else {
            Some(format!("{host_part}:3478"))
        }
    } else if host_part.contains(':') {
        Some(host_part.to_string())
    } else {
        Some(format!("{host_part}:3478"))
    }
}

/// Parses WebRTC `iceServers` / LinkShell `turn.credentials` JSON:
/// `[{"urls":["turn:host:3478?transport=udp","turn:host:3478?transport=tcp"],"username":"...","credential":"..."}]`
/// Also supports `"urls": "turn:..."` (single string) and `"url": "..."`.
pub fn parse_turn_servers_json(json: &str) -> Vec<TurnServerSpec> {
    let bytes = json.as_bytes();
    let mut p = JsonParser { bytes, pos: 0 };
    let mut specs = Vec::new();
    p.skip_ws();
    if p.peek() != Some(b'[') {
        return specs;
    }
    p.pos += 1;
    loop {
        p.skip_ws();
        if p.peek() == Some(b']') || p.peek().is_none() {
            break;
        }
        if p.peek() == Some(b',') {
            p.pos += 1;
            continue;
        }
        if p.peek() == Some(b'{') {
            if let Some((urls, username, credential)) = p.parse_server_obj() {
                if !username.is_empty() && !credential.is_empty() {
                    for url in urls {
                        if let Some(host_port) = normalize_turn_udp_url(&url) {
                            if !specs.iter().any(|s: &TurnServerSpec| {
                                s.host_port == host_port && s.username == username
                            }) {
                                specs.push(TurnServerSpec {
                                    host_port,
                                    username: username.clone(),
                                    credential: credential.clone(),
                                });
                            }
                        }
                    }
                }
            } else {
                break;
            }
        } else {
            p.skip_value();
        }
        if specs.len() >= 4 {
            break;
        }
    }
    specs
}

/// Parses a trickled remote candidate JSON:
/// - `{"ip":"1.2.3.4","port":49160,"relayed":true}`
/// - `{"endpoint":"1.2.3.4:49160","relayed":true}` (or `"[2001:db8::1]:49160"`)
pub fn parse_candidate_json(json: &str) -> Option<(SocketAddr, bool)> {
    parse_candidate_json_ex(json).map(|(addr, relayed, _)| (addr, relayed))
}

/// Extended trickled candidate JSON parser returning `(addr, relayed, predicted)`.
pub fn parse_candidate_json_ex(json: &str) -> Option<(SocketAddr, bool, bool)> {
    let mut p = JsonParser {
        bytes: json.as_bytes(),
        pos: 0,
    };
    p.skip_ws();
    if p.peek() != Some(b'{') {
        return None;
    }
    p.pos += 1;
    let mut ip_str: Option<String> = None;
    let mut port_num: Option<u16> = None;
    let mut endpoint_str: Option<String> = None;
    let mut relayed = false;
    let mut predicted = false;

    loop {
        p.skip_ws();
        match p.peek() {
            Some(b'}') => {
                break;
            }
            Some(b',') => {
                p.pos += 1;
                continue;
            }
            Some(b'"') => {
                let key = p.parse_string()?;
                p.skip_ws();
                if p.peek() != Some(b':') {
                    return None;
                }
                p.pos += 1;
                p.skip_ws();
                match key.as_str() {
                    "ip" => ip_str = p.parse_string(),
                    "endpoint" => endpoint_str = p.parse_string(),
                    "port" => {
                        if let Some(v) = p.parse_u64() {
                            if v > 0 && v <= u16::MAX as u64 {
                                port_num = Some(v as u16);
                            }
                        } else if let Some(s) = p.parse_string() {
                            port_num = s.parse::<u16>().ok().filter(|&v| v > 0);
                        } else {
                            p.skip_value();
                        }
                    }
                    "relayed" => {
                        if let Some(b) = p.parse_bool() {
                            relayed = b;
                        } else {
                            p.skip_value();
                        }
                    }
                    "predicted" => {
                        if let Some(b) = p.parse_bool() {
                            predicted = b;
                        } else {
                            p.skip_value();
                        }
                    }
                    _ => p.skip_value(),
                }
            }
            _ => return None,
        }
    }

    if let Some(ep) = endpoint_str {
        if let Ok(addr) = ep.trim().parse::<SocketAddr>() {
            return Some((normalize_addr(addr), relayed, predicted));
        }
    }
    let ip = ip_str?.trim().parse::<IpAddr>().ok()?;
    let port = port_num?;
    Some((normalize_addr(SocketAddr::new(ip, port)), relayed, predicted))
}

/// Formats a local trickle candidate JSON (`{"ip":"...","port":12345,"relayed":true|false}`).
pub fn format_local_candidate_json(addr: SocketAddr, relayed: bool) -> String {
    format_local_candidate_json_ex(addr, relayed, false)
}

/// Formats a local trickle candidate JSON, appending `"predicted":true` for dual-STUN stride guesses.
pub fn format_local_candidate_json_ex(
    addr: SocketAddr,
    relayed: bool,
    predicted: bool,
) -> String {
    let norm = normalize_addr(addr);
    if predicted {
        format!(
            "{{\"ip\":\"{}\",\"port\":{},\"relayed\":{},\"predicted\":true}}",
            norm.ip(),
            norm.port(),
            if relayed { "true" } else { "false" }
        )
    } else {
        format!(
            "{{\"ip\":\"{}\",\"port\":{},\"relayed\":{}}}",
            norm.ip(),
            norm.port(),
            if relayed { "true" } else { "false" }
        )
    }
}

#[inline]
fn normalize_addr(addr: SocketAddr) -> SocketAddr {
    match addr {
        SocketAddr::V6(v6) => {
            if let Some(v4) = v6.ip().to_ipv4_mapped() {
                SocketAddr::V4(SocketAddrV4::new(v4, v6.port()))
            } else {
                addr
            }
        }
        SocketAddr::V4(_) => addr,
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.peek() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_string(&mut self) -> Option<String> {
        self.skip_ws();
        if self.peek() != Some(b'"') {
            return None;
        }
        self.pos += 1;
        let mut out = String::new();
        while let Some(b) = self.peek() {
            self.pos += 1;
            match b {
                b'"' => return Some(out),
                b'\\' => {
                    let esc = self.peek()?;
                    self.pos += 1;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            if self.pos + 4 > self.bytes.len() {
                                return None;
                            }
                            let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4]).ok()?;
                            let code = u32::from_str_radix(hex, 16).ok()?;
                            self.pos += 4;
                            if let Some(ch) = char::from_u32(code) {
                                out.push(ch);
                            }
                        }
                        _ => out.push(esc as char),
                    }
                }
                _ => out.push(b as char),
            }
        }
        None
    }

    fn parse_u64(&mut self) -> Option<u64> {
        self.skip_ws();
        let start = self.pos;
        while let Some(b) = self.peek() {
            if b.is_ascii_digit() {
                self.pos += 1;
            } else {
                break;
            }
        }
        if self.pos == start {
            return None;
        }
        std::str::from_utf8(&self.bytes[start..self.pos])
            .ok()?
            .parse::<u64>()
            .ok()
    }

    fn parse_bool(&mut self) -> Option<bool> {
        self.skip_ws();
        if self.bytes[self.pos..].starts_with(b"true") {
            self.pos += 4;
            Some(true)
        } else if self.bytes[self.pos..].starts_with(b"false") {
            self.pos += 5;
            Some(false)
        } else {
            None
        }
    }

    fn parse_string_array(&mut self) -> Option<Vec<String>> {
        self.skip_ws();
        if self.peek() != Some(b'[') {
            return None;
        }
        self.pos += 1;
        let mut out = Vec::new();
        loop {
            self.skip_ws();
            match self.peek() {
                Some(b']') => {
                    self.pos += 1;
                    return Some(out);
                }
                Some(b',') => {
                    self.pos += 1;
                }
                Some(b'"') => {
                    if let Some(s) = self.parse_string() {
                        out.push(s);
                    } else {
                        return None;
                    }
                }
                None => return None,
                _ => self.skip_value(),
            }
        }
    }

    fn skip_value(&mut self) {
        self.skip_ws();
        match self.peek() {
            Some(b'"') => {
                let _ = self.parse_string();
            }
            Some(b'{') => {
                self.pos += 1;
                let mut depth = 1usize;
                while depth > 0 && self.pos < self.bytes.len() {
                    match self.bytes[self.pos] {
                        b'"' => {
                            let _ = self.parse_string();
                        }
                        b'{' => {
                            depth += 1;
                            self.pos += 1;
                        }
                        b'}' => {
                            depth -= 1;
                            self.pos += 1;
                        }
                        _ => self.pos += 1,
                    }
                }
            }
            Some(b'[') => {
                self.pos += 1;
                let mut depth = 1usize;
                while depth > 0 && self.pos < self.bytes.len() {
                    match self.bytes[self.pos] {
                        b'"' => {
                            let _ = self.parse_string();
                        }
                        b'[' => {
                            depth += 1;
                            self.pos += 1;
                        }
                        b']' => {
                            depth -= 1;
                            self.pos += 1;
                        }
                        _ => self.pos += 1,
                    }
                }
            }
            _ => {
                while let Some(b) = self.peek() {
                    if matches!(b, b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n') {
                        break;
                    }
                    self.pos += 1;
                }
            }
        }
    }

    fn parse_server_obj(&mut self) -> Option<(Vec<String>, String, String)> {
        self.skip_ws();
        if self.peek() != Some(b'{') {
            return None;
        }
        self.pos += 1;
        let mut urls = Vec::new();
        let mut username = String::new();
        let mut credential = String::new();
        loop {
            self.skip_ws();
            match self.peek() {
                Some(b'}') => {
                    self.pos += 1;
                    return Some((urls, username, credential));
                }
                Some(b',') => {
                    self.pos += 1;
                }
                Some(b'"') => {
                    let key = self.parse_string()?;
                    self.skip_ws();
                    if self.peek() != Some(b':') {
                        return None;
                    }
                    self.pos += 1;
                    self.skip_ws();
                    match key.as_str() {
                        "urls" | "url" => {
                            if self.peek() == Some(b'[') {
                                if let Some(arr) = self.parse_string_array() {
                                    urls.extend(arr);
                                }
                            } else if let Some(single) = self.parse_string() {
                                urls.push(single);
                            } else {
                                self.skip_value();
                            }
                        }
                        "username" => {
                            if let Some(u) = self.parse_string() {
                                username = u;
                            } else {
                                self.skip_value();
                            }
                        }
                        "credential" => {
                            if let Some(c) = self.parse_string() {
                                credential = c;
                            } else {
                                self.skip_value();
                            }
                        }
                        _ => self.skip_value(),
                    }
                }
                _ => return None,
            }
        }
    }
}

// ---------------------------------------------------------------------------
// STUN / TURN Wire Encoding & Parsing Helpers
// ---------------------------------------------------------------------------

pub fn gen_tx_id() -> [u8; 12] {
    let mut id = [0u8; 12];
    OsRng.fill_bytes(&mut id);
    id
}

pub fn append_attr(buf: &mut Vec<u8>, attr_type: u16, val: &[u8]) {
    buf.extend_from_slice(&attr_type.to_be_bytes());
    buf.extend_from_slice(&(val.len() as u16).to_be_bytes());
    buf.extend_from_slice(val);
    let pad = (4 - (val.len() % 4)) % 4;
    for _ in 0..pad {
        buf.push(0);
    }
}

pub fn encode_xor_address(addr: SocketAddr, tx_id: &[u8; 12]) -> Vec<u8> {
    let norm = normalize_addr(addr);
    let xport = norm.port() ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    match norm.ip() {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            vec![
                0,
                0x01,
                (xport >> 8) as u8,
                (xport & 0xff) as u8,
                o[0] ^ STUN_MAGIC_BYTES[0],
                o[1] ^ STUN_MAGIC_BYTES[1],
                o[2] ^ STUN_MAGIC_BYTES[2],
                o[3] ^ STUN_MAGIC_BYTES[3],
            ]
        }
        IpAddr::V6(v6) => {
            let o = v6.octets();
            let mut mask = [0u8; 16];
            mask[0..4].copy_from_slice(&STUN_MAGIC_BYTES);
            mask[4..16].copy_from_slice(tx_id);
            let mut out = Vec::with_capacity(20);
            out.push(0);
            out.push(0x02);
            out.extend_from_slice(&xport.to_be_bytes());
            for i in 0..16 {
                out.push(o[i] ^ mask[i]);
            }
            out
        }
    }
}

pub fn decode_xor_address(val: &[u8], tx_id: &[u8; 12]) -> Option<SocketAddr> {
    if val.len() < 8 {
        return None;
    }
    let family = val[1];
    let port = u16::from_be_bytes([val[2], val[3]]) ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    if port == 0 {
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
            Some(SocketAddr::new(IpAddr::V4(ip), port))
        }
        0x02 if val.len() >= 20 => {
            let mut mask = [0u8; 16];
            mask[0..4].copy_from_slice(&STUN_MAGIC_BYTES);
            mask[4..16].copy_from_slice(tx_id);
            let mut octets = [0u8; 16];
            for i in 0..16 {
                octets[i] = val[4 + i] ^ mask[i];
            }
            Some(normalize_addr(SocketAddr::new(
                IpAddr::V6(Ipv6Addr::from(octets)),
                port,
            )))
        }
        _ => None,
    }
}

/// Appends RFC 5389 `MESSAGE-INTEGRITY` (if `auth` is provided) and `FINGERPRINT` (`0x8028`),
/// adjusting the STUN header length field before each digest per RFC 5389 §15.4 & §15.5.
pub fn finalize_stun_message(
    buf: &mut Vec<u8>,
    auth: Option<(&str, &str, &str, &[u8; 16])>,
) {
    if let Some((username, realm, nonce, key)) = auth {
        append_attr(buf, ATTR_USERNAME, username.as_bytes());
        append_attr(buf, ATTR_REALM, realm.as_bytes());
        append_attr(buf, ATTR_NONCE, nonce.as_bytes());

        // Set length to include MESSAGE-INTEGRITY (+24 bytes) before computing HMAC-SHA1.
        let len_with_mi = (buf.len() - STUN_HEADER_LEN + 24) as u16;
        buf[2..4].copy_from_slice(&len_with_mi.to_be_bytes());
        let mac = hmac_sha1(key, buf);
        append_attr(buf, ATTR_MESSAGE_INTEGRITY, &mac);
    }

    // Set length to include FINGERPRINT (+8 bytes) before computing CRC-32 ^ 0x5354554e.
    let len_with_fp = (buf.len() - STUN_HEADER_LEN + 8) as u16;
    buf[2..4].copy_from_slice(&len_with_fp.to_be_bytes());
    let fp = crc32_ieee(buf) ^ STUN_FINGERPRINT_XOR;
    append_attr(buf, ATTR_FINGERPRINT, &fp.to_be_bytes());
}

fn start_stun_message(msg_type: u16, tx_id: &[u8; 12]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(128);
    buf.extend_from_slice(&msg_type.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_BYTES);
    buf.extend_from_slice(tx_id);
    buf
}

#[derive(Debug, Default)]
pub struct ParsedTurnAttrs<'a> {
    pub error_code: Option<u16>,
    pub realm: Option<String>,
    pub nonce: Option<String>,
    pub xor_relayed: Option<SocketAddr>,
    pub xor_mapped: Option<SocketAddr>,
    pub xor_peer: Option<SocketAddr>,
    pub lifetime_s: Option<u32>,
    pub data: Option<&'a [u8]>,
    pub has_fingerprint: bool,
    pub fingerprint_valid: bool,
}

pub fn parse_stun_message(raw: &[u8]) -> Option<(u16, [u8; 12], ParsedTurnAttrs<'_>)> {
    if raw.len() < STUN_HEADER_LEN || (raw[0] & 0xc0) != 0 || raw[4..8] != STUN_MAGIC_BYTES {
        return None;
    }
    let msg_type = u16::from_be_bytes([raw[0], raw[1]]);
    let msg_len = u16::from_be_bytes([raw[2], raw[3]]) as usize;
    if raw.len() < STUN_HEADER_LEN + msg_len {
        return None;
    }
    let mut tx_id = [0u8; 12];
    tx_id.copy_from_slice(&raw[8..20]);

    let mut attrs = ParsedTurnAttrs::default();
    let mut off = STUN_HEADER_LEN;
    let end = STUN_HEADER_LEN + msg_len;
    while off + 4 <= end {
        let attr_start = off;
        let attr_type = u16::from_be_bytes([raw[off], raw[off + 1]]);
        let attr_len = u16::from_be_bytes([raw[off + 2], raw[off + 3]]) as usize;
        off += 4;
        if off + attr_len > end {
            break;
        }
        let val = &raw[off..off + attr_len];
        match attr_type {
            ATTR_ERROR_CODE if val.len() >= 4 => {
                let class = (val[2] & 0x07) as u16;
                let number = val[3] as u16;
                attrs.error_code = Some(class * 100 + number);
            }
            ATTR_REALM => {
                if let Ok(s) = std::str::from_utf8(val) {
                    attrs.realm = Some(s.to_string());
                }
            }
            ATTR_NONCE => {
                if let Ok(s) = std::str::from_utf8(val) {
                    attrs.nonce = Some(s.to_string());
                }
            }
            ATTR_XOR_RELAYED_ADDRESS => {
                attrs.xor_relayed = decode_xor_address(val, &tx_id);
            }
            ATTR_XOR_MAPPED_ADDRESS => {
                attrs.xor_mapped = decode_xor_address(val, &tx_id);
            }
            ATTR_XOR_PEER_ADDRESS => {
                attrs.xor_peer = decode_xor_address(val, &tx_id);
            }
            ATTR_LIFETIME if val.len() >= 4 => {
                attrs.lifetime_s = Some(u32::from_be_bytes([val[0], val[1], val[2], val[3]]));
            }
            ATTR_DATA => {
                attrs.data = Some(val);
            }
            ATTR_FINGERPRINT if val.len() == 4 => {
                attrs.has_fingerprint = true;
                let got = u32::from_be_bytes([val[0], val[1], val[2], val[3]]);
                let expected = crc32_ieee(&raw[..attr_start]) ^ STUN_FINGERPRINT_XOR;
                attrs.fingerprint_valid = got == expected;
            }
            _ => {}
        }
        off = off.saturating_add((attr_len + 3) & !3);
    }
    Some((msg_type, tx_id, attrs))
}

/// Verifies `MESSAGE-INTEGRITY` (RFC 5389 §15.4) on an incoming STUN/TURN message.
/// Used by unit tests and our in-process RFC 5766 mock coturn server.
pub fn verify_message_integrity(raw: &[u8], key: &[u8; 16]) -> bool {
    if raw.len() < STUN_HEADER_LEN || (raw[0] & 0xc0) != 0 || raw[4..8] != STUN_MAGIC_BYTES {
        return false;
    }
    let msg_len = u16::from_be_bytes([raw[2], raw[3]]) as usize;
    if raw.len() < STUN_HEADER_LEN + msg_len {
        return false;
    }
    let end = STUN_HEADER_LEN + msg_len;
    let mut off = STUN_HEADER_LEN;
    while off + 4 <= end {
        let attr_start = off;
        let attr_type = u16::from_be_bytes([raw[off], raw[off + 1]]);
        let attr_len = u16::from_be_bytes([raw[off + 2], raw[off + 3]]) as usize;
        off += 4;
        if off + attr_len > end {
            return false;
        }
        if attr_type == ATTR_MESSAGE_INTEGRITY && attr_len == 20 {
            let provided = &raw[off..off + 20];
            let mut copy = raw[..attr_start].to_vec();
            let adj_len = (attr_start - STUN_HEADER_LEN + 24) as u16;
            copy[2..4].copy_from_slice(&adj_len.to_be_bytes());
            let expected = hmac_sha1(key, &copy);
            return provided == expected;
        }
        off = off.saturating_add((attr_len + 3) & !3);
    }
    false
}

/// Builds an RFC 5766 `Send Indication` (`0x0016`) carrying `payload` toward `peer_addr`.
pub fn build_send_indication(peer_addr: SocketAddr, payload: &[u8], out: &mut Vec<u8>) {
    let tx_id = gen_tx_id();
    out.clear();
    out.reserve(STUN_HEADER_LEN + 24 + payload.len() + 16);
    out.extend_from_slice(&TURN_SEND_INDICATION.to_be_bytes());
    out.extend_from_slice(&0u16.to_be_bytes());
    out.extend_from_slice(&STUN_MAGIC_BYTES);
    out.extend_from_slice(&tx_id);
    let xpeer = encode_xor_address(peer_addr, &tx_id);
    append_attr(out, ATTR_XOR_PEER_ADDRESS, &xpeer);
    append_attr(out, ATTR_DATA, payload);
    finalize_stun_message(out, None);
}

/// Wraps `payload` in a 4-byte RFC 5766 `ChannelData` frame (`channel` in `0x4000..=0x7FFF`).
pub fn wrap_channel_data(channel: u16, payload: &[u8], out: &mut Vec<u8>) {
    out.clear();
    out.reserve(4 + payload.len());
    out.extend_from_slice(&channel.to_be_bytes());
    out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    out.extend_from_slice(payload);
}

// ---------------------------------------------------------------------------
// TurnClient State Machine
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum PendingTxKind {
    AllocateUnauth,
    AllocateAuth,
    Refresh { lifetime_s: u32 },
    CreatePermission { peer_ip: IpAddr },
    ChannelBind { peer_addr: SocketAddr, channel: u16 },
}

#[derive(Debug, Clone)]
struct PendingTx {
    tx_id: [u8; 12],
    kind: PendingTxKind,
    packet: Vec<u8>,
    last_tx_us: u64,
    attempts: u8,
    stale_retries: u8,
}

#[derive(Debug, Clone)]
struct PeerBinding {
    peer_addr: SocketAddr,
    channel: u16,
    perm_installed: bool,
    channel_bound: bool,
    last_bind_us: u64,
    last_perm_us: u64,
    perm_failed: bool,
    bind_failed: bool,
    next_perm_retry_us: u64,
    next_bind_retry_us: u64,
    perm_backoff_shift: u8,
    bind_backoff_shift: u8,
    last_used_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnEvent {
    /// TURN allocation succeeded; advertises `relayed_addr` and optional server-reflexive `mapped_addr`.
    Allocated {
        relayed_addr: SocketAddr,
        mapped_addr: Option<SocketAddr>,
    },
    /// Allocation failed or exhausted servers.
    Failed,
    /// Unwrapped inbound application payload relayed from `peer_addr`.
    InboundData {
        peer_addr: SocketAddr,
        payload: Vec<u8>,
    },
}

#[derive(Debug, Clone)]
pub struct ResolvedTurnServer {
    pub addr: SocketAddr,
    pub username: String,
    pub credential: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AllocPhase {
    WaitingResolve,
    Idle,
    Allocating,
    Allocated,
    Failed,
}

/// Complete RFC 5766 TURN UDP client state machine owned by `SharedState`.
pub struct TurnClient {
    servers: Vec<ResolvedTurnServer>,
    active_server_idx: usize,
    phase: AllocPhase,

    realm: Option<String>,
    nonce: Option<String>,
    auth_key: Option<[u8; 16]>,

    relayed_addr: Option<SocketAddr>,
    mapped_addr: Option<SocketAddr>,
    lifetime_s: u32,
    allocated_at_us: u64,
    last_refresh_us: u64,
    next_refresh_retry_us: u64,
    refresh_backoff_shift: u8,

    next_channel: u16,
    last_now_us: u64,
    peer_use_seq: u64,
    peers_by_addr: HashMap<SocketAddr, PeerBinding>,
    peers_by_channel: HashMap<u16, SocketAddr>,
    perm_ips: HashMap<IpAddr, u64>,
    pending_txs: Vec<PendingTx>,
}

impl TurnClient {
    pub fn new(initial_servers: Vec<ResolvedTurnServer>, waiting_resolve: bool) -> Self {
        let phase = if !initial_servers.is_empty() {
            AllocPhase::Idle
        } else if waiting_resolve {
            AllocPhase::WaitingResolve
        } else {
            AllocPhase::Failed
        };
        Self {
            servers: initial_servers,
            active_server_idx: 0,
            phase,
            realm: None,
            nonce: None,
            auth_key: None,
            relayed_addr: None,
            mapped_addr: None,
            lifetime_s: 600,
            allocated_at_us: 0,
            last_refresh_us: 0,
            next_refresh_retry_us: 0,
            refresh_backoff_shift: 0,
            next_channel: 0x4000,
            last_now_us: 0,
            peer_use_seq: 0,
            peers_by_addr: HashMap::new(),
            peers_by_channel: HashMap::new(),
            perm_ips: HashMap::new(),
            pending_txs: Vec::new(),
        }
    }

    /// Feeds asynchronously resolved TURN server addresses from the background resolver thread.
    pub fn set_resolved_servers(&mut self, servers: Vec<ResolvedTurnServer>) {
        if !self.servers.is_empty() {
            for s in servers {
                let norm = normalize_addr(s.addr);
                if !self.servers.iter().any(|e| e.addr == norm) {
                    self.servers.push(ResolvedTurnServer {
                        addr: norm,
                        username: s.username,
                        credential: s.credential,
                    });
                }
            }
            return;
        }
        self.servers = servers
            .into_iter()
            .map(|s| ResolvedTurnServer {
                addr: normalize_addr(s.addr),
                username: s.username,
                credential: s.credential,
            })
            .collect();
        self.active_server_idx = 0;
        self.phase = if self.servers.is_empty() {
            AllocPhase::Failed
        } else {
            AllocPhase::Idle
        };
    }

    pub fn server_addr(&self) -> Option<SocketAddr> {
        self.servers.get(self.active_server_idx).map(|s| s.addr)
    }

    pub fn is_allocated(&self) -> bool {
        self.phase == AllocPhase::Allocated && self.relayed_addr.is_some()
    }

    pub fn is_done(&self) -> bool {
        matches!(self.phase, AllocPhase::Allocated | AllocPhase::Failed)
    }

    pub fn relayed_addr(&self) -> Option<SocketAddr> {
        self.relayed_addr
    }

    pub fn mapped_addr(&self) -> Option<SocketAddr> {
        self.mapped_addr
    }

    fn current_server(&self) -> Option<&ResolvedTurnServer> {
        self.servers.get(self.active_server_idx)
    }

    fn expected_peer_is_ipv4(&self) -> Option<bool> {
        self.relayed_addr
            .map(|a| a.is_ipv4())
            .or_else(|| self.server_addr().map(|a| a.is_ipv4()))
    }

    fn alloc_channel(&mut self) -> Option<u16> {
        const MIN_CH: u16 = 0x4000;
        const MAX_CH: u16 = 0x7ffe;
        let span = (MAX_CH - MIN_CH) as usize + 1;
        for _ in 0..span {
            let ch = self.next_channel;
            self.next_channel = if self.next_channel >= MAX_CH {
                MIN_CH
            } else {
                self.next_channel + 1
            };
            if !self.peers_by_channel.contains_key(&ch) {
                return Some(ch);
            }
        }
        None
    }

    fn is_allocation_expired(&self, now_us: u64) -> bool {
        if self.phase != AllocPhase::Allocated || self.last_refresh_us == 0 {
            return false;
        }
        let expiry_us = (self.lifetime_s.saturating_sub(15).max(30) as u64) * 1_000_000;
        now_us.saturating_sub(self.last_refresh_us) >= expiry_us
    }

    /// Registers a remote peer endpoint so `CreatePermission` + `ChannelBind` are installed
    /// automatically once allocated. Rejects coturn `--denied-peer-ip` ranges AND IPv4/IPv6
    /// address-family mismatches (e.g. Global IPv6 peer on IPv4-only coturn -> avoids 443).
    /// When the 32-peer table is full, evicts the worst/least-recently-used entry (failed first,
    /// then unbound, then oldest LRU) so long sessions with NAT rebinds never exhaust slots.
    pub fn ensure_peer(&mut self, peer: SocketAddr) -> bool {
        let norm = normalize_addr(peer);
        if !is_turn_allowed_peer_ip(norm.ip()) {
            return false;
        }
        if let Some(srv_v4) = self.expected_peer_is_ipv4() {
            if norm.is_ipv4() != srv_v4 {
                return false;
            }
        }
        if let Some(existing) = self.peers_by_addr.get_mut(&norm) {
            self.peer_use_seq = self.peer_use_seq.saturating_add(1);
            existing.last_used_seq = self.peer_use_seq;
            return true;
        }
        if self.peers_by_addr.len() >= MAX_TURN_PEERS {
            let victim = self
                .peers_by_addr
                .values()
                .min_by_key(|b| {
                    (
                        !(b.perm_failed || b.bind_failed),
                        b.channel_bound || b.perm_installed,
                        b.last_used_seq,
                    )
                })
                .map(|b| (b.peer_addr, b.channel));
            let Some((victim_addr, victim_ch)) = victim else {
                return false;
            };
            self.peers_by_addr.remove(&victim_addr);
            self.peers_by_channel.remove(&victim_ch);
            self.pending_txs.retain(|t| {
                !matches!(t.kind, PendingTxKind::ChannelBind { peer_addr, .. } if peer_addr == victim_addr)
            });
        }
        let Some(ch) = self.alloc_channel() else {
            return false;
        };
        let existing_perm_us = self
            .perm_ips
            .get(&norm.ip())
            .copied()
            .filter(|&ts| ts > 0 && self.last_now_us.saturating_sub(ts) < PERM_EXPIRY_US)
            .unwrap_or(0);
        self.peer_use_seq = self.peer_use_seq.saturating_add(1);
        self.peers_by_addr.insert(
            norm,
            PeerBinding {
                peer_addr: norm,
                channel: ch,
                perm_installed: existing_perm_us > 0,
                channel_bound: false,
                last_bind_us: 0,
                last_perm_us: existing_perm_us,
                perm_failed: false,
                bind_failed: false,
                next_perm_retry_us: 0,
                next_bind_retry_us: 0,
                perm_backoff_shift: 0,
                bind_backoff_shift: 0,
                last_used_seq: self.peer_use_seq,
            },
        );
        self.peers_by_channel.insert(ch, norm);
        true
    }

    /// Wraps an outbound encrypted LinkShell datagram toward `peer` via our TURN server:
    /// uses 4-byte `ChannelData` when `ChannelBind` is confirmed and unexpired, else
    /// `Send Indication` (`0x0016`). Returns `Some(turn_server_addr)` on success.
    pub fn wrap_outgoing(
        &mut self,
        peer: SocketAddr,
        payload: &[u8],
        out: &mut Vec<u8>,
    ) -> Option<SocketAddr> {
        if !self.is_allocated() {
            return None;
        }
        let server = self.server_addr()?;
        let norm = normalize_addr(peer);
        if !is_turn_allowed_peer_ip(norm.ip()) {
            return None;
        }
        if let Some(srv_v4) = self.expected_peer_is_ipv4() {
            if norm.is_ipv4() != srv_v4 {
                return None;
            }
        }
        if !self.ensure_peer(norm) {
            return None;
        }
        let now_us = self.last_now_us;
        if let Some(binding) = self.peers_by_addr.get_mut(&norm) {
            if binding.perm_failed {
                return None;
            }
            if binding.channel_bound
                && now_us > 0
                && binding.last_bind_us > 0
                && now_us.saturating_sub(binding.last_bind_us) >= CHANNEL_BIND_EXPIRY_US
            {
                binding.channel_bound = false;
            }
            if binding.channel_bound {
                wrap_channel_data(binding.channel, payload, out);
                return Some(server);
            }
        }
        build_send_indication(norm, payload, out);
        Some(server)
    }

    /// Returns true if `from` matches our active TURN server AND `raw` is a TURN control response,
    /// `Data Indication` (`0x0017`), or bound `ChannelData` frame (`0x4000..=0x7FFF`).
    pub fn matches_server(&self, from: SocketAddr) -> bool {
        self.server_addr() == Some(normalize_addr(from))
    }

    /// Processes an incoming UDP datagram from `from` (must have passed `matches_server`).
    /// Returns any generated `TurnEvent` plus immediate follow-up TURN control packets to send.
    pub fn on_datagram(
        &mut self,
        from: SocketAddr,
        raw: &[u8],
        now_us: u64,
    ) -> (Option<TurnEvent>, Vec<(SocketAddr, Vec<u8>)>) {
        if !self.matches_server(from) || raw.len() < 4 {
            return (None, Vec::new());
        }
        self.last_now_us = self.last_now_us.max(now_us);

        // Fast path: 4-byte RFC 5766 ChannelData (top two bits == 0b01, channel in 0x4000..=0x7FFF).
        if (raw[0] & 0xc0) == 0x40 {
            let ch = u16::from_be_bytes([raw[0], raw[1]]);
            let plen = u16::from_be_bytes([raw[2], raw[3]]) as usize;
            if ch >= 0x4000 && ch <= 0x7fff && 4 + plen <= raw.len() {
                if let Some(&peer_addr) = self.peers_by_channel.get(&ch) {
                    if let Some(b) = self.peers_by_addr.get_mut(&peer_addr) {
                        self.peer_use_seq = self.peer_use_seq.saturating_add(1);
                        b.last_used_seq = self.peer_use_seq;
                    }
                    return (
                        Some(TurnEvent::InboundData {
                            peer_addr,
                            payload: raw[4..4 + plen].to_vec(),
                        }),
                        Vec::new(),
                    );
                }
            }
            return (None, Vec::new());
        }

        // STUN/TURN control message or Data Indication (`0x0017`).
        let Some((msg_type, tx_id, attrs)) = parse_stun_message(raw) else {
            return (None, Vec::new());
        };
        if attrs.has_fingerprint && !attrs.fingerprint_valid {
            return (None, Vec::new());
        }

        if msg_type == TURN_DATA_INDICATION {
            if let (Some(peer_addr), Some(data)) = (attrs.xor_peer, attrs.data) {
                let norm = normalize_addr(peer_addr);
                let _ = self.ensure_peer(norm);
                return (
                    Some(TurnEvent::InboundData {
                        peer_addr: norm,
                        payload: data.to_vec(),
                    }),
                    Vec::new(),
                );
            }
            return (None, Vec::new());
        }

        // Match response to pending transaction by `tx_id`.
        let Some(pos) = self.pending_txs.iter().position(|t| t.tx_id == tx_id) else {
            return (None, Vec::new());
        };
        let tx = self.pending_txs.remove(pos);
        let mut outbound = Vec::new();
        let mut event = None;

        match msg_type {
            TURN_ALLOCATE_ERROR => {
                let code = attrs.error_code.unwrap_or(0);
                if (code == 401 || code == 438) && tx.stale_retries < MAX_STALE_RETRIES {
                    if self.update_credentials(attrs.realm, attrs.nonce) {
                        if let Some((srv, pkt)) =
                            self.queue_auth_allocate(now_us, tx.stale_retries + 1)
                        {
                            outbound.push((srv, pkt));
                        }
                    } else {
                        event = self.failover_or_fail(now_us, &mut outbound);
                    }
                } else {
                    event = self.failover_or_fail(now_us, &mut outbound);
                }
            }
            TURN_ALLOCATE_SUCCESS => {
                if let Some(relayed) = attrs.xor_relayed {
                    let norm_relayed = normalize_addr(relayed);
                    let norm_mapped = attrs.xor_mapped.map(normalize_addr);
                    self.relayed_addr = Some(norm_relayed);
                    self.mapped_addr = norm_mapped;
                    self.lifetime_s = attrs.lifetime_s.unwrap_or(600).clamp(60, 3600);
                    self.allocated_at_us = now_us.max(1);
                    self.last_refresh_us = now_us.max(1);
                    self.phase = AllocPhase::Allocated;
                    event = Some(TurnEvent::Allocated {
                        relayed_addr: norm_relayed,
                        mapped_addr: norm_mapped,
                    });
                    // Immediately install permissions & channel bindings for any known peers!
                    outbound.extend(self.drive_peer_bindings(now_us));
                } else {
                    event = self.failover_or_fail(now_us, &mut outbound);
                }
            }
            TURN_REFRESH_SUCCESS => {
                self.refresh_backoff_shift = 0;
                self.next_refresh_retry_us = 0;
                if let Some(lt) = attrs.lifetime_s {
                    if lt > 0 {
                        self.lifetime_s = lt.clamp(60, 3600);
                        self.last_refresh_us = now_us.max(1);
                    } else {
                        self.reset_and_reallocate(now_us, &mut outbound);
                    }
                } else {
                    self.last_refresh_us = now_us.max(1);
                }
            }
            TURN_REFRESH_ERROR => {
                let code = attrs.error_code.unwrap_or(0);
                if (code == 438 || code == 401) && tx.stale_retries < MAX_STALE_RETRIES {
                    if self.update_credentials(attrs.realm, attrs.nonce) {
                        if let PendingTxKind::Refresh { lifetime_s } = tx.kind {
                            if let Some((srv, pkt)) =
                                self.queue_refresh(lifetime_s, now_us, tx.stale_retries + 1)
                            {
                                outbound.push((srv, pkt));
                            }
                        }
                    } else if self.is_allocation_expired(now_us) {
                        self.reset_and_reallocate(now_us, &mut outbound);
                    } else {
                        let backoff = 5_000_000u64 << (self.refresh_backoff_shift.min(4) as u32);
                        self.refresh_backoff_shift = self.refresh_backoff_shift.saturating_add(1);
                        self.next_refresh_retry_us = now_us.saturating_add(backoff);
                    }
                } else if code == 437 || self.is_allocation_expired(now_us) {
                    self.reset_and_reallocate(now_us, &mut outbound);
                } else {
                    // Exponential backoff (5s -> 80s) so a Refresh 4xx never causes a 250 Hz flood.
                    let backoff = 5_000_000u64 << (self.refresh_backoff_shift.min(4) as u32);
                    self.refresh_backoff_shift = self.refresh_backoff_shift.saturating_add(1);
                    self.next_refresh_retry_us = now_us.saturating_add(backoff);
                }
            }
            TURN_CREATE_PERM_SUCCESS => {
                if let PendingTxKind::CreatePermission { peer_ip } = tx.kind {
                    self.perm_ips.insert(peer_ip, now_us.max(1));
                    for b in self.peers_by_addr.values_mut() {
                        if b.peer_addr.ip() == peer_ip {
                            b.perm_installed = true;
                            b.last_perm_us = now_us.max(1);
                            b.perm_backoff_shift = 0;
                            b.next_perm_retry_us = 0;
                        }
                    }
                }
            }
            TURN_CREATE_PERM_ERROR => {
                let code = attrs.error_code.unwrap_or(0);
                if (code == 438 || code == 401) && tx.stale_retries < MAX_STALE_RETRIES {
                    if self.update_credentials(attrs.realm, attrs.nonce) {
                        if let PendingTxKind::CreatePermission { peer_ip } = tx.kind {
                            if let Some((srv, pkt)) =
                                self.queue_create_perm(peer_ip, now_us, tx.stale_retries + 1)
                            {
                                outbound.push((srv, pkt));
                            }
                        }
                    } else if let PendingTxKind::CreatePermission { peer_ip } = tx.kind {
                        for b in self.peers_by_addr.values_mut() {
                            if b.peer_addr.ip() == peer_ip {
                                if b.perm_installed
                                    && b.last_perm_us > 0
                                    && now_us.saturating_sub(b.last_perm_us) >= PERM_EXPIRY_US
                                {
                                    b.perm_installed = false;
                                }
                                let backoff = 2_000_000u64 << (b.perm_backoff_shift.min(4) as u32);
                                b.perm_backoff_shift = b.perm_backoff_shift.saturating_add(1);
                                b.next_perm_retry_us = now_us.saturating_add(backoff);
                            }
                        }
                    }
                } else if code == 437 {
                    self.reset_and_reallocate(now_us, &mut outbound);
                } else if let PendingTxKind::CreatePermission { peer_ip } = tx.kind {
                    let is_permanent = matches!(code, 400 | 403 | 443 | 508);
                    for b in self.peers_by_addr.values_mut() {
                        if b.peer_addr.ip() == peer_ip {
                            if is_permanent {
                                b.perm_installed = false;
                                b.perm_failed = true;
                                if matches!(code, 403 | 443) {
                                    b.channel_bound = false;
                                    b.bind_failed = true;
                                }
                            } else {
                                if b.perm_installed
                                    && b.last_perm_us > 0
                                    && now_us.saturating_sub(b.last_perm_us) >= PERM_EXPIRY_US
                                {
                                    b.perm_installed = false;
                                }
                                let backoff = 2_000_000u64 << (b.perm_backoff_shift.min(4) as u32);
                                b.perm_backoff_shift = b.perm_backoff_shift.saturating_add(1);
                                b.next_perm_retry_us = now_us.saturating_add(backoff);
                            }
                        }
                    }
                }
            }
            TURN_CHANNEL_BIND_SUCCESS => {
                if let PendingTxKind::ChannelBind { peer_addr, channel } = tx.kind {
                    self.perm_ips.insert(peer_addr.ip(), now_us.max(1));
                    if let Some(b) = self.peers_by_addr.get_mut(&peer_addr) {
                        if b.channel == channel {
                            b.channel_bound = true;
                            b.perm_installed = true;
                            b.last_bind_us = now_us.max(1);
                            b.last_perm_us = now_us.max(1);
                            b.bind_backoff_shift = 0;
                            b.next_bind_retry_us = 0;
                        }
                    }
                }
            }
            TURN_CHANNEL_BIND_ERROR => {
                let code = attrs.error_code.unwrap_or(0);
                if (code == 438 || code == 401) && tx.stale_retries < MAX_STALE_RETRIES {
                    if self.update_credentials(attrs.realm, attrs.nonce) {
                        if let PendingTxKind::ChannelBind { peer_addr, channel } = tx.kind {
                            if let Some((srv, pkt)) = self.queue_channel_bind(
                                peer_addr,
                                channel,
                                now_us,
                                tx.stale_retries + 1,
                            ) {
                                outbound.push((srv, pkt));
                            }
                        }
                    } else if let PendingTxKind::ChannelBind { peer_addr, .. } = tx.kind {
                        if let Some(b) = self.peers_by_addr.get_mut(&peer_addr) {
                            if b.channel_bound
                                && b.last_bind_us > 0
                                && now_us.saturating_sub(b.last_bind_us) >= CHANNEL_BIND_EXPIRY_US
                            {
                                b.channel_bound = false;
                            }
                            let backoff = 2_000_000u64 << (b.bind_backoff_shift.min(4) as u32);
                            b.bind_backoff_shift = b.bind_backoff_shift.saturating_add(1);
                            b.next_bind_retry_us = now_us.saturating_add(backoff);
                        }
                    }
                } else if code == 437 {
                    self.reset_and_reallocate(now_us, &mut outbound);
                } else if let PendingTxKind::ChannelBind { peer_addr, .. } = tx.kind {
                    let is_permanent = matches!(code, 400 | 403 | 443 | 508);
                    if let Some(b) = self.peers_by_addr.get_mut(&peer_addr) {
                        if is_permanent {
                            b.channel_bound = false;
                            b.bind_failed = true;
                            if matches!(code, 403 | 443) {
                                b.perm_installed = false;
                                b.perm_failed = true;
                            }
                        } else {
                            if b.channel_bound
                                && b.last_bind_us > 0
                                && now_us.saturating_sub(b.last_bind_us) >= CHANNEL_BIND_EXPIRY_US
                            {
                                b.channel_bound = false;
                            }
                            let backoff = 2_000_000u64 << (b.bind_backoff_shift.min(4) as u32);
                            b.bind_backoff_shift = b.bind_backoff_shift.saturating_add(1);
                            b.next_bind_retry_us = now_us.saturating_add(backoff);
                        }
                    }
                }
            }
            _ => {}
        }

        (event, outbound)
    }

    /// Periodic tick called from `io_loop`: starts Allocate, retransmits unanswered TURN requests,
    /// expires stale channels/allocations cleanly, installs/refreshes per-peer permissions &
    /// channel bindings, and refreshes the allocation.
    pub fn poll(&mut self, now_us: u64) -> (Option<TurnEvent>, Vec<(SocketAddr, Vec<u8>)>) {
        self.last_now_us = self.last_now_us.max(now_us);
        let mut outbound = Vec::new();
        let mut event = None;

        if self.phase == AllocPhase::Idle {
            if let Some((srv, pkt)) = self.start_unauth_allocate(now_us) {
                outbound.push((srv, pkt));
            }
        }

        // Retransmit unanswered transactions with RFC 5389 exponential backoff.
        let mut failed_alloc = false;
        let server_opt = self.server_addr();
        let mut i = 0;
        while i < self.pending_txs.len() {
            let tx = &mut self.pending_txs[i];
            let rto = TX_RTO_INITIAL_US << (tx.attempts.saturating_sub(1).min(3) as u32);
            if now_us.saturating_sub(tx.last_tx_us) >= rto {
                if tx.attempts >= TX_MAX_ATTEMPTS {
                    let removed = self.pending_txs.remove(i);
                    match removed.kind {
                        PendingTxKind::AllocateUnauth | PendingTxKind::AllocateAuth => {
                            failed_alloc = true;
                        }
                        PendingTxKind::CreatePermission { peer_ip } => {
                            for b in self.peers_by_addr.values_mut() {
                                if b.peer_addr.ip() == peer_ip {
                                    if b.perm_installed
                                        && b.last_perm_us > 0
                                        && now_us.saturating_sub(b.last_perm_us) >= PERM_EXPIRY_US
                                    {
                                        b.perm_installed = false;
                                    }
                                    let backoff =
                                        2_000_000u64 << (b.perm_backoff_shift.min(4) as u32);
                                    b.perm_backoff_shift = b.perm_backoff_shift.saturating_add(1);
                                    b.next_perm_retry_us = now_us.saturating_add(backoff);
                                }
                            }
                        }
                        PendingTxKind::ChannelBind { peer_addr, .. } => {
                            if let Some(b) = self.peers_by_addr.get_mut(&peer_addr) {
                                if b.channel_bound
                                    && b.last_bind_us > 0
                                    && now_us.saturating_sub(b.last_bind_us)
                                        >= CHANNEL_BIND_EXPIRY_US
                                {
                                    b.channel_bound = false;
                                }
                                let backoff =
                                    2_000_000u64 << (b.bind_backoff_shift.min(4) as u32);
                                b.bind_backoff_shift = b.bind_backoff_shift.saturating_add(1);
                                b.next_bind_retry_us = now_us.saturating_add(backoff);
                            }
                        }
                        PendingTxKind::Refresh { .. } => {
                            let backoff =
                                5_000_000u64 << (self.refresh_backoff_shift.min(4) as u32);
                            self.refresh_backoff_shift =
                                self.refresh_backoff_shift.saturating_add(1);
                            self.next_refresh_retry_us = now_us.saturating_add(backoff);
                        }
                    }
                    continue;
                }
                tx.attempts += 1;
                tx.last_tx_us = now_us;
                if let Some(srv) = server_opt {
                    outbound.push((srv, tx.packet.clone()));
                }
            }
            i += 1;
        }
        if failed_alloc && self.phase == AllocPhase::Allocating {
            event = self.failover_or_fail(now_us, &mut outbound);
        }

        if self.phase == AllocPhase::Allocated {
            if self.is_allocation_expired(now_us) {
                // Allocation lifetime elapsed without a successful Refresh: exit `Allocated`
                // and trigger a clean re-Allocate so we never lie `is_allocated() == true`.
                self.reset_and_reallocate(now_us, &mut outbound);
                return (event, outbound);
            }

            // Expire any server-side 10-min ChannelBind / 5-min Permission whose refresh failed
            // or timed out so `wrap_outgoing` falls back to `Send Indication` instead of blackholing.
            self.perm_ips
                .retain(|_, ts| *ts > 0 && now_us.saturating_sub(*ts) < PERM_EXPIRY_US);
            for b in self.peers_by_addr.values_mut() {
                if b.channel_bound
                    && b.last_bind_us > 0
                    && now_us.saturating_sub(b.last_bind_us) >= CHANNEL_BIND_EXPIRY_US
                {
                    b.channel_bound = false;
                }
                if b.perm_installed
                    && b.last_perm_us > 0
                    && now_us.saturating_sub(b.last_perm_us) >= PERM_EXPIRY_US
                {
                    b.perm_installed = false;
                }
            }

            // Periodic Allocation Refresh (`lifetime / 2`, capped at 240s, respecting backoff).
            let refresh_interval_us = ((self.lifetime_s as u64) / 2).clamp(30, 240) * 1_000_000;
            let refresh_pending = self
                .pending_txs
                .iter()
                .any(|t| matches!(t.kind, PendingTxKind::Refresh { .. }));
            if !refresh_pending
                && now_us >= self.next_refresh_retry_us
                && now_us.saturating_sub(self.last_refresh_us) >= refresh_interval_us
            {
                if let Some((srv, pkt)) = self.queue_refresh(self.lifetime_s, now_us, 0) {
                    outbound.push((srv, pkt));
                }
            }

            outbound.extend(self.drive_peer_bindings(now_us));
        }

        (event, outbound)
    }

    /// Builds a single authenticated `Refresh(LIFETIME = 0)` packet for clean `Drop` teardown
    /// so `coturn:4.6` immediately frees the allocation (preventing `--user-quota=12` leaks).
    pub fn build_deallocate_packet(&self) -> Option<(SocketAddr, Vec<u8>)> {
        if self.phase != AllocPhase::Allocated {
            return None;
        }
        let srv = self.current_server()?;
        let realm = self.realm.as_deref()?;
        let nonce = self.nonce.as_deref()?;
        let key = self.auth_key.as_ref()?;
        let tx_id = gen_tx_id();
        let mut buf = start_stun_message(TURN_REFRESH_REQUEST, &tx_id);
        append_attr(&mut buf, ATTR_LIFETIME, &0u32.to_be_bytes());
        finalize_stun_message(&mut buf, Some((&srv.username, realm, nonce, key)));
        Some((srv.addr, buf))
    }

    fn update_credentials(&mut self, realm: Option<String>, nonce: Option<String>) -> bool {
        if let Some(r) = realm {
            self.realm = Some(r);
        }
        if let Some(n) = nonce {
            self.nonce = Some(n);
        }
        let (Some(srv), Some(realm)) = (self.current_server(), self.realm.as_deref()) else {
            return false;
        };
        if self.nonce.is_none() {
            return false;
        }
        self.auth_key = Some(long_term_key(&srv.username, realm, &srv.credential));
        true
    }

    fn start_unauth_allocate(&mut self, now_us: u64) -> Option<(SocketAddr, Vec<u8>)> {
        let srv_addr = self.server_addr()?;
        let tx_id = gen_tx_id();
        let mut buf = start_stun_message(TURN_ALLOCATE_REQUEST, &tx_id);
        append_attr(&mut buf, ATTR_REQUESTED_TRANSPORT, &[PROTO_UDP, 0, 0, 0]);
        finalize_stun_message(&mut buf, None);
        self.phase = AllocPhase::Allocating;
        self.pending_txs.push(PendingTx {
            tx_id,
            kind: PendingTxKind::AllocateUnauth,
            packet: buf.clone(),
            last_tx_us: now_us,
            attempts: 1,
            stale_retries: 0,
        });
        Some((srv_addr, buf))
    }

    fn queue_auth_allocate(
        &mut self,
        now_us: u64,
        stale_retries: u8,
    ) -> Option<(SocketAddr, Vec<u8>)> {
        let srv = self.current_server()?.clone();
        let realm = self.realm.clone()?;
        let nonce = self.nonce.clone()?;
        let key = self.auth_key?;
        let tx_id = gen_tx_id();
        let mut buf = start_stun_message(TURN_ALLOCATE_REQUEST, &tx_id);
        append_attr(&mut buf, ATTR_REQUESTED_TRANSPORT, &[PROTO_UDP, 0, 0, 0]);
        finalize_stun_message(&mut buf, Some((&srv.username, &realm, &nonce, &key)));
        self.phase = AllocPhase::Allocating;
        self.pending_txs.push(PendingTx {
            tx_id,
            kind: PendingTxKind::AllocateAuth,
            packet: buf.clone(),
            last_tx_us: now_us,
            attempts: 1,
            stale_retries,
        });
        Some((srv.addr, buf))
    }

    fn queue_refresh(
        &mut self,
        lifetime_s: u32,
        now_us: u64,
        stale_retries: u8,
    ) -> Option<(SocketAddr, Vec<u8>)> {
        let srv = self.current_server()?.clone();
        let realm = self.realm.clone()?;
        let nonce = self.nonce.clone()?;
        let key = self.auth_key?;
        let tx_id = gen_tx_id();
        let mut buf = start_stun_message(TURN_REFRESH_REQUEST, &tx_id);
        append_attr(&mut buf, ATTR_LIFETIME, &lifetime_s.to_be_bytes());
        finalize_stun_message(&mut buf, Some((&srv.username, &realm, &nonce, &key)));
        self.pending_txs.push(PendingTx {
            tx_id,
            kind: PendingTxKind::Refresh { lifetime_s },
            packet: buf.clone(),
            last_tx_us: now_us,
            attempts: 1,
            stale_retries,
        });
        Some((srv.addr, buf))
    }

    fn queue_create_perm(
        &mut self,
        peer_ip: IpAddr,
        now_us: u64,
        stale_retries: u8,
    ) -> Option<(SocketAddr, Vec<u8>)> {
        if !is_turn_allowed_peer_ip(peer_ip) {
            return None;
        }
        let srv = self.current_server()?.clone();
        let realm = self.realm.clone()?;
        let nonce = self.nonce.clone()?;
        let key = self.auth_key?;
        let tx_id = gen_tx_id();
        let mut buf = start_stun_message(TURN_CREATE_PERM_REQUEST, &tx_id);
        let xpeer = encode_xor_address(SocketAddr::new(peer_ip, 9), &tx_id);
        append_attr(&mut buf, ATTR_XOR_PEER_ADDRESS, &xpeer);
        finalize_stun_message(&mut buf, Some((&srv.username, &realm, &nonce, &key)));
        self.pending_txs.push(PendingTx {
            tx_id,
            kind: PendingTxKind::CreatePermission { peer_ip },
            packet: buf.clone(),
            last_tx_us: now_us,
            attempts: 1,
            stale_retries,
        });
        Some((srv.addr, buf))
    }

    fn queue_channel_bind(
        &mut self,
        peer_addr: SocketAddr,
        channel: u16,
        now_us: u64,
        stale_retries: u8,
    ) -> Option<(SocketAddr, Vec<u8>)> {
        if !is_turn_allowed_peer_ip(peer_addr.ip()) {
            return None;
        }
        let srv = self.current_server()?.clone();
        let realm = self.realm.clone()?;
        let nonce = self.nonce.clone()?;
        let key = self.auth_key?;
        let tx_id = gen_tx_id();
        let mut buf = start_stun_message(TURN_CHANNEL_BIND_REQUEST, &tx_id);
        let ch_attr = [(channel >> 8) as u8, (channel & 0xff) as u8, 0, 0];
        append_attr(&mut buf, ATTR_CHANNEL_NUMBER, &ch_attr);
        let xpeer = encode_xor_address(peer_addr, &tx_id);
        append_attr(&mut buf, ATTR_XOR_PEER_ADDRESS, &xpeer);
        finalize_stun_message(&mut buf, Some((&srv.username, &realm, &nonce, &key)));
        self.pending_txs.push(PendingTx {
            tx_id,
            kind: PendingTxKind::ChannelBind { peer_addr, channel },
            packet: buf.clone(),
            last_tx_us: now_us,
            attempts: 1,
            stale_retries,
        });
        Some((srv.addr, buf))
    }

    fn drive_peer_bindings(&mut self, now_us: u64) -> Vec<(SocketAddr, Vec<u8>)> {
        let mut out = Vec::new();
        let expected_v4 = self.expected_peer_is_ipv4();
        let peers: Vec<(SocketAddr, u16, bool, bool, u64, u64, bool, bool, u64, u64)> = self
            .peers_by_addr
            .values()
            .map(|b| {
                (
                    b.peer_addr,
                    b.channel,
                    b.perm_installed,
                    b.channel_bound,
                    b.last_perm_us,
                    b.last_bind_us,
                    b.perm_failed,
                    b.bind_failed,
                    b.next_perm_retry_us,
                    b.next_bind_retry_us,
                )
            })
            .collect();

        for (
            peer_addr,
            channel,
            perm_installed,
            channel_bound,
            last_perm_us,
            last_bind_us,
            perm_failed,
            bind_failed,
            next_perm_retry_us,
            next_bind_retry_us,
        ) in peers
        {
            if let Some(srv_v4) = expected_v4 {
                if peer_addr.is_ipv4() != srv_v4 {
                    continue;
                }
            }
            let perm_needed = !perm_failed
                && now_us >= next_perm_retry_us
                && (!perm_installed || now_us.saturating_sub(last_perm_us) >= PERM_REFRESH_US);
            let perm_expired =
                !perm_installed || now_us.saturating_sub(last_perm_us) >= PERM_EXPIRY_US;
            let perm_pending = self.pending_txs.iter().any(|t| {
                matches!(t.kind, PendingTxKind::CreatePermission { peer_ip } if peer_ip == peer_addr.ip())
            });
            if perm_needed && !perm_pending && (!channel_bound || bind_failed || perm_expired) {
                if let Some(pkt) = self.queue_create_perm(peer_addr.ip(), now_us, 0) {
                    out.push(pkt);
                }
            }

            let bind_needed = !bind_failed
                && now_us >= next_bind_retry_us
                && (!channel_bound || now_us.saturating_sub(last_bind_us) >= CHANNEL_BIND_REFRESH_US);
            let bind_pending = self.pending_txs.iter().any(|t| {
                matches!(t.kind, PendingTxKind::ChannelBind { peer_addr: p, .. } if p == peer_addr)
            });
            if bind_needed && !bind_pending {
                if let Some(pkt) = self.queue_channel_bind(peer_addr, channel, now_us, 0) {
                    out.push(pkt);
                }
            }
        }
        out
    }

    fn reset_and_reallocate(&mut self, now_us: u64, outbound: &mut Vec<(SocketAddr, Vec<u8>)>) {
        self.pending_txs.clear();
        self.relayed_addr = None;
        self.last_refresh_us = 0;
        self.perm_ips.clear();
        self.next_refresh_retry_us = 0;
        self.refresh_backoff_shift = 0;
        for b in self.peers_by_addr.values_mut() {
            b.perm_installed = false;
            b.channel_bound = false;
            b.last_perm_us = 0;
            b.last_bind_us = 0;
            b.next_perm_retry_us = 0;
            b.next_bind_retry_us = 0;
            b.perm_backoff_shift = 0;
            b.bind_backoff_shift = 0;
        }
        if let Some(pkt) = self
            .queue_auth_allocate(now_us, 0)
            .or_else(|| self.start_unauth_allocate(now_us))
        {
            outbound.push(pkt);
        } else {
            self.phase = AllocPhase::Failed;
        }
    }

    fn failover_or_fail(
        &mut self,
        now_us: u64,
        outbound: &mut Vec<(SocketAddr, Vec<u8>)>,
    ) -> Option<TurnEvent> {
        self.pending_txs.clear();
        self.realm = None;
        self.nonce = None;
        self.auth_key = None;
        self.relayed_addr = None;
        self.perm_ips.clear();
        self.next_refresh_retry_us = 0;
        self.refresh_backoff_shift = 0;
        for b in self.peers_by_addr.values_mut() {
            b.perm_installed = false;
            b.channel_bound = false;
            b.last_perm_us = 0;
            b.last_bind_us = 0;
            b.perm_failed = false;
            b.bind_failed = false;
            b.next_perm_retry_us = 0;
            b.next_bind_retry_us = 0;
            b.perm_backoff_shift = 0;
            b.bind_backoff_shift = 0;
        }
        if self.active_server_idx + 1 < self.servers.len() {
            self.active_server_idx += 1;
            if let Some(pkt) = self.start_unauth_allocate(now_us) {
                outbound.push(pkt);
            }
            None
        } else {
            self.phase = AllocPhase::Failed;
            Some(TurnEvent::Failed)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn rfc_crypto_vectors_md5_sha1_hmac_crc32() {
        // RFC 1321 MD5
        assert_eq!(hex(&md5(b"")), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(hex(&md5(b"abc")), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(
            hex(&md5(b"message digest")),
            "f96b697d7cb7938d525a2f31aaf161d0"
        );
        // FIPS 180-4 SHA-1
        assert_eq!(
            hex(&sha1(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        // RFC 2202 HMAC-SHA1 vector #2
        assert_eq!(
            hex(&hmac_sha1(b"Jefe", b"what do ya want for nothing?")),
            "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79"
        );
        // IEEE 802.3 CRC-32 standard check value
        assert_eq!(crc32_ieee(b"123456789"), 0xcbf4_3926);
    }

    #[test]
    fn turn_servers_json_parser_filters_udp_turn_only() {
        let json = r#"[
            {
                "urls": [
                    "stun:stun.example.com:3478",
                    "turn:43.139.1.2:3478?transport=tcp",
                    "turns:43.139.1.2:5349",
                    "turn:43.139.1.2:3478?transport=udp",
                    "TURN:[2001:db8::1]"
                ],
                "username": "1760000000:mac-1",
                "credential": "s3cr3t/key+=="
            },
            {
                "urls": "turn:backup.example.com",
                "username": "u2",
                "credential": "p2"
            }
        ]"#;
        let specs = parse_turn_servers_json(json);
        assert_eq!(specs.len(), 3);
        assert_eq!(specs[0].host_port, "43.139.1.2:3478");
        assert_eq!(specs[0].username, "1760000000:mac-1");
        assert_eq!(specs[0].credential, "s3cr3t/key+==");
        assert_eq!(specs[1].host_port, "[2001:db8::1]:3478");
        assert_eq!(specs[2].host_port, "backup.example.com:3478");
    }

    #[test]
    fn denied_peer_ip_matches_coturn_config() {
        for denied in [
            "0.0.0.1",
            "10.0.0.5",
            "100.64.0.1",
            "100.127.255.254",
            "127.0.0.1",
            "169.254.1.1",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.16",
            "224.0.0.1",
            "::1",
            "fc00::1",
            "fd7a:115c:a1e0::1",
            "fe80::1",
            "::ffff:192.168.1.1",
        ] {
            let ip: IpAddr = denied.parse().unwrap();
            assert!(!is_turn_allowed_peer_ip(ip), "{denied} must be denied");
        }
        for allowed in [
            "198.51.100.1",
            "203.0.113.42",
            "8.8.8.8",
            "100.128.0.1",
            "172.32.0.1",
            "2001:db8::42",
        ] {
            let ip: IpAddr = allowed.parse().unwrap();
            assert!(is_turn_allowed_peer_ip(ip), "{allowed} must be allowed");
        }
    }

    #[test]
    fn candidate_json_format_and_parse_roundtrip() {
        let v4: SocketAddr = "198.51.100.9:49160".parse().unwrap();
        let j4 = format_local_candidate_json(v4, true);
        assert_eq!(j4, r#"{"ip":"198.51.100.9","port":49160,"relayed":true}"#);
        assert_eq!(parse_candidate_json(&j4), Some((v4, true)));

        let v6: SocketAddr = "[2001:db8::9]:49161".parse().unwrap();
        let j6 = format_local_candidate_json(v6, false);
        assert_eq!(parse_candidate_json(&j6), Some((v6, false)));

        assert_eq!(
            parse_candidate_json(r#"{"endpoint":"203.0.113.5:50000","relayed":true}"#),
            Some(("203.0.113.5:50000".parse().unwrap(), true))
        );
    }

    #[test]
    fn message_integrity_and_fingerprint_order_matches_rfc5389() {
        let tx_id = [0x11u8; 12];
        let key = long_term_key("user", "linkshell", "pass");
        let mut buf = start_stun_message(TURN_ALLOCATE_REQUEST, &tx_id);
        append_attr(&mut buf, ATTR_REQUESTED_TRANSPORT, &[PROTO_UDP, 0, 0, 0]);
        finalize_stun_message(&mut buf, Some(("user", "linkshell", "nonce-123", &key)));

        assert!(verify_message_integrity(&buf, &key));
        let (mt, parsed_tx, attrs) = parse_stun_message(&buf).unwrap();
        assert_eq!(mt, TURN_ALLOCATE_REQUEST);
        assert_eq!(parsed_tx, tx_id);
        assert!(attrs.has_fingerprint && attrs.fingerprint_valid);
    }

    #[test]
    fn turn_skips_ipv6_on_ipv4_server_stops_403_flood_and_recovers_437() {
        let srv_addr: SocketAddr = "198.51.100.10:3478".parse().unwrap();
        let mut client = TurnClient::new(
            vec![ResolvedTurnServer {
                addr: srv_addr,
                username: "u".to_string(),
                credential: "p".to_string(),
            }],
            false,
        );

        // 1. IPv6 peer must be skipped on IPv4 TURN server (avoids 443 Peer Address Family Mismatch).
        let v6_peer: SocketAddr = "[2001:4860:4860::8888]:50000".parse().unwrap();
        assert!(!client.ensure_peer(v6_peer));

        // 2. Complete Allocate (unauth -> 401 -> auth -> Allocate Success).
        let (_, out0) = client.poll(100_000);
        assert_eq!(out0.len(), 1);
        let (_, tx0, _) = parse_stun_message(&out0[0].1).unwrap();
        let mut err401 = start_stun_message(TURN_ALLOCATE_ERROR, &tx0);
        append_attr(&mut err401, ATTR_ERROR_CODE, &[0, 0, 4, 1]);
        append_attr(&mut err401, ATTR_REALM, b"linkshell");
        append_attr(&mut err401, ATTR_NONCE, b"n1");
        finalize_stun_message(&mut err401, None);
        let (_, out1) = client.on_datagram(srv_addr, &err401, 110_000);
        assert_eq!(out1.len(), 1);
        let (_, tx1, _) = parse_stun_message(&out1[0].1).unwrap();
        let mut ok_alloc = start_stun_message(TURN_ALLOCATE_SUCCESS, &tx1);
        let xr = encode_xor_address("198.51.100.20:49160".parse().unwrap(), &tx1);
        append_attr(&mut ok_alloc, ATTR_XOR_RELAYED_ADDRESS, &xr);
        append_attr(&mut ok_alloc, ATTR_LIFETIME, &600u32.to_be_bytes());
        finalize_stun_message(&mut ok_alloc, None);
        let (ev, _) = client.on_datagram(srv_addr, &ok_alloc, 120_000);
        assert!(matches!(ev, Some(TurnEvent::Allocated { .. })));

        // 3. Register an IPv4 peer, simulate 403 Forbidden on CreatePermission & ChannelBind ->
        //    ZERO follow-up flood packets across 100 poll ticks!
        let peer4: SocketAddr = "203.0.113.50:55555".parse().unwrap();
        assert!(client.ensure_peer(peer4));
        let (_, reqs) = client.poll(130_000);
        assert_eq!(reqs.len(), 2); // CreatePermission + ChannelBind
        for (_, pkt) in &reqs {
            let (mt, tx_id, _) = parse_stun_message(pkt).unwrap();
            let err_type = if mt == TURN_CREATE_PERM_REQUEST {
                TURN_CREATE_PERM_ERROR
            } else {
                TURN_CHANNEL_BIND_ERROR
            };
            let mut err403 = start_stun_message(err_type, &tx_id);
            append_attr(&mut err403, ATTR_ERROR_CODE, &[0, 0, 4, 3]);
            finalize_stun_message(&mut err403, None);
            let (_, follow) = client.on_datagram(srv_addr, &err403, 140_000);
            assert!(follow.is_empty());
        }
        for i in 1..=100u64 {
            let (_, flood) = client.poll(140_000 + i * 4_000);
            assert!(
                flood.is_empty(),
                "403 error must NEVER trigger 250Hz retry flood (tick {i} emitted {})",
                flood.len()
            );
        }

        // 4. Register a second peer and simulate 437 Allocation Mismatch -> triggers clean re-Allocate!
        let peer4b: SocketAddr = "203.0.113.51:55556".parse().unwrap();
        assert!(client.ensure_peer(peer4b));
        let (_, reqs_b) = client.poll(600_000);
        assert!(!reqs_b.is_empty());
        let (mt_b, tx_b, _) = parse_stun_message(&reqs_b[0].1).unwrap();
        let err_type_b = if mt_b == TURN_CREATE_PERM_REQUEST {
            TURN_CREATE_PERM_ERROR
        } else {
            TURN_CHANNEL_BIND_ERROR
        };
        let mut err437 = start_stun_message(err_type_b, &tx_b);
        append_attr(&mut err437, ATTR_ERROR_CODE, &[0, 0, 4, 37]);
        finalize_stun_message(&mut err437, None);
        let (_, realloc) = client.on_datagram(srv_addr, &err437, 610_000);
        assert_eq!(realloc.len(), 1);
        let (re_mt, _, _) = parse_stun_message(&realloc[0].1).unwrap();
        assert_eq!(
            re_mt, TURN_ALLOCATE_REQUEST,
            "437 Allocation Mismatch must trigger clean re-Allocate"
        );
        assert!(!client.is_allocated());

        // 5. Re-complete Allocate, then trigger periodic Refresh -> simulate 403 Refresh error ->
        //    ZERO 250 Hz Refresh flood across 100 poll ticks!
        let (_, re_tx, _) = parse_stun_message(&realloc[0].1).unwrap();
        let mut ok_realloc = start_stun_message(TURN_ALLOCATE_SUCCESS, &re_tx);
        let xr2 = encode_xor_address("198.51.100.21:49162".parse().unwrap(), &re_tx);
        append_attr(&mut ok_realloc, ATTR_XOR_RELAYED_ADDRESS, &xr2);
        append_attr(&mut ok_realloc, ATTR_LIFETIME, &120u32.to_be_bytes());
        finalize_stun_message(&mut ok_realloc, None);
        let (ev2, _) = client.on_datagram(srv_addr, &ok_realloc, 700_000);
        assert!(matches!(ev2, Some(TurnEvent::Allocated { .. })));

        // Advance past lifetime/2 (60s) to fire Refresh.
        let refresh_t = 700_000 + 61_000_000;
        let (_, ref_out) = client.poll(refresh_t);
        let ref_pkt = ref_out
            .iter()
            .find(|(_, p)| parse_stun_message(p).map(|(m, _, _)| m) == Some(TURN_REFRESH_REQUEST))
            .expect("expected periodic Refresh request");
        let (_, ref_tx, _) = parse_stun_message(&ref_pkt.1).unwrap();
        let mut ref_err = start_stun_message(TURN_REFRESH_ERROR, &ref_tx);
        append_attr(&mut ref_err, ATTR_ERROR_CODE, &[0, 0, 4, 3]);
        finalize_stun_message(&mut ref_err, None);
        let (_, follow_ref) = client.on_datagram(srv_addr, &ref_err, refresh_t + 10_000);
        assert!(follow_ref.is_empty());

        for i in 1..=100u64 {
            let (_, flood) = client.poll(refresh_t + 10_000 + i * 4_000);
            let has_refresh = flood
                .iter()
                .any(|(_, p)| parse_stun_message(p).map(|(m, _, _)| m) == Some(TURN_REFRESH_REQUEST));
            assert!(
                !has_refresh,
                "Refresh error must back off >=5s and never cause 250Hz flood (tick {i})"
            );
        }
    }

    fn complete_test_alloc(client: &mut TurnClient, srv_addr: SocketAddr, lifetime_s: u32, t0: u64) {
        let (_, out0) = client.poll(t0);
        assert_eq!(out0.len(), 1);
        let (_, tx0, _) = parse_stun_message(&out0[0].1).unwrap();
        let mut err401 = start_stun_message(TURN_ALLOCATE_ERROR, &tx0);
        append_attr(&mut err401, ATTR_ERROR_CODE, &[0, 0, 4, 1]);
        append_attr(&mut err401, ATTR_REALM, b"linkshell");
        append_attr(&mut err401, ATTR_NONCE, b"n1");
        finalize_stun_message(&mut err401, None);
        let (_, out1) = client.on_datagram(srv_addr, &err401, t0 + 10_000);
        assert_eq!(out1.len(), 1);
        let (_, tx1, _) = parse_stun_message(&out1[0].1).unwrap();
        let mut ok_alloc = start_stun_message(TURN_ALLOCATE_SUCCESS, &tx1);
        let xr = encode_xor_address("198.51.100.20:49160".parse().unwrap(), &tx1);
        append_attr(&mut ok_alloc, ATTR_XOR_RELAYED_ADDRESS, &xr);
        append_attr(&mut ok_alloc, ATTR_LIFETIME, &lifetime_s.to_be_bytes());
        finalize_stun_message(&mut ok_alloc, None);
        let (ev, _) = client.on_datagram(srv_addr, &ok_alloc, t0 + 20_000);
        assert!(matches!(ev, Some(TurnEvent::Allocated { .. })));
    }

    #[test]
    fn turn_rejects_clash_fake_ip_peers() {
        for fake in [
            "198.18.0.1",
            "198.18.255.254",
            "198.19.0.1",
            "198.19.255.254",
            "::ffff:198.18.0.1",
            "::ffff:198.19.12.34",
        ] {
            let ip: IpAddr = fake.parse().unwrap();
            assert!(!is_turn_allowed_peer_ip(ip), "{fake} must be rejected by TURN");
        }
        assert!(is_turn_allowed_peer_ip("198.17.255.254".parse().unwrap()));
        assert!(is_turn_allowed_peer_ip("198.20.0.1".parse().unwrap()));
    }

    #[test]
    fn turn_channel_bind_401_retry_and_10min_expiry_fallback_to_send_indication() {
        let srv_addr: SocketAddr = "198.51.100.10:3478".parse().unwrap();
        let mut client = TurnClient::new(
            vec![ResolvedTurnServer {
                addr: srv_addr,
                username: "u".to_string(),
                credential: "p".to_string(),
            }],
            false,
        );
        complete_test_alloc(&mut client, srv_addr, 3600, 100_000);

        let peer: SocketAddr = "203.0.113.70:50000".parse().unwrap();
        assert!(client.ensure_peer(peer));
        let (_, reqs) = client.poll(130_000);
        assert_eq!(reqs.len(), 2);

        // Both CreatePermission and ChannelBind must retry cleanly on 401 with refreshed nonce!
        let mut retried = Vec::new();
        for (_, pkt) in &reqs {
            let (mt, tx_id, _) = parse_stun_message(pkt).unwrap();
            let err_mt = if mt == TURN_CREATE_PERM_REQUEST {
                TURN_CREATE_PERM_ERROR
            } else {
                TURN_CHANNEL_BIND_ERROR
            };
            let mut err401 = start_stun_message(err_mt, &tx_id);
            append_attr(&mut err401, ATTR_ERROR_CODE, &[0, 0, 4, 1]);
            append_attr(&mut err401, ATTR_REALM, b"linkshell");
            append_attr(&mut err401, ATTR_NONCE, b"n2");
            finalize_stun_message(&mut err401, None);
            let (_, follow) = client.on_datagram(srv_addr, &err401, 140_000);
            assert_eq!(follow.len(), 1, "401 on {mt:#x} must trigger authenticated retry");
            retried.push(follow[0].1.clone());
        }

        // Complete the retried CreatePermission & ChannelBind at t=150_000.
        for pkt in &retried {
            let (mt, tx_id, _) = parse_stun_message(pkt).unwrap();
            let ok_mt = if mt == TURN_CREATE_PERM_REQUEST {
                TURN_CREATE_PERM_SUCCESS
            } else {
                TURN_CHANNEL_BIND_SUCCESS
            };
            let mut ok = start_stun_message(ok_mt, &tx_id);
            finalize_stun_message(&mut ok, None);
            let _ = client.on_datagram(srv_addr, &ok, 150_000);
        }

        // Bound peer uses 4-byte ChannelData (top two bits == 0b01).
        let mut wire = Vec::new();
        assert_eq!(client.wrap_outgoing(peer, b"hello", &mut wire), Some(srv_addr));
        assert_eq!(wire[0] & 0xc0, 0x40, "bound peer must use ChannelData");

        // Advance past 570s without any successful ChannelBind refresh (simulating lost/failed refresh).
        // ChannelBind MUST expire -> wrap_outgoing falls back to Send Indication (0x0016) and
        // poll() drives CreatePermission + ChannelBind instead of blackholing dead ChannelData!
        let t_expired = 150_000 + CHANNEL_BIND_EXPIRY_US + 1_000_000;
        let (_, expired_out) = client.poll(t_expired);
        assert!(
            expired_out
                .iter()
                .any(|(_, p)| parse_stun_message(p).map(|(m, _, _)| m) == Some(TURN_CREATE_PERM_REQUEST)),
            "expired permission must trigger CreatePermission refresh"
        );
        assert!(
            expired_out
                .iter()
                .any(|(_, p)| parse_stun_message(p).map(|(m, _, _)| m) == Some(TURN_CHANNEL_BIND_REQUEST)),
            "expired channel must trigger ChannelBind retry"
        );
        assert_eq!(client.wrap_outgoing(peer, b"fallback", &mut wire), Some(srv_addr));
        assert_eq!(
            u16::from_be_bytes([wire[0], wire[1]]),
            TURN_SEND_INDICATION,
            "expired ChannelBind must fall back to Send Indication instead of blackholing ChannelData"
        );

        // Re-bind channel, then verify permanent 400 error on ChannelBind immediately clears channel_bound.
        let bind_pkt = expired_out
            .iter()
            .find(|(_, p)| parse_stun_message(p).map(|(m, _, _)| m) == Some(TURN_CHANNEL_BIND_REQUEST))
            .unwrap();
        let (_, bind_tx, _) = parse_stun_message(&bind_pkt.1).unwrap();
        let mut ok_bind = start_stun_message(TURN_CHANNEL_BIND_SUCCESS, &bind_tx);
        finalize_stun_message(&mut ok_bind, None);
        let _ = client.on_datagram(srv_addr, &ok_bind, t_expired + 10_000);
        assert_eq!(client.wrap_outgoing(peer, b"rebound", &mut wire), Some(srv_addr));
        assert_eq!(wire[0] & 0xc0, 0x40);

        let t_refresh = t_expired + 10_000 + CHANNEL_BIND_REFRESH_US + 1_000_000;
        let (_, refresh_out) = client.poll(t_refresh);
        let bind_pkt2 = refresh_out
            .iter()
            .find(|(_, p)| parse_stun_message(p).map(|(m, _, _)| m) == Some(TURN_CHANNEL_BIND_REQUEST))
            .expect("expected ChannelBind refresh at 240s");
        let (_, bind_tx2, _) = parse_stun_message(&bind_pkt2.1).unwrap();
        let mut err400 = start_stun_message(TURN_CHANNEL_BIND_ERROR, &bind_tx2);
        append_attr(&mut err400, ATTR_ERROR_CODE, &[0, 0, 4, 0]);
        finalize_stun_message(&mut err400, None);
        let _ = client.on_datagram(srv_addr, &err400, t_refresh + 10_000);
        assert_eq!(client.wrap_outgoing(peer, b"after400", &mut wire), Some(srv_addr));
        assert_eq!(
            u16::from_be_bytes([wire[0], wire[1]]),
            TURN_SEND_INDICATION,
            "permanent ChannelBind 400 must clear channel_bound immediately"
        );
    }

    #[test]
    fn turn_allocation_refresh_expiry_exits_allocated_and_reallocates() {
        let srv_addr: SocketAddr = "198.51.100.10:3478".parse().unwrap();
        let mut client = TurnClient::new(
            vec![ResolvedTurnServer {
                addr: srv_addr,
                username: "u".to_string(),
                credential: "p".to_string(),
            }],
            false,
        );
        complete_test_alloc(&mut client, srv_addr, 120, 100_000);
        assert!(client.is_allocated());

        // Trigger Refresh at t = 61s and let all 4 attempts time out (no server response).
        let t_ref = 120_000 + 61_000_000;
        let (_, out_ref) = client.poll(t_ref);
        assert!(out_ref
            .iter()
            .any(|(_, p)| parse_stun_message(p).map(|(m, _, _)| m) == Some(TURN_REFRESH_REQUEST)));
        for step in 1..=5u64 {
            let _ = client.poll(t_ref + step * 3_000_000);
        }
        // Still within lifetime before 105s -> remains allocated while backing off.
        assert!(client.is_allocated());

        // Advance past allocation expiry (120 - 15 = 105s) without successful Refresh:
        // poll() MUST exit Allocated (`!is_allocated()`) and emit a fresh TURN_ALLOCATE_REQUEST!
        let t_exp = 120_000 + 106_000_000;
        let (_, realloc_out) = client.poll(t_exp);
        assert!(
            !client.is_allocated(),
            "expired TURN allocation must exit Allocated instead of lying is_allocated() == true"
        );
        let alloc_pkt = realloc_out
            .iter()
            .find(|(_, p)| parse_stun_message(p).map(|(m, _, _)| m) == Some(TURN_ALLOCATE_REQUEST))
            .expect("expired TURN allocation must trigger clean re-Allocate");
        let (_, tx_re, _) = parse_stun_message(&alloc_pkt.1).unwrap();
        let mut ok_re = start_stun_message(TURN_ALLOCATE_SUCCESS, &tx_re);
        let xr2 = encode_xor_address("198.51.100.25:49200".parse().unwrap(), &tx_re);
        append_attr(&mut ok_re, ATTR_XOR_RELAYED_ADDRESS, &xr2);
        append_attr(&mut ok_re, ATTR_LIFETIME, &600u32.to_be_bytes());
        finalize_stun_message(&mut ok_re, None);
        let (ev, _) = client.on_datagram(srv_addr, &ok_re, t_exp + 20_000);
        assert!(matches!(ev, Some(TurnEvent::Allocated { .. })));
        assert!(client.is_allocated());
        assert_eq!(
            client.relayed_addr(),
            Some("198.51.100.25:49200".parse().unwrap())
        );
    }

    #[test]
    fn turn_peer_table_evicts_failed_and_lru_peers_past_32_slots() {
        let srv_addr: SocketAddr = "198.51.100.10:3478".parse().unwrap();
        let mut client = TurnClient::new(
            vec![ResolvedTurnServer {
                addr: srv_addr,
                username: "u".to_string(),
                credential: "p".to_string(),
            }],
            false,
        );
        complete_test_alloc(&mut client, srv_addr, 600, 100_000);

        let peers: Vec<SocketAddr> = (0..34u16)
            .map(|i| SocketAddr::new(IpAddr::V4(Ipv4Addr::new(203, 0, 113, (i + 1) as u8)), 50000 + i))
            .collect();
        for p in &peers[..32] {
            assert!(client.ensure_peer(*p));
        }
        assert_eq!(client.peers_by_addr.len(), 32);
        assert_eq!(client.peers_by_channel.len(), 32);

        // Mark peer[1] as permanently failed and touch peer[0] via wrap_outgoing so peer[0] is hottest.
        client.peers_by_addr.get_mut(&peers[1]).unwrap().perm_failed = true;
        let mut scratch = Vec::new();
        assert_eq!(client.wrap_outgoing(peers[0], b"hot", &mut scratch), Some(srv_addr));

        // 33rd peer MUST succeed and evict failed peer[1] first (keeping hot peer[0] intact!).
        assert!(client.ensure_peer(peers[32]));
        assert_eq!(client.peers_by_addr.len(), 32);
        assert_eq!(client.peers_by_channel.len(), 32);
        assert!(!client.peers_by_addr.contains_key(&peers[1]), "failed peer must be evicted first");
        assert!(client.peers_by_addr.contains_key(&peers[0]), "recently active peer must stay");
        assert!(client.peers_by_addr.contains_key(&peers[32]));

        // 34th peer MUST succeed and evict oldest LRU peer[2] (NOT hot peer[0] or new peer[32])!
        assert!(client.ensure_peer(peers[33]));
        assert_eq!(client.peers_by_addr.len(), 32);
        assert_eq!(client.peers_by_channel.len(), 32);
        assert!(!client.peers_by_addr.contains_key(&peers[2]), "oldest LRU peer must be evicted next");
        assert!(client.peers_by_addr.contains_key(&peers[0]), "active hot peer must remain");
        assert!(client.peers_by_addr.contains_key(&peers[32]));
        assert!(client.peers_by_addr.contains_key(&peers[33]));

        // Verify channel table stays 1:1 with peer table with zero channel collisions.
        for (addr, b) in &client.peers_by_addr {
            assert_eq!(client.peers_by_channel.get(&b.channel), Some(addr));
        }
    }

    #[test]
    fn crc32_ieee_lookup_table_matches_rfc_vectors_and_bitwise_reference() {
        fn bitwise_ref(data: &[u8]) -> u32 {
            let mut crc = 0xffff_ffffu32;
            for &byte in data {
                crc ^= byte as u32;
                for _ in 0..8 {
                    let mask = (crc & 1).wrapping_neg();
                    crc = (crc >> 1) ^ (0xedb8_8320u32 & mask);
                }
            }
            !crc
        }

        // Standard IEEE 802.3 / ITU-T V.42 / RFC 5389 CRC-32 test vectors.
        assert_eq!(crc32_ieee(b""), 0x0000_0000);
        assert_eq!(crc32_ieee(b"a"), 0xe8b7_be43);
        assert_eq!(crc32_ieee(b"abc"), 0x3524_41c2);
        assert_eq!(crc32_ieee(b"123456789"), 0xcbf4_3926);
        assert_eq!(crc32_ieee(&[0x00u8; 32]), 0x190a_55ad);
        assert_eq!(crc32_ieee(&[0xffu8; 32]), 0xff6c_ab0b);

        // Exhaustive single-byte & multi-kilobyte parity against bitwise reference.
        for b in 0..=255u8 {
            assert_eq!(crc32_ieee(&[b]), bitwise_ref(&[b]));
        }
        let mut buf = vec![0u8; 4096];
        let mut state = 0x9e37_79b9u32;
        for slot in &mut buf {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            *slot = (state >> 24) as u8;
        }
        for len in [0, 1, 3, 4, 7, 15, 20, 63, 64, 127, 512, 1228, 4096] {
            assert_eq!(crc32_ieee(&buf[..len]), bitwise_ref(&buf[..len]));
        }
    }
}
