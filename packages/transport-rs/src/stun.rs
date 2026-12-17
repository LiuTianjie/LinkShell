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
pub const DEFAULT_STUN_SERVERS: &[&str] = &[
    "stun.cloudflare.com:3478",
    "stun.l.google.com:19302",
];

/// Generates a random 96-bit STUN transaction ID.
pub fn generate_transaction_id() -> [u8; 12] {
    let mut tx_id = [0u8; 12];
    OsRng.fill_bytes(&mut tx_id);
    tx_id
}

/// Builds a 20-byte RFC 5389 STUN Binding Request with zero attributes.
pub fn build_binding_request(tx_id: &[u8; 12]) -> [u8; STUN_HEADER_LEN] {
    let mut buf = [0u8; STUN_HEADER_LEN];
    buf[0..2].copy_from_slice(&STUN_BINDING_REQUEST.to_be_bytes());
    buf[2..4].copy_from_slice(&0u16.to_be_bytes());
    buf[4..8].copy_from_slice(&STUN_MAGIC_BYTES);
    buf[8..20].copy_from_slice(tx_id);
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
}
