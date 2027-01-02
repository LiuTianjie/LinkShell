use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4, SocketAddrV6, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rand_core::{OsRng, RngCore};

use crate::cc::{CcConfig, DesktopCongestionController, NetworkFeedback};
use crate::crypto::{
    answer_sign_message, derive_session_keys, hello_sign_message, offer_sign_message,
    verify_ed25519, CryptoError, EphemeralX25519, IdentityKeys, PacketCipher, PacketHeader,
    MAX_DATAGRAM_BYTES, MAX_PLAINTEXT_BYTES, MAX_RX_DATAGRAM_BYTES, MAX_RX_PLAINTEXT_BYTES,
    PACKET_HEADER_LEN,
};
use crate::fec::AdaptiveFecPolicy;
use crate::nat_map::{self, ActiveNatMapping};
use crate::protocol::{
    audio_channel_index, decode_input_bundle, fragment_video_frame_ex, is_live_audio_channel,
    CompactPointerState, FeedbackWire, FrameReassembler, InputReceiverGate, InputSenderQueue,
    LtrRecoveryTracker, NackEntry, NativeAnswerTicket, NativeOfferTicket, ReliableInputEvent,
    VideoFrameMeta, VideoShard, AUDIO_CHANNEL_COUNT, FRAME_FLAG_KEY, FRAME_FLAG_LTR_REFRESH,
    LAN_SHARD_DATA_CHUNK, MAX_FRAME_BYTES, PKT_AUDIO, PKT_CONTROL, PKT_FEEDBACK, PKT_HELLO,
    PKT_HELLO_ACK, PKT_INPUT_ACK, PKT_INPUT_BUNDLE, PKT_KEEPALIVE, PKT_RECOVERY_REQ,
    PKT_VIDEO_SHARD, RECOVERY_DECODE_ERR, RECOVERY_EXPIRED, RECOVERY_KEY_NEEDED,
    TURN_SHARD_DATA_CHUNK, WAN_SHARD_DATA_CHUNK,
};
use crate::stun::{self, DualStunTracker};
use crate::stream::{
    StreamError, StreamEvent, StreamMux, PKT_STREAM_ACK, PKT_STREAM_DATA,
};
use crate::turn::{self, ResolvedTurnServer, TurnClient, TurnEvent};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum TransportState {
    Idle = 0,
    Connecting = 1,
    Connected = 2,
    Disconnected = 3,
    Failed = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Sender,
    Receiver,
}

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub role: Role,
    pub bind_addr: String,
    pub advertised_ips: Vec<String>,
    /// Optional comma-separated STUN servers ("host:port,...").
    /// `None` uses env/defaults; `Some("")` or `Some("off")` disables STUN discovery.
    pub stun_servers: Option<String>,
    pub identity: IdentityKeys,
    pub expected_peer_sign_public: Option<[u8; 32]>,
    pub cc: CcConfig,
    pub handshake_timeout_ms: u32,
    pub frame_deadline_ms: u32,
    pub supports_hevc: bool,
    pub supports_yuv444: bool,
    pub supports_ltr: bool,
    /// Optional JSON array of TURN servers (same schema as WebRTC `iceServers` / `turn.credentials`).
    pub turn_servers_json: Option<String>,
    /// Maximum bitrate cap (kbps) while active path is relayed via TURN (`0` defaults to `6000`).
    pub turn_max_kbps: u32,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct EncoderAdvice {
    pub target_bitrate_bps: u32,
    pub keyframe_budget_bytes: u32,
    pub acked_ltr_token: u32,
    pub request_keyframe: bool,
    pub request_ltr_refresh: bool,
    pub has_acked_ltr: bool,
    pub fec_overhead_pct: u8,
    pub admit_frame: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TransportStats {
    pub state: u32,
    pub is_lan: bool,
    pub rtt_us: u32,
    pub min_rtt_us: u32,
    pub owd_excess_us: u32,
    pub target_bitrate_bps: u32,
    pub pacing_bitrate_bps: u32,
    pub delivered_bitrate_bps: u32,
    pub fec_overhead_pct: u32,
    pub random_loss_rate: f32,
    pub congestion_loss_rate: f32,
    pub packets_sent: u64,
    pub packets_received: u64,
    pub bytes_sent: u64,
    pub bytes_received: u64,
    pub frames_sent: u64,
    pub frames_received: u64,
    pub fec_recovered_shards: u64,
    pub nack_retransmits: u64,
    pub ltr_recoveries: u64,
    pub keyframe_recoveries: u64,
    pub replay_rejects: u64,
    pub auth_rejects: u64,
    pub is_relayed: bool,
}

pub trait EngineCallbacks: Send + Sync + 'static {
    fn on_state_changed(&self, _state: TransportState, _rtt_us: u32, _is_lan: bool) {}
    fn on_video_frame(&self, _meta: VideoFrameMeta, _data: &[u8]) {}
    fn on_encoder_advice(&self, _advice: EncoderAdvice) {}
    fn on_pointer_event(&self, _pointer: CompactPointerState) {}
    fn on_input_event(&self, _event: &ReliableInputEvent) {}
    fn on_cursor_event(&self, _seq: u32, _x_u16: u16, _y_u16: u16, _flags: u8) {}
    fn on_audio_packet(&self, _channel: u8, _data: &[u8]) {}
    fn on_control_message(&self, _data: &[u8]) {}
    fn on_local_candidate(&self, _json: &str) {}
    fn on_stream_data(&self, _stream_id: u32, _data: &[u8]) {}
    fn on_stream_closed(&self, _stream_id: u32, _error: Option<&str>) {}
    fn on_stream_writable(&self, _stream_id: u32) {}
}

struct CachedShard {
    shard: VideoShard,
    /// Monotonic timestamp when this shard was first transmitted on the wire (`0` while still queued in pacer).
    first_tx_us: u64,
    /// Monotonic timestamp of the most recent NACK retransmission (`0` if never retransmitted).
    last_retransmit_us: u64,
}

struct CachedFrameShards {
    created_us: u64,
    // Keyed by (stripe_id, shard_in_stripe)
    shards: HashMap<(u8, u8), CachedShard>,
}

const MAX_URGENT_NACK_SHARDS: usize = 96;
const MAX_RETRANSMIT_CACHE_MIN_FRAMES: usize = 128;
const MAX_RETRANSMIT_CACHE_HARD_FRAMES: usize = 256;
const RETRANSMIT_CACHE_MIN_WINDOW_US: u64 = 900_000;

const HELLO_FLAG_V2_EXT: u16 = 1 << 3;
const PKT_FLAG_HANDSHAKE_CONFIRM: u16 = 1 << 14;
const PKT_FLAG_PROBE: u16 = 1 << 15;

const MAX_PATHS: usize = 32;
const DEFAULT_TURN_MAX_KBPS: u32 = 6_000;
/// Give direct candidates (LAN, IPv4 Direct, Global IPv6, UPnP/PCP, Dual-STUN predicted)
/// a 380ms head start before punching Tier 4 TURN relay so direct paths always win first.
const TURN_PUNCH_HEADSTART_US: u64 = 380_000;
const PATH_PROBE_INTERVAL_US: u64 = 3_000_000;
const PATH_REPROBE_BURST_US: u64 = 2_000_000;
const PATH_REPROBE_BURST_INTERVAL_US: u64 = 500_000;
const AUTO_RELAY_REPROBE_INTERVAL_US: u64 = 20_000_000;
const REPROBE_SCAN_DEBOUNCE_US: u64 = 1_000_000;
const PATH_PROBE_BACKUP_ON_LAN_INTERVAL_US: u64 = 10_000_000;
const PATH_SILENCE_EMERGENCY_PROBE_US: u64 = 1_200_000;
const PATH_EMERGENCY_PROBE_INTERVAL_US: u64 = 500_000;
const PATH_HOLD_US: u64 = 3_000_000;
const PATH_HOLD_MAX_US: u64 = 30_000_000;
const PATH_HYSTERESIS_US: f64 = 5_000.0;
const PATH_RTT_WINDOW_US: u64 = 15_000_000;
const PATH_STANDBY_FRESH_RTT_US: u64 = 5_000_000;
const PATH_SUSTAINED_SLOW_US: u64 = 3_000_000;
const PATH_STALE_FAILOVER_US: u64 = 2_500_000;
const PATH_ALIVE_WINDOW_US: u64 = 4_500_000;
/// Disconnect after 15 seconds of complete silence across all paths (active-path emergency probes
/// still start at 1.2s and warm standby failover still happens at 2.5s, while brief 6-12s Wi-Fi
/// roams / cellular handoffs / NAT rebinds recover seamlessly instead of dropping the session).
const TRANSPORT_SILENCE_DISCONNECT_US: u64 = 15_000_000;
const MEDIA_CONVERGE_MIN_SHARDS: u8 = 4;
const MEDIA_CONVERGE_ACTIVE_QUIET_US: u64 = 250_000;

#[inline]
fn format_socket_addr(addr: SocketAddr) -> String {
    let norm = normalize_addr(addr);
    match norm {
        SocketAddr::V4(v4) => format!("{}:{}", v4.ip(), v4.port()),
        SocketAddr::V6(v6) => format!("[{}]:{}", v6.ip(), v6.port()),
    }
}

/// Formats an endpoint entry for `NativeOfferTicket` / `NativeAnswerTicket`:
/// - Direct LAN / Direct WAN / Global IPv6 / Tailscale: plain `"ip:port"` or `"[ipv6]:port"`
/// - TURN relayed: `"turn:<addr>"` (legacy v0.10.153 peers safely ignore non-SocketAddr strings;
///   v2 peers preserve Tier 4 `remote_relayed = true`, 380ms head-start, `turn_max_kbps`, and `1140B` PMTU)
/// - Dual-STUN predicted port: `"pred:<addr>"` (v2 peers preserve `is_predicted = true` so post-connect
///   roaming probes skip dead guesses and eviction prefers predicted over real paths).
#[inline]
fn format_endpoint_entry(addr: SocketAddr, relayed: bool, predicted: bool) -> String {
    let base = format_socket_addr(addr);
    if relayed {
        format!("turn:{base}")
    } else if predicted {
        format!("pred:{base}")
    } else {
        base
    }
}

/// Parses an endpoint entry from `offer.endpoints` / `answer.endpoints`, returning
/// `(normalized_addr, remote_relayed, is_predicted)`.
#[inline]
fn parse_endpoint_entry(raw: &str) -> Option<(SocketAddr, bool, bool)> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("turn:") {
        let addr = normalize_addr(rest.parse::<SocketAddr>().ok()?);
        Some((addr, true, false))
    } else if let Some(rest) = trimmed.strip_prefix("pred:") {
        let addr = normalize_addr(rest.parse::<SocketAddr>().ok()?);
        Some((addr, false, true))
    } else {
        let addr = normalize_addr(trimmed.parse::<SocketAddr>().ok()?);
        Some((addr, false, false))
    }
}

fn sort_local_endpoints(endpoints: &mut Vec<String>) {
    // Place all confirmed candidates (LAN -> Direct WAN/IPv6/STUN/UPnP -> Tailscale -> TURN relay)
    // strictly AHEAD of speculative Dual-STUN `pred:` port guesses so symmetric-NAT `turn:`
    // fallbacks are never crowded out past legacy 16-entry caps or `PathTable` limits.
    // (`PathTable` still sorts relayed paths into Tier 4 and enforces the 380ms direct head-start.)
    endpoints.sort_by_key(|ep| {
        parse_endpoint_entry(ep)
            .map(|(sa, relayed, predicted)| {
                let (lan, ts) = classify_peer_addr(sa);
                (predicted, relayed, !lan, ts)
            })
            .unwrap_or((true, true, true, true))
    });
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

fn classify_peer_addr(addr: SocketAddr) -> (bool, bool) {
    let norm = normalize_addr(addr);
    match norm.ip() {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            let is_tailscale = o[0] == 100 && (o[1] & 0xc0) == 64;
            let is_lan = !is_tailscale && (v4.is_private() || v4.is_loopback() || v4.is_link_local());
            (is_lan, is_tailscale)
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            // Tailscale IPv6 ULA prefix: fd7a:115c:a1e0::/48
            let is_tailscale = s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0;
            let is_lan = !is_tailscale
                && (v6.is_loopback() || (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80);
            (is_lan, is_tailscale)
        }
    }
}

fn is_private_lan_peer(addr: SocketAddr) -> bool {
    classify_peer_addr(addr).0
}

fn shares_private_lan_subnet(local_eps: &[String], remote_eps: &[String]) -> bool {
    for le in local_eps {
        let Some((la, l_rel, l_pred)) = parse_endpoint_entry(le) else {
            continue;
        };
        if l_rel || l_pred || !is_private_lan_peer(la) {
            continue;
        }
        for re in remote_eps {
            let Some((ra, r_rel, r_pred)) = parse_endpoint_entry(re) else {
                continue;
            };
            if r_rel || r_pred || !is_private_lan_peer(ra) {
                continue;
            }
            match (la.ip(), ra.ip()) {
                (IpAddr::V4(a), IpAddr::V4(b)) => {
                    if (a.is_loopback() && b.is_loopback())
                        || a.octets()[0..3] == b.octets()[0..3]
                    {
                        return true;
                    }
                }
                (IpAddr::V6(a), IpAddr::V6(b)) => {
                    if (a.is_loopback() && b.is_loopback())
                        || a.segments()[0..4] == b.segments()[0..4]
                    {
                        return true;
                    }
                }
                _ => {}
            }
        }
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct PathKey {
    pub addr: SocketAddr,
    pub via_turn: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct PathEntry {
    pub addr: SocketAddr,
    pub via_turn: bool,
    pub remote_relayed: bool,
    pub is_predicted: bool,
    pub is_private_lan: bool,
    pub is_same_lan_v6: bool,
    pub is_tailscale: bool,
    pub srtt_us: f64,
    pub min_rtt_us: f64,
    pub rtt_window: VecDeque<(u64, f64)>,
    pub last_rtt_us: u64,
    pub slow_since_us: u64,
    pub consecutive_high_rtt: u8,
    pub loss_ewma: f32,
    pub last_rx_us: u64,
    pub last_probe_tx_us: u64,
}

impl PathEntry {
    fn new(
        addr: SocketAddr,
        via_turn: bool,
        remote_relayed: bool,
        is_predicted: bool,
        same_lan_v6: bool,
    ) -> Self {
        let norm = normalize_addr(addr);
        let (base_private_lan, is_tailscale) = classify_peer_addr(norm);
        let is_same_lan_v6 = same_lan_v6 && !is_tailscale && !via_turn && !remote_relayed;
        let is_private_lan = base_private_lan || is_same_lan_v6;
        Self {
            addr: norm,
            via_turn,
            remote_relayed,
            is_predicted,
            is_private_lan,
            is_same_lan_v6,
            is_tailscale,
            srtt_us: 0.0,
            min_rtt_us: f64::MAX,
            rtt_window: VecDeque::with_capacity(32),
            last_rtt_us: 0,
            slow_since_us: 0,
            consecutive_high_rtt: 0,
            loss_ewma: 0.0,
            last_rx_us: 0,
            last_probe_tx_us: 0,
        }
    }

    fn record_rtt(&mut self, rtt_us: u64, now_us: u64) {
        let rtt = (rtt_us as f64).clamp(50.0, 5_000_000.0);
        self.last_rx_us = now_us.max(1);
        self.last_rtt_us = now_us.max(1);
        self.is_predicted = false;
        self.rtt_window.push_back((now_us, rtt));
        while self.rtt_window.len() > 1 {
            if let Some(&(ts, _)) = self.rtt_window.front() {
                if now_us.saturating_sub(ts) > PATH_RTT_WINDOW_US {
                    self.rtt_window.pop_front();
                } else {
                    break;
                }
            } else {
                break;
            }
        }
        self.min_rtt_us = self
            .rtt_window
            .iter()
            .map(|&(_, v)| v)
            .fold(f64::MAX, f64::min);
        if self.srtt_us <= 0.0 {
            self.srtt_us = rtt;
        } else {
            self.srtt_us = self.srtt_us * 0.875 + rtt * 0.125;
        }
        let slow_thresh = self.min_rtt_us * 2.0 + 40_000.0;
        // Require the actual sample `rtt` itself to exceed `slow_thresh` so clean 14ms samples
        // between 512-TU Wi-Fi radio pauses always reset `consecutive_high_rtt` immediately!
        if rtt > slow_thresh {
            self.consecutive_high_rtt = self.consecutive_high_rtt.saturating_add(1);
            if self.slow_since_us == 0 {
                self.slow_since_us = now_us.max(1);
            }
        } else {
            self.consecutive_high_rtt = 0;
            self.slow_since_us = 0;
        }
    }

    #[inline]
    pub fn key(&self) -> PathKey {
        PathKey {
            addr: self.addr,
            via_turn: self.via_turn,
        }
    }

    #[inline]
    pub fn is_relayed(&self) -> bool {
        self.via_turn || self.remote_relayed
    }

    fn is_fresh(&self, now_us: u64) -> bool {
        self.last_rx_us > 0 && now_us.saturating_sub(self.last_rx_us) < PATH_STALE_FAILOVER_US
    }

    fn is_alive(&self, now_us: u64) -> bool {
        self.last_rx_us > 0 && now_us.saturating_sub(self.last_rx_us) < PATH_ALIVE_WINDOW_US
    }

    /// Priority tier (lower is better):
    /// 0 = healthy RFC1918/local/same-/64 IPv6 LAN (<35ms min RTT, <250ms SRTT, <15% loss)
    /// 1 = degraded private/on-link LAN (never demoted to Tier 3 Tailscale while alive)
    /// 2 = direct WAN (public IPv4, UPnP/PCP mapped, Dual-STUN predicted, cross-subnet Global IPv6)
    /// 3 = Tailscale CGNAT (100.64/10 or fd7a:115c:a1e0::/48)
    /// 4 = TURN Relay (local `via_turn` or remote relayed candidate)
    fn tier(&self) -> u8 {
        if self.is_relayed() {
            4
        } else if self.is_private_lan {
            let rtt_ok = (!self.min_rtt_us.is_finite() || self.min_rtt_us < 35_000.0)
                && (self.srtt_us <= 0.0 || self.srtt_us < 250_000.0);
            if rtt_ok && self.loss_ewma < 0.15 {
                0
            } else {
                1
            }
        } else if self.is_tailscale {
            3
        } else {
            2
        }
    }

    #[inline]
    fn measured_rtt_us(&self) -> Option<f64> {
        if self.srtt_us > 0.0 {
            Some(self.srtt_us)
        } else if self.min_rtt_us.is_finite() {
            Some(self.min_rtt_us)
        } else {
            None
        }
    }

    fn score_us(&self) -> f64 {
        let rtt = if self.srtt_us > 0.0 {
            self.srtt_us
        } else if self.min_rtt_us.is_finite() {
            self.min_rtt_us
        } else {
            50_000.0
        };
        let penalty = if self.is_relayed() {
            5_000.0
        } else if self.is_tailscale {
            2_000.0
        } else if self.is_same_lan_v6 {
            // Slight tiebreak preference for RFC1918 IPv4 over same-/64 IPv6 when both are Tier 0.
            1_500.0
        } else {
            0.0
        };
        rtt + (self.loss_ewma as f64) * 200_000.0 + penalty
    }
}

/// Scored multi-path peer table (up to 24 candidates across LAN, Direct WAN/IPv6/UPnP/Predicted,
/// Tailscale, and Tier 4 TURN Relay) preventing slower Tailscale/WAN/TURN packets from hijacking
/// a higher-priority path, while supporting instant roam-up from TURN -> Direct/LAN and failover.
#[derive(Debug, Default)]
pub(crate) struct PathTable {
    entries: Vec<PathEntry>,
    active: Option<PathKey>,
    active_switched_us: u64,
    switch_backoff_level: u8,
    reprobe_burst_until_us: u64,
    local_v6_lan_prefixes: Vec<[u16; 4]>,
}

impl PathTable {
    pub fn set_local_v6_lan_prefixes(&mut self, prefixes: Vec<[u16; 4]>) {
        self.local_v6_lan_prefixes = prefixes;
        let prefixes = &self.local_v6_lan_prefixes;
        for e in &mut self.entries {
            let same_lan_v6 = if !e.is_relayed() && !e.is_tailscale {
                match normalize_addr(e.addr).ip() {
                    IpAddr::V6(v6) if stun::is_global_unicast_ipv6(v6) => {
                        let s = v6.segments();
                        prefixes.contains(&[s[0], s[1], s[2], s[3]])
                    }
                    _ => false,
                }
            } else {
                false
            };
            e.is_same_lan_v6 = same_lan_v6;
            e.is_private_lan = classify_peer_addr(e.addr).0 || same_lan_v6;
        }
    }

    pub fn clear_keeping_prefixes(&mut self) {
        self.entries.clear();
        self.active = None;
        self.active_switched_us = 0;
        self.switch_backoff_level = 0;
        self.reprobe_burst_until_us = 0;
    }

    /// Triggers an immediate background direct-path reprobe burst (2s window) with zero cooldown,
    /// resetting probe timers on all non-relayed candidates so stale/recovered direct paths are
    /// measured immediately without interrupting the active relayed session.
    pub fn trigger_direct_reprobe(&mut self, now_us: u64) {
        self.reprobe_burst_until_us = now_us.saturating_add(PATH_REPROBE_BURST_US);
        for e in &mut self.entries {
            if !e.is_relayed() {
                e.last_probe_tx_us = 0;
            }
        }
    }

    pub fn reset_probe_timer(&mut self, addr: SocketAddr, via_turn: bool) {
        let key = PathKey {
            addr: normalize_addr(addr),
            via_turn,
        };
        if let Some(e) = self.entries.iter_mut().find(|e| e.key() == key) {
            e.last_probe_tx_us = 0;
        }
    }

    #[inline]
    fn matches_local_v6_lan(&self, addr: SocketAddr) -> bool {
        if self.local_v6_lan_prefixes.is_empty() {
            return false;
        }
        match normalize_addr(addr).ip() {
            IpAddr::V6(v6) if stun::is_global_unicast_ipv6(v6) => {
                let s = v6.segments();
                self.local_v6_lan_prefixes
                    .contains(&[s[0], s[1], s[2], s[3]])
            }
            _ => false,
        }
    }

    #[cfg(test)]
    pub fn add_candidate(&mut self, addr: SocketAddr) {
        let _ = self.add_candidate_ex(addr, false, false, false);
    }

    /// Inserts or updates a candidate in `PathTable`, returning `(added_new, upgraded_to_relayed)`.
    pub fn add_candidate_ex(
        &mut self,
        addr: SocketAddr,
        via_turn: bool,
        remote_relayed: bool,
        is_predicted: bool,
    ) -> (bool, bool) {
        let norm = normalize_addr(addr);
        let key = PathKey {
            addr: norm,
            via_turn,
        };
        if let Some(existing) = self.entries.iter_mut().find(|e| e.key() == key) {
            if !is_predicted {
                existing.is_predicted = false;
            }
            let mut upgraded_relayed = false;
            if remote_relayed && !existing.remote_relayed {
                existing.remote_relayed = true;
                existing.is_same_lan_v6 = false;
                if !classify_peer_addr(existing.addr).0 {
                    existing.is_private_lan = false;
                }
                upgraded_relayed = true;
            }
            return (false, upgraded_relayed);
        }
        let same_lan_v6 = !via_turn && !remote_relayed && self.matches_local_v6_lan(norm);
        let cand = PathEntry::new(norm, via_turn, remote_relayed, is_predicted, same_lan_v6);
        if self.entries.len() < MAX_PATHS {
            self.entries.push(cand);
        } else if !is_predicted {
            // Never let predicted guesses crowd out real candidates; evict an unresponded predicted
            // entry first, then a non-active lower-tier entry, or (if this is our first TURN relay
            // fallback) an unresponded non-active candidate so TURN fallback is never silently lost.
            let need_relay_slot =
                cand.is_relayed() && !self.entries.iter().any(|e| e.is_relayed());
            let evict_pos = self
                .entries
                .iter()
                .position(|e| Some(e.key()) != self.active && e.is_predicted && e.last_rx_us == 0)
                .or_else(|| {
                    self.entries
                        .iter()
                        .enumerate()
                        .filter(|(_, e)| Some(e.key()) != self.active && e.tier() > cand.tier())
                        .max_by_key(|(_, e)| e.tier())
                        .map(|(i, _)| i)
                })
                .or_else(|| {
                    if need_relay_slot {
                        self.entries
                            .iter()
                            .enumerate()
                            .filter(|(_, e)| Some(e.key()) != self.active && e.last_rx_us == 0)
                            .max_by_key(|(_, e)| e.tier())
                            .map(|(i, _)| i)
                    } else {
                        None
                    }
                });
            if let Some(pos) = evict_pos {
                self.entries[pos] = cand;
            } else {
                return (false, false);
            }
        } else {
            return (false, false);
        }
        // Keep highest-priority candidates first for handshake fanout order:
        // LAN (RFC1918 then same-/64 IPv6) -> Direct WAN (IPv4/IPv6/UPnP) -> Predicted -> Tailscale -> TURN Relay.
        self.entries.sort_by_key(|e| {
            (
                e.is_relayed(),
                !e.is_private_lan,
                e.is_same_lan_v6,
                e.is_tailscale,
                e.is_predicted,
            )
        });
        (true, false)
    }

    pub fn candidate_keys(&self, include_relayed: bool) -> Vec<PathKey> {
        self.entries
            .iter()
            .filter(|e| include_relayed || !e.is_relayed())
            .map(|e| e.key())
            .collect()
    }

    pub fn has_non_relayed_candidate(&self) -> bool {
        self.entries.iter().any(|e| !e.is_relayed())
    }

    #[cfg(test)]
    pub fn active_addr(&self) -> Option<SocketAddr> {
        self.active.map(|k| k.addr)
    }

    pub fn active_key(&self) -> Option<PathKey> {
        self.active
    }

    pub fn active_entry(&self) -> Option<&PathEntry> {
        let active = self.active?;
        self.entries.iter().find(|e| e.key() == active)
    }

    fn upsert_idx(&mut self, key: PathKey, now_us: u64) -> Option<usize> {
        let norm_key = PathKey {
            addr: normalize_addr(key.addr),
            via_turn: key.via_turn,
        };
        if let Some(idx) = self.entries.iter().position(|e| e.key() == norm_key) {
            return Some(idx);
        }
        let same_lan_v6 = !norm_key.via_turn && self.matches_local_v6_lan(norm_key.addr);
        let entry = PathEntry::new(norm_key.addr, norm_key.via_turn, false, false, same_lan_v6);
        if self.entries.len() < MAX_PATHS {
            self.entries.push(entry);
            return Some(self.entries.len() - 1);
        }
        // Evict the worst non-active entry (prefer unresponded predicted, then stale or lower-tier).
        let evict_idx = self
            .entries
            .iter()
            .enumerate()
            .filter(|(_, e)| Some(e.key()) != self.active)
            .max_by(|(_, a), (_, b)| {
                let a_pred_dead = a.is_predicted && a.last_rx_us == 0;
                let b_pred_dead = b.is_predicted && b.last_rx_us == 0;
                let a_dead = !a.is_alive(now_us);
                let b_dead = !b.is_alive(now_us);
                a_pred_dead
                    .cmp(&b_pred_dead)
                    .then_with(|| a_dead.cmp(&b_dead))
                    .then_with(|| a.tier().cmp(&b.tier()))
                    .then_with(|| a.score_us().total_cmp(&b.score_us()))
            })
            .map(|(i, _)| i)?;
        self.entries[evict_idx] = entry;
        Some(evict_idx)
    }

    /// Legacy non-TURN wrapper used by existing unit tests.
    #[cfg(test)]
    pub fn on_rx(&mut self, addr: SocketAddr, now_us: u64) -> Option<SocketAddr> {
        self.on_rx_key(
            PathKey {
                addr: normalize_addr(addr),
                via_turn: false,
            },
            now_us,
        )
        .map(|k| k.addr)
    }

    /// Records authenticated packet receipt on `key` and evaluates path selection with
    /// strict anti-hijack & hysteresis guards. Returns `Some(new_active)` if active path changed.
    pub fn on_rx_key(&mut self, key: PathKey, now_us: u64) -> Option<PathKey> {
        let Some(idx) = self.upsert_idx(key, now_us) else {
            return None;
        };
        self.entries[idx].last_rx_us = now_us.max(1);
        self.entries[idx].is_predicted = false;
        self.select_best_key(now_us)
    }

    /// Legacy non-TURN wrapper used by existing unit tests.
    #[cfg(test)]
    pub fn on_rtt(&mut self, addr: SocketAddr, rtt_us: u64, now_us: u64) -> Option<SocketAddr> {
        self.on_rtt_key(
            PathKey {
                addr: normalize_addr(addr),
                via_turn: false,
            },
            rtt_us,
            now_us,
        )
        .map(|k| k.addr)
    }

    /// Records a measured RTT sample on `key` and evaluates path roaming with hysteresis.
    pub fn on_rtt_key(&mut self, key: PathKey, rtt_us: u64, now_us: u64) -> Option<PathKey> {
        let Some(idx) = self.upsert_idx(key, now_us) else {
            return None;
        };
        let norm_key = self.entries[idx].key();
        self.entries[idx].record_rtt(rtt_us, now_us);
        // Clean probe replies on a non-active standby path decay stale loss_ewma so a recovered
        // RFC1918 LAN path is never permanently trapped in Tier 1 after an earlier Wi-Fi burst!
        if self.active != Some(norm_key) && self.entries[idx].loss_ewma > 0.0 {
            self.entries[idx].loss_ewma *= 0.5;
            if self.entries[idx].loss_ewma < 0.01 {
                self.entries[idx].loss_ewma = 0.0;
            }
        }
        self.select_best_key(now_us)
    }

    /// Updates active path RTT continuously from 15ms `PKT_FEEDBACK` samples so `PathTable`
    /// never phase-locks onto 500ms `PKT_KEEPALIVE` samples landing on 512-TU Wi-Fi pauses.
    pub fn update_active_rtt(&mut self, rtt_us: u64, now_us: u64) {
        if let Some(active) = self.active {
            if let Some(e) = self.entries.iter_mut().find(|e| e.key() == active) {
                e.record_rtt(rtt_us, now_us);
            }
        }
    }

    pub fn update_active_loss(&mut self, loss: f32) {
        if let Some(active) = self.active {
            if let Some(e) = self.entries.iter_mut().find(|e| e.key() == active) {
                e.loss_ewma = e.loss_ewma * 0.75 + loss.clamp(0.0, 1.0) * 0.25;
            }
        }
    }

    /// Converges Receiver's active path onto the verified path actively carrying Sender's
    /// `PKT_VIDEO_SHARD` stream so `PKT_FEEDBACK` & `PKT_KEEPALIVE` stay symmetric and never
    /// stall congestion control (`delivered=0kbps`) after a Sender failover or path switch.
    pub fn follow_media_path(&mut self, key: PathKey, now_us: u64) -> Option<PathKey> {
        let idx = self.upsert_idx(key, now_us)?;
        let norm_key = self.entries[idx].key();
        self.entries[idx].last_rx_us = now_us.max(1);
        self.entries[idx].is_predicted = false;
        if self.active == Some(norm_key) {
            return None;
        }
        self.active = Some(norm_key);
        self.active_switched_us = now_us;
        self.active
    }

    /// Returns true if an active Tier 2 Direct WAN path `cur` should switch to another Tier 2
    /// candidate `cand` (e.g., 440ms proxy exit -> 34ms domestic ISP direct).
    /// Prevents idle 9-byte standby probes (e.g., 46ms IPv4) from hijacking a healthy loaded
    /// active video path (e.g., 55-65ms IPv6) on small queuing/loss differences.
    #[inline]
    fn tier2_should_switch_to_tier2(cur: &PathEntry, cand: &PathEntry, now_us: u64) -> bool {
        if cand.last_rtt_us == 0
            || now_us.saturating_sub(cand.last_rtt_us) >= PATH_STANDBY_FRESH_RTT_US
        {
            return false;
        }
        let Some(cand_rtt) = cand.measured_rtt_us() else {
            return false;
        };
        let Some(cur_rtt) = cur.measured_rtt_us() else {
            return true;
        };
        let structural_better = cur.min_rtt_us.is_finite()
            && cand.min_rtt_us.is_finite()
            && cur.min_rtt_us > cand.min_rtt_us * 1.5 + 30_000.0
            && cur_rtt > cand_rtt * 1.5 + 30_000.0;
        let sustained_degraded = cur.consecutive_high_rtt >= 6
            && cur.slow_since_us > 0
            && now_us.saturating_sub(cur.slow_since_us) >= PATH_SUSTAINED_SLOW_US
            && cur_rtt > cand_rtt * 1.5 + 30_000.0;
        let severe_loss_gap = cur.loss_ewma >= 0.15
            && cand.loss_ewma < 0.05
            && cand_rtt <= cur_rtt * 1.35 + 30_000.0;
        structural_better || sustained_degraded || severe_loss_gap
    }

    /// Returns true if Tier 2 Direct WAN candidate `t2` is freshly measured and healthy enough
    /// to promote over an already-verified Tier 3 Tailscale path `t3` (blocks overseas Clash/Surge
    /// proxy-STUN exits like 440ms from hijacking a 37ms Tailscale path while letting 34ms domestic
    /// ISP direct promote cleanly, and ignores transient jitter spikes on `t3`).
    #[inline]
    fn tier2_can_promote_over_tier3(t2: &PathEntry, t3: &PathEntry, now_us: u64) -> bool {
        let Some(cand_rtt) = t2.measured_rtt_us() else {
            // NEVER promote an unmeasured Tier 2 path over an active verified Tier 3 path!
            return false;
        };
        if t2.last_rtt_us == 0
            || now_us.saturating_sub(t2.last_rtt_us) >= PATH_STANDBY_FRESH_RTT_US
        {
            return false;
        }
        match t3.measured_rtt_us() {
            Some(active_rtt) => {
                // Anchor against `t3`'s stable baseline so a 1-sample Wi-Fi blip on `t3`
                // cannot pull a genuinely slower `t2` path into active state.
                let t3_ref = if t3.min_rtt_us.is_finite() {
                    active_rtt.min(t3.min_rtt_us * 1.5 + 10_000.0)
                } else {
                    active_rtt
                };
                cand_rtt <= t3_ref * 1.35 + 30_000.0
            }
            None => true,
        }
    }

    /// Returns true if an active slow Tier 2 path (e.g. 440ms proxy exit) should be actively
    /// demoted to a freshly-probed much-faster Tier 3 Tailscale path.
    /// NEVER demotes on a transient Wi-Fi radio pause: requires fresh standby `t3` RTT (<5s)
    /// AND EITHER a structural baseline gap (`min_rtt > t3.min_rtt * 2 + 40ms`) OR sustained
    /// multi-sample degradation over >= 3 seconds (`consecutive_high_rtt >= 6`).
    #[inline]
    fn tier2_should_demote_to_tier3(t2: &PathEntry, t3: &PathEntry, now_us: u64) -> bool {
        if t3.last_rtt_us == 0
            || now_us.saturating_sub(t3.last_rtt_us) >= PATH_STANDBY_FRESH_RTT_US
        {
            return false;
        }
        let (Some(active_rtt), Some(t3_rtt)) = (t2.measured_rtt_us(), t3.measured_rtt_us()) else {
            return false;
        };
        if active_rtt <= t3_rtt * 2.0 + 40_000.0 {
            return false;
        }
        let structural_proxy = t2.min_rtt_us.is_finite()
            && t3.min_rtt_us.is_finite()
            && t2.min_rtt_us > t3.min_rtt_us * 2.0 + 40_000.0;
        let sustained_degraded = t2.consecutive_high_rtt >= 6
            && t2.slow_since_us > 0
            && now_us.saturating_sub(t2.slow_since_us) >= PATH_SUSTAINED_SLOW_US;
        let severe_loss_gap = t2.loss_ewma >= 0.15 && t3.loss_ewma < 0.05;
        structural_proxy || sustained_degraded || severe_loss_gap
    }

    /// Returns true if a non-relayed candidate `cand` is freshly measured, healthy, and at least
    /// as good as the active Tier 4 TURN relay `t4` (eliminating relay hop / unlocking full MTU
    /// when direct is faster or on-par, while refusing to downgrade a fast domestic TURN path to a
    /// slow overseas proxy exit or lossy direct path).
    #[inline]
    fn tier4_can_promote_to_direct(cand: &PathEntry, t4: &PathEntry, now_us: u64) -> bool {
        let Some(cand_rtt) = cand.measured_rtt_us() else {
            // Wait for an actual probe RTT before leaving an active TURN path.
            return false;
        };
        if cand.last_rtt_us == 0
            || now_us.saturating_sub(cand.last_rtt_us) >= PATH_STANDBY_FRESH_RTT_US
        {
            return false;
        }
        // Reject a lossy direct candidate when TURN is cleaner.
        if cand.loss_ewma >= 0.08 && cand.loss_ewma > t4.loss_ewma + 0.03 {
            return false;
        }
        match t4.measured_rtt_us() {
            Some(active_rtt) => {
                let t4_ref = if t4.min_rtt_us.is_finite() {
                    active_rtt.min(t4.min_rtt_us * 1.5 + 10_000.0)
                } else {
                    active_rtt
                };
                if t4.loss_ewma >= 0.12 && cand.loss_ewma < 0.05 {
                    // Escape a severely lossy TURN path onto any reasonable clean direct path.
                    cand_rtt <= t4_ref * 1.5 + 30_000.0
                } else {
                    // Direct must be faster or comparable (<= 1.2x + 15ms of TURN baseline) so
                    // healthy LAN/direct WAN promotes immediately while 90-440ms proxy exits stay
                    // on fast TURN.
                    cand_rtt <= t4_ref * 1.2 + 15_000.0
                }
            }
            None => true,
        }
    }

    pub fn select_best_key(&mut self, now_us: u64) -> Option<PathKey> {
        // Pick the best candidate within each priority tier independently (ranking measured
        // RTT ahead of unmeasured, then by `score_us()`), preferring fresh (<2.5s) paths over
        // merely-alive (<4.5s) paths so a dead active path fails over immediately.
        let pick_tier = |tier_want: u8, fresh_only: bool, measured_only: bool| -> Option<usize> {
            self.entries
                .iter()
                .enumerate()
                .filter(|(_, e)| {
                    e.tier() == tier_want
                        && if fresh_only {
                            e.is_fresh(now_us)
                        } else {
                            e.is_alive(now_us)
                        }
                        && (!measured_only || e.measured_rtt_us().is_some())
                })
                .min_by(|(_, a), (_, b)| {
                    (tier_want <= 1 && a.is_same_lan_v6)
                        .cmp(&(tier_want <= 1 && b.is_same_lan_v6))
                        .then_with(|| {
                            a.measured_rtt_us()
                                .is_none()
                                .cmp(&b.measured_rtt_us().is_none())
                        })
                        .then_with(|| a.score_us().total_cmp(&b.score_us()))
                })
                .map(|(i, _)| i)
        };

        let has_any_fresh = self.entries.iter().any(|e| e.is_fresh(now_us));
        let fresh = has_any_fresh;
        let best_t0 = pick_tier(0, fresh, false);
        let best_t1 = pick_tier(1, fresh, false);
        let best_t2 = pick_tier(2, fresh, false);
        let best_t2_measured = pick_tier(2, fresh, true);
        let best_t3 = pick_tier(3, fresh, false);
        let best_t3_measured = pick_tier(3, fresh, true);
        let best_t4 = pick_tier(4, fresh, false);

        // Best candidate across the WAN/Overlay band (Tier 2 Direct WAN vs Tier 3 Tailscale),
        // respecting the RTT sanity guard so a 440ms proxy exit never beats a 37ms Tailscale path.
        let best_wan_idx = match (best_t2, best_t3) {
            (Some(i2), Some(i3)) => {
                let e2 = &self.entries[i2];
                let e3 = &self.entries[i3];
                if e3.measured_rtt_us().is_some()
                    && !Self::tier2_can_promote_over_tier3(e2, e3, now_us)
                {
                    Some(i3)
                } else {
                    Some(i2)
                }
            }
            (Some(i2), None) => Some(i2),
            (None, Some(i3)) => Some(i3),
            (None, None) => None,
        };
        let overall_best_idx = best_t0.or(best_t1).or(best_wan_idx).or(best_t4)?;

        let Some(cur_key) = self.active else {
            let chosen = self.entries[overall_best_idx].key();
            self.active = Some(chosen);
            self.active_switched_us = now_us;
            self.switch_backoff_level = 0;
            return self.active;
        };

        let Some(cur_idx) = self.entries.iter().position(|e| e.key() == cur_key) else {
            let chosen = self.entries[overall_best_idx].key();
            self.active = Some(chosen);
            self.active_switched_us = now_us;
            self.switch_backoff_level = 0;
            return self.active;
        };

        let cur = &self.entries[cur_idx];
        let cur_stale = cur.last_rx_us == 0
            || now_us.saturating_sub(cur.last_rx_us) >= PATH_STALE_FAILOVER_US;
        if cur_stale {
            let chosen = self.entries[overall_best_idx].key();
            if chosen == cur_key {
                return None;
            }
            self.active = Some(chosen);
            self.active_switched_us = now_us;
            return self.active;
        }

        let cur_tier = cur.tier();
        let since_switch_us = now_us.saturating_sub(self.active_switched_us);
        let effective_hold_us =
            (PATH_HOLD_US << (self.switch_backoff_level.min(3) as u32)).min(PATH_HOLD_MAX_US);
        if since_switch_us >= effective_hold_us.saturating_mul(2).max(30_000_000) {
            self.switch_backoff_level = 0;
        }
        let hold_elapsed = since_switch_us >= effective_hold_us;

        // 1. Healthy RFC1918/local/same-/64 IPv6 LAN (Tier 0) beats non-Tier-0 direct paths immediately,
        //    EXCEPT never let an idle same-/64 Global IPv6 probe hijack a fresh RFC1918 IPv4 LAN
        //    path that transiently dipped into Tier 1 during a Wi-Fi burst/AWDL pause (dead IPv4
        //    still fails over immediately via `cur_stale` above). Tier 4 TURN is handled in step 2
        //    with explicit RTT/loss quality gating.
        if cur_tier > 0 && cur_tier < 4 {
            if let Some(i0) = best_t0 {
                let e0 = &self.entries[i0];
                let k0 = e0.key();
                let blocked_v6_hijack_of_rfc1918 =
                    cur_tier == 1 && cur.is_private_lan && !cur.is_same_lan_v6 && e0.is_same_lan_v6;
                if k0 != cur_key && !blocked_v6_hijack_of_rfc1918 {
                    self.active = Some(k0);
                    self.active_switched_us = now_us;
                    return self.active;
                }
            }
        }

        // 1b. If initial handshake landed on same-/64 Global IPv6 only because its HELLO arrived a
        //     few ms ahead of RFC1918 IPv4, promote immediately to healthy measured RFC1918 IPv4
        //     without waiting 3s so both peers converge symmetrically on IPv4 before media ramps!
        if cur_tier == 0 && cur.is_same_lan_v6 && self.switch_backoff_level == 0 {
            if let Some(i0) = best_t0 {
                let e0 = &self.entries[i0];
                if e0.key() != cur_key
                    && !e0.is_same_lan_v6
                    && e0.srtt_us > 0.0
                    && e0.srtt_us < 35_000.0
                    && (cur.srtt_us <= 0.0 || e0.srtt_us <= cur.srtt_us + 10_000.0)
                {
                    let k0 = e0.key();
                    self.active = Some(k0);
                    self.active_switched_us = now_us;
                    return self.active;
                }
            }
        }

        // 2. Active Tier 4 TURN Relay roams UP to a direct/LAN/Tailscale path ONLY once that
        //    non-relayed candidate is freshly measured and passes the quality gate vs TURN.
        if cur_tier == 4 {
            let pick_qualified_tier = |tier_want: u8| -> Option<usize> {
                self.entries
                    .iter()
                    .enumerate()
                    .filter(|(_, e)| {
                        !e.is_relayed()
                            && e.tier() == tier_want
                            && e.is_fresh(now_us)
                            && Self::tier4_can_promote_to_direct(e, cur, now_us)
                    })
                    .min_by(|(_, a), (_, b)| {
                        (tier_want <= 1 && a.is_same_lan_v6)
                            .cmp(&(tier_want <= 1 && b.is_same_lan_v6))
                            .then_with(|| a.score_us().total_cmp(&b.score_us()))
                    })
                    .map(|(i, _)| i)
            };
            let q0 = pick_qualified_tier(0);
            let q1 = pick_qualified_tier(1);
            let q2 = pick_qualified_tier(2);
            let q3 = pick_qualified_tier(3);
            let q_wan = match (q2, q3) {
                (Some(i2), Some(i3)) => {
                    let e2 = &self.entries[i2];
                    let e3 = &self.entries[i3];
                    if !Self::tier2_can_promote_over_tier3(e2, e3, now_us) {
                        Some(i3)
                    } else {
                        Some(i2)
                    }
                }
                (Some(i2), None) => Some(i2),
                (None, Some(i3)) => Some(i3),
                (None, None) => None,
            };
            if let Some(up_idx) = q0.or(q1).or(q_wan) {
                let up_key = self.entries[up_idx].key();
                if up_key != cur_key {
                    self.active = Some(up_key);
                    self.active_switched_us = now_us;
                    return self.active;
                }
            }
        }

        // 3. Degraded private/on-link LAN (Tier 1) still beats WAN/Tailscale (after hold) unless
        //    already on Tier 0/1; Tier 4 TURN is governed solely by Step 2's RTT/loss quality gate.
        if cur_tier > 1 && cur_tier < 4 && hold_elapsed {
            if let Some(i1) = best_t1 {
                let k1 = self.entries[i1].key();
                if k1 != cur_key {
                    self.active = Some(k1);
                    self.active_switched_us = now_us;
                    self.switch_backoff_level = self.switch_backoff_level.saturating_add(1).min(3);
                    return self.active;
                }
            }
        }

        // 4. RTT-aware Tier 2 Direct WAN <-> Tier 3 Tailscale transitions (anti-proxy-STUN hijack,
        //    immune to 512-TU Wi-Fi pauses via 3s+ escalating hold & min_rtt/sustained guards):
        if cur_tier == 3 && hold_elapsed {
            if let Some(i2) = best_t2_measured {
                let e2 = &self.entries[i2];
                if Self::tier2_can_promote_over_tier3(e2, cur, now_us) {
                    let k2 = e2.key();
                    self.active = Some(k2);
                    self.active_switched_us = now_us;
                    self.switch_backoff_level = self.switch_backoff_level.saturating_add(1).min(3);
                    return self.active;
                }
            }
        }
        if cur_tier == 2 && hold_elapsed {
            // 4a. Only switch to another fresh Tier 2 candidate when it is structurally much faster
            //     (e.g. 34ms domestic ISP replacing a 440ms proxy exit), or when the active path is
            //     sustained-degraded / severely lossy — never let idle dual-stack probes hijack a
            //     healthy loaded WAN video path on 5ms queuing jitter.
            if let Some(i2) = best_t2_measured {
                let e2 = &self.entries[i2];
                if e2.key() != cur_key && Self::tier2_should_switch_to_tier2(cur, e2, now_us) {
                    let k2 = e2.key();
                    self.active = Some(k2);
                    self.active_switched_us = now_us;
                    self.switch_backoff_level = self.switch_backoff_level.saturating_add(1).min(3);
                    return self.active;
                }
            }
            // 4b. Actively demote a structurally slow Tier 2 path (e.g. 440ms overseas proxy exit)
            //     or >=3s sustained-degraded Tier 2 path to a freshly-probed Tier 3 Tailscale path.
            if let Some(i3) = best_t3_measured {
                let e3 = &self.entries[i3];
                if Self::tier2_should_demote_to_tier3(cur, e3, now_us) {
                    let k3 = e3.key();
                    self.active = Some(k3);
                    self.active_switched_us = now_us;
                    self.switch_backoff_level = self.switch_backoff_level.saturating_add(1).min(3);
                    return self.active;
                }
            }
            return None;
        }

        // 5. Same-tier optimization (Tier 0, 1, 3, 4): require >= 3s escalating hold AND measured RTT.
        //    For Tier 0 LAN: NEVER let an idle same-/64 Global IPv6 probe hijack a healthy RFC1918
        //    IPv4 LAN path carrying live video; conversely promote same-/64 IPv6 -> RFC1918 IPv4 when
        //    healthy, while preserving Ethernet-over-Wi-Fi upgrades between RFC1918 NICs (>= 5ms).
        let same_tier_best = match cur_tier {
            0 => best_t0,
            1 => best_t1,
            3 => best_t3_measured,
            4 => best_t4,
            _ => None,
        };
        if let Some(idx) = same_tier_best {
            let best = &self.entries[idx];
            if best.key() != cur_key && best.srtt_us > 0.0 && hold_elapsed {
                let should_switch = if cur_tier <= 1 && cur.is_private_lan {
                    if !cur.is_same_lan_v6 && best.is_same_lan_v6 {
                        false
                    } else if cur.is_same_lan_v6 && !best.is_same_lan_v6 {
                        cur.srtt_us <= 0.0 || best.srtt_us <= cur.srtt_us + 10_000.0
                    } else {
                        cur.srtt_us <= 0.0
                            || (cur.score_us() - best.score_us()) >= PATH_HYSTERESIS_US
                    }
                } else {
                    cur.srtt_us <= 0.0 || (cur.score_us() - best.score_us()) >= PATH_HYSTERESIS_US
                };
                if should_switch {
                    let k = best.key();
                    self.active = Some(k);
                    self.active_switched_us = now_us;
                    self.switch_backoff_level = self.switch_backoff_level.saturating_add(1).min(3);
                    return self.active;
                }
            }
        }
        None
    }

    /// Returns non-active candidates due for periodic roaming probes (every 3s; relaxed to 10s
    /// for lower-tier backup paths or same-/64 IPv6 when already on a fresh Tier 0 RFC1918 LAN).
    /// Skips unresponded symmetric-NAT predicted guesses once connected, and skips probing
    /// Tier 4 TURN paths while a direct/LAN path is fresh (avoiding idle TURN bandwidth).
    pub fn take_due_probes_keys(&mut self, now_us: u64) -> Vec<PathKey> {
        let active_entry = self.active_entry();
        let active_silent = active_entry
            .map(|e| {
                e.last_rx_us > 0
                    && now_us.saturating_sub(e.last_rx_us) >= PATH_SILENCE_EMERGENCY_PROBE_US
            })
            .unwrap_or(false);
        let active_non_relayed_fresh = active_entry
            .map(|e| !e.is_relayed() && e.is_fresh(now_us))
            .unwrap_or(false);
        let active_tier0_fresh = active_entry
            .map(|e| e.tier() == 0 && e.is_fresh(now_us))
            .unwrap_or(false);
        let active_rfc1918_tier0_fresh = active_entry
            .map(|e| e.tier() == 0 && !e.is_same_lan_v6 && e.is_fresh(now_us))
            .unwrap_or(false);
        let in_reprobe_burst = now_us < self.reprobe_burst_until_us;
        let mut out = Vec::new();
        for e in &mut self.entries {
            if Some(e.key()) == self.active {
                continue;
            }
            if e.is_predicted && e.last_rx_us == 0 && !(in_reprobe_burst && !e.is_relayed()) {
                continue;
            }
            if !active_silent && active_non_relayed_fresh && e.is_relayed() {
                continue;
            }
            let interval = if active_silent {
                PATH_EMERGENCY_PROBE_INTERVAL_US
            } else if in_reprobe_burst && !e.is_relayed() {
                PATH_REPROBE_BURST_INTERVAL_US
            } else if (active_tier0_fresh && e.tier() > 0)
                || (active_rfc1918_tier0_fresh && e.is_same_lan_v6)
            {
                PATH_PROBE_BACKUP_ON_LAN_INTERVAL_US
            } else {
                PATH_PROBE_INTERVAL_US
            };
            if e.last_probe_tx_us == 0 || now_us.saturating_sub(e.last_probe_tx_us) >= interval {
                e.last_probe_tx_us = now_us.max(1);
                out.push(e.key());
            }
        }
        out
    }
}

/// RACK-style RX loss tracker with a 16-packet / 4ms reordering grace buffer so normal 1-2%
/// WAN out-of-order UDP delivery never triggers phantom congestion or FEC bloat.
#[derive(Debug, Default)]
pub(crate) struct RxLossTracker {
    initialized: bool,
    committed_seq: u64,
    highest_seq: u64,
    missing: BTreeMap<u64, u64>, // missing seq -> first_noticed_us
    received_since_take: u32,
    lost_since_take: u32,
}

impl RxLossTracker {
    pub fn reset_at(&mut self, base_seq: u64) {
        if base_seq == 0 || PacketCipher::is_probe_seq(base_seq) {
            self.initialized = false;
            self.committed_seq = 0;
            self.highest_seq = 0;
        } else {
            self.initialized = true;
            self.committed_seq = base_seq;
            self.highest_seq = base_seq;
        }
        self.missing.clear();
        self.received_since_take = 0;
        self.lost_since_take = 0;
    }

    pub fn has_pending_activity(&self) -> bool {
        self.received_since_take > 0 || self.lost_since_take > 0 || !self.missing.is_empty()
    }

    pub fn on_packet(&mut self, seq: u64, now_us: u64) {
        if seq == 0 || PacketCipher::is_probe_seq(seq) {
            return;
        }
        if !self.initialized {
            self.initialized = true;
            self.committed_seq = seq;
            self.highest_seq = seq;
            return;
        }
        if seq > self.highest_seq {
            let gap_start = self.highest_seq + 1;
            let gap_len = seq - gap_start;
            if gap_len > 512 {
                // Huge outage jump: account skipped entries cleanly and bound memory.
                let fast_forward = seq - 512;
                let existing_old = self
                    .missing
                    .keys()
                    .copied()
                    .take_while(|&k| k <= fast_forward)
                    .count() as u32;
                self.missing.retain(|&k, _| k > fast_forward);
                let direct_skipped = fast_forward.saturating_sub(self.highest_seq).min(100_000) as u32;
                self.lost_since_take = self
                    .lost_since_take
                    .saturating_add(existing_old)
                    .saturating_add(direct_skipped);
                self.committed_seq = self.committed_seq.max(fast_forward);
                for s in (fast_forward + 1)..seq {
                    self.missing.insert(s, now_us);
                }
            } else {
                for s in gap_start..seq {
                    self.missing.insert(s, now_us);
                }
            }
            self.highest_seq = seq;
            self.received_since_take = self.received_since_take.saturating_add(1);
        } else if seq > self.committed_seq {
            // Reordered packet arrived within the grace window: NOT lost!
            if self.missing.remove(&seq).is_some() {
                self.received_since_take = self.received_since_take.saturating_add(1);
            }
        }
    }

    pub fn take_window(&mut self, now_us: u64, srtt_us: u32) -> (u32, u32) {
        if !self.initialized {
            return (0, 0);
        }
        let time_grace_us = ((srtt_us as u64) / 4).clamp(4_000, 15_000);
        let mut expired = Vec::new();
        for (&seq, &noticed_us) in &self.missing {
            let age = now_us.saturating_sub(noticed_us);
            let pkt_dist = self.highest_seq.saturating_sub(seq);
            let pkt_and_time_expired = pkt_dist >= 16 && age >= 4_000;
            let time_expired = age >= time_grace_us;
            let huge_reorder_expired = pkt_dist >= 64;
            if pkt_and_time_expired || time_expired || huge_reorder_expired {
                expired.push(seq);
            }
        }
        for seq in expired {
            self.missing.remove(&seq);
            self.lost_since_take = self.lost_since_take.saturating_add(1);
        }
        // Advance committed_seq up to just before the oldest still-in-grace missing seq (or highest_seq).
        if let Some((&oldest_missing, _)) = self.missing.iter().next() {
            self.committed_seq = self.committed_seq.max(oldest_missing.saturating_sub(1));
        } else {
            self.committed_seq = self.highest_seq;
        }
        let lost = std::mem::take(&mut self.lost_since_take);
        let received = std::mem::take(&mut self.received_since_take);
        (lost, received)
    }
}

struct QueuedShard {
    shard: VideoShard,
    deadline_us: u64,
    is_parity: bool,
}

/// Safe payload cap per `PKT_CONTROL` chunk: 1120B payload + 9B control hdr + 20B LSU2 hdr
/// + 16B AEAD + 48B TURN Send Indication + 48B IPv6/UDP = 1261B <= 1280B IPv6 minimum MTU,
/// and 65536B / 1120 = 59 chunks <= 128 receiver cap.
const CTRL_CHUNK_PAYLOAD_CAP: usize = 1120;
const CTRL_TX_MAX_INFLIGHT_MSGS: u32 = 4;
const CTRL_TX_BURST_DIRECT: usize = 8;
const CTRL_TX_BURST_RELAYED: usize = 4;

struct ReliableControlChunk {
    msg_id: u32,
    chunk_idx: u16,
    total_chunks: u16,
    payload: Vec<u8>,
    last_tx_us: u64,
    tx_attempts: u16,
}

struct PreparedVideoFrame {
    epoch: u64,
    meta: VideoFrameMeta,
    now_us: u64,
    random_loss: f32,
    congestion_loss: f32,
    is_lan: bool,
    is_recovery: bool,
    shard_chunk: usize,
    prev_total_stripes: u8,
    fec_policy: AdaptiveFecPolicy,
    deadline_us: u64,
}

struct EncodedVideoFrameShards {
    epoch: u64,
    meta: VideoFrameMeta,
    now_us: u64,
    total_stripes: u8,
    fec_overhead_pct: u8,
    added_bytes: usize,
    max_shard_payload_len: usize,
    cache_map: HashMap<(u8, u8), CachedShard>,
    new_queued: Vec<QueuedShard>,
}

const AUDIO_FLAG_FRAGMENTED: u16 = 1;
const AUDIO_FRAG_HEADER_LEN: usize = 7;
const AUDIO_FRAG_CHUNK: usize = MAX_PLAINTEXT_BYTES - AUDIO_FRAG_HEADER_LEN; // 1189 bytes
const MAX_AUDIO_PAYLOAD_BYTES: usize = 16_384;
const MAX_AUDIO_FRAGMENTS: usize = 16;
const AUDIO_REASSEMBLY_TIMEOUT_US: u64 = 120_000;
const AUDIO_TX_QUEUE_CAP: usize = 8;
// Live AI speech arrives in bursty chunks from cloud models (often 200-1000ms per WebSocket frame),
// so a larger bounded queue prevents silently dropping oldest Opus frames before the I/O thread drains.
const LIVE_AUDIO_TX_QUEUE_CAP: usize = 128;
const MAX_AUDIO_RX_PENDING: usize = 16;

struct AudioReassembly {
    frag_count: usize,
    received: usize,
    total_bytes: usize,
    first_arrived_us: u64,
    frags: Vec<Option<Vec<u8>>>,
}

struct ControlReassembly {
    total_chunks: usize,
    received: usize,
    chunks: Vec<Option<Vec<u8>>>,
}

struct SharedState {
    role: Role,
    state: TransportState,
    origin: Instant,
    session_id: u32,
    identity: IdentityKeys,
    local_eph: EphemeralX25519,
    expected_peer_sign: Option<[u8; 32]>,
    supports_hevc: bool,
    supports_yuv444: bool,
    supports_ltr: bool,
    peer_supports_v2: bool,
    local_endpoints: Vec<String>,
    /// Set true once `sender_local_offer_json` or `receiver_connect_offer_json` has emitted the
    /// initial ticket; pre-offer candidates are embedded directly in `local_endpoints` (tagged),
    /// while post-offer discoveries trickle cleanly via `on_local_candidate` without racing ahead.
    offer_or_answer_emitted: bool,
    dual_stun: Option<DualStunTracker>,
    stun_done: bool,
    turn: Option<TurnClient>,
    turn_max_kbps: u32,
    nat_mapping: Option<ActiveNatMapping>,
    pending_local_candidates: VecDeque<String>,
    remote_sign_pub: Option<[u8; 32]>,
    remote_box_pub: Option<[u8; 32]>,
    remote_eph_pub: Option<[u8; 32]>,
    paths: PathTable,
    /// When true (last session to this peer used relay), punch TURN and direct in parallel from
    /// t=0 for fast reuse while direct paths still race and promote seamlessly if better.
    prefer_relay_fast_start: bool,
    /// Debounce timestamp for local interface + STUN reprobe scans (`0` before first scan).
    last_reprobe_scan_us: u64,
    /// Periodic automatic direct-refresh timer while running on Tier 4 TURN (`0` when direct).
    last_auto_reprobe_us: u64,
    /// Monotonic timestamp of the most recent active path switch (`0` before any switch).
    last_path_switch_us: u64,
    /// First `PKT_VIDEO_SHARD.send_us` transmitted after `last_path_switch_us` (`0` until sent).
    /// Prevents pre-switch stale-path feedback timestamps from poisoning new-path CC/RTT.
    first_post_switch_shard_send_us: u64,
    /// Last `(active_key, is_lan, is_relayed)` delivered via `on_state_changed(Connected, ...)`.
    /// Prevents duplicate `Connected` callbacks on unchanged peer/path state.
    last_notified_connected: Option<(Option<PathKey>, bool, bool)>,
    cipher: Option<PacketCipher>,
    handshake_started_us: u64,
    handshake_timeout_us: u64,
    handshake_ack_sent_us: u64,
    connected_since_us: u64,
    last_hello_tx_us: u64,
    last_punch_tx_us: u64,
    last_hello_client_us: u64,
    has_seen_aead: bool,
    last_rx_us: u64,
    last_keepalive_tx_us: u64,
    hello_packet_bytes: Option<Vec<u8>>,

    // Video sender state
    cc: DesktopCongestionController,
    fec: AdaptiveFecPolicy,
    ltr: LtrRecoveryTracker,
    /// Monotonic counter bumped by `reset_recovery()` so a concurrent unlocked RS-FEC encode in
    /// `send_video_frame()` never commits stale pre-reset shards into the reset queues.
    recovery_epoch: u64,
    next_frame_id: u32,
    last_encoded_frame_id: u32,
    last_encoded_total_stripes: u8,
    urgent_shards: VecDeque<VideoShard>,
    paced_shards: VecDeque<QueuedShard>,
    paced_bytes: usize,
    retransmit_cache: VecDeque<(u32, CachedFrameShards)>,
    frame_deadline_us: u64,
    last_fec_overhead_pct: u8,
    /// Latched true if an RFC1918 VPN/tunnel returns `EMSGSIZE` on `LAN_SHARD_DATA_CHUNK` (1400B UDP),
    /// permanently falling back to MTU-safe `WAN_SHARD_DATA_CHUNK` (1232B UDP) for the session.
    lan_pmtu_disabled: bool,
    pending_cursor: Option<(u32, u16, u16, u8)>,

    // Video receiver state
    reassembler: FrameReassembler,
    last_decoded_frame: u32,
    last_acked_ltr_token: u32,
    last_fb_decoded_frame: u32,
    last_fb_ltr_token: u32,
    /// Set by Receiver `reset_recovery()` / `notify_frame_decoded(..., false)` and cleared ONLY
    /// once a real post-request `FRAME_FLAG_KEY` is assembled and confirmed decoded cleanly,
    /// ensuring periodic retries never downgrade to `RECOVERY_EXPIRED`.
    needs_true_keyframe: bool,
    last_post_req_keyframe_id: u32,
    pending_recovery_req: Option<(u32, u32, u8)>,
    last_shard_send_us: u64,
    last_shard_recv_us: u64,
    has_fresh_shard_sample: bool,
    last_active_video_shard_us: u64,
    off_path_video_shards: Option<(PathKey, u8, u64)>,
    last_feedback_tx_us: u64,
    recv_acked_bytes: u64,
    recv_rate_bps: f64,
    last_rate_acked_bytes: u64,
    last_rate_sample_us: u64,
    rx_jitter_samples: VecDeque<(u64, u64)>,
    rx_loss: RxLossTracker,

    // Compact binary input state
    input_tx: InputSenderQueue,
    input_rx: InputReceiverGate,
    pending_input_ack: Option<(u32, u32)>,

    // Audio & reliable control state (4 logical channels: 0=desktop, 1=virtual_mic, 2=live_ai, 3=live_mic)
    live_audio_tx: VecDeque<(u8, Vec<u8>)>,
    desktop_audio_tx: VecDeque<(u8, Vec<u8>)>,
    next_audio_seq: [u32; AUDIO_CHANNEL_COUNT],
    audio_rx_highest_seq: [u32; AUDIO_CHANNEL_COUNT],
    audio_rx_pending: HashMap<(u8, u32), AudioReassembly>,
    next_ctrl_msg_id: u32,
    ctrl_tx: VecDeque<ReliableControlChunk>,
    last_ctrl_burst_us: u64,
    ctrl_acked_id: u32,
    ctrl_rx_highest_delivered: u32,
    ctrl_rx_pending: HashMap<u32, ControlReassembly>,
    ctrl_rx_ready: BTreeMap<u32, Vec<u8>>,
    pending_ctrl_ack: Option<u32>,
    streams: StreamMux,
    last_stream_burst_us: u64,

    // Stats counters
    packets_sent: u64,
    packets_received: u64,
    bytes_sent: u64,
    bytes_received: u64,
    frames_sent: u64,
    frames_received: u64,
    nack_retransmits: u64,
    replay_rejects: u64,
    auth_rejects: u64,
}

impl SharedState {
    fn now_us(&self) -> u64 {
        self.origin.elapsed().as_micros() as u64
    }

    fn is_active_relayed(&self) -> bool {
        self.paths
            .active_entry()
            .map(|e| e.is_relayed())
            .unwrap_or(false)
    }

    /// Emits `Some((Connected, rtt_us, is_lan))` ONLY when `(active_key, is_lan, is_relayed)`
    /// differs from the last delivered `Connected` notification — guaranteeing zero duplicate
    /// callbacks on the same peer across `PKT_FEEDBACK`, `PKT_KEEPALIVE`, and `PKT_HELLO_ACK`.
    fn emit_connected_if_changed(&mut self) -> Option<(TransportState, u32, bool)> {
        if self.state != TransportState::Connected {
            return None;
        }
        let sig = (
            self.paths.active_key(),
            self.cc.is_lan(),
            self.is_active_relayed(),
        );
        if self.last_notified_connected == Some(sig) {
            return None;
        }
        self.last_notified_connected = Some(sig);
        Some((TransportState::Connected, self.cc.rtt_us(), self.cc.is_lan()))
    }

    fn record_rx_jitter(&mut self, now_us: u64, jitter_us: u64) {
        if jitter_us >= 50_000 && jitter_us <= 420_000 {
            self.rx_jitter_samples.push_back((now_us, jitter_us));
        }
        while let Some(&(ts, _)) = self.rx_jitter_samples.front() {
            if now_us.saturating_sub(ts) > 15_000_000 {
                self.rx_jitter_samples.pop_front();
            } else {
                break;
            }
        }
    }

    fn recent_rx_jitter_us(&mut self, now_us: u64) -> u64 {
        while let Some(&(ts, _)) = self.rx_jitter_samples.front() {
            if now_us.saturating_sub(ts) > 15_000_000 {
                self.rx_jitter_samples.pop_front();
            } else {
                break;
            }
        }
        self.rx_jitter_samples
            .iter()
            .map(|&(_, v)| v)
            .max()
            .unwrap_or(0)
    }

    fn sync_cc_active_path(&mut self) {
        if let Some(entry) = self.paths.active_entry() {
            let relayed = entry.is_relayed();
            let priv_lan = entry.is_private_lan && !relayed;
            let relay_cap = if relayed {
                Some(self.turn_max_kbps.saturating_mul(1_000))
            } else {
                None
            };
            self.cc.set_peer_private_lan(priv_lan);
            self.cc.set_relay_bitrate_cap(relay_cap);
        }
    }

    fn add_remote_endpoint(
        &mut self,
        addr: SocketAddr,
        remote_relayed: bool,
        is_predicted: bool,
    ) -> (bool, bool) {
        let norm = normalize_addr(addr);
        if nat_map::is_fake_ip(norm.ip()) {
            return (false, false);
        }
        let (mut added, mut became_relayed) = self
            .paths
            .add_candidate_ex(norm, false, remote_relayed, is_predicted);
        if !is_predicted && turn::is_turn_allowed_peer_ip(norm.ip()) {
            if let Some(turn) = self.turn.as_mut() {
                if turn.ensure_peer(norm) {
                    let (a2, r2) = self.paths.add_candidate_ex(norm, true, remote_relayed, false);
                    added |= a2;
                    became_relayed |= r2;
                }
            }
        }
        (added, became_relayed)
    }

    /// Applies an active-path transition (`prev_active -> new_active`), resetting CC's OWD/RTT
    /// baselines when migrating across distinct paths so LAN -> Tailscale/WAN/TURN failover never
    /// latches stale baselines into permanent false `Overusing`, updating the TURN bitrate cap,
    /// dropping any oversized shards on PMTU downgrade, and returning a state notification when
    /// already `Connected` so callers update `is_lan` / `rtt_us` / `is_relayed` immediately.
    fn apply_path_switch(
        &mut self,
        prev_active: Option<PathKey>,
        switched: Option<PathKey>,
        now_us: u64,
    ) -> Option<(TransportState, u32, bool)> {
        if let (Some(old_key), Some(new_key)) = (prev_active, switched) {
            if old_key != new_key {
                self.last_path_switch_us = now_us.max(1);
                self.first_post_switch_shard_send_us = 0;
                self.has_fresh_shard_sample = false;
                self.last_shard_send_us = 0;
                self.last_shard_recv_us = 0;
                self.last_active_video_shard_us = 0;
                self.off_path_video_shards = None;
                if let Some(entry) = self.paths.active_entry().cloned() {
                    let relayed = entry.is_relayed();
                    let priv_lan = entry.is_private_lan && !relayed;
                    let relay_cap = if relayed {
                        Some(self.turn_max_kbps.saturating_mul(1_000))
                    } else {
                        None
                    };
                    let path_rtt = if entry.srtt_us > 0.0 {
                        Some(entry.srtt_us.round() as u64)
                    } else if entry.min_rtt_us.is_finite() {
                        Some(entry.min_rtt_us.round() as u64)
                    } else {
                        None
                    };
                    self.cc.set_relay_bitrate_cap(relay_cap);
                    self.cc.on_path_switched(priv_lan, path_rtt);
                    if path_rtt.is_none() {
                        self.last_keepalive_tx_us = 0;
                    }
                    let max_chunk = self.active_shard_data_chunk();
                    if max_chunk <= WAN_SHARD_DATA_CHUNK {
                        let _ = self.drop_oversized_shards(max_chunk, now_us);
                    }
                    return self.emit_connected_if_changed();
                }
                return None;
            }
        }
        self.sync_cc_active_path();
        None
    }

    /// Ingests an incoming `PKT_FEEDBACK`, strictly gating RTT/OWD/loss updates on the current
    /// active path (`rx_key == active_key`) and post-switch shard timestamps so late in-flight
    /// feedbacks from an old path (e.g. 120ms TURN after switching to 2ms LAN) never poison CC
    /// or `PathTable`, while still honoring end-to-end LTR decode ACKs and NACK retransmissions.
    fn ingest_feedback(
        &mut self,
        rx_key: PathKey,
        fb: &FeedbackWire,
        now_us: u64,
    ) -> Option<(TransportState, u32, bool)> {
        let mut state_event = None;
        let is_active_path = self.paths.active_key() == Some(rx_key);
        let timing_matches_active = is_active_path
            && fb.echoed_send_us > 0
            && (self.last_path_switch_us == 0
                || (self.first_post_switch_shard_send_us > 0
                    && fb.echoed_send_us >= self.first_post_switch_shard_send_us));
        let loss_matches_active = is_active_path
            && (self.last_path_switch_us == 0
                || (fb.echoed_send_us > 0 && timing_matches_active)
                || (fb.echoed_send_us == 0
                    && now_us.saturating_sub(self.last_path_switch_us) >= 250_000));

        let total_pkts = fb.received_packets.saturating_add(fb.lost_packets);
        if loss_matches_active && total_pkts >= 4 {
            self.paths
                .update_active_loss((fb.lost_packets as f32) / (total_pkts as f32));
        }
        if timing_matches_active {
            if now_us > fb.echoed_send_us {
                let fb_rtt = now_us - fb.echoed_send_us;
                if fb_rtt <= 5_000_000 {
                    self.paths.update_active_rtt(fb_rtt, now_us);
                }
            }
            self.cc.on_feedback(NetworkFeedback {
                now_us,
                echoed_send_us: fb.echoed_send_us,
                recv_now_us: fb.recv_now_us,
                acked_bytes_total: fb.acked_bytes_total,
                lost_packets: fb.lost_packets,
                received_packets: fb.received_packets,
            });
            if let Some(ev) = self.emit_connected_if_changed() {
                state_event = Some(ev);
            }
        } else if fb.echoed_send_us == 0
            && loss_matches_active
            && (fb.received_packets > 0 || fb.lost_packets > 0)
        {
            self.cc.on_loss_only(fb.lost_packets, fb.received_packets);
        }
        if fb.last_decoded_frame > 0 {
            self.ltr
                .on_frame_decoded_ack(fb.last_decoded_frame, fb.last_acked_ltr_token);
        }
        self.queue_nack_retransmits(&fb.nacks, now_us);
        state_event
    }

    fn prepare_video_frame(
        &mut self,
        mut meta: VideoFrameMeta,
        data_len: usize,
    ) -> Result<PreparedVideoFrame, String> {
        if self.role != Role::Sender {
            return Err("not a sender".to_string());
        }
        if self.state != TransportState::Connected {
            return Err("transport not connected".to_string());
        }
        let epoch = self.recovery_epoch;
        let now_us = self.now_us();
        self.next_frame_id = self.next_frame_id.wrapping_add(1).max(1);
        let frame_id = self.next_frame_id;
        meta.frame_id = frame_id;
        if meta.is_independent() {
            meta.ref_frame_id = 0;
        } else {
            meta.ref_frame_id = self.last_encoded_frame_id;
        }
        self.last_encoded_frame_id = frame_id;
        self.ltr.on_frame_encoded_at(frame_id, &meta, now_us);

        let random_loss = self.cc.random_loss_rate();
        let congestion_loss = self.cc.congestion_loss_rate();
        let is_lan = self.cc.is_lan();
        let is_recovery = (meta.flags & (FRAME_FLAG_KEY | FRAME_FLAG_LTR_REFRESH)) != 0;
        let shard_chunk = self.active_shard_data_chunk();
        let prev_total_stripes = self.last_encoded_total_stripes;
        let fec_policy = self.fec.clone();
        let srtt_us = self.cc.rtt_us() as u64;
        let pacing_bps = self.cc.pacing_bitrate_bps().max(300_000.0);
        // Wire bytes include header/AEAD + up to 25% FEC parity overhead (~1.35x).
        let est_tx_us = ((data_len as f64) * 1.35 * 8.0 * 1_000_000.0 / pacing_bps) as u64;
        // Scale frame deadline safely with actual serialization time + SRTT so constrained
        // WAN links (e.g. 5.5-25 Mbps) never expire valid recovery frames half-sent (#74 P0-2).
        let lifetime_us = if is_recovery {
            let serial_limit = est_tx_us
                .saturating_add(srtt_us.saturating_mul(3))
                .saturating_add(150_000);
            (self.frame_deadline_us * 3)
                .max(serial_limit)
                .clamp(500_000, 2_000_000)
        } else {
            let queued_tx_us = ((self.paced_bytes as f64) * 8.0 * 1_000_000.0 / pacing_bps) as u64;
            let recent_owd_us = self.cc.max_recent_owd_excess_us(now_us);
            let jitter_guard_us = if recent_owd_us > 0 {
                recent_owd_us.min(360_000).saturating_add(80_000)
            } else {
                0
            };
            self.frame_deadline_us
                .max(srtt_us.saturating_mul(2).saturating_add(60_000))
                .max(queued_tx_us.saturating_add(est_tx_us).saturating_add(100_000))
                .max(jitter_guard_us)
                .min(700_000)
        };
        let deadline_us = now_us.saturating_add(lifetime_us);
        Ok(PreparedVideoFrame {
            epoch,
            meta,
            now_us,
            random_loss,
            congestion_loss,
            is_lan,
            is_recovery,
            shard_chunk,
            prev_total_stripes,
            fec_policy,
            deadline_us,
        })
    }

    fn commit_video_frame_shards(
        &mut self,
        encoded: EncodedVideoFrameShards,
    ) -> Result<u32, String> {
        if self.recovery_epoch != encoded.epoch || self.state != TransportState::Connected {
            return Err("frame superseded by recovery reset".to_string());
        }
        let current_max_chunk = self.active_shard_data_chunk();
        if encoded.max_shard_payload_len > current_max_chunk {
            let srtt = self.cc.rtt_us();
            let now_us = self.now_us();
            self.ltr.on_recovery_request_at(
                self.last_encoded_frame_id,
                0,
                RECOVERY_EXPIRED,
                now_us,
                srtt,
            );
            return Err("frame shards exceed active path PMTU".to_string());
        }
        let frame_id = encoded.meta.frame_id;
        self.last_encoded_total_stripes = encoded.total_stripes;
        if encoded.meta.is_independent() {
            self.paced_shards.clear();
            self.paced_bytes = 0;
            // Drop stale Priority-1 NACK retransmissions for frames superseded by this
            // independent recovery frame so they never compete with the new IDR/LTR-P!
            self.urgent_shards.retain(|sh| sh.meta.frame_id >= frame_id);
        }
        for item in encoded.new_queued {
            self.paced_shards.push_back(item);
        }
        self.paced_bytes += encoded.added_bytes;
        let queued_now = self.paced_bytes;
        self.cc.set_queued_bytes(queued_now);
        self.last_fec_overhead_pct = encoded.fec_overhead_pct;
        self.retransmit_cache.push_back((
            frame_id,
            CachedFrameShards {
                created_us: encoded.now_us,
                shards: encoded.cache_map,
            },
        ));
        // Keep max(128 frames, 600ms) for 120fps Wi-Fi/WAN NACK recovery (hard cap 256 frames).
        while self.retransmit_cache.len() > MAX_RETRANSMIT_CACHE_HARD_FRAMES
            || (self.retransmit_cache.len() > MAX_RETRANSMIT_CACHE_MIN_FRAMES
                && self
                    .retransmit_cache
                    .front()
                    .map(|(_, c)| {
                        encoded.now_us.saturating_sub(c.created_us) > RETRANSMIT_CACHE_MIN_WINDOW_US
                    })
                    .unwrap_or(false))
        {
            self.retransmit_cache.pop_front();
        }
        self.frames_sent += 1;
        Ok(frame_id)
    }

    /// Drops queued/cached video shards exceeding `max_chunk` after an `EMSGSIZE` error
    /// or a LAN -> WAN/TURN failover, triggering recovery if any in-flight data shard was evicted.
    fn drop_oversized_shards(&mut self, max_chunk: usize, now_us: u64) -> bool {
        let mut evicted_data = false;
        let mut retained_bytes = 0usize;
        self.paced_shards.retain(|item| {
            let keep = item.shard.payload.len() <= max_chunk;
            if keep {
                retained_bytes += item.shard.payload.len() + 64;
            } else if !item.is_parity {
                evicted_data = true;
            }
            keep
        });
        self.paced_bytes = retained_bytes;
        self.cc.set_queued_bytes(retained_bytes);
        self.urgent_shards
            .retain(|sh| sh.payload.len() <= max_chunk);
        self.retransmit_cache.retain(|(_, cached)| {
            cached
                .shards
                .values()
                .all(|e| e.shard.payload.len() <= max_chunk)
        });
        if evicted_data {
            let last_f = self.last_encoded_frame_id;
            let srtt = self.cc.rtt_us();
            self.ltr
                .on_recovery_request_at(last_f, 0, RECOVERY_EXPIRED, now_us, srtt);
        }
        evicted_data
    }

    #[cfg(test)]
    fn drop_oversized_lan_shards(&mut self, now_us: u64) -> bool {
        self.drop_oversized_shards(WAN_SHARD_DATA_CHUNK, now_us)
    }

    fn active_shard_data_chunk(&self) -> usize {
        if let Some(entry) = self.paths.active_entry() {
            if entry.is_relayed() {
                return TURN_SHARD_DATA_CHUNK;
            }
            if !self.lan_pmtu_disabled
                && self.peer_supports_v2
                && self.cc.is_lan()
                && entry.is_private_lan
                && !entry.is_tailscale
                && entry.addr.is_ipv4()
            {
                return LAN_SHARD_DATA_CHUNK;
            }
        }
        WAN_SHARD_DATA_CHUNK
    }

    /// Records a state transition and returns the callback payload so callers ALWAYS
    /// invoke `callbacks.on_state_changed(...)` outside `Mutex<SharedState>` (preventing re-entrancy deadlocks).
    fn transition_state(&mut self, next: TransportState) -> Option<(TransportState, u32, bool)> {
        if self.state == next {
            return None;
        }
        self.state = next;
        if next != TransportState::Connected {
            self.last_notified_connected = None;
        } else {
            let now = self.now_us();
            self.connected_since_us = now;
            let active_is_private_lan = self
                .paths
                .active_entry()
                .map(|e| e.is_private_lan)
                .unwrap_or(false);
            if !active_is_private_lan && !self.cc.is_lan() {
                // Ensure even fallback/legacy non-LAN connections start with the disciplined
                // <=6 Mbps / <=96 KB WAN Startup cap before Frame #1 is encoded (#95).
                self.cc.apply_wan_startup_cap();
            }
            let private_lan_not_yet_lan = active_is_private_lan && !self.cc.is_lan();
            if self.cc.rtt_us() > 0 && !private_lan_not_yet_lan {
                self.last_keepalive_tx_us = now.max(1);
            } else {
                // Force an immediate keepalive ping on the active path so true warm RTT / `is_lan`
                // are measured right away (e.g. fallback, legacy peer, or cold Wi-Fi ARP wakeup).
                self.last_keepalive_tx_us = 0;
            }
            self.last_notified_connected = Some((
                self.paths.active_key(),
                self.cc.is_lan(),
                self.is_active_relayed(),
            ));
        }
        Some((next, self.cc.rtt_us(), self.cc.is_lan()))
    }

    /// Returns `(any_indep_draining, any_key_draining)` for unexpired independent recovery frames
    /// currently sitting in `paced_shards`.
    fn inflight_independent_state(&self, now_us: u64) -> (bool, bool) {
        let mut any_indep = false;
        let mut any_key = false;
        for item in &self.paced_shards {
            if now_us <= item.deadline_us && item.shard.meta.is_independent() {
                any_indep = true;
                if item.shard.meta.is_key() {
                    any_key = true;
                    break;
                }
            }
        }
        (any_indep, any_key)
    }

    /// Queues exact NACKed missing shards at Priority 1 with strict anti-storm guards:
    /// 1. Never retransmit a shard still sitting unsent in `paced_shards` (`first_tx_us == 0`).
    /// 2. Enforce >= 1 RTT (min 8 ms) cooldown since initial send or last retransmit.
    /// 3. Cap `urgent_shards` so a noisy link can never build an unbounded retransmit backlog.
    fn queue_nack_retransmits(&mut self, nacks: &[NackEntry], now_us: u64) {
        let nack_cooldown_us = (self.cc.rtt_us() as u64).max(8_000).clamp(8_000, 80_000);
        for nack in nacks {
            if self.urgent_shards.len() >= MAX_URGENT_NACK_SHARDS {
                break;
            }
            let mut queued_shards = Vec::new();
            let room = MAX_URGENT_NACK_SHARDS.saturating_sub(self.urgent_shards.len());
            if let Some((_, cached)) = self
                .retransmit_cache
                .iter_mut()
                .find(|(fid, _)| *fid == nack.frame_id)
            {
                for bit in 0..64u8 {
                    if queued_shards.len() >= room {
                        break;
                    }
                    if (nack.missing_mask & (1u64 << bit)) != 0 {
                        if let Some(entry) = cached.shards.get_mut(&(nack.stripe_id, bit)) {
                            if entry.first_tx_us == 0 {
                                continue;
                            }
                            let last_tx = entry.last_retransmit_us.max(entry.first_tx_us);
                            if now_us.saturating_sub(last_tx) < nack_cooldown_us {
                                continue;
                            }
                            entry.last_retransmit_us = now_us;
                            queued_shards.push(entry.shard.clone());
                        }
                    }
                }
            }
            for sh in queued_shards {
                self.urgent_shards.push_back(sh);
                self.nack_retransmits += 1;
            }
        }
    }

    fn snapshot_stats(&self) -> TransportStats {
        TransportStats {
            state: self.state as u32,
            is_lan: self.cc.is_lan(),
            rtt_us: self.cc.rtt_us(),
            min_rtt_us: self.cc.min_rtt_us(),
            owd_excess_us: self.cc.owd_excess_us(),
            target_bitrate_bps: self.cc.target_bitrate_bps(),
            pacing_bitrate_bps: self.cc.pacing_bitrate_bps().round() as u32,
            delivered_bitrate_bps: self.cc.delivered_bitrate_bps(),
            fec_overhead_pct: self.last_fec_overhead_pct as u32,
            random_loss_rate: self.cc.random_loss_rate(),
            congestion_loss_rate: self.cc.congestion_loss_rate(),
            packets_sent: self.packets_sent,
            packets_received: self.packets_received,
            bytes_sent: self.bytes_sent,
            bytes_received: self.bytes_received,
            frames_sent: self.frames_sent,
            frames_received: self.frames_received,
            fec_recovered_shards: self.reassembler.total_fec_recovered,
            nack_retransmits: self.nack_retransmits,
            ltr_recoveries: self.ltr.ltr_recoveries,
            keyframe_recoveries: self.ltr.keyframe_recoveries,
            replay_rejects: self.replay_rejects,
            auth_rejects: self.auth_rejects,
            is_relayed: self
                .paths
                .active_entry()
                .map(|e| e.is_relayed())
                .unwrap_or(false),
        }
    }

    /// Read-only encoder advice snapshot used by feedback/recovery callbacks inside `io_loop`.
    /// NEVER mutates `cc.consecutive_skips`! Suppresses duplicate recovery frames and delta
    /// admission while an independent recovery frame is actively draining in `paced_shards` (#74 P0-2).
    fn peek_encoder_advice(&self, dirty_pct: u8) -> EncoderAdvice {
        let now_us = self.now_us();
        let (indep_draining, key_draining) = self.inflight_independent_state(now_us);
        let (mut req_key, mut req_ltr, acked_ltr) = self.ltr.advice();
        if key_draining {
            req_key = false;
            req_ltr = false;
        } else if indep_draining {
            req_ltr = false;
        }
        let is_recovery = req_key || req_ltr;
        let admit = if indep_draining && !is_recovery {
            false
        } else {
            self.cc
                .peek_admit_frame(dirty_pct, is_recovery, self.paced_bytes)
        };
        EncoderAdvice {
            target_bitrate_bps: self.cc.target_bitrate_bps(),
            keyframe_budget_bytes: self.cc.keyframe_budget_bytes(),
            acked_ltr_token: acked_ltr.unwrap_or(0),
            request_keyframe: req_key,
            request_ltr_refresh: req_ltr,
            has_acked_ltr: acked_ltr.is_some(),
            fec_overhead_pct: self.last_fec_overhead_pct,
            admit_frame: admit,
        }
    }

    /// Mutating frame-admission advice invoked ONLY by `query_encoder_advice` before real frame encode.
    fn admit_encoder_advice(&mut self, dirty_pct: u8) -> EncoderAdvice {
        let now_us = self.now_us();
        self.cc.set_queued_bytes(self.paced_bytes);
        let (indep_draining, key_draining) = self.inflight_independent_state(now_us);
        let (mut req_key, mut req_ltr, acked_ltr) = self.ltr.advice();
        if key_draining {
            req_key = false;
            req_ltr = false;
        } else if indep_draining {
            req_ltr = false;
        }
        let is_recovery = req_key || req_ltr;
        let admit = if indep_draining && !is_recovery {
            false
        } else {
            self.cc.admit_frame(dirty_pct, is_recovery)
        };
        EncoderAdvice {
            target_bitrate_bps: self.cc.target_bitrate_bps(),
            keyframe_budget_bytes: self.cc.keyframe_budget_bytes(),
            acked_ltr_token: acked_ltr.unwrap_or(0),
            request_keyframe: req_key,
            request_ltr_refresh: req_ltr,
            has_acked_ltr: acked_ltr.is_some(),
            fec_overhead_pct: self.last_fec_overhead_pct,
            admit_frame: admit,
        }
    }
}

pub struct TransportEngine {
    local_port: u16,
    socket_is_v6: bool,
    is_offline_test: bool,
    stun_servers: Vec<String>,
    reprobe_socket: Option<UdpSocket>,
    shared: Arc<Mutex<SharedState>>,
    stun_notify: Arc<(Mutex<bool>, Condvar)>,
    stun_started: Instant,
    stun_deadline: Instant,
    turn_notify: Arc<(Mutex<bool>, Condvar)>,
    turn_started: Instant,
    callbacks: Arc<dyn EngineCallbacks>,
    running: Arc<AtomicBool>,
    waiter: Arc<IoWaiter>,
    io_thread: Option<JoinHandle<()>>,
}

#[cfg(target_vendor = "apple")]
struct IoWaiter {
    kq: i32,
}

#[cfg(target_vendor = "apple")]
impl IoWaiter {
    const EVFILT_READ: i16 = -1;
    const EVFILT_USER: i16 = -10;
    const EV_ADD: u16 = 0x0001;
    const EV_ENABLE: u16 = 0x0004;
    const EV_CLEAR: u16 = 0x0020;
    const NOTE_TRIGGER: u32 = 0x0100_0000;
    const WAKE_IDENT: usize = 1;

    fn new(socket: &UdpSocket, _wake_target: SocketAddr) -> Self {
        use std::os::unix::io::AsRawFd;
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct Kevent {
            ident: usize,
            filter: i16,
            flags: u16,
            fflags: u32,
            data: isize,
            udata: *mut core::ffi::c_void,
        }
        extern "C" {
            fn kqueue() -> i32;
            fn kevent(
                kq: i32,
                changelist: *const Kevent,
                nchanges: i32,
                eventlist: *mut Kevent,
                nevents: i32,
                timeout: *const Timespec,
            ) -> i32;
        }
        #[repr(C)]
        struct Timespec {
            tv_sec: isize,
            tv_nsec: isize,
        }
        let kq = unsafe { kqueue() };
        if kq >= 0 {
            let changes = [
                Kevent {
                    ident: socket.as_raw_fd() as usize,
                    filter: Self::EVFILT_READ,
                    flags: Self::EV_ADD | Self::EV_ENABLE,
                    fflags: 0,
                    data: 0,
                    udata: std::ptr::null_mut(),
                },
                Kevent {
                    ident: Self::WAKE_IDENT,
                    filter: Self::EVFILT_USER,
                    flags: Self::EV_ADD | Self::EV_ENABLE | Self::EV_CLEAR,
                    fflags: 0,
                    data: 0,
                    udata: std::ptr::null_mut(),
                },
            ];
            unsafe {
                let _ = kevent(kq, changes.as_ptr(), 2, std::ptr::null_mut(), 0, std::ptr::null());
            }
        }
        Self { kq }
    }

    fn wake(&self) {
        if self.kq < 0 {
            return;
        }
        #[repr(C)]
        struct Kevent {
            ident: usize,
            filter: i16,
            flags: u16,
            fflags: u32,
            data: isize,
            udata: *mut core::ffi::c_void,
        }
        #[repr(C)]
        struct Timespec {
            tv_sec: isize,
            tv_nsec: isize,
        }
        extern "C" {
            fn kevent(
                kq: i32,
                changelist: *const Kevent,
                nchanges: i32,
                eventlist: *mut Kevent,
                nevents: i32,
                timeout: *const Timespec,
            ) -> i32;
        }
        let trigger = Kevent {
            ident: Self::WAKE_IDENT,
            filter: Self::EVFILT_USER,
            flags: 0,
            fflags: Self::NOTE_TRIGGER,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        unsafe {
            let _ = kevent(
                self.kq,
                &trigger,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            );
        }
    }

    fn wait(&self, _socket: &UdpSocket, timeout_us: u64) {
        if self.kq < 0 {
            thread::sleep(Duration::from_micros(timeout_us.clamp(25, 4_000)));
            return;
        }
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct Kevent {
            ident: usize,
            filter: i16,
            flags: u16,
            fflags: u32,
            data: isize,
            udata: *mut core::ffi::c_void,
        }
        #[repr(C)]
        struct Timespec {
            tv_sec: isize,
            tv_nsec: isize,
        }
        extern "C" {
            fn kevent(
                kq: i32,
                changelist: *const Kevent,
                nchanges: i32,
                eventlist: *mut Kevent,
                nevents: i32,
                timeout: *const Timespec,
            ) -> i32;
        }
        let clamped_us = timeout_us.clamp(25, 10_000);
        let ts = Timespec {
            tv_sec: 0,
            tv_nsec: (clamped_us * 1_000) as isize,
        };
        let mut events = [
            Kevent {
                ident: 0,
                filter: 0,
                flags: 0,
                fflags: 0,
                data: 0,
                udata: std::ptr::null_mut(),
            };
            2
        ];
        unsafe {
            let _ = kevent(
                self.kq,
                std::ptr::null(),
                0,
                events.as_mut_ptr(),
                2,
                &ts,
            );
        }
    }
}

#[cfg(target_vendor = "apple")]
impl Drop for IoWaiter {
    fn drop(&mut self) {
        extern "C" {
            fn close(fd: i32) -> i32;
        }
        if self.kq >= 0 {
            unsafe {
                let _ = close(self.kq);
            }
        }
    }
}

#[cfg(not(target_vendor = "apple"))]
struct IoWaiter {
    wake_socket: Option<UdpSocket>,
    wake_target: SocketAddr,
}

#[cfg(not(target_vendor = "apple"))]
impl IoWaiter {
    fn new(socket: &UdpSocket, wake_target: SocketAddr) -> Self {
        Self {
            wake_socket: socket.try_clone().ok(),
            wake_target,
        }
    }

    fn wake(&self) {
        if let Some(ref sock) = self.wake_socket {
            let _ = sock.send_to(&[0u8], self.wake_target);
        }
    }

    fn wait(&self, socket: &UdpSocket, timeout_us: u64) {
        wait_socket_readable(socket, timeout_us);
    }
}

#[cfg(all(unix, not(target_vendor = "apple")))]
fn wait_socket_readable(socket: &UdpSocket, timeout_us: u64) {
    use std::os::unix::io::AsRawFd;
    #[repr(C)]
    struct PollFd {
        fd: i32,
        events: i16,
        revents: i16,
    }
    const POLLIN: i16 = 0x0001;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        #[repr(C)]
        struct Timespec {
            tv_sec: isize,
            tv_nsec: isize,
        }
        extern "C" {
            fn ppoll(
                fds: *mut PollFd,
                nfds: usize,
                tmo_p: *const Timespec,
                sigmask: *const core::ffi::c_void,
            ) -> i32;
        }
        let mut pfd = PollFd {
            fd: socket.as_raw_fd(),
            events: POLLIN,
            revents: 0,
        };
        let clamped_us = timeout_us.clamp(25, 10_000);
        let ts = Timespec {
            tv_sec: 0,
            tv_nsec: (clamped_us * 1_000) as isize,
        };
        unsafe {
            let _ = ppoll(&mut pfd, 1, &ts, std::ptr::null());
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        extern "C" {
            fn poll(fds: *mut PollFd, nfds: usize, timeout: i32) -> i32;
        }
        let mut pfd = PollFd {
            fd: socket.as_raw_fd(),
            events: POLLIN,
            revents: 0,
        };
        let timeout_ms = (timeout_us.div_ceil(1_000)).clamp(1, 10) as i32;
        unsafe {
            let _ = poll(&mut pfd, 1, timeout_ms);
        }
    }
}

#[cfg(windows)]
fn wait_socket_readable(socket: &UdpSocket, timeout_us: u64) {
    use std::os::windows::io::AsRawSocket;
    #[repr(C)]
    struct WinFdSet {
        fd_count: u32,
        fd_array: [usize; 64],
    }
    #[repr(C)]
    struct TimeVal {
        tv_sec: i32,
        tv_usec: i32,
    }
    #[link(name = "ws2_32")]
    extern "system" {
        fn select(
            nfds: i32,
            readfds: *mut WinFdSet,
            writefds: *mut WinFdSet,
            exceptfds: *mut WinFdSet,
            timeout: *const TimeVal,
        ) -> i32;
    }
    let mut readfds = WinFdSet {
        fd_count: 1,
        fd_array: [0; 64],
    };
    readfds.fd_array[0] = socket.as_raw_socket() as usize;
    let tv = TimeVal {
        tv_sec: 0,
        tv_usec: timeout_us.clamp(25, 10_000) as i32,
    };
    unsafe {
        let _ = select(
            0,
            &mut readfds,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &tv,
        );
    }
}

#[cfg(not(any(unix, windows)))]
fn wait_socket_readable(_socket: &UdpSocket, timeout_us: u64) {
    thread::sleep(Duration::from_micros(timeout_us));
}

#[cfg(windows)]
struct WinTimerPeriodGuard(bool);

#[cfg(windows)]
impl WinTimerPeriodGuard {
    fn acquire() -> Self {
        #[link(name = "winmm")]
        extern "system" {
            fn timeBeginPeriod(uPeriod: u32) -> u32;
        }
        let ok = unsafe { timeBeginPeriod(1) == 0 };
        Self(ok)
    }
}

#[cfg(windows)]
impl Drop for WinTimerPeriodGuard {
    fn drop(&mut self) {
        if self.0 {
            #[link(name = "winmm")]
            extern "system" {
                fn timeEndPeriod(uPeriod: u32) -> u32;
            }
            unsafe {
                let _ = timeEndPeriod(1);
            }
        }
    }
}

/// Attempts to bind a dual-stack IPv6 UDP socket (`IPV6_V6ONLY = 0`) on `[::]:port`,
/// enabling transparent IPv4 + IPv6 operation on a single UDP port without external crates.
#[cfg(unix)]
fn try_bind_dual_stack_v6(port: u16) -> Option<UdpSocket> {
    use std::os::unix::io::FromRawFd;
    #[cfg(target_vendor = "apple")]
    const AF_INET6: i32 = 30;
    #[cfg(not(target_vendor = "apple"))]
    const AF_INET6: i32 = 10;
    const SOCK_DGRAM: i32 = 2;
    const IPPROTO_IPV6: i32 = 41;
    #[cfg(target_vendor = "apple")]
    const IPV6_V6ONLY: i32 = 27;
    #[cfg(not(target_vendor = "apple"))]
    const IPV6_V6ONLY: i32 = 26;

    #[cfg(target_vendor = "apple")]
    #[repr(C)]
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
    struct SockAddrIn6 {
        sin6_family: u16,
        sin6_port: u16,
        sin6_flowinfo: u32,
        sin6_addr: [u8; 16],
        sin6_scope_id: u32,
    }

    extern "C" {
        fn socket(domain: i32, ty: i32, protocol: i32) -> i32;
        fn setsockopt(
            socket: i32,
            level: i32,
            name: i32,
            value: *const core::ffi::c_void,
            option_len: u32,
        ) -> i32;
        fn bind(socket: i32, address: *const core::ffi::c_void, address_len: u32) -> i32;
        fn close(fd: i32) -> i32;
    }

    unsafe {
        let fd = socket(AF_INET6, SOCK_DGRAM, 0);
        if fd < 0 {
            return None;
        }
        let v6_only: i32 = 0;
        if setsockopt(
            fd,
            IPPROTO_IPV6,
            IPV6_V6ONLY,
            (&v6_only as *const i32).cast(),
            std::mem::size_of::<i32>() as u32,
        ) != 0
        {
            let _ = close(fd);
            return None;
        }
        #[cfg(target_vendor = "apple")]
        let addr = SockAddrIn6 {
            sin6_len: std::mem::size_of::<SockAddrIn6>() as u8,
            sin6_family: AF_INET6 as u8,
            sin6_port: port.to_be(),
            sin6_flowinfo: 0,
            sin6_addr: [0u8; 16],
            sin6_scope_id: 0,
        };
        #[cfg(not(target_vendor = "apple"))]
        let addr = SockAddrIn6 {
            sin6_family: AF_INET6 as u16,
            sin6_port: port.to_be(),
            sin6_flowinfo: 0,
            sin6_addr: [0u8; 16],
            sin6_scope_id: 0,
        };
        if bind(
            fd,
            (&addr as *const SockAddrIn6).cast(),
            std::mem::size_of::<SockAddrIn6>() as u32,
        ) != 0
        {
            let _ = close(fd);
            return None;
        }
        Some(UdpSocket::from_raw_fd(fd))
    }
}

#[cfg(windows)]
fn try_bind_dual_stack_v6(port: u16) -> Option<UdpSocket> {
    use std::os::windows::io::FromRawSocket;
    const AF_INET6: i32 = 23;
    const SOCK_DGRAM: i32 = 2;
    const IPPROTO_UDP: i32 = 17;
    const IPPROTO_IPV6: i32 = 41;
    const IPV6_V6ONLY: i32 = 27;
    const INVALID_SOCKET: usize = !0usize;

    #[repr(C)]
    struct SockAddrIn6 {
        sin6_family: u16,
        sin6_port: u16,
        sin6_flowinfo: u32,
        sin6_addr: [u8; 16],
        sin6_scope_id: u32,
    }
    #[link(name = "ws2_32")]
    extern "system" {
        fn socket(af: i32, ty: i32, protocol: i32) -> usize;
        fn setsockopt(s: usize, level: i32, optname: i32, optval: *const i8, optlen: i32) -> i32;
        fn bind(s: usize, name: *const core::ffi::c_void, namelen: i32) -> i32;
        fn closesocket(s: usize) -> i32;
    }

    // Ensure Winsock is initialized before raw `socket()` by probing std first.
    let _init_probe = UdpSocket::bind("127.0.0.1:0").ok();
    unsafe {
        let s = socket(AF_INET6, SOCK_DGRAM, IPPROTO_UDP);
        if s == INVALID_SOCKET {
            return None;
        }
        let v6_only: i32 = 0;
        if setsockopt(
            s,
            IPPROTO_IPV6,
            IPV6_V6ONLY,
            (&v6_only as *const i32).cast(),
            std::mem::size_of::<i32>() as i32,
        ) != 0
        {
            let _ = closesocket(s);
            return None;
        }
        let addr = SockAddrIn6 {
            sin6_family: AF_INET6 as u16,
            sin6_port: port.to_be(),
            sin6_flowinfo: 0,
            sin6_addr: [0u8; 16],
            sin6_scope_id: 0,
        };
        if bind(
            s,
            (&addr as *const SockAddrIn6).cast(),
            std::mem::size_of::<SockAddrIn6>() as i32,
        ) != 0
        {
            let _ = closesocket(s);
            return None;
        }
        Some(UdpSocket::from_raw_socket(s as std::os::windows::io::RawSocket))
    }
}

#[cfg(not(any(unix, windows)))]
fn try_bind_dual_stack_v6(_port: u16) -> Option<UdpSocket> {
    None
}

fn bind_udp_socket(bind_addr: &str) -> Result<(UdpSocket, bool), String> {
    let target = if bind_addr.is_empty() {
        "0.0.0.0:0"
    } else {
        bind_addr
    };
    if let Ok(sa) = target.parse::<SocketAddr>() {
        if sa.ip().is_unspecified() {
            if let Some(dual) = try_bind_dual_stack_v6(sa.port()) {
                return Ok((dual, true));
            }
        }
    }
    let sock = UdpSocket::bind(target).map_err(|e| format!("udp bind failed: {e}"))?;
    let is_v6 = sock.local_addr().map(|a| a.is_ipv6()).unwrap_or(false);
    Ok((sock, is_v6))
}

#[inline]
fn send_udp_to(
    socket: &UdpSocket,
    socket_is_v6: bool,
    buf: &[u8],
    dst: SocketAddr,
) -> std::io::Result<usize> {
    let target = match (socket_is_v6, dst) {
        (true, SocketAddr::V4(v4)) => {
            SocketAddr::V6(SocketAddrV6::new(v4.ip().to_ipv6_mapped(), v4.port(), 0, 0))
        }
        (false, SocketAddr::V6(v6)) => {
            if let Some(v4) = v6.ip().to_ipv4_mapped() {
                SocketAddr::V4(SocketAddrV4::new(v4, v6.port()))
            } else {
                return Err(std::io::Error::new(
                    ErrorKind::AddrNotAvailable,
                    "cannot send IPv6 on IPv4-only socket",
                ));
            }
        }
        _ => dst,
    };
    socket.send_to(buf, target)
}

#[inline]
fn is_transient_tx_full(err: &std::io::Error) -> bool {
    if err.kind() == ErrorKind::WouldBlock {
        return true;
    }
    match err.raw_os_error() {
        // ENOBUFS: macOS/BSD = 55, Linux = 105, Windows WSAENOBUFS = 10055, WSAEWOULDBLOCK = 10035
        Some(55) | Some(105) | Some(10055) | Some(10035) => true,
        _ => false,
    }
}

#[inline]
fn is_msg_too_long(err: &std::io::Error) -> bool {
    #[cfg(target_vendor = "apple")]
    const EMSGSIZE_CODE: i32 = 40;
    #[cfg(all(unix, not(target_vendor = "apple")))]
    const EMSGSIZE_CODE: i32 = 90;
    #[cfg(windows)]
    const EMSGSIZE_CODE: i32 = 10040;
    #[cfg(any(unix, windows))]
    {
        err.raw_os_error() == Some(EMSGSIZE_CODE)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = err;
        false
    }
}

#[cfg(unix)]
fn tune_udp_socket(socket: &UdpSocket, is_v6: bool) {
    use std::os::unix::io::AsRawFd;
    extern "C" {
        fn setsockopt(
            socket: i32,
            level: i32,
            name: i32,
            value: *const core::ffi::c_void,
            option_len: u32,
        ) -> i32;
    }
    #[cfg(target_vendor = "apple")]
    const SOL_SOCKET: i32 = 0xffff;
    #[cfg(not(target_vendor = "apple"))]
    const SOL_SOCKET: i32 = 1;
    #[cfg(target_vendor = "apple")]
    const SO_SNDBUF: i32 = 0x1001;
    #[cfg(not(target_vendor = "apple"))]
    const SO_SNDBUF: i32 = 7;
    #[cfg(target_vendor = "apple")]
    const SO_RCVBUF: i32 = 0x1002;
    #[cfg(not(target_vendor = "apple"))]
    const SO_RCVBUF: i32 = 8;
    const IPPROTO_IP: i32 = 0;
    const IPPROTO_IPV6: i32 = 41;
    #[cfg(target_vendor = "apple")]
    const IP_TOS: i32 = 3;
    #[cfg(not(target_vendor = "apple"))]
    const IP_TOS: i32 = 1;
    #[cfg(target_vendor = "apple")]
    const IPV6_TCLASS: i32 = 36;
    #[cfg(not(target_vendor = "apple"))]
    const IPV6_TCLASS: i32 = 67;
    #[cfg(target_vendor = "apple")]
    const SO_NET_SERVICE_TYPE: i32 = 0x1116;
    #[cfg(target_vendor = "apple")]
    const NET_SERVICE_TYPE_VI: i32 = 3; // Interactive Video (WMM AC_VI)

    let fd = socket.as_raw_fd();
    let dscp_af41: i32 = 0x88; // DSCP AF41 interactive video
    let sizes: [i32; 4] = [4 * 1024 * 1024, 2 * 1024 * 1024, 1024 * 1024, 512 * 1024];
    unsafe {
        // Progressive fallback so hosts with lower kern.ipc.maxsockbuf / rmem_max still get max safe buffer.
        for &sz in &sizes {
            if setsockopt(
                fd,
                SOL_SOCKET,
                SO_SNDBUF,
                (&sz as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            ) == 0
            {
                break;
            }
        }
        for &sz in &sizes {
            if setsockopt(
                fd,
                SOL_SOCKET,
                SO_RCVBUF,
                (&sz as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            ) == 0
            {
                break;
            }
        }
        #[cfg(target_vendor = "apple")]
        {
            let svc_vi = NET_SERVICE_TYPE_VI;
            let _ = setsockopt(
                fd,
                SOL_SOCKET,
                SO_NET_SERVICE_TYPE,
                (&svc_vi as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
        }
        if is_v6 {
            let _ = setsockopt(
                fd,
                IPPROTO_IPV6,
                IPV6_TCLASS,
                (&dscp_af41 as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
        }
        let _ = setsockopt(
            fd,
            IPPROTO_IP,
            IP_TOS,
            (&dscp_af41 as *const i32).cast(),
            std::mem::size_of::<i32>() as u32,
        );
    }
}

#[cfg(windows)]
fn tune_udp_socket(socket: &UdpSocket, _is_v6: bool) {
    use std::os::windows::io::AsRawSocket;
    #[link(name = "ws2_32")]
    extern "system" {
        fn setsockopt(
            s: usize,
            level: i32,
            optname: i32,
            optval: *const i8,
            optlen: i32,
        ) -> i32;
        fn WSAIoctl(
            s: usize,
            dw_io_control_code: u32,
            lpv_in_buffer: *const core::ffi::c_void,
            cb_in_buffer: u32,
            lpv_out_buffer: *mut core::ffi::c_void,
            cb_out_buffer: u32,
            lpcb_bytes_returned: *mut u32,
            lp_overlapped: *mut core::ffi::c_void,
            lp_completion_routine: *mut core::ffi::c_void,
        ) -> i32;
    }
    const SOL_SOCKET: i32 = 0xffff;
    const SO_SNDBUF: i32 = 0x1001;
    const SO_RCVBUF: i32 = 0x1002;
    const IPPROTO_IP: i32 = 0;
    const IP_TOS: i32 = 3;
    const SIO_UDP_CONNRESET: u32 = 0x9800_000C;

    let raw = socket.as_raw_socket() as usize;
    let sizes: [i32; 4] = [4 * 1024 * 1024, 2 * 1024 * 1024, 1024 * 1024, 512 * 1024];
    let dscp_af41: i32 = 0x88;
    let disable_connreset: i32 = 0;
    let mut bytes_ret: u32 = 0;
    unsafe {
        for &sz in &sizes {
            if setsockopt(
                raw,
                SOL_SOCKET,
                SO_SNDBUF,
                (&sz as *const i32).cast(),
                std::mem::size_of::<i32>() as i32,
            ) == 0
            {
                break;
            }
        }
        for &sz in &sizes {
            if setsockopt(
                raw,
                SOL_SOCKET,
                SO_RCVBUF,
                (&sz as *const i32).cast(),
                std::mem::size_of::<i32>() as i32,
            ) == 0
            {
                break;
            }
        }
        // Prevent ICMP Port Unreachable from multi-candidate NAT probes from poisoning `recv_from`.
        let _ = WSAIoctl(
            raw,
            SIO_UDP_CONNRESET,
            (&disable_connreset as *const i32).cast(),
            std::mem::size_of::<i32>() as u32,
            std::ptr::null_mut(),
            0,
            &mut bytes_ret,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        );
        let _ = setsockopt(
            raw,
            IPPROTO_IP,
            IP_TOS,
            (&dscp_af41 as *const i32).cast(),
            std::mem::size_of::<i32>() as i32,
        );
    }
}

#[cfg(not(any(unix, windows)))]
fn tune_udp_socket(_socket: &UdpSocket, _is_v6: bool) {}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn format_endpoint(ip: &str, port: u16) -> Option<String> {
    let parsed: IpAddr = ip.trim().parse().ok()?;
    if parsed.is_unspecified() || nat_map::is_fake_ip(parsed) {
        return None;
    }
    Some(match parsed {
        IpAddr::V4(v4) => format!("{v4}:{port}"),
        IpAddr::V6(v6) => format!("[{v6}]:{port}"),
    })
}

fn encode_video_frame_shards(
    prepared: PreparedVideoFrame,
    data: &[u8],
) -> Result<EncodedVideoFrameShards, String> {
    let shards = fragment_video_frame_ex(
        prepared.meta,
        data,
        prepared.now_us,
        prepared.shard_chunk,
        prepared.prev_total_stripes,
        |k| {
            prepared.fec_policy.parity_shards_for_network(
                k,
                prepared.random_loss,
                prepared.congestion_loss,
                prepared.is_recovery,
                prepared.is_lan,
            )
        },
    )
    .ok_or_else(|| "frame fragmentation failed".to_string())?;

    let total_stripes = shards.first().map(|sh| sh.total_stripes).unwrap_or(1);
    let mut data_count = 0usize;
    let mut parity_count = 0usize;
    let mut cache_map = HashMap::with_capacity(shards.len());
    let mut new_queued = Vec::with_capacity(shards.len());
    let mut added_bytes = 0usize;
    let mut max_shard_payload_len = 0usize;

    for shard in shards {
        let is_parity = shard.shard_in_stripe >= shard.stripe_data_shards;
        max_shard_payload_len = max_shard_payload_len.max(shard.payload.len());
        if is_parity {
            parity_count += 1;
        } else {
            data_count += 1;
            cache_map.insert(
                (shard.stripe_id, shard.shard_in_stripe),
                CachedShard {
                    shard: shard.clone(),
                    first_tx_us: 0,
                    last_retransmit_us: 0,
                },
            );
        }
        added_bytes += shard.payload.len() + 64;
        new_queued.push(QueuedShard {
            shard,
            deadline_us: prepared.deadline_us,
            is_parity,
        });
    }
    let fec_overhead_pct = if data_count > 0 {
        ((parity_count * 100) / data_count).min(100) as u8
    } else {
        0
    };

    Ok(EncodedVideoFrameShards {
        epoch: prepared.epoch,
        meta: prepared.meta,
        now_us: prepared.now_us,
        total_stripes,
        fec_overhead_pct,
        added_bytes,
        max_shard_payload_len,
        cache_map,
        new_queued,
    })
}

fn build_hello_datagram(
    session_id: u32,
    identity: &IdentityKeys,
    local_eph: &EphemeralX25519,
    sender_sign_pub: &[u8; 32],
    sender_eph_pub: &[u8; 32],
    client_time_us: u64,
    supports_hevc: bool,
    supports_yuv444: bool,
    supports_ltr: bool,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(PACKET_HEADER_LEN + 172);
    let mut hdr = [0u8; PACKET_HEADER_LEN];
    let flags = (supports_hevc as u16)
        | ((supports_yuv444 as u16) << 1)
        | ((supports_ltr as u16) << 2)
        | HELLO_FLAG_V2_EXT;
    PacketHeader {
        pkt_type: PKT_HELLO,
        flags,
        session_id,
        packet_seq: 0,
    }
    .write_to(&mut hdr);
    out.extend_from_slice(&hdr);
    out.extend_from_slice(&identity.sign_public);
    out.extend_from_slice(&identity.box_public);
    out.extend_from_slice(&local_eph.public);
    out.extend_from_slice(&client_time_us.to_be_bytes());
    let sign_msg = hello_sign_message(
        session_id,
        sender_sign_pub,
        sender_eph_pub,
        &identity.box_public,
        &local_eph.public,
        client_time_us,
    );
    let sig = identity.sign(&sign_msg);
    out.extend_from_slice(&sig);
    out
}

impl TransportEngine {
    pub fn start(
        cfg: EngineConfig,
        callbacks: Arc<dyn EngineCallbacks>,
    ) -> Result<Self, String> {
        let bind_addr = if cfg.bind_addr.is_empty() {
            "0.0.0.0:0"
        } else {
            cfg.bind_addr.as_str()
        };
        let (socket, socket_is_v6) = bind_udp_socket(bind_addr)?;
        tune_udp_socket(&socket, socket_is_v6);
        socket
            .set_nonblocking(true)
            .map_err(|e| format!("set_nonblocking failed: {e}"))?;
        let local_addr = socket
            .local_addr()
            .map_err(|e| format!("local_addr failed: {e}"))?;
        let local_port = local_addr.port();

        let session_id = if cfg.role == Role::Sender {
            OsRng.next_u32().max(1)
        } else {
            0
        };
        let local_eph = EphemeralX25519::generate();
        let is_loopback_only = local_addr.ip().is_loopback()
            || (!cfg.advertised_ips.is_empty()
                && cfg.advertised_ips.iter().all(|ip| {
                    ip.trim()
                        .parse::<IpAddr>()
                        .map(|a| a.is_loopback())
                        .unwrap_or(false)
                }));
        let is_offline_test = is_loopback_only
            || cfg
                .stun_servers
                .as_deref()
                .map(|s| {
                    let t = s.trim();
                    t.eq_ignore_ascii_case("off")
                        || t.eq_ignore_ascii_case("none")
                        || t.contains("127.0.0.1")
                        || t.contains("[::1]")
                })
                .unwrap_or(false)
            || cfg
                .turn_servers_json
                .as_deref()
                .map(|s| s.contains("127.0.0.1") || s.contains("[::1]"))
                .unwrap_or(false);

        let mut endpoints: Vec<String> = cfg
            .advertised_ips
            .iter()
            .filter_map(|ip| format_endpoint(ip, local_port))
            .collect();
        let mut local_v6_lan_prefixes: Vec<[u16; 4]> = Vec::new();
        for ip_str in &cfg.advertised_ips {
            if let Ok(IpAddr::V6(v6)) = ip_str.trim().parse::<IpAddr>() {
                if stun::is_global_unicast_ipv6(v6) {
                    let s = v6.segments();
                    let p = [s[0], s[1], s[2], s[3]];
                    if !local_v6_lan_prefixes.contains(&p) {
                        local_v6_lan_prefixes.push(p);
                    }
                }
            }
        }
        // Discover active non-deprecated local Global Unicast IPv6 (2000::/3, CGNAT bypass)
        // and record their /64 LAN prefixes so same-/64 peers classify as Tier 0 on-link LAN.
        if !is_offline_test && socket_is_v6 {
            for v6 in stun::discover_local_global_ipv6_addrs() {
                let ep = format!("[{v6}]:{local_port}");
                if !endpoints.contains(&ep) {
                    endpoints.push(ep);
                }
            }
            for p in stun::discover_local_ipv6_lan_prefixes() {
                if !local_v6_lan_prefixes.contains(&p) {
                    local_v6_lan_prefixes.push(p);
                }
            }
        }
        // Keep private LAN endpoints first, then Direct WAN (IPv4 + Global IPv6), then Tailscale.
        sort_local_endpoints(&mut endpoints);
        if endpoints.is_empty() {
            let fallback_ip = if local_addr.ip().is_unspecified() {
                "127.0.0.1".to_string()
            } else {
                local_addr.ip().to_string()
            };
            if let Some(ep) = format_endpoint(&fallback_ip, local_port) {
                endpoints.push(ep);
            }
        }

        let stun_servers = if is_loopback_only && cfg.stun_servers.is_none() {
            Vec::new()
        } else {
            stun::resolve_stun_server_list(cfg.stun_servers.as_deref())
        };
        let dual_stun = if !stun_servers.is_empty() {
            Some(DualStunTracker::new(stun_servers.len().min(2)))
        } else {
            None
        };
        let stun_tx_ids = dual_stun
            .as_ref()
            .map(|t| (t.v4_tx_ids, t.v6_tx_ids));
        let stun_done = dual_stun.is_none();
        let stun_started = Instant::now();
        let stun_deadline = if stun_done {
            stun_started
        } else {
            stun_started + Duration::from_millis(200)
        };
        let stun_notify = Arc::new((Mutex::new(stun_done), Condvar::new()));

        // Parse optional TURN servers JSON (`iceServers` / `turn.credentials` format).
        let turn_specs = cfg
            .turn_servers_json
            .as_deref()
            .map(turn::parse_turn_servers_json)
            .unwrap_or_default();
        let mut literal_turn_servers: Vec<ResolvedTurnServer> = Vec::new();
        let mut hostname_turn_specs = Vec::new();
        for spec in turn_specs {
            if let Ok(addr) = spec.host_port.parse::<SocketAddr>() {
                let norm = normalize_addr(addr);
                if norm.is_ipv4() || socket_is_v6 {
                    literal_turn_servers.push(ResolvedTurnServer {
                        addr: norm,
                        username: spec.username,
                        credential: spec.credential,
                    });
                }
            } else {
                hostname_turn_specs.push(spec);
            }
        }
        let has_turn = !literal_turn_servers.is_empty() || !hostname_turn_specs.is_empty();
        let turn_client = if has_turn {
            Some(TurnClient::new(
                literal_turn_servers,
                !hostname_turn_specs.is_empty(),
            ))
        } else {
            None
        };
        let turn_started = Instant::now();
        let turn_notify = Arc::new((Mutex::new(!has_turn), Condvar::new()));
        let turn_max_kbps = if cfg.turn_max_kbps == 0 {
            DEFAULT_TURN_MAX_KBPS
        } else {
            cfg.turn_max_kbps
        };

        let deadline_ms = if cfg.frame_deadline_ms == 0 {
            400
        } else {
            cfg.frame_deadline_ms
        };
        let handshake_timeout_ms = if cfg.handshake_timeout_ms == 0 {
            2500
        } else {
            cfg.handshake_timeout_ms
        };

        let mut initial_paths = PathTable::default();
        initial_paths.set_local_v6_lan_prefixes(local_v6_lan_prefixes);

        let shared = Arc::new(Mutex::new(SharedState {
            role: cfg.role,
            state: TransportState::Idle,
            origin: Instant::now(),
            session_id,
            identity: cfg.identity,
            local_eph,
            expected_peer_sign: cfg.expected_peer_sign_public,
            supports_hevc: cfg.supports_hevc,
            supports_yuv444: cfg.supports_yuv444,
            supports_ltr: cfg.supports_ltr,
            peer_supports_v2: false,
            local_endpoints: endpoints,
            offer_or_answer_emitted: false,
            dual_stun,
            stun_done,
            turn: turn_client,
            turn_max_kbps,
            nat_mapping: None,
            pending_local_candidates: VecDeque::new(),
            remote_sign_pub: None,
            remote_box_pub: None,
            remote_eph_pub: None,
            paths: initial_paths,
            prefer_relay_fast_start: false,
            last_reprobe_scan_us: 0,
            last_auto_reprobe_us: 0,
            last_path_switch_us: 0,
            first_post_switch_shard_send_us: 0,
            last_notified_connected: None,
            cipher: None,
            handshake_started_us: 0,
            handshake_timeout_us: (handshake_timeout_ms as u64) * 1000,
            handshake_ack_sent_us: 0,
            connected_since_us: 0,
            last_hello_tx_us: 0,
            last_punch_tx_us: 0,
            last_hello_client_us: 0,
            has_seen_aead: false,
            last_rx_us: 0,
            last_keepalive_tx_us: 0,
            hello_packet_bytes: None,

            cc: DesktopCongestionController::new(cfg.cc),
            fec: AdaptiveFecPolicy::default(),
            ltr: LtrRecoveryTracker::new(cfg.supports_ltr),
            recovery_epoch: 0,
            next_frame_id: 0,
            last_encoded_frame_id: 0,
            last_encoded_total_stripes: 0,
            urgent_shards: VecDeque::with_capacity(96),
            paced_shards: VecDeque::with_capacity(256),
            paced_bytes: 0,
            retransmit_cache: VecDeque::with_capacity(MAX_RETRANSMIT_CACHE_MIN_FRAMES),
            frame_deadline_us: (deadline_ms as u64) * 1000,
            last_fec_overhead_pct: 0,
            lan_pmtu_disabled: false,
            pending_cursor: None,

            reassembler: FrameReassembler::new(deadline_ms),
            last_decoded_frame: 0,
            last_acked_ltr_token: 0,
            last_fb_decoded_frame: 0,
            last_fb_ltr_token: 0,
            needs_true_keyframe: false,
            last_post_req_keyframe_id: 0,
            pending_recovery_req: None,
            last_shard_send_us: 0,
            last_shard_recv_us: 0,
            has_fresh_shard_sample: false,
            last_active_video_shard_us: 0,
            off_path_video_shards: None,
            last_feedback_tx_us: 0,
            recv_acked_bytes: 0,
            recv_rate_bps: 0.0,
            last_rate_acked_bytes: 0,
            last_rate_sample_us: 0,
            rx_jitter_samples: VecDeque::with_capacity(32),
            rx_loss: RxLossTracker::default(),

            input_tx: InputSenderQueue::default(),
            input_rx: InputReceiverGate::default(),
            pending_input_ack: None,

            live_audio_tx: VecDeque::with_capacity(LIVE_AUDIO_TX_QUEUE_CAP),
            desktop_audio_tx: VecDeque::with_capacity(AUDIO_TX_QUEUE_CAP),
            next_audio_seq: [0; AUDIO_CHANNEL_COUNT],
            audio_rx_highest_seq: [0; AUDIO_CHANNEL_COUNT],
            audio_rx_pending: HashMap::new(),
            next_ctrl_msg_id: 0,
            ctrl_tx: VecDeque::with_capacity(32),
            last_ctrl_burst_us: 0,
            ctrl_acked_id: 0,
            ctrl_rx_highest_delivered: 0,
            ctrl_rx_pending: HashMap::new(),
            ctrl_rx_ready: BTreeMap::new(),
            pending_ctrl_ack: None,
            streams: StreamMux::new(cfg.role == Role::Receiver),
            last_stream_burst_us: 0,

            packets_sent: 0,
            packets_received: 0,
            bytes_sent: 0,
            bytes_received: 0,
            frames_sent: 0,
            frames_received: 0,
            nack_retransmits: 0,
            replay_rejects: 0,
            auth_rejects: 0,
        }));

        let wake_target = match local_addr.ip() {
            IpAddr::V4(v4) if v4.is_unspecified() => {
                SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), local_port)
            }
            IpAddr::V6(v6) if v6.is_unspecified() => {
                SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), local_port)
            }
            _ => local_addr,
        };
        let waiter = Arc::new(IoWaiter::new(&socket, wake_target));

        let running = Arc::new(AtomicBool::new(true));

        let reprobe_socket = socket.try_clone().ok();
        let reprobe_stun_servers = stun_servers.clone();
        let io_stun_servers = stun_servers.clone();

        // Fire non-blocking dual-server IPv4 + IPv6 RFC 5389 STUN Binding probes from the exact
        // same bound UDP socket on a detached helper thread (zero LAN stall; enables linear-stride
        // symmetric NAT prediction + IPv6 reflexive discovery).
        if let Some((v4_tx_ids, v6_tx_ids)) = stun_tx_ids {
            if let Ok(stun_sock) = socket.try_clone() {
                spawn_dual_stun_probe(
                    stun_sock,
                    socket_is_v6,
                    stun_servers,
                    v4_tx_ids,
                    v6_tx_ids,
                    Arc::clone(&shared),
                    Arc::clone(&stun_notify),
                );
            }
        }

        // Resolve TURN server hostnames asynchronously so slow DNS never stalls startup or LAN.
        if !hostname_turn_specs.is_empty() {
            let t_shared = Arc::clone(&shared);
            let t_notify = Arc::clone(&turn_notify);
            let t_waiter = Arc::clone(&waiter);
            let _ = thread::Builder::new()
                .name("linkshell-turn-resolve".to_string())
                .spawn(move || {
                    let mut resolved = Vec::new();
                    for spec in hostname_turn_specs {
                        if let Ok(addrs) = spec.host_port.as_str().to_socket_addrs() {
                            let mut v4_added = false;
                            let mut v6_added = false;
                            for raw in addrs {
                                let norm = normalize_addr(raw);
                                match norm {
                                    SocketAddr::V4(_) if !v4_added => {
                                        v4_added = true;
                                        resolved.push(ResolvedTurnServer {
                                            addr: norm,
                                            username: spec.username.clone(),
                                            credential: spec.credential.clone(),
                                        });
                                    }
                                    SocketAddr::V6(_) if socket_is_v6 && !v6_added => {
                                        v6_added = true;
                                        resolved.push(ResolvedTurnServer {
                                            addr: norm,
                                            username: spec.username.clone(),
                                            credential: spec.credential.clone(),
                                        });
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    let all_failed = {
                        if let Ok(mut s) = t_shared.lock() {
                            if let Some(turn) = s.turn.as_mut() {
                                turn.set_resolved_servers(resolved);
                                turn.is_done()
                            } else {
                                true
                            }
                        } else {
                            true
                        }
                    };
                    if all_failed {
                        let (lock, cvar) = &*t_notify;
                        if let Ok(mut done) = lock.lock() {
                            *done = true;
                            cvar.notify_all();
                        }
                    }
                    t_waiter.wake();
                });
        }

        // Asynchronous PCP / NAT-PMP / UPnP IGD proactive router port mapping (never blocks LAN!).
        if !is_offline_test {
            let local_v4_hint = cfg.advertised_ips.iter().find_map(|raw| {
                match raw.trim().parse::<IpAddr>().ok()? {
                    IpAddr::V4(v4)
                        if nat_map::is_rfc1918_ipv4(v4) && !nat_map::is_fake_ip_ipv4(v4) =>
                    {
                        Some(v4)
                    }
                    _ => None,
                }
            });
            let m_shared = Arc::clone(&shared);
            let m_running = Arc::clone(&running);
            let m_waiter = Arc::clone(&waiter);
            let _ = thread::Builder::new()
                .name("linkshell-nat-map".to_string())
                .spawn(move || {
                    if let Some(mapping) = nat_map::discover_and_map_port_with_hint(
                        local_port,
                        nat_map::DEFAULT_LEASE_SECS,
                        local_v4_hint,
                    ) {
                        if !m_running.load(Ordering::SeqCst) {
                            mapping.release_nonblocking();
                            return;
                        }
                        let mapped_addr = mapping.external_addr;
                        let ep = format_socket_addr(mapped_addr);
                        let cand_json = turn::format_local_candidate_json(mapped_addr, false);
                        let mut stored = false;
                        if let Ok(mut s) = m_shared.lock() {
                            if m_running.load(Ordering::SeqCst) {
                                let is_new = !s.local_endpoints.contains(&ep);
                                if is_new {
                                    s.local_endpoints.push(ep);
                                    sort_local_endpoints(&mut s.local_endpoints);
                                }
                                if is_new && s.offer_or_answer_emitted {
                                    s.pending_local_candidates.push_back(cand_json);
                                }
                                s.nat_mapping = Some(mapping);
                                stored = true;
                            }
                        }
                        if stored {
                            m_waiter.wake();
                        }
                    }
                });
        }

        let t_shared = Arc::clone(&shared);
        let t_stun = Arc::clone(&stun_notify);
        let t_turn = Arc::clone(&turn_notify);
        let t_cbs = Arc::clone(&callbacks);
        let t_run = Arc::clone(&running);
        let t_waiter = Arc::clone(&waiter);

        let io_thread = thread::Builder::new()
            .name("linkshell-udp-io".to_string())
            .spawn(move || {
                io_loop(
                    socket,
                    socket_is_v6,
                    is_offline_test,
                    local_port,
                    io_stun_servers,
                    t_shared,
                    t_stun,
                    t_turn,
                    t_cbs,
                    t_run,
                    t_waiter,
                )
            })
            .map_err(|e| format!("failed to spawn udp io thread: {e}"))?;

        Ok(Self {
            local_port,
            socket_is_v6,
            is_offline_test,
            stun_servers: reprobe_stun_servers,
            reprobe_socket,
            shared,
            stun_notify,
            stun_started,
            stun_deadline,
            turn_notify,
            turn_started,
            callbacks,
            running,
            waiter,
            io_thread: Some(io_thread),
        })
    }

    fn wait_for_stun_briefly(&self, max_total_ms: u64) {
        let target_deadline = self
            .stun_deadline
            .min(self.stun_started + Duration::from_millis(max_total_ms));
        let now = Instant::now();
        if now >= target_deadline {
            return;
        }
        let budget = target_deadline.saturating_duration_since(now);
        let (lock, cvar) = &*self.stun_notify;
        if let Ok(done) = lock.lock() {
            if !*done {
                let _ = cvar.wait_timeout_while(done, budget, |finished| !*finished);
            }
        }
    }

    fn wait_for_turn_briefly(&self, max_total_ms: u64) {
        let target_deadline = self.turn_started + Duration::from_millis(max_total_ms);
        let now = Instant::now();
        if now >= target_deadline {
            return;
        }
        let budget = target_deadline.saturating_duration_since(now);
        let (lock, cvar) = &*self.turn_notify;
        if let Ok(done) = lock.lock() {
            if !*done {
                let _ = cvar.wait_timeout_while(done, budget, |finished| !*finished);
            }
        }
    }

    fn wake_io(&self) {
        self.waiter.wake();
    }

    pub fn local_port(&self) -> u16 {
        self.local_port
    }

    pub fn active_peer_addr(&self) -> Option<String> {
        let guard = self.shared.lock().ok()?;
        let entry = guard.paths.active_entry()?;
        let formatted = format_socket_addr(entry.addr);
        if entry.is_relayed() {
            Some(format!("turn:{formatted}"))
        } else {
            Some(formatted)
        }
    }

    pub fn enable_relay_fast_start(&self) -> Result<(), String> {
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            s.prefer_relay_fast_start = true;
            if s.state == TransportState::Connecting {
                if s.role == Role::Receiver {
                    s.last_hello_tx_us = 0;
                } else {
                    s.last_punch_tx_us = 0;
                }
            }
        }
        self.wake_io();
        Ok(())
    }

    /// Triggers an immediate zero-cooldown background direct-path reprobe (local LAN/IPv6
    /// re-discovery + fresh Dual-STUN reflexive scan + PathTable probe burst) without disturbing
    /// an active relayed session.
    pub fn reprobe_direct(&self) -> Result<(), String> {
        let emitted = trigger_reprobe_scan(
            &self.shared,
            &self.stun_notify,
            self.reprobe_socket.as_ref(),
            self.socket_is_v6,
            self.is_offline_test,
            self.local_port,
            &self.stun_servers,
            false,
        );
        for cand in emitted {
            self.callbacks.on_local_candidate(&cand);
        }
        self.wake_io();
        Ok(())
    }

    pub fn add_remote_candidate_json(&self, json: &str) -> Result<(), String> {
        let (addr, relayed, predicted) = turn::parse_candidate_json_ex(json)
            .ok_or_else(|| "invalid remote candidate JSON".to_string())?;
        let state_event = {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            let (added, became_relayed) = s.add_remote_endpoint(addr, relayed, predicted);
            if !relayed {
                s.paths.reset_probe_timer(addr, false);
            }
            if added && s.state == TransportState::Connecting {
                if s.role == Role::Receiver {
                    s.last_hello_tx_us = 0;
                } else {
                    s.last_punch_tx_us = 0;
                }
            }
            if became_relayed {
                // Late `{"relayed":true}` arrived for an already-known/active path:
                // immediately re-evaluate PathTable (roaming off Tier 4 if a direct/Tailscale
                // path is already live), or if it remains active enforce `turn_max_kbps`,
                // `TURN_SHARD_DATA_CHUNK`, and notify callbacks!
                let now_us = s.now_us();
                let prev_active = s.paths.active_key();
                let switched = s.paths.select_best_key(now_us);
                let mut ev = s.apply_path_switch(prev_active, switched, now_us);
                if s.paths.active_entry().map(|e| e.is_relayed()).unwrap_or(false) {
                    s.sync_cc_active_path();
                    let _ = s.drop_oversized_shards(TURN_SHARD_DATA_CHUNK, now_us);
                    if ev.is_none() {
                        ev = s.emit_connected_if_changed();
                    }
                }
                ev
            } else {
                None
            }
        };
        if let Some((st, rtt, is_lan)) = state_event {
            self.callbacks.on_state_changed(st, rtt, is_lan);
        }
        self.wake_io();
        Ok(())
    }

    pub fn sender_local_offer_json(&self) -> Result<String, String> {
        // When private-LAN candidates already exist, cap STUN wait aggressively (<=35ms from start)
        // and NEVER block on TURN allocation (0ms TURN wait on LAN!). On WAN-only hosts without
        // private-LAN candidates, allow <=200ms STUN and <=300ms TURN inline before returning.
        let has_private_lan = self
            .shared
            .lock()
            .ok()
            .map(|s| {
                s.local_endpoints.iter().any(|e| {
                    parse_endpoint_entry(e)
                        .map(|(sa, rel, pred)| !rel && !pred && is_private_lan_peer(sa))
                        .unwrap_or(false)
                })
            })
            .unwrap_or(false);
        self.wait_for_stun_briefly(if has_private_lan { 35 } else { 200 });
        if !has_private_lan {
            self.wait_for_turn_briefly(300);
        }
        let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
        if s.role != Role::Sender {
            return Err("not a sender".to_string());
        }
        s.offer_or_answer_emitted = true;
        sort_local_endpoints(&mut s.local_endpoints);
        let ts = unix_ms();
        let msg = offer_sign_message(
            s.session_id,
            &s.identity.box_public,
            &s.local_eph.public,
            ts,
        );
        let signature = s.identity.sign(&msg);
        let ticket = NativeOfferTicket {
            version: 1,
            session_id: s.session_id,
            endpoints: s.local_endpoints.clone(),
            sign_key: s.identity.sign_public,
            box_key: s.identity.box_public,
            ephemeral_key: s.local_eph.public,
            timestamp_ms: ts,
            signature,
            supports_hevc: s.supports_hevc,
            supports_yuv444: s.supports_yuv444,
            supports_ltr: s.supports_ltr,
        };
        Ok(ticket.to_json())
    }

    pub fn sender_accept_answer_json(&self, json: &str) -> Result<(), String> {
        let answer = NativeAnswerTicket::from_json(json)
            .ok_or_else(|| "invalid native answer JSON".to_string())?;
        let state_event = {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            if s.role != Role::Sender {
                return Err("not a sender".to_string());
            }
            if answer.session_id != s.session_id {
                return Err("sessionId mismatch".to_string());
            }
            if let Some(expected) = s.expected_peer_sign {
                if expected != answer.sign_key {
                    return Err("peer signKey mismatch".to_string());
                }
            }
            let msg = answer_sign_message(
                answer.session_id,
                &answer.box_key,
                &answer.ephemeral_key,
                &s.local_eph.public,
            );
            verify_ed25519(&answer.sign_key, &msg, &answer.signature)
                .map_err(|_| "invalid answer signature".to_string())?;

            s.remote_sign_pub = Some(answer.sign_key);
            s.remote_box_pub = Some(answer.box_key);
            s.remote_eph_pub = Some(answer.ephemeral_key);
            s.ltr.supports_ltr = s.supports_ltr && answer.supports_ltr;
            for ep in &answer.endpoints {
                if let Some((addr, relayed, predicted)) = parse_endpoint_entry(ep) {
                    s.add_remote_endpoint(addr, relayed, predicted);
                }
            }
            if s.cipher.is_none() {
                let mat = derive_session_keys(
                    false,
                    s.session_id,
                    &s.identity,
                    &s.local_eph,
                    &answer.box_key,
                    &answer.ephemeral_key,
                )
                .map_err(|_| "key derivation failed".to_string())?;
                s.cipher = Some(PacketCipher::new(s.session_id, &mat));
            }
            if s.state == TransportState::Idle {
                s.handshake_started_us = s.now_us();
                s.last_punch_tx_us = 0;
                s.transition_state(TransportState::Connecting)
            } else {
                None
            }
        };
        if let Some((st, rtt, is_lan)) = state_event {
            self.callbacks.on_state_changed(st, rtt, is_lan);
        }
        self.wake_io();
        Ok(())
    }

    pub fn receiver_connect_offer_json(&self, offer_json: &str) -> Result<String, String> {
        let offer = NativeOfferTicket::from_json(offer_json)
            .ok_or_else(|| "invalid native offer JSON".to_string())?;
        if offer.version != 1 || offer.session_id == 0 || offer.endpoints.is_empty() {
            return Err("unsupported native offer".to_string());
        }
        let sign_msg = offer_sign_message(
            offer.session_id,
            &offer.box_key,
            &offer.ephemeral_key,
            offer.timestamp_ms,
        );
        verify_ed25519(&offer.sign_key, &sign_msg, &offer.signature)
            .map_err(|_| "invalid offer signature".to_string())?;

        // Cap Receiver STUN wait aggressively when LAN candidates exist (<=15ms on same subnet,
        // <=35ms when offer advertises any private LAN, <=200ms on pure WAN/Tailscale), and NEVER
        // block on TURN when private-LAN candidates exist!
        let offer_has_lan = offer.endpoints.iter().any(|e| {
            parse_endpoint_entry(e)
                .map(|(sa, rel, pred)| !rel && !pred && is_private_lan_peer(sa))
                .unwrap_or(false)
        });
        let same_lan_subnet = self
            .shared
            .lock()
            .ok()
            .map(|s| shares_private_lan_subnet(&s.local_endpoints, &offer.endpoints))
            .unwrap_or(false);
        let stun_budget_ms = if same_lan_subnet {
            15
        } else if offer_has_lan {
            35
        } else {
            200
        };
        self.wait_for_stun_briefly(stun_budget_ms);
        if !same_lan_subnet && !offer_has_lan {
            self.wait_for_turn_briefly(300);
        }

        let (answer_json, state_event) = {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            if s.role != Role::Receiver {
                return Err("not a receiver".to_string());
            }
            if let Some(expected) = s.expected_peer_sign {
                if expected != offer.sign_key {
                    return Err("unexpected sender signKey".to_string());
                }
            }

            let mat = derive_session_keys(
                true,
                offer.session_id,
                &s.identity,
                &s.local_eph,
                &offer.box_key,
                &offer.ephemeral_key,
            )
            .map_err(|_| "key derivation failed".to_string())?;

            s.session_id = offer.session_id;
            s.remote_sign_pub = Some(offer.sign_key);
            s.remote_box_pub = Some(offer.box_key);
            s.remote_eph_pub = Some(offer.ephemeral_key);
            s.cipher = Some(PacketCipher::new(offer.session_id, &mat));
            s.paths.clear_keeping_prefixes();
            for ep in &offer.endpoints {
                if let Some((addr, relayed, predicted)) = parse_endpoint_entry(ep) {
                    s.add_remote_endpoint(addr, relayed, predicted);
                }
            }
            if s.paths.candidate_keys(true).is_empty() {
                return Err("no parseable sender endpoints".to_string());
            }
            s.offer_or_answer_emitted = true;
            sort_local_endpoints(&mut s.local_endpoints);

            let now_us = s.now_us();
            let hello = build_hello_datagram(
                offer.session_id,
                &s.identity,
                &s.local_eph,
                &offer.sign_key,
                &offer.ephemeral_key,
                now_us,
                s.supports_hevc,
                s.supports_yuv444,
                s.supports_ltr,
            );
            s.hello_packet_bytes = Some(hello);
            s.handshake_started_us = now_us;
            s.last_hello_tx_us = 0; // Transmit immediately on next loop tick!
            let state_event = s.transition_state(TransportState::Connecting);

            let answer_msg = answer_sign_message(
                offer.session_id,
                &s.identity.box_public,
                &s.local_eph.public,
                &offer.ephemeral_key,
            );
            let answer_sig = s.identity.sign(&answer_msg);
            let answer = NativeAnswerTicket {
                version: 1,
                session_id: offer.session_id,
                endpoints: s.local_endpoints.clone(),
                sign_key: s.identity.sign_public,
                box_key: s.identity.box_public,
                ephemeral_key: s.local_eph.public,
                signature: answer_sig,
                supports_hevc: s.supports_hevc && offer.supports_hevc,
                supports_yuv444: s.supports_yuv444 && offer.supports_yuv444,
                supports_ltr: s.supports_ltr && offer.supports_ltr,
            };
            (answer.to_json(), state_event)
        };
        if let Some((st, rtt, is_lan)) = state_event {
            self.callbacks.on_state_changed(st, rtt, is_lan);
        }
        self.wake_io();
        Ok(answer_json)
    }

    pub fn query_encoder_advice(&self, dirty_pct: u8) -> Result<EncoderAdvice, String> {
        let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
        Ok(s.admit_encoder_advice(dirty_pct))
    }

    pub fn send_video_frame(
        &self,
        meta: VideoFrameMeta,
        data: &[u8],
    ) -> Result<u32, String> {
        if data.is_empty() || data.len() > MAX_FRAME_BYTES {
            return Err("frame payload out of range".to_string());
        }

        // Phase 1 (short lock): assign frame_id, snapshot recovery_epoch + CC/FEC/PMTU parameters,
        // and release lock BEFORE running fragmentation + Cauchy RS-FEC encoding so `io_loop` never stalls!
        let prepared = {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            s.prepare_video_frame(meta, data.len())?
        };

        // Phase 2 (UNLOCKED): fragment Annex-B payload & run SIMD Cauchy RS-FEC encoding!
        let encoded = encode_video_frame_shards(prepared, data)?;

        // Phase 3 (short lock): validate `recovery_epoch` (aborting cleanly if `reset_recovery()`
        // ran during Phase 2!) and enqueue pre-built shards. Never stack multiple independent frames
        // in `paced_shards` (#74 P0-2): a new independent recovery frame supersedes older queued frames.
        let frame_id = {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            s.commit_video_frame_shards(encoded)?
        };
        self.wake_io();
        Ok(frame_id)
    }

    pub fn notify_frame_decoded(
        &self,
        frame_id: u32,
        ltr_token: u32,
        decode_ok: bool,
    ) -> Result<(), String> {
        self.notify_frame_decoded_status(frame_id, ltr_token, if decode_ok { 1 } else { 0 })
    }

    /// Reports hardware decode outcome for `frame_id`:
    /// - `0`: hard hardware decode error (invalidates LTR DPB, demands true IDR).
    /// - `2`: soft discontinuity (e.g. decode queue shed or `ref_frame_id` gap without DPB
    ///        corruption: preserves `last_acked_ltr_token` and requests LTR-preserving `RECOVERY_EXPIRED`).
    /// - `1` (or any other non-zero != 2): decoded cleanly.
    pub fn notify_frame_decoded_status(
        &self,
        frame_id: u32,
        ltr_token: u32,
        status: u8,
    ) -> Result<(), String> {
        let mut wake = false;
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            match status {
                0 => {
                    let already_waiting_pre_key =
                        s.needs_true_keyframe && s.last_post_req_keyframe_id == 0;
                    s.reassembler.mark_decode_error();
                    let last_good = s.last_decoded_frame;
                    s.last_acked_ltr_token = 0;
                    s.needs_true_keyframe = true;
                    s.last_post_req_keyframe_id = 0;
                    if !already_waiting_pre_key {
                        s.pending_recovery_req = Some((last_good, 0, RECOVERY_DECODE_ERR));
                        wake = true;
                    }
                }
                2 => {
                    // LTR-preserving soft discontinuity (#74 P0-3 / #75): hardware DPB and confirmed
                    // LTR frame remain intact, so recover via a small LTR-P instead of a huge IDR!
                    s.reassembler.mark_soft_discontinuity();
                    let last_good = s.last_decoded_frame;
                    if ltr_token > 0 && !s.needs_true_keyframe {
                        s.last_acked_ltr_token = ltr_token;
                    }
                    let last_ltr = s.last_acked_ltr_token;
                    if s.needs_true_keyframe || last_good == 0 {
                        s.pending_recovery_req = Some((last_good, 0, RECOVERY_KEY_NEEDED));
                    } else {
                        s.pending_recovery_req = Some((last_good, last_ltr, RECOVERY_EXPIRED));
                    }
                    wake = true;
                }
                _ => {
                    if s.needs_true_keyframe {
                        // Only clear `needs_true_keyframe` once a real post-request `FRAME_FLAG_KEY`
                        // has been assembled and confirmed decoded cleanly; ignore stale pre-reset ACKs.
                        if s.last_post_req_keyframe_id > 0
                            && frame_id >= s.last_post_req_keyframe_id
                        {
                            s.needs_true_keyframe = false;
                            s.last_post_req_keyframe_id = 0;
                        } else {
                            return Ok(());
                        }
                    }
                    if frame_id > s.last_decoded_frame {
                        s.last_decoded_frame = frame_id;
                    }
                    if ltr_token > 0 && ltr_token != s.last_acked_ltr_token {
                        s.last_acked_ltr_token = ltr_token;
                        wake = true;
                    }
                }
            }
        }
        if wake {
            self.wake_io();
        }
        Ok(())
    }

    pub fn send_pointer(
        &self,
        generation: u32,
        x_u16: u16,
        y_u16: u16,
        buttons_mask: u8,
        mods_mask: u8,
        scroll_dx: i16,
        scroll_dy: i16,
        flags: u8,
    ) -> Result<(), String> {
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            s.input_tx.set_pointer(
                generation,
                x_u16,
                y_u16,
                buttons_mask,
                mods_mask,
                scroll_dx,
                scroll_dy,
                flags,
            );
        }
        self.wake_io();
        Ok(())
    }

    pub fn send_input_event(
        &self,
        generation: u32,
        kind: u8,
        payload: Vec<u8>,
    ) -> Result<(), String> {
        if payload.len() > 900 {
            return Err("input event payload too large".to_string());
        }
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            s.input_tx.push_reliable(generation, kind, payload);
        }
        self.wake_io();
        Ok(())
    }

    pub fn send_cursor(&self, seq: u32, x_u16: u16, y_u16: u16, flags: u8) -> Result<(), String> {
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            s.pending_cursor = Some((seq, x_u16, y_u16, flags));
        }
        self.wake_io();
        Ok(())
    }

    pub fn send_audio(&self, channel: u8, data: Vec<u8>) -> Result<(), String> {
        if data.is_empty() || data.len() > MAX_AUDIO_PAYLOAD_BYTES {
            return Err("audio packet out of range".to_string());
        }
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            let (queue, cap) = if is_live_audio_channel(channel) {
                (&mut s.live_audio_tx, LIVE_AUDIO_TX_QUEUE_CAP)
            } else {
                (&mut s.desktop_audio_tx, AUDIO_TX_QUEUE_CAP)
            };
            while queue.len() >= cap {
                queue.pop_front();
            }
            queue.push_back((channel, data));
        }
        self.wake_io();
        Ok(())
    }

    pub fn send_control(&self, data: &[u8]) -> Result<(), String> {
        if data.is_empty() || data.len() > 65_536 {
            return Err("control payload out of range".to_string());
        }
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            s.next_ctrl_msg_id = s.next_ctrl_msg_id.wrapping_add(1).max(1);
            let msg_id = s.next_ctrl_msg_id;
            let chunk_cap = CTRL_CHUNK_PAYLOAD_CAP;
            let total = data.len().div_ceil(chunk_cap);
            for (idx, slice) in data.chunks(chunk_cap).enumerate() {
                s.ctrl_tx.push_back(ReliableControlChunk {
                    msg_id,
                    chunk_idx: idx as u16,
                    total_chunks: total as u16,
                    payload: slice.to_vec(),
                    last_tx_us: 0,
                    tx_attempts: 0,
                });
            }
        }
        self.wake_io();
        Ok(())
    }

    pub fn stream_open(&self, requested_stream_id: u32) -> Result<u32, StreamError> {
        let id = {
            let mut s = self.shared.lock().map_err(|_| StreamError::StreamClosed)?;
            s.streams.open(requested_stream_id)?
        };
        self.wake_io();
        Ok(id)
    }

    pub fn stream_write(&self, stream_id: u32, data: &[u8]) -> Result<(), StreamError> {
        {
            let mut s = self.shared.lock().map_err(|_| StreamError::StreamClosed)?;
            s.streams.write(stream_id, data)?;
        }
        self.wake_io();
        Ok(())
    }

    pub fn stream_close(&self, stream_id: u32, error: Option<&str>) -> Result<(), StreamError> {
        {
            let mut s = self.shared.lock().map_err(|_| StreamError::StreamClosed)?;
            s.streams.close(stream_id, error)?;
        }
        self.wake_io();
        Ok(())
    }

    pub fn stream_is_backed_up(&self, stream_id: u32) -> Result<bool, String> {
        let s = self.shared.lock().map_err(|_| "lock poisoned")?;
        Ok(if stream_id == 0 {
            s.streams.is_backed_up()
        } else {
            s.streams.is_stream_backed_up(stream_id)
        })
    }

    pub fn set_input_generation(&self, generation: u32, enabled: bool) -> Result<(), String> {
        let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
        s.input_rx.set_generation(generation, enabled);
        Ok(())
    }

    pub fn reset_recovery(&self) -> Result<(), String> {
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            s.recovery_epoch = s.recovery_epoch.wrapping_add(1);
            s.ltr.reset_require_keyframe();
            s.paced_shards.clear();
            s.paced_bytes = 0;
            s.cc.set_queued_bytes(0);
            s.urgent_shards.clear();
            s.retransmit_cache.clear();
            s.last_encoded_frame_id = 0;
            s.last_encoded_total_stripes = 0;
            s.reassembler.reset();
            s.audio_rx_pending.clear();
            s.last_decoded_frame = 0;
            s.last_fb_decoded_frame = 0;
            s.last_acked_ltr_token = 0;
            s.last_fb_ltr_token = 0;
            s.last_post_req_keyframe_id = 0;
            s.has_fresh_shard_sample = false;
            if s.role == Role::Receiver {
                s.needs_true_keyframe = true;
                s.pending_recovery_req = Some((0, 0, RECOVERY_KEY_NEEDED));
            }
        }
        self.wake_io();
        Ok(())
    }

    pub fn stats(&self) -> Result<TransportStats, String> {
        let s = self.shared.lock().map_err(|_| "lock poisoned")?;
        Ok(s.snapshot_stats())
    }
}

impl Drop for TransportEngine {
    fn drop(&mut self) {
        self.running.store(false, Ordering::SeqCst);
        self.wake_io();
        if let Some(handle) = self.io_thread.take() {
            let _ = handle.join();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SendOutcome {
    Sent,
    WouldBlock,
    MsgTooLong,
    Failed,
}

fn send_path_datagram(
    socket: &UdpSocket,
    socket_is_v6: bool,
    s: &mut SharedState,
    target: PathKey,
    payload: &[u8],
    turn_scratch: &mut Vec<u8>,
) -> std::io::Result<usize> {
    if target.via_turn {
        let Some(turn) = s.turn.as_mut() else {
            return Err(std::io::Error::new(
                ErrorKind::NotConnected,
                "turn client not active",
            ));
        };
        let Some(server_addr) = turn.wrap_outgoing(target.addr, payload, turn_scratch) else {
            return Err(std::io::Error::new(
                ErrorKind::NotConnected,
                "turn allocation not ready",
            ));
        };
        send_udp_to(socket, socket_is_v6, turn_scratch, server_addr)
    } else {
        send_udp_to(socket, socket_is_v6, payload, target.addr)
    }
}

fn send_sealed_to(
    socket: &UdpSocket,
    socket_is_v6: bool,
    s: &mut SharedState,
    peer: PathKey,
    pkt_type: u8,
    flags: u16,
    plaintext: &[u8],
    is_priority: bool,
    is_probe: bool,
    now_us: u64,
    scratch: &mut Vec<u8>,
    turn_scratch: &mut Vec<u8>,
) -> SendOutcome {
    let seq = {
        let Some(cipher) = s.cipher.as_mut() else {
            return SendOutcome::Failed;
        };
        if is_probe {
            match cipher.seal_probe_preview_into(pkt_type, flags, plaintext, scratch) {
                Ok(seq) => seq,
                Err(_) => return SendOutcome::Failed,
            }
        } else {
            match cipher.seal_preview_into(pkt_type, flags, plaintext, scratch) {
                Ok(seq) => seq,
                Err(_) => return SendOutcome::Failed,
            }
        }
    };
    match send_path_datagram(socket, socket_is_v6, s, peer, scratch, turn_scratch) {
        Ok(written) => {
            if let Some(cipher) = s.cipher.as_mut() {
                if is_probe {
                    cipher.commit_probe_seq(seq);
                } else {
                    cipher.commit_seq(seq);
                }
            }
            s.packets_sent += 1;
            s.bytes_sent += written as u64;
            if !is_probe {
                s.cc.on_packet_sent(written + 28, now_us, is_priority);
            }
            SendOutcome::Sent
        }
        Err(ref e) if is_transient_tx_full(e) => {
            // NEVER burn `cipher.next_seq` on EAGAIN/ENOBUFS — caller will re-queue at front!
            SendOutcome::WouldBlock
        }
        Err(ref e) if is_msg_too_long(e) => {
            // Corporate RFC1918 VPNs (WireGuard/IPSec) often cap MTU at 1280-1400B.
            // Latch `lan_pmtu_disabled` so subsequent frames drop cleanly to 1232B WAN PMTU
            // without ever burning `cipher.next_seq`!
            if scratch.len() > MAX_DATAGRAM_BYTES {
                s.lan_pmtu_disabled = true;
            }
            SendOutcome::MsgTooLong
        }
        Err(_) => SendOutcome::Failed,
    }
}

fn send_sealed(
    socket: &UdpSocket,
    socket_is_v6: bool,
    s: &mut SharedState,
    pkt_type: u8,
    flags: u16,
    plaintext: &[u8],
    is_priority: bool,
    now_us: u64,
    scratch: &mut Vec<u8>,
    turn_scratch: &mut Vec<u8>,
) -> SendOutcome {
    let Some(peer) = s.paths.active_key() else {
        return SendOutcome::Failed;
    };
    send_sealed_to(
        socket,
        socket_is_v6,
        s,
        peer,
        pkt_type,
        flags,
        plaintext,
        is_priority,
        false,
        now_us,
        scratch,
        turn_scratch,
    )
}

fn handle_incoming_hello(
    socket: &UdpSocket,
    socket_is_v6: bool,
    s: &mut SharedState,
    raw: &[u8],
    from_key: PathKey,
    now_us: u64,
    scratch: &mut Vec<u8>,
    turn_scratch: &mut Vec<u8>,
) -> Option<(TransportState, u32, bool)> {
    // Expected layout: 20B header + 32B sign_pub + 32B box_pub + 32B eph_pub + 8B client_us + 64B sig = 188B.
    if s.role != Role::Sender || raw.len() != PACKET_HEADER_LEN + 168 {
        return None;
    }
    let already_connected_with_aead = s.state == TransportState::Connected && s.has_seen_aead;
    let Ok(hdr) = PacketHeader::parse(raw) else { return None };
    if hdr.pkt_type != PKT_HELLO || hdr.session_id != s.session_id {
        return None;
    }
    let mut recv_sign = [0u8; 32];
    let mut recv_box = [0u8; 32];
    let mut recv_eph = [0u8; 32];
    let mut sig = [0u8; 64];
    recv_sign.copy_from_slice(&raw[20..52]);
    recv_box.copy_from_slice(&raw[52..84]);
    recv_eph.copy_from_slice(&raw[84..116]);
    let client_us = u64::from_be_bytes(raw[116..124].try_into().unwrap());
    sig.copy_from_slice(&raw[124..188]);

    if let Some(expected) = s.expected_peer_sign {
        if expected != recv_sign {
            s.auth_rejects += 1;
            return None;
        }
    }
    if let Some(known_sign) = s.remote_sign_pub {
        if known_sign != recv_sign {
            s.auth_rejects += 1;
            return None;
        }
    }
    let verify_msg = hello_sign_message(
        s.session_id,
        &s.identity.sign_public,
        &s.local_eph.public,
        &recv_box,
        &recv_eph,
        client_us,
    );
    if verify_ed25519(&recv_sign, &verify_msg, &sig).is_err() {
        s.auth_rejects += 1;
        return None;
    }

    // Reject strictly older replayed HELLO timestamps; allow simultaneous multi-path fanout
    // packets carrying the same `client_us` during Connecting so LAN can always beat Tailscale.
    let prev_hello_client_us = s.last_hello_client_us;
    if prev_hello_client_us > 0 && client_us < prev_hello_client_us {
        s.replay_rejects += 1;
        return None;
    }

    // Once connected and authenticated AEAD traffic has flowed, NEVER let a HELLO mutate `paths`
    // or hijack routing, and strictly reject any replayed HELLO (`client_us <= prev_hello_client_us`).
    // Only if the already-authenticated peer (exact same sign/box/eph keys) signs a strictly fresher
    // `client_us` because our earlier `PKT_HELLO_ACK` dropped on WAN, re-emit `PKT_HELLO_ACK` to
    // `from_key` so Receiver exits `Connecting` instead of timing out (`state=4`).
    if already_connected_with_aead {
        if client_us > prev_hello_client_us
            && s.remote_sign_pub == Some(recv_sign)
            && s.remote_box_pub == Some(recv_box)
            && s.remote_eph_pub == Some(recv_eph)
        {
            s.last_hello_client_us = client_us;
            let mut ack_plain = [0u8; 16];
            ack_plain[0..8].copy_from_slice(&client_us.to_be_bytes());
            ack_plain[8..16].copy_from_slice(&now_us.to_be_bytes());
            let ack_flags = if s.peer_supports_v2 { HELLO_FLAG_V2_EXT } else { 0 };
            let _ = send_sealed_to(
                socket,
                socket_is_v6,
                s,
                from_key,
                PKT_HELLO_ACK,
                ack_flags,
                &ack_plain,
                true,
                false,
                now_us,
                scratch,
                turn_scratch,
            );
        } else {
            s.replay_rejects += 1;
        }
        return None;
    }
    s.last_hello_client_us = prev_hello_client_us.max(client_us);
    let peer_v2 = (hdr.flags & HELLO_FLAG_V2_EXT) != 0;
    s.peer_supports_v2 = s.peer_supports_v2 || peer_v2;

    if s.cipher.is_none() {
        match derive_session_keys(
            false,
            s.session_id,
            &s.identity,
            &s.local_eph,
            &recv_box,
            &recv_eph,
        ) {
            Ok(mat) => {
                s.cipher = Some(PacketCipher::new(s.session_id, &mat));
                s.remote_sign_pub = Some(recv_sign);
                s.remote_box_pub = Some(recv_box);
                s.remote_eph_pub = Some(recv_eph);
                let peer_ltr = (hdr.flags & 0x04) != 0;
                s.ltr.supports_ltr = s.supports_ltr && peer_ltr;
            }
            Err(_) => {
                s.auth_rejects += 1;
                return None;
            }
        }
    }
    if from_key.via_turn {
        if let Some(turn) = s.turn.as_mut() {
            let _ = turn.ensure_peer(from_key.addr);
        }
    }
    let _ = s.paths.on_rx_key(from_key, now_us);
    s.sync_cc_active_path();
    s.last_rx_us = now_us;
    if s.handshake_ack_sent_us == 0 {
        s.handshake_ack_sent_us = now_us;
    }

    // Reply directly to `from_key` with encrypted HELLO_ACK echoing client_us + sender now_us.
    // For v2 peers, wait 0.5 RTT for HELLO_CONFIRM so Sender measures exact handshake RTT
    // and enables `is_lan` + LAN fast-start BEFORE emitting Connected / frame #1!
    let mut ack_plain = [0u8; 16];
    ack_plain[0..8].copy_from_slice(&client_us.to_be_bytes());
    ack_plain[8..16].copy_from_slice(&now_us.to_be_bytes());
    let ack_flags = if s.peer_supports_v2 { HELLO_FLAG_V2_EXT } else { 0 };
    let _ = send_sealed_to(
        socket,
        socket_is_v6,
        s,
        from_key,
        PKT_HELLO_ACK,
        ack_flags,
        &ack_plain,
        true,
        false,
        now_us,
        scratch,
        turn_scratch,
    );
    if peer_v2 {
        if s.state == TransportState::Idle {
            s.handshake_started_us = now_us;
            s.transition_state(TransportState::Connecting)
        } else {
            None
        }
    } else {
        // Backwards compatibility with legacy v0.10.153 receiver that does not send HELLO_CONFIRM.
        s.transition_state(TransportState::Connected)
    }
}

fn spawn_dual_stun_probe(
    stun_sock: UdpSocket,
    socket_is_v6: bool,
    stun_servers: Vec<String>,
    v4_tx_ids: [[u8; 12]; 4],
    v6_tx_ids: [[u8; 12]; 2],
    s_shared: Arc<Mutex<SharedState>>,
    s_notify: Arc<(Mutex<bool>, Condvar)>,
) {
    let _ = thread::Builder::new()
        .name("linkshell-stun-probe".to_string())
        .spawn(move || {
            let mut v4_targets: Vec<SocketAddr> = Vec::new();
            let mut v6_targets: Vec<SocketAddr> = Vec::new();
            for server in stun_servers {
                if let Ok(addrs) = server.to_socket_addrs() {
                    let mut added_v4_for_server = false;
                    let mut added_v6_for_server = false;
                    for raw_addr in addrs {
                        let norm = normalize_addr(raw_addr);
                        match norm {
                            SocketAddr::V4(_) if !added_v4_for_server => {
                                if v4_targets.len() < 4 && !v4_targets.contains(&norm) {
                                    v4_targets.push(norm);
                                    added_v4_for_server = true;
                                }
                            }
                            SocketAddr::V6(_) if socket_is_v6 && !added_v6_for_server => {
                                if v6_targets.len() < 2 && !v6_targets.contains(&norm) {
                                    v6_targets.push(norm);
                                    added_v6_for_server = true;
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            if v4_targets.is_empty() && v6_targets.is_empty() {
                if let Ok(mut s) = s_shared.lock() {
                    s.stun_done = true;
                }
                let (lock, cvar) = &*s_notify;
                if let Ok(mut done) = lock.lock() {
                    *done = true;
                    cvar.notify_all();
                }
                return;
            }
            if let Ok(mut s) = s_shared.lock() {
                if let Some(ds) = s.dual_stun.as_mut() {
                    ds.set_expected_probes(v4_targets.len(), v6_targets.len());
                }
            }
            // Wave 1 (t = 0ms): send primary China/custom target (slot 0) + secondary
            // global target (slot 2) + IPv6 probes immediately so both China and global
            // hosts get low-latency responses without waiting on distant servers.
            for idx in [0usize, 2usize] {
                if let Some(&target) = v4_targets.get(idx) {
                    let req = stun::build_binding_request(&v4_tx_ids[idx]);
                    let _ = send_udp_to(&stun_sock, socket_is_v6, &req, target);
                }
            }
            for (idx, &t6) in v6_targets.iter().enumerate().take(2) {
                let req6 = stun::build_binding_request(&v6_tx_ids[idx]);
                let _ = send_udp_to(&stun_sock, socket_is_v6, &req6, t6);
            }
            // Wave 2 (t = +12ms): send companion STUN servers (slot 1, slot 3) so NAT
            // allocates wave-1 mappings strictly before wave-2 for deterministic linear stride.
            if v4_targets.len() >= 2 {
                thread::sleep(Duration::from_millis(12));
                for idx in [1usize, 3usize] {
                    if let Some(&target) = v4_targets.get(idx) {
                        let req = stun::build_binding_request(&v4_tx_ids[idx]);
                        let _ = send_udp_to(&stun_sock, socket_is_v6, &req, target);
                    }
                }
            }
        });
}

fn trigger_reprobe_scan(
    shared: &Arc<Mutex<SharedState>>,
    stun_notify: &Arc<(Mutex<bool>, Condvar)>,
    socket: Option<&UdpSocket>,
    socket_is_v6: bool,
    is_offline_test: bool,
    local_port: u16,
    stun_servers: &[String],
    auto_triggered: bool,
) -> Vec<String> {
    let mut emitted_cands = Vec::new();
    let mut stun_launch: Option<([[u8; 12]; 4], [[u8; 12]; 2])> = None;
    if let Ok(mut s) = shared.lock() {
        let now_us = s.now_us();
        s.paths.trigger_direct_reprobe(now_us);
        if auto_triggered {
            s.last_auto_reprobe_us = now_us.max(1);
        }
        let debounced = s.last_reprobe_scan_us > 0
            && now_us.saturating_sub(s.last_reprobe_scan_us) < REPROBE_SCAN_DEBOUNCE_US;
        if !debounced {
            s.last_reprobe_scan_us = now_us.max(1);
            if !is_offline_test {
                for v4 in stun::discover_local_ipv4_addrs() {
                    let addr = SocketAddr::new(IpAddr::V4(v4), local_port);
                    let ep = format_socket_addr(addr);
                    if !s.local_endpoints.contains(&ep) {
                        s.local_endpoints.push(ep);
                        let cand = turn::format_local_candidate_json(addr, false);
                        if s.offer_or_answer_emitted {
                            emitted_cands.push(cand);
                        } else {
                            s.pending_local_candidates.push_back(cand);
                        }
                    }
                }
                if socket_is_v6 {
                    let prefixes = stun::discover_local_ipv6_lan_prefixes();
                    if !prefixes.is_empty() {
                        s.paths.set_local_v6_lan_prefixes(prefixes);
                    }
                    for v6 in stun::discover_local_global_ipv6_addrs() {
                        let addr = SocketAddr::new(IpAddr::V6(v6), local_port);
                        let ep = format_socket_addr(addr);
                        if !s.local_endpoints.contains(&ep) {
                            s.local_endpoints.push(ep);
                            let cand = turn::format_local_candidate_json(addr, false);
                            if s.offer_or_answer_emitted {
                                emitted_cands.push(cand);
                            } else {
                                s.pending_local_candidates.push_back(cand);
                            }
                        }
                    }
                }
                sort_local_endpoints(&mut s.local_endpoints);
            }
            if !stun_servers.is_empty() && socket.is_some() {
                let ds = DualStunTracker::new(stun_servers.len().min(2));
                stun_launch = Some((ds.v4_tx_ids, ds.v6_tx_ids));
                s.dual_stun = Some(ds);
                s.stun_done = false;
            }
        }
    }
    if let (Some((v4_tx_ids, v6_tx_ids)), Some(sock)) = (stun_launch, socket) {
        if let Ok(stun_sock) = sock.try_clone() {
            spawn_dual_stun_probe(
                stun_sock,
                socket_is_v6,
                stun_servers.to_vec(),
                v4_tx_ids,
                v6_tx_ids,
                Arc::clone(shared),
                Arc::clone(stun_notify),
            );
        }
    }
    emitted_cands
}

fn io_loop(
    socket: UdpSocket,
    socket_is_v6: bool,
    is_offline_test: bool,
    local_port: u16,
    stun_servers: Vec<String>,
    shared: Arc<Mutex<SharedState>>,
    stun_notify: Arc<(Mutex<bool>, Condvar)>,
    turn_notify: Arc<(Mutex<bool>, Condvar)>,
    callbacks: Arc<dyn EngineCallbacks>,
    running: Arc<AtomicBool>,
    waiter: Arc<IoWaiter>,
) {
    #[cfg(windows)]
    let _timer_period = WinTimerPeriodGuard::acquire();

    let mut recv_buf = [0u8; MAX_RX_DATAGRAM_BYTES + 128];
    let mut plain_buf = Vec::with_capacity(MAX_RX_PLAINTEXT_BYTES);
    let mut wire_buf = Vec::with_capacity(MAX_RX_DATAGRAM_BYTES);
    let mut body_buf = Vec::with_capacity(MAX_RX_PLAINTEXT_BYTES);
    let mut turn_scratch = Vec::with_capacity(MAX_RX_DATAGRAM_BYTES + 128);

    while running.load(Ordering::Relaxed) {
        let mut did_work = false;

        // 1. Drain all ready incoming UDP datagrams (up to 64 per cycle for low latency).
        for _ in 0..64 {
            match socket.recv_from(&mut recv_buf) {
                Ok((len, raw_from)) => {
                    // Self-wakeup 1-byte sentinel used to break `poll`/`select` immediately.
                    if len == 1 && recv_buf[0] == 0 {
                        did_work = true;
                        continue;
                    }
                    did_work = true;
                    let mut from = normalize_addr(raw_from);
                    let raw = &recv_buf[..len];
                    let mut rx_via_turn = false;
                    let mut turn_unwrapped: Option<Vec<u8>> = None;

                    // 1a. RFC 5766 TURN demux FIRST — strictly gated on `turn.matches_server(from)`
                    // so `LSU2` ('L' = 0x4C, top bits 0b01) from direct peers can NEVER collide with
                    // `ChannelData` (`0x4000..=0x7FFF`). Let STUN Binding Responses (`0x0101`) fall
                    // through to step 1b when coturn serves STUN and TURN on the same `ip:3478`!
                    let is_stun_binding_resp = stun::is_stun_packet(raw)
                        && u16::from_be_bytes([raw[0], raw[1]]) == stun::STUN_BINDING_RESPONSE;
                    let is_from_turn_server = !is_stun_binding_resp
                        && shared
                            .lock()
                            .ok()
                            .and_then(|s| s.turn.as_ref().map(|t| t.matches_server(from)))
                            .unwrap_or(false);
                    if is_from_turn_server {
                        let mut signal_turn = false;
                        let mut turn_outbound = Vec::new();
                        let mut turn_local_cands: Vec<String> = Vec::new();
                        if let Ok(mut s) = shared.lock() {
                            let now_us = s.now_us();
                            let turn_ev = if let Some(turn) = s.turn.as_mut() {
                                let (ev, out) = turn.on_datagram(from, raw, now_us);
                                turn_outbound = out;
                                ev
                            } else {
                                None
                            };
                            match turn_ev {
                                Some(TurnEvent::Allocated {
                                    relayed_addr,
                                    mapped_addr,
                                }) => {
                                    let ep = format_endpoint_entry(relayed_addr, true, false);
                                    let is_new_relay = !s.local_endpoints.contains(&ep);
                                    if is_new_relay {
                                        s.local_endpoints.push(ep);
                                        sort_local_endpoints(&mut s.local_endpoints);
                                    }
                                    if is_new_relay && s.offer_or_answer_emitted {
                                        turn_local_cands.push(turn::format_local_candidate_json(
                                            relayed_addr,
                                            true,
                                        ));
                                    }
                                    if let Some(mapped) = mapped_addr {
                                        if !nat_map::is_fake_ip(mapped.ip()) {
                                            let mep = format_endpoint_entry(mapped, false, false);
                                            if !s.local_endpoints.contains(&mep) {
                                                s.local_endpoints.push(mep);
                                                sort_local_endpoints(&mut s.local_endpoints);
                                                if s.offer_or_answer_emitted {
                                                    turn_local_cands.push(
                                                        turn::format_local_candidate_json(mapped, false),
                                                    );
                                                }
                                            }
                                        }
                                    }
                                    signal_turn = true;
                                }
                                Some(TurnEvent::Failed) => {
                                    signal_turn = true;
                                }
                                Some(TurnEvent::InboundData { peer_addr, payload }) => {
                                    from = normalize_addr(peer_addr);
                                    rx_via_turn = true;
                                    turn_unwrapped = Some(payload);
                                }
                                None => {}
                            }
                        }
                        for (dst, pkt) in turn_outbound {
                            let _ = send_udp_to(&socket, socket_is_v6, &pkt, dst);
                        }
                        if signal_turn {
                            let (lock, cvar) = &*turn_notify;
                            if let Ok(mut done) = lock.lock() {
                                *done = true;
                                cvar.notify_all();
                            }
                        }
                        for cand in turn_local_cands {
                            callbacks.on_local_candidate(&cand);
                        }
                        if turn_unwrapped.is_none() {
                            continue;
                        }
                    }

                    let payload_slice: &[u8] = turn_unwrapped.as_deref().unwrap_or(raw);
                    let rx_key = PathKey {
                        addr: from,
                        via_turn: rx_via_turn,
                    };

                    // 1b. Handle lightweight RFC 5389 Dual-STUN (IPv4 stride + IPv6) Binding Responses.
                    if !rx_via_turn && stun::is_stun_packet(payload_slice) {
                        let mut signal_stun = false;
                        let mut stun_local_cands: Vec<String> = Vec::new();
                        if let Ok(mut s) = shared.lock() {
                            if let Some(res) = s
                                .dual_stun
                                .as_mut()
                                .and_then(|ds| ds.on_response(from, payload_slice))
                            {
                                let norm = normalize_addr(res.reflexive);
                                if !nat_map::is_fake_ip(norm.ip()) {
                                    let ep = format_endpoint_entry(norm, false, false);
                                    if !s.local_endpoints.contains(&ep) {
                                        s.local_endpoints.push(ep);
                                        sort_local_endpoints(&mut s.local_endpoints);
                                        if s.offer_or_answer_emitted {
                                            stun_local_cands
                                                .push(turn::format_local_candidate_json(norm, false));
                                        }
                                    }
                                }
                                for pred in res.predicted {
                                    let pnorm = normalize_addr(pred);
                                    if nat_map::is_fake_ip(pnorm.ip()) {
                                        continue;
                                    }
                                    let pep = format_endpoint_entry(pnorm, false, true);
                                    if !s.local_endpoints.contains(&pep) {
                                        s.local_endpoints.push(pep);
                                        if s.offer_or_answer_emitted {
                                            stun_local_cands.push(
                                                turn::format_local_candidate_json_ex(
                                                    pnorm, false, true,
                                                ),
                                            );
                                        }
                                    }
                                }
                                sort_local_endpoints(&mut s.local_endpoints);
                                if res.all_complete {
                                    s.stun_done = true;
                                    signal_stun = true;
                                }
                            }
                        }
                        for cand in stun_local_cands {
                            callbacks.on_local_candidate(&cand);
                        }
                        if signal_stun {
                            let (lock, cvar) = &*stun_notify;
                            if let Ok(mut done) = lock.lock() {
                                *done = true;
                                cvar.notify_all();
                            }
                        }
                        continue;
                    }

                    let mut state_event = None;
                    let mut assembled_videos = Vec::new();
                    let mut delivered_pointer = None;
                    let mut delivered_inputs: Vec<ReliableInputEvent> = Vec::new();
                    let mut delivered_cursor = None;
                    let mut delivered_audio = None;
                    let mut delivered_controls: Vec<Vec<u8>> = Vec::new();
                    let mut delivered_stream_events: Vec<StreamEvent> = Vec::new();
                    let mut emit_advice = None;

                    {
                        let Ok(mut s) = shared.lock() else { break };
                        let now_us = s.now_us();
                        s.packets_received += 1;
                        s.bytes_received += payload_slice.len() as u64;

                        if payload_slice.len() >= PACKET_HEADER_LEN && payload_slice[5] == PKT_HELLO
                        {
                            state_event = handle_incoming_hello(
                                &socket,
                                socket_is_v6,
                                &mut s,
                                payload_slice,
                                rx_key,
                                now_us,
                                &mut wire_buf,
                                &mut turn_scratch,
                            );
                        } else if let Some(cipher) = s.cipher.as_mut() {
                            match cipher.open_into(payload_slice, &mut plain_buf) {
                                Ok(hdr) => {
                                    // Scored PathTable update: NEVER let a late slower Tailscale/WAN/TURN
                                    // hole-punch hijack an active RFC1918 LAN or Direct WAN path!
                                    let prev_active = s.paths.active_key();
                                    let switched_rx = s.paths.on_rx_key(rx_key, now_us);
                                    if let Some(ev) =
                                        s.apply_path_switch(prev_active, switched_rx, now_us)
                                    {
                                        state_event = Some(ev);
                                    }
                                    s.last_rx_us = now_us;

                                    let is_probe_pkt = PacketCipher::is_probe_seq(hdr.packet_seq);
                                    let is_keepalive_reply = hdr.pkt_type == PKT_KEEPALIVE
                                        && !plain_buf.is_empty()
                                        && plain_buf[0] != 0;
                                    if s.state == TransportState::Connected {
                                        s.has_seen_aead = true;
                                        if !is_probe_pkt {
                                            s.rx_loss.on_packet(hdr.packet_seq, now_us);
                                        }
                                    } else if s.role == Role::Sender
                                        && s.state == TransportState::Connecting
                                        && s.handshake_ack_sent_us > 0
                                        && !is_keepalive_reply
                                    {
                                        // Fallback completion if HELLO_CONFIRM dropped (incl. PKT_KEEPALIVE ping!)
                                        // or peer is legacy. Only feed elapsed time as RTT if fresh (<=30ms) AND
                                        // from the active path; otherwise trigger an immediate keepalive ping to
                                        // measure true active-path RTT without poisoning LAN classification!
                                        s.has_seen_aead = true;
                                        let elapsed = now_us.saturating_sub(s.handshake_ack_sent_us);
                                        if elapsed > 0 && elapsed <= 30_000 {
                                            let prev_a = s.paths.active_key();
                                            let sw = s.paths.on_rtt_key(rx_key, elapsed, now_us);
                                            let _ = s.apply_path_switch(prev_a, sw, now_us);
                                            if s.paths.active_key() == Some(rx_key) {
                                                s.cc.on_handshake_rtt(elapsed, now_us);
                                            } else if let Some(active_rtt) =
                                                s.paths.active_entry().and_then(|e| {
                                                    if e.srtt_us > 0.0 {
                                                        Some(e.srtt_us.round() as u64)
                                                    } else if e.min_rtt_us.is_finite() {
                                                        Some(e.min_rtt_us.round() as u64)
                                                    } else {
                                                        None
                                                    }
                                                })
                                            {
                                                s.cc.on_handshake_rtt(active_rtt, now_us);
                                            }
                                        }
                                        s.rx_loss.reset_at(if is_probe_pkt { 0 } else { hdr.packet_seq });
                                        state_event = s.transition_state(TransportState::Connected);
                                    }

                                    match hdr.pkt_type {
                                        PKT_HELLO_ACK if plain_buf.len() >= 16 => {
                                            let echoed_us = u64::from_be_bytes(
                                                plain_buf[0..8].try_into().unwrap(),
                                            );
                                            let sender_now_us = u64::from_be_bytes(
                                                plain_buf[8..16].try_into().unwrap(),
                                            );
                                            let rtt_us = now_us.saturating_sub(echoed_us);
                                            if (hdr.flags & HELLO_FLAG_V2_EXT) != 0 {
                                                s.peer_supports_v2 = true;
                                            }
                                            let prev_a = s.paths.active_key();
                                            let switched_ack =
                                                s.paths.on_rtt_key(rx_key, rtt_us, now_us);
                                            if let Some(ev) =
                                                s.apply_path_switch(prev_a, switched_ack, now_us)
                                            {
                                                state_event = Some(ev);
                                            }
                                            if s.state != TransportState::Connected {
                                                if s.paths.active_key() == Some(rx_key) {
                                                    s.cc.on_handshake_rtt(rtt_us, now_us);
                                                } else if let Some(active_rtt) =
                                                    s.paths.active_entry().and_then(|e| {
                                                        if e.srtt_us > 0.0 {
                                                            Some(e.srtt_us.round() as u64)
                                                        } else if e.min_rtt_us.is_finite() {
                                                            Some(e.min_rtt_us.round() as u64)
                                                        } else {
                                                            None
                                                        }
                                                    })
                                                {
                                                    s.cc.on_handshake_rtt(active_rtt, now_us);
                                                }
                                                s.hello_packet_bytes = None;
                                                // Reset loss baseline at Connected so handshake probes never look like loss.
                                                s.rx_loss.reset_at(if is_probe_pkt { 0 } else { hdr.packet_seq });
                                                state_event =
                                                    s.transition_state(TransportState::Connected);
                                            } else if s.paths.active_key() == Some(rx_key) {
                                                if s.cc.rtt_us() == 0 {
                                                    s.cc.on_handshake_rtt(rtt_us, now_us);
                                                } else {
                                                    s.cc.on_keepalive_rtt(rtt_us);
                                                }
                                                if let Some(ev) = s.emit_connected_if_changed() {
                                                    state_event = Some(ev);
                                                }
                                            }
                                            // 3-way handshake confirm: immediately echo sender_now_us back to `rx_key`
                                            // so Sender measures exact RTT and activates `is_lan` on frame #1!
                                            let mut confirm = [0u8; 9];
                                            confirm[0] = 1;
                                            confirm[1..9].copy_from_slice(&sender_now_us.to_be_bytes());
                                            let _ = send_sealed_to(
                                                &socket,
                                                socket_is_v6,
                                                &mut s,
                                                rx_key,
                                                PKT_KEEPALIVE,
                                                PKT_FLAG_HANDSHAKE_CONFIRM,
                                                &confirm,
                                                true,
                                                false,
                                                now_us,
                                                &mut wire_buf,
                                                &mut turn_scratch,
                                            );
                                        }
                                        PKT_VIDEO_SHARD => {
                                            if let Some(shard) = VideoShard::decode(&plain_buf) {
                                                // If `PKT_HELLO_ACK` dropped on WAN while Sender already
                                                // entered `Connected` and started streaming video, promote
                                                // Receiver cleanly to `Connected` and measure RTT immediately
                                                // instead of deadlocking until handshake timeout (`state=4`).
                                                if s.role == Role::Receiver
                                                    && s.state == TransportState::Connecting
                                                {
                                                    s.hello_packet_bytes = None;
                                                    s.last_keepalive_tx_us = 0;
                                                    s.rx_loss.reset_at(if is_probe_pkt {
                                                        0
                                                    } else {
                                                        hdr.packet_seq
                                                    });
                                                    state_event =
                                                        s.transition_state(TransportState::Connected);
                                                }
                                                if s.role == Role::Receiver
                                                    && s.state == TransportState::Connected
                                                    && s.paths.active_key() != Some(rx_key)
                                                {
                                                    let next_count = match s.off_path_video_shards {
                                                        Some((k, cnt, last_send))
                                                            if k == rx_key
                                                                && shard.send_us >= last_send =>
                                                        {
                                                            cnt.saturating_add(1)
                                                        }
                                                        _ => 1,
                                                    };
                                                    s.off_path_video_shards =
                                                        Some((rx_key, next_count, shard.send_us));
                                                    let active_media_quiet = s
                                                        .last_active_video_shard_us
                                                        == 0
                                                        || now_us.saturating_sub(
                                                            s.last_active_video_shard_us,
                                                        ) >= MEDIA_CONVERGE_ACTIVE_QUIET_US;
                                                    if next_count >= MEDIA_CONVERGE_MIN_SHARDS
                                                        && active_media_quiet
                                                    {
                                                        let prev_a = s.paths.active_key();
                                                        let sw = s
                                                            .paths
                                                            .follow_media_path(rx_key, now_us);
                                                        if let Some(ev) =
                                                            s.apply_path_switch(prev_a, sw, now_us)
                                                        {
                                                            state_event = Some(ev);
                                                        }
                                                    }
                                                }
                                                if s.paths.active_key() == Some(rx_key) {
                                                    s.last_active_video_shard_us = now_us.max(1);
                                                    s.off_path_video_shards = None;
                                                    if shard.send_us >= s.last_shard_send_us {
                                                        if s.last_shard_recv_us > 0
                                                            && !s.reassembler.needs_recovery()
                                                        {
                                                            let gap = now_us
                                                                .saturating_sub(s.last_shard_recv_us);
                                                            if (60_000..=420_000).contains(&gap) {
                                                                s.record_rx_jitter(now_us, gap);
                                                            }
                                                        }
                                                        s.last_shard_send_us = shard.send_us;
                                                        s.last_shard_recv_us = now_us;
                                                        s.has_fresh_shard_sample = true;
                                                    }
                                                }
                                                s.recv_acked_bytes += payload_slice.len() as u64;
                                                if let Some(frame) =
                                                    s.reassembler.on_shard(shard, now_us)
                                                {
                                                    if frame.meta.is_key() {
                                                        s.last_post_req_keyframe_id = s
                                                            .last_post_req_keyframe_id
                                                            .max(frame.meta.frame_id);
                                                    }
                                                    s.frames_received += 1;
                                                    assembled_videos.push(frame);
                                                    // Drain all chained frames unblocked by repairing a predecessor!
                                                    while let Some(next) = s.reassembler.take_ready()
                                                    {
                                                        if next.meta.is_key() {
                                                            s.last_post_req_keyframe_id = s
                                                                .last_post_req_keyframe_id
                                                                .max(next.meta.frame_id);
                                                        }
                                                        s.frames_received += 1;
                                                        assembled_videos.push(next);
                                                    }
                                                }
                                            }
                                        }
                                        PKT_FEEDBACK => {
                                            if let Some(fb) = FeedbackWire::decode(&plain_buf) {
                                                if let Some(ev) =
                                                    s.ingest_feedback(rx_key, &fb, now_us)
                                                {
                                                    state_event = Some(ev);
                                                }
                                                // Read-only peek so 15ms feedback never mutates `consecutive_skips`!
                                                emit_advice = Some(s.peek_encoder_advice(50));
                                            }
                                        }
                                        PKT_RECOVERY_REQ if plain_buf.len() >= 9 => {
                                            let last_good = u32::from_be_bytes(
                                                plain_buf[0..4].try_into().unwrap(),
                                            );
                                            let last_ltr = u32::from_be_bytes(
                                                plain_buf[4..8].try_into().unwrap(),
                                            );
                                            let reason = plain_buf[8];
                                            let srtt = s.cc.rtt_us();
                                            let (indep_draining, key_draining) =
                                                s.inflight_independent_state(now_us);
                                            let needs_true_key = reason == RECOVERY_KEY_NEEDED
                                                || reason == RECOVERY_DECODE_ERR;
                                            let is_post_start_reset = reason == RECOVERY_KEY_NEEDED
                                                && last_good == 0
                                                && s.ltr.last_recovery_sent_frame() > 1;
                                            // Ignore duplicate recovery requests while a matching
                                            // independent recovery frame is actively draining in
                                            // `paced_shards` (still allow true IDR to supersede an
                                            // LTR-P and always honor explicit post-start resets, #82).
                                            let covered_by_draining = if is_post_start_reset {
                                                false
                                            } else if needs_true_key {
                                                key_draining
                                            } else {
                                                indep_draining
                                            };
                                            if !covered_by_draining {
                                                s.ltr.on_recovery_request_at(
                                                    last_good, last_ltr, reason, now_us, srtt,
                                                );
                                            }
                                            emit_advice = Some(s.peek_encoder_advice(100));
                                        }
                                        PKT_INPUT_BUNDLE => {
                                            if let Some(bundle) = decode_input_bundle(&plain_buf) {
                                                let (ptr, rel, ack_rel, ack_ptr) =
                                                    s.input_rx.ingest(bundle);
                                                delivered_pointer = ptr;
                                                delivered_inputs = rel;
                                                s.pending_input_ack = Some((ack_rel, ack_ptr));
                                            }
                                        }
                                        PKT_INPUT_ACK if plain_buf.len() >= 8 => {
                                            let ack_rel = u32::from_be_bytes(
                                                plain_buf[0..4].try_into().unwrap(),
                                            );
                                            s.input_tx.on_ack(ack_rel);
                                            if plain_buf.len() >= 17 && plain_buf[8] != 0 {
                                                let seq = u32::from_be_bytes(
                                                    plain_buf[9..13].try_into().unwrap(),
                                                );
                                                let x = u16::from_be_bytes([
                                                    plain_buf[13],
                                                    plain_buf[14],
                                                ]);
                                                let y = u16::from_be_bytes([
                                                    plain_buf[15],
                                                    plain_buf[16],
                                                ]);
                                                let flags = if plain_buf.len() >= 18 {
                                                    plain_buf[17]
                                                } else {
                                                    0
                                                };
                                                delivered_cursor = Some((seq, x, y, flags));
                                            }
                                        }
                                        PKT_AUDIO => {
                                            if (hdr.flags & AUDIO_FLAG_FRAGMENTED) == 0 {
                                                if plain_buf.len() >= 2 {
                                                    delivered_audio = Some((
                                                        plain_buf[0],
                                                        plain_buf[1..].to_vec(),
                                                    ));
                                                }
                                            } else if plain_buf.len() > AUDIO_FRAG_HEADER_LEN {
                                                let channel = plain_buf[0];
                                                let audio_seq = u32::from_be_bytes(
                                                    plain_buf[1..5].try_into().unwrap(),
                                                );
                                                let frag_idx = plain_buf[5] as usize;
                                                let frag_count = plain_buf[6] as usize;
                                                let chunk = &plain_buf[AUDIO_FRAG_HEADER_LEN..];
                                                if audio_seq > 0
                                                    && frag_count >= 1
                                                    && frag_count <= MAX_AUDIO_FRAGMENTS
                                                    && frag_idx < frag_count
                                                    && !chunk.is_empty()
                                                {
                                                    let ch_idx = audio_channel_index(channel);
                                                    let prev_highest = s.audio_rx_highest_seq[ch_idx];
                                                    let is_stale_late = prev_highest > 0 && {
                                                        let behind = prev_highest.wrapping_sub(audio_seq);
                                                        behind > 4 && behind < 0x8000_0000
                                                    };
                                                    if !is_stale_late {
                                                        if prev_highest == 0
                                                            || (audio_seq != prev_highest
                                                                && audio_seq.wrapping_sub(prev_highest)
                                                                    < 0x8000_0000)
                                                        {
                                                            s.audio_rx_highest_seq[ch_idx] = audio_seq;
                                                        }
                                                        let highest_seq =
                                                            s.audio_rx_highest_seq[ch_idx];
                                                        s.audio_rx_pending.retain(|&(ch, seq), entry| {
                                                            if now_us.saturating_sub(entry.first_arrived_us)
                                                                > AUDIO_REASSEMBLY_TIMEOUT_US
                                                            {
                                                                return false;
                                                            }
                                                            if audio_channel_index(ch) == ch_idx {
                                                                let diff =
                                                                    highest_seq.wrapping_sub(seq);
                                                                if diff > 4 && diff < 0x8000_0000 {
                                                                    return false;
                                                                }
                                                            }
                                                            true
                                                        });
                                                        let key = (channel, audio_seq);
                                                        if !s.audio_rx_pending.contains_key(&key)
                                                            && s.audio_rx_pending.len()
                                                                >= MAX_AUDIO_RX_PENDING
                                                        {
                                                            if let Some(&oldest_key) = s
                                                                .audio_rx_pending
                                                                .iter()
                                                                .min_by_key(|(_, e)| e.first_arrived_us)
                                                                .map(|(k, _)| k)
                                                            {
                                                                s.audio_rx_pending.remove(&oldest_key);
                                                            }
                                                        }
                                                        let completed = {
                                                            let entry = s
                                                                .audio_rx_pending
                                                                .entry(key)
                                                                .or_insert_with(|| AudioReassembly {
                                                                    frag_count,
                                                                    received: 0,
                                                                    total_bytes: 0,
                                                                    first_arrived_us: now_us,
                                                                    frags: vec![None; frag_count],
                                                                });
                                                            if entry.frag_count == frag_count
                                                                && entry.frags[frag_idx].is_none()
                                                                && entry.total_bytes + chunk.len()
                                                                    <= MAX_AUDIO_PAYLOAD_BYTES
                                                            {
                                                                entry.frags[frag_idx] =
                                                                    Some(chunk.to_vec());
                                                                entry.received += 1;
                                                                entry.total_bytes += chunk.len();
                                                            }
                                                            entry.received == entry.frag_count
                                                        };
                                                        if completed {
                                                            if let Some(done) =
                                                                s.audio_rx_pending.remove(&key)
                                                            {
                                                                let mut full =
                                                                    Vec::with_capacity(done.total_bytes);
                                                                for part in
                                                                    done.frags.into_iter().flatten()
                                                                {
                                                                    full.extend_from_slice(&part);
                                                                }
                                                                delivered_audio = Some((channel, full));
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                        PKT_CONTROL if plain_buf.len() >= 9 => {
                                            let is_ack = plain_buf[0] == 1;
                                            let msg_id = u32::from_be_bytes(
                                                plain_buf[1..5].try_into().unwrap(),
                                            );
                                            if is_ack {
                                                if msg_id > s.ctrl_acked_id {
                                                    s.ctrl_acked_id = msg_id;
                                                    let acked = s.ctrl_acked_id;
                                                    s.ctrl_tx
                                                        .retain(|c| c.msg_id > acked);
                                                    if s.ctrl_tx.is_empty() {
                                                        s.last_ctrl_burst_us = 0;
                                                    }
                                                }
                                            } else {
                                                let chunk_idx = u16::from_be_bytes([
                                                    plain_buf[5],
                                                    plain_buf[6],
                                                ]) as usize;
                                                let total = u16::from_be_bytes([
                                                    plain_buf[7],
                                                    plain_buf[8],
                                                ]) as usize;
                                                if msg_id <= s.ctrl_rx_highest_delivered {
                                                    s.pending_ctrl_ack = Some(s.ctrl_rx_highest_delivered);
                                                } else if total > 0 && total <= 128 && chunk_idx < total {
                                                    let entry = s
                                                        .ctrl_rx_pending
                                                        .entry(msg_id)
                                                        .or_insert_with(|| ControlReassembly {
                                                            total_chunks: total,
                                                            received: 0,
                                                            chunks: vec![None; total],
                                                        });
                                                    if entry.total_chunks == total
                                                        && entry.chunks[chunk_idx].is_none()
                                                    {
                                                        entry.chunks[chunk_idx] =
                                                            Some(plain_buf[9..].to_vec());
                                                        entry.received += 1;
                                                    }
                                                    if entry.received == entry.total_chunks {
                                                        if let Some(done) =
                                                            s.ctrl_rx_pending.remove(&msg_id)
                                                        {
                                                            let mut full = Vec::new();
                                                            for part in done.chunks.into_iter().flatten() {
                                                                full.extend_from_slice(&part);
                                                            }
                                                            if s.ctrl_rx_ready.len() < 32 {
                                                                s.ctrl_rx_ready.insert(msg_id, full);
                                                            }
                                                            // Strictly ordered contiguous delivery & cumulative ACK.
                                                            loop {
                                                                let next_id =
                                                                    s.ctrl_rx_highest_delivered + 1;
                                                                let Some(next_msg) =
                                                                    s.ctrl_rx_ready.remove(&next_id)
                                                                else {
                                                                    break;
                                                                };
                                                                s.ctrl_rx_highest_delivered =
                                                                    next_id;
                                                                delivered_controls.push(next_msg);
                                                            }
                                                            if s.ctrl_rx_highest_delivered > 0 {
                                                                s.pending_ctrl_ack =
                                                                    Some(s.ctrl_rx_highest_delivered);
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                        PKT_KEEPALIVE if plain_buf.len() >= 9 => {
                                            let is_reply = plain_buf[0] != 0;
                                            let ts = u64::from_be_bytes(
                                                plain_buf[1..9].try_into().unwrap(),
                                            );
                                            if s.role == Role::Receiver
                                                && s.state == TransportState::Connecting
                                            {
                                                // Sender hole-punch reached us through NAT: register reflexive path.
                                                if s.paths
                                                    .add_candidate_ex(
                                                        rx_key.addr,
                                                        rx_key.via_turn,
                                                        rx_key.via_turn,
                                                        false,
                                                    )
                                                    .0
                                                {
                                                    s.last_hello_tx_us = 0;
                                                }
                                            }
                                            if is_reply {
                                                let rtt_us = now_us.saturating_sub(ts);
                                                let prev_a = s.paths.active_key();
                                                let switched =
                                                    s.paths.on_rtt_key(rx_key, rtt_us, now_us);
                                                if let Some(ev) =
                                                    s.apply_path_switch(prev_a, switched, now_us)
                                                {
                                                    state_event = Some(ev);
                                                }
                                                let is_hs_confirm =
                                                    (hdr.flags & PKT_FLAG_HANDSHAKE_CONFIRM) != 0;
                                                // For v2 peers, a non-confirm `PKT_KEEPALIVE` pong only
                                                // answers Sender's own NAT hole-punch ping and does NOT prove
                                                // Receiver got `PKT_HELLO_ACK`; only `PKT_FLAG_HANDSHAKE_CONFIRM`
                                                // (or post-connect non-keepalive AEAD packets above) proves it.
                                                if s.role == Role::Sender
                                                    && s.state == TransportState::Connecting
                                                    && (is_hs_confirm
                                                        || (!s.peer_supports_v2
                                                            && s.handshake_ack_sent_us > 0))
                                                {
                                                    s.has_seen_aead = true;
                                                    // Only feed `rtt_us` into CC if `rx_key` IS the active path!
                                                    // A slower non-active Tailscale/TURN confirm must NEVER poison
                                                    // an active LAN path's `is_lan` / `min_rtt_us`.
                                                    if s.paths.active_key() == Some(rx_key) {
                                                        s.cc.on_handshake_rtt(rtt_us, now_us);
                                                    } else if let Some(active_rtt) =
                                                        s.paths.active_entry().and_then(|e| {
                                                            if e.srtt_us > 0.0 {
                                                                Some(e.srtt_us.round() as u64)
                                                            } else if e.min_rtt_us.is_finite() {
                                                                Some(e.min_rtt_us.round() as u64)
                                                            } else {
                                                                None
                                                            }
                                                        })
                                                    {
                                                        s.cc.on_handshake_rtt(active_rtt, now_us);
                                                    }
                                                    s.rx_loss.reset_at(if is_probe_pkt {
                                                        0
                                                    } else {
                                                        hdr.packet_seq
                                                    });
                                                    state_event =
                                                        s.transition_state(TransportState::Connected);
                                                } else if s.paths.active_key() == Some(rx_key) {
                                                    if s.cc.rtt_us() == 0 {
                                                        s.cc.on_handshake_rtt(rtt_us, now_us);
                                                    } else {
                                                        let min_r = s.cc.min_rtt_us() as u64;
                                                        if min_r > 0 && rtt_us > min_r {
                                                            let spike = rtt_us - min_r;
                                                            if (50_000..=420_000).contains(&spike) {
                                                                s.record_rx_jitter(now_us, spike);
                                                            }
                                                        }
                                                        s.cc.on_keepalive_rtt(rtt_us);
                                                    }
                                                    if let Some(ev) = s.emit_connected_if_changed()
                                                    {
                                                        state_event = Some(ev);
                                                    }
                                                }
                                            } else {
                                                // Reply directly to `rx_key` (preserving probe namespace if probed)
                                                // so peer measures exact per-path RTT without hijacking active path!
                                                let mut pong = [0u8; 9];
                                                pong[0] = 1;
                                                pong[1..9].copy_from_slice(&ts.to_be_bytes());
                                                let reply_flags = hdr.flags & PKT_FLAG_PROBE;
                                                let _ = send_sealed_to(
                                                    &socket,
                                                    socket_is_v6,
                                                    &mut s,
                                                    rx_key,
                                                    PKT_KEEPALIVE,
                                                    reply_flags,
                                                    &pong,
                                                    true,
                                                    is_probe_pkt,
                                                    now_us,
                                                    &mut wire_buf,
                                                    &mut turn_scratch,
                                                );
                                            }
                                        }
                                        PKT_STREAM_DATA => {
                                            if s.role == Role::Receiver
                                                && s.state == TransportState::Connecting
                                            {
                                                s.hello_packet_bytes = None;
                                                s.last_keepalive_tx_us = 0;
                                                s.rx_loss.reset_at(if is_probe_pkt {
                                                    0
                                                } else {
                                                    hdr.packet_seq
                                                });
                                                state_event =
                                                    s.transition_state(TransportState::Connected);
                                            }
                                            if let Ok(evs) =
                                                s.streams.on_data_packet(&plain_buf, now_us)
                                            {
                                                delivered_stream_events.extend(evs);
                                            }
                                        }
                                        PKT_STREAM_ACK => {
                                            if let Ok(evs) =
                                                s.streams.on_ack_packet(&plain_buf, now_us)
                                            {
                                                delivered_stream_events.extend(evs);
                                            }
                                        }
                                        _ => {}
                                    }
                                }
                                Err(CryptoError::Replay) => {
                                    s.replay_rejects += 1;
                                }
                                Err(_) => {
                                    s.auth_rejects += 1;
                                }
                            }
                        }
                    }

                    // Deliver callbacks strictly outside the mutex so callers can freely re-enter transport APIs.
                    if let Some((st, rtt, is_lan)) = state_event {
                        callbacks.on_state_changed(st, rtt, is_lan);
                    }
                    for frame in assembled_videos {
                        callbacks.on_video_frame(frame.meta, &frame.data);
                    }
                    if let Some(ptr) = delivered_pointer {
                        callbacks.on_pointer_event(ptr);
                    }
                    for ev in &delivered_inputs {
                        callbacks.on_input_event(ev);
                    }
                    if let Some((seq, x, y, flags)) = delivered_cursor {
                        callbacks.on_cursor_event(seq, x, y, flags);
                    }
                    if let Some((channel, audio)) = delivered_audio {
                        callbacks.on_audio_packet(channel, &audio);
                    }
                    for ctrl in delivered_controls {
                        callbacks.on_control_message(&ctrl);
                    }
                    for sev in delivered_stream_events {
                        match sev {
                            StreamEvent::Data { stream_id, data } => {
                                callbacks.on_stream_data(stream_id, &data);
                            }
                            StreamEvent::Closed { stream_id, error } => {
                                callbacks.on_stream_closed(stream_id, error.as_deref());
                            }
                            StreamEvent::Writable { stream_id } => {
                                callbacks.on_stream_writable(stream_id);
                            }
                        }
                    }
                    if let Some(advice) = emit_advice {
                        callbacks.on_encoder_advice(advice);
                    }
                }
                Err(ref e) if e.kind() == ErrorKind::WouldBlock => break,
                // Never abort RX drain loop on transient ICMP ConnectionReset or EINTR.
                Err(ref e)
                    if e.kind() == ErrorKind::ConnectionReset
                        || e.kind() == ErrorKind::Interrupted =>
                {
                    continue
                }
                Err(_) => break,
            }
        }

        // 2. Outgoing scheduling: TURN control, NAT-map candidates, handshake, Priority 0..4 media.
        let mut sleep_us = 4_000u64;
        let mut loop_state_event = None;
        let mut loop_advice = None;
        let mut loop_local_candidates: Vec<String> = Vec::new();
        let mut loop_auto_reprobe = false;
        let mut loop_stream_events: Vec<StreamEvent> = Vec::new();
        let mut loop_turn_failed = false;
        let mut loop_turn_outbound: Vec<(SocketAddr, Vec<u8>)> = Vec::new();
        {
            let Ok(mut s) = shared.lock() else { break };
            let now_us = s.now_us();

            while let Some(cand) = s.pending_local_candidates.pop_front() {
                loop_local_candidates.push(cand);
            }

            if let Some(turn) = s.turn.as_mut() {
                let (ev, out) = turn.poll(now_us);
                if matches!(ev, Some(TurnEvent::Failed)) {
                    loop_turn_failed = true;
                }
                if !out.is_empty() {
                    loop_turn_outbound = out;
                    did_work = true;
                }
            }

            // 2a. Handshake fanout (Receiver 0-RTT HELLO + Sender NAT hole-punch) & timeout.
            if s.state == TransportState::Connecting {
                let include_relayed = s.prefer_relay_fast_start
                    || !s.paths.has_non_relayed_candidate()
                    || now_us.saturating_sub(s.handshake_started_us) >= TURN_PUNCH_HEADSTART_US;
                if s.role == Role::Receiver {
                    if s.hello_packet_bytes.is_some()
                        && (s.last_hello_tx_us == 0
                            || now_us.saturating_sub(s.last_hello_tx_us) >= 40_000)
                    {
                        if let (Some(sender_sign), Some(sender_eph)) =
                            (s.remote_sign_pub, s.remote_eph_pub)
                        {
                            let hello = build_hello_datagram(
                                s.session_id,
                                &s.identity,
                                &s.local_eph,
                                &sender_sign,
                                &sender_eph,
                                now_us,
                                s.supports_hevc,
                                s.supports_yuv444,
                                s.supports_ltr,
                            );
                            for key in s.paths.candidate_keys(include_relayed) {
                                if let Ok(n) = send_path_datagram(
                                    &socket,
                                    socket_is_v6,
                                    &mut s,
                                    key,
                                    &hello,
                                    &mut turn_scratch,
                                ) {
                                    s.packets_sent += 1;
                                    s.bytes_sent += n as u64;
                                }
                            }
                            s.last_hello_tx_us = now_us;
                            did_work = true;
                        }
                    }
                } else if s.role == Role::Sender
                    && s.paths.active_key().is_none()
                    && !s.paths.candidate_keys(include_relayed).is_empty()
                    && (s.last_punch_tx_us == 0
                        || now_us.saturating_sub(s.last_punch_tx_us) >= 40_000)
                {
                    // Authenticated NAT hole-punch toward receiver endpoints advertised in NativeAnswerTicket.
                    // Gate probe_seq namespace (`>= 1<<62`) strictly on `peer_supports_v2` so legacy
                    // v0.10.153 receivers (single ReplayWindow) never have `highest` jumped to `1<<62`!
                    let mut ping = [0u8; 9];
                    ping[0] = 0;
                    ping[1..9].copy_from_slice(&now_us.to_be_bytes());
                    let use_probe_seq = s.peer_supports_v2;
                    let punch_flags = if use_probe_seq { PKT_FLAG_PROBE } else { 0 };
                    for key in s.paths.candidate_keys(include_relayed) {
                        let _ = send_sealed_to(
                            &socket,
                            socket_is_v6,
                            &mut s,
                            key,
                            PKT_KEEPALIVE,
                            punch_flags,
                            &ping,
                            true,
                            use_probe_seq,
                            now_us,
                            &mut wire_buf,
                            &mut turn_scratch,
                        );
                    }
                    s.last_punch_tx_us = now_us;
                    did_work = true;
                }
                if s.handshake_started_us > 0
                    && now_us.saturating_sub(s.handshake_started_us) > s.handshake_timeout_us
                {
                    loop_state_event = s.transition_state(TransportState::Failed);
                    if loop_state_event.is_some() {
                        loop_stream_events.extend(s.streams.on_transport_closed());
                    }
                }
            }

            if s.state == TransportState::Connected {
                // Disconnect check after 15 seconds of complete silence across all paths.
                if s.last_rx_us > 0
                    && now_us.saturating_sub(s.last_rx_us) > TRANSPORT_SILENCE_DISCONNECT_US
                {
                    loop_state_event = s.transition_state(TransportState::Disconnected);
                    if loop_state_event.is_some() {
                        loop_stream_events.extend(s.streams.on_transport_closed());
                    }
                } else {
                    // Tick-driven stale-path failover: if the active path has been silent >= 2.5s
                    // while a warm standby path (e.g. IPv6 / IPv4 / Tailscale / TURN) is already
                    // fresh/alive, fail over immediately without waiting for another RX packet.
                    let active_stale = s
                        .paths
                        .active_entry()
                        .map(|e| {
                            e.last_rx_us > 0
                                && now_us.saturating_sub(e.last_rx_us) >= PATH_STALE_FAILOVER_US
                        })
                        .unwrap_or(false);
                    if active_stale {
                        let prev_a = s.paths.active_key();
                        let sw = s.paths.select_best_key(now_us);
                        if let Some(ev) = s.apply_path_switch(prev_a, sw, now_us) {
                            loop_state_event = Some(ev);
                        }
                    }

                    // Keepalive ping on active path immediately when unmeasured (`last_keepalive_tx_us == 0`)
                    // and every 500 ms thereafter.
                    if s.last_keepalive_tx_us == 0
                        || now_us.saturating_sub(s.last_keepalive_tx_us) >= 500_000
                    {
                        let mut ping = [0u8; 9];
                        ping[0] = 0;
                        ping[1..9].copy_from_slice(&now_us.to_be_bytes());
                        let _ = send_sealed(
                            &socket,
                            socket_is_v6,
                            &mut s,
                            PKT_KEEPALIVE,
                            0,
                            &ping,
                            true,
                            now_us,
                            &mut wire_buf,
                            &mut turn_scratch,
                        );
                        s.audio_rx_pending.retain(|_, entry| {
                            now_us.saturating_sub(entry.first_arrived_us)
                                <= AUDIO_REASSEMBLY_TIMEOUT_US
                        });
                        s.last_keepalive_tx_us = now_us.max(1);
                    }

                    // Periodic multi-path roaming probes every 3s (isolated probe_seq namespace)
                    // so a session on TURN/Tailscale/WAN seamlessly roams UP to Direct/LAN!
                    if s.peer_supports_v2 {
                        if s.is_active_relayed() {
                            if s.last_auto_reprobe_us == 0 {
                                s.last_auto_reprobe_us = now_us.max(1);
                            } else if !is_offline_test
                                && now_us.saturating_sub(s.last_auto_reprobe_us)
                                    >= AUTO_RELAY_REPROBE_INTERVAL_US
                            {
                                s.last_auto_reprobe_us = now_us.max(1);
                                loop_auto_reprobe = true;
                            }
                        } else {
                            s.last_auto_reprobe_us = 0;
                        }
                        let due_probes = s.paths.take_due_probes_keys(now_us);
                        if !due_probes.is_empty() {
                            let mut ping = [0u8; 9];
                            ping[0] = 0;
                            ping[1..9].copy_from_slice(&now_us.to_be_bytes());
                            for key in due_probes {
                                let _ = send_sealed_to(
                                    &socket,
                                    socket_is_v6,
                                    &mut s,
                                    key,
                                    PKT_KEEPALIVE,
                                    PKT_FLAG_PROBE,
                                    &ping,
                                    true,
                                    true,
                                    now_us,
                                    &mut wire_buf,
                                    &mut turn_scratch,
                                );
                            }
                        }
                    }

                    // Priority 0: Compact binary input bundle (Receiver -> Sender).
                    if s.role == Role::Receiver && s.input_tx.should_transmit(now_us) {
                        if s.input_tx.build_bundle(now_us, &mut body_buf) {
                            let _ = send_sealed(
                                &socket,
                                socket_is_v6,
                                &mut s,
                                PKT_INPUT_BUNDLE,
                                0,
                                &body_buf,
                                true,
                                now_us,
                                &mut wire_buf,
                                &mut turn_scratch,
                            );
                            did_work = true;
                        }
                    }

                    // Priority 0: Input ACK + piggybacked cursor (Sender -> Receiver).
                    if s.role == Role::Sender
                        && (s.pending_input_ack.is_some() || s.pending_cursor.is_some())
                    {
                        let (ack_rel, ack_ptr) = s.pending_input_ack.take().unwrap_or((0, 0));
                        let cursor = s.pending_cursor.take();
                        body_buf.clear();
                        body_buf.extend_from_slice(&ack_rel.to_be_bytes());
                        body_buf.extend_from_slice(&ack_ptr.to_be_bytes());
                        if let Some((seq, x, y, flags)) = cursor {
                            body_buf.push(1);
                            body_buf.extend_from_slice(&seq.to_be_bytes());
                            body_buf.extend_from_slice(&x.to_be_bytes());
                            body_buf.extend_from_slice(&y.to_be_bytes());
                            body_buf.push(flags);
                        } else {
                            body_buf.push(0);
                        }
                        let _ = send_sealed(
                            &socket,
                            socket_is_v6,
                            &mut s,
                            PKT_INPUT_ACK,
                            0,
                            &body_buf,
                            true,
                            now_us,
                            &mut wire_buf,
                            &mut turn_scratch,
                        );
                        did_work = true;
                    }

                    // Priority 0: Receiver feedback + NACKs + immediate & periodic LTR recovery request.
                    if s.role == Role::Receiver {
                        // Track lightweight EWMA receive bitrate so Receiver scales `indep_limit`
                        // cleanly for large IDRs on 5.5-25 Mbps WAN links (#74 P0-2).
                        if s.last_rate_sample_us == 0 {
                            s.last_rate_sample_us = now_us;
                            s.last_rate_acked_bytes = s.recv_acked_bytes;
                        } else {
                            let dt_us = now_us.saturating_sub(s.last_rate_sample_us);
                            if dt_us >= 100_000 {
                                let dbytes = s
                                    .recv_acked_bytes
                                    .saturating_sub(s.last_rate_acked_bytes);
                                if dbytes >= 8_000 {
                                    let inst_bps = (dbytes as f64) * 8.0 * 1_000_000.0 / (dt_us as f64);
                                    s.recv_rate_bps = if s.recv_rate_bps <= 0.0 {
                                        inst_bps
                                    } else {
                                        s.recv_rate_bps * 0.75 + inst_bps * 0.25
                                    };
                                }
                                s.last_rate_sample_us = now_us;
                                s.last_rate_acked_bytes = s.recv_acked_bytes;
                            }
                        }
                        let rtt_us = s.cc.rtt_us();
                        let rx_rate_bps = s.recv_rate_bps;
                        let connected_since = s.connected_since_us;
                        let recent_jitter_us = s.recent_rx_jitter_us(now_us);
                        let (nacks, expired) = s
                            .reassembler
                            .collect_nacks_and_expire_with_jitter(
                                now_us,
                                rtt_us,
                                rx_rate_bps,
                                recent_jitter_us,
                            );
                        let periodic_rec = s.reassembler.should_send_recovery_req(
                            now_us,
                            rtt_us,
                            connected_since,
                        );
                        if (expired || periodic_rec) && s.pending_recovery_req.is_none() {
                            let last_good = s.last_decoded_frame;
                            if s.needs_true_keyframe {
                                // Never downgrade a reset_recovery() / decode_ok==false retry
                                // to RECOVERY_EXPIRED — keep demanding a true IDR until one decodes!
                                s.pending_recovery_req = Some((last_good, 0, RECOVERY_KEY_NEEDED));
                            } else {
                                let last_ltr = s.last_acked_ltr_token;
                                let reason = if last_good == 0 {
                                    RECOVERY_KEY_NEEDED
                                } else {
                                    RECOVERY_EXPIRED
                                };
                                s.pending_recovery_req = Some((last_good, last_ltr, reason));
                            }
                        }
                        if let Some((last_good, last_ltr, reason)) = s.pending_recovery_req.take() {
                            let mut rec = [0u8; 9];
                            rec[0..4].copy_from_slice(&last_good.to_be_bytes());
                            rec[4..8].copy_from_slice(&last_ltr.to_be_bytes());
                            rec[8] = reason;
                            match send_sealed(
                                &socket,
                                socket_is_v6,
                                &mut s,
                                PKT_RECOVERY_REQ,
                                0,
                                &rec,
                                true,
                                now_us,
                                &mut wire_buf,
                                &mut turn_scratch,
                            ) {
                                SendOutcome::WouldBlock => {
                                    s.pending_recovery_req = Some((last_good, last_ltr, reason));
                                }
                                SendOutcome::Sent => {
                                    s.reassembler.note_recovery_req_sent(now_us);
                                }
                                SendOutcome::MsgTooLong | SendOutcome::Failed => {}
                            }
                            did_work = true;
                        }
                        let decode_ack_dirty = s.last_decoded_frame != s.last_fb_decoded_frame
                            || s.last_acked_ltr_token != s.last_fb_ltr_token;
                        let fb_due = !nacks.is_empty()
                            || (decode_ack_dirty && s.last_acked_ltr_token != s.last_fb_ltr_token)
                            || ((s.has_fresh_shard_sample
                                || decode_ack_dirty
                                || s.rx_loss.has_pending_activity())
                                && now_us.saturating_sub(s.last_feedback_tx_us) >= 15_000);
                        if fb_due {
                            let highest_seq = s
                                .cipher
                                .as_ref()
                                .map(|c| c.highest_received_seq())
                                .unwrap_or(0);
                            // Compensate receiver hold time so neither RTT nor OWD is inflated by the
                            // 0..15ms feedback interval, and never echo stale timestamps when desktop is still!
                            let (echoed_send_us, recv_now_us) = if s.has_fresh_shard_sample {
                                s.has_fresh_shard_sample = false;
                                let hold_us = now_us.saturating_sub(s.last_shard_recv_us);
                                if s.last_shard_send_us > 0 && hold_us <= 250_000 {
                                    (
                                        s.last_shard_send_us.saturating_add(hold_us),
                                        s.last_shard_recv_us.saturating_add(hold_us),
                                    )
                                } else {
                                    (0, 0)
                                }
                            } else {
                                (0, 0)
                            };
                            let (lost_packets, received_packets) =
                                s.rx_loss.take_window(now_us, rtt_us);
                            let fb = FeedbackWire {
                                echoed_send_us,
                                recv_now_us,
                                highest_pkt_seq: highest_seq,
                                acked_bytes_total: s.recv_acked_bytes,
                                lost_packets,
                                received_packets,
                                last_decoded_frame: s.last_decoded_frame,
                                last_acked_ltr_token: s.last_acked_ltr_token,
                                nacks,
                            };
                            s.last_fb_decoded_frame = s.last_decoded_frame;
                            s.last_fb_ltr_token = s.last_acked_ltr_token;
                            s.last_feedback_tx_us = now_us;
                            fb.encode(&mut body_buf);
                            let _ = send_sealed(
                                &socket,
                                socket_is_v6,
                                &mut s,
                                PKT_FEEDBACK,
                                0,
                                &body_buf,
                                true,
                                now_us,
                                &mut wire_buf,
                                &mut turn_scratch,
                            );
                            did_work = true;
                        }
                    }

                    // Priority 0: Multiplexed byte-stream SACKs (`PKT_STREAM_ACK`).
                    for _ in 0..4 {
                        let Some(ack_ids) = s.streams.take_ack_packet(&mut body_buf) else {
                            break;
                        };
                        if send_sealed(
                            &socket,
                            socket_is_v6,
                            &mut s,
                            PKT_STREAM_ACK,
                            0,
                            &body_buf,
                            true,
                            now_us,
                            &mut wire_buf,
                            &mut turn_scratch,
                        ) == SendOutcome::WouldBlock
                        {
                            s.streams.restore_dirty_acks(ack_ids);
                            sleep_us = sleep_us.min(250);
                            break;
                        }
                        did_work = true;
                    }

                    // Priority 0: Reliable control ACK & chunks (e.g. cursor shape PNGs).
                    if let Some(ack_id) = s.pending_ctrl_ack.take() {
                        let mut ack = [0u8; 9];
                        ack[0] = 1;
                        ack[1..5].copy_from_slice(&ack_id.to_be_bytes());
                        if send_sealed(
                            &socket,
                            socket_is_v6,
                            &mut s,
                            PKT_CONTROL,
                            0,
                            &ack,
                            true,
                            now_us,
                            &mut wire_buf,
                            &mut turn_scratch,
                        ) == SendOutcome::WouldBlock
                        {
                            s.pending_ctrl_ack = Some(ack_id);
                        }
                        did_work = true;
                    }
                    if let Some(head_msg_id) = s.ctrl_tx.front().map(|c| c.msg_id) {
                        let max_msg_id =
                            head_msg_id.saturating_add(CTRL_TX_MAX_INFLIGHT_MSGS - 1);
                        let is_relayed = s.is_active_relayed();
                        let burst_cap = if is_relayed {
                            CTRL_TX_BURST_RELAYED
                        } else {
                            CTRL_TX_BURST_DIRECT
                        };
                        let burst_gap_us = if is_relayed {
                            4_000
                        } else if s.cc.is_lan() {
                            500
                        } else {
                            1_500
                        };
                        let rtt_us = s.cc.rtt_us() as u64;
                        let base_rto_us = if rtt_us > 0 {
                            rtt_us.saturating_mul(2).clamp(35_000, 400_000)
                        } else {
                            50_000
                        };

                        let mut unsent_due: Vec<usize> = Vec::new();
                        let mut retransmit_due: Vec<usize> = Vec::new();
                        for (idx, chunk) in s.ctrl_tx.iter().enumerate() {
                            if chunk.msg_id > max_msg_id {
                                break;
                            }
                            if chunk.last_tx_us == 0 {
                                unsent_due.push(idx);
                            } else {
                                let shift = chunk.tx_attempts.saturating_sub(1).min(5) as u32;
                                let rto_us = (base_rto_us << shift).min(1_000_000);
                                if now_us.saturating_sub(chunk.last_tx_us) >= rto_us {
                                    retransmit_due.push(idx);
                                }
                            }
                        }

                        let total_due = unsent_due.len() + retransmit_due.len();
                        if total_due > 0 {
                            let since_burst = now_us.saturating_sub(s.last_ctrl_burst_us);
                            if s.last_ctrl_burst_us > 0 && since_burst < burst_gap_us {
                                let rem = burst_gap_us.saturating_sub(since_burst).max(200);
                                sleep_us = sleep_us.min(rem);
                            } else {
                                let selected: Vec<usize> = unsent_due
                                    .into_iter()
                                    .chain(retransmit_due)
                                    .take(burst_cap)
                                    .collect();
                                let mut sent_count = 0usize;
                                let mut hit_would_block = false;
                                for idx in selected {
                                    let Some((msg_id, chunk_idx, total_chunks, payload)) =
                                        s.ctrl_tx.get(idx).map(|c| {
                                            (c.msg_id, c.chunk_idx, c.total_chunks, c.payload.clone())
                                        })
                                    else {
                                        continue;
                                    };
                                    body_buf.clear();
                                    body_buf.push(0);
                                    body_buf.extend_from_slice(&msg_id.to_be_bytes());
                                    body_buf.extend_from_slice(&chunk_idx.to_be_bytes());
                                    body_buf.extend_from_slice(&total_chunks.to_be_bytes());
                                    body_buf.extend_from_slice(&payload);
                                    match send_sealed(
                                        &socket,
                                        socket_is_v6,
                                        &mut s,
                                        PKT_CONTROL,
                                        0,
                                        &body_buf,
                                        true,
                                        now_us,
                                        &mut wire_buf,
                                        &mut turn_scratch,
                                    ) {
                                        SendOutcome::Sent => {
                                            if let Some(c) = s.ctrl_tx.get_mut(idx) {
                                                c.last_tx_us = now_us.max(1);
                                                c.tx_attempts = c.tx_attempts.saturating_add(1);
                                            }
                                            sent_count += 1;
                                            did_work = true;
                                        }
                                        SendOutcome::WouldBlock => {
                                            hit_would_block = true;
                                            sleep_us = sleep_us.min(250);
                                            break;
                                        }
                                        SendOutcome::MsgTooLong | SendOutcome::Failed => break,
                                    }
                                }
                                if !hit_would_block && sent_count >= burst_cap && total_due > sent_count
                                {
                                    s.last_ctrl_burst_us = now_us.max(1);
                                    sleep_us = sleep_us.min(burst_gap_us);
                                }
                            }
                        }
                    }

                    // Priority 0.5: Realtime audio (strictly after input/control, strictly before
                    // video shards). Drain live voice channels (ch 2/3) ahead of desktop/virtual-mic
                    // channels (ch 0/1) so video IDR bursts never stall Live AI speech or mic.
                    let mut audio_would_block = false;
                    for _ in 0..8 {
                        let (from_live, channel, audio) =
                            if let Some((ch, data)) = s.live_audio_tx.pop_front() {
                                (true, ch, data)
                            } else if let Some((ch, data)) = s.desktop_audio_tx.pop_front() {
                                (false, ch, data)
                            } else {
                                break;
                            };
                        if audio.len() + 1 <= MAX_PLAINTEXT_BYTES {
                            body_buf.clear();
                            body_buf.push(channel);
                            body_buf.extend_from_slice(&audio);
                            if send_sealed(
                                &socket,
                                socket_is_v6,
                                &mut s,
                                PKT_AUDIO,
                                0,
                                &body_buf,
                                true,
                                now_us,
                                &mut wire_buf,
                                &mut turn_scratch,
                            ) == SendOutcome::WouldBlock
                            {
                                if from_live {
                                    s.live_audio_tx.push_front((channel, audio));
                                } else {
                                    s.desktop_audio_tx.push_front((channel, audio));
                                }
                                audio_would_block = true;
                                sleep_us = sleep_us.min(250);
                                break;
                            }
                        } else {
                            let frag_count = audio.len().div_ceil(AUDIO_FRAG_CHUNK);
                            if frag_count > 0 && frag_count <= MAX_AUDIO_FRAGMENTS {
                                let ch_idx = audio_channel_index(channel);
                                s.next_audio_seq[ch_idx] =
                                    s.next_audio_seq[ch_idx].wrapping_add(1).max(1);
                                let audio_seq = s.next_audio_seq[ch_idx];
                                let mut frag_would_block = false;
                                for (frag_idx, chunk) in audio.chunks(AUDIO_FRAG_CHUNK).enumerate() {
                                    body_buf.clear();
                                    body_buf.push(channel);
                                    body_buf.extend_from_slice(&audio_seq.to_be_bytes());
                                    body_buf.push(frag_idx as u8);
                                    body_buf.push(frag_count as u8);
                                    body_buf.extend_from_slice(chunk);
                                    if send_sealed(
                                        &socket,
                                        socket_is_v6,
                                        &mut s,
                                        PKT_AUDIO,
                                        AUDIO_FLAG_FRAGMENTED,
                                        &body_buf,
                                        true,
                                        now_us,
                                        &mut wire_buf,
                                        &mut turn_scratch,
                                    ) == SendOutcome::WouldBlock
                                    {
                                        if frag_idx == 0 {
                                            if from_live {
                                                s.live_audio_tx.push_front((channel, audio));
                                            } else {
                                                s.desktop_audio_tx.push_front((channel, audio));
                                            }
                                        }
                                        frag_would_block = true;
                                        audio_would_block = true;
                                        sleep_us = sleep_us.min(250);
                                        break;
                                    }
                                }
                                if frag_would_block {
                                    break;
                                }
                            }
                        }
                        did_work = true;
                    }

                    // Priority 1: Paced NACK retransmitted shards (Sender).
                    // Runs ahead of fresh video shards while respecting the microsecond pacer
                    // and zero-drop EAGAIN/ENOBUFS re-queueing.
                    if s.role == Role::Sender {
                        let mut tx_would_block = audio_would_block;
                        if !tx_would_block {
                            for _ in 0..16 {
                                if !s.cc.pacer_ready(now_us) {
                                    break;
                                }
                                let Some(mut shard) = s.urgent_shards.pop_front() else { break };
                                shard.send_us = now_us;
                                shard.encode(&mut body_buf);
                                match send_sealed(
                                    &socket,
                                    socket_is_v6,
                                    &mut s,
                                    PKT_VIDEO_SHARD,
                                    1,
                                    &body_buf,
                                    false,
                                    now_us,
                                    &mut wire_buf,
                                    &mut turn_scratch,
                                ) {
                                    SendOutcome::Sent => {
                                        if s.last_path_switch_us > 0
                                            && s.first_post_switch_shard_send_us == 0
                                        {
                                            s.first_post_switch_shard_send_us = shard.send_us.max(1);
                                        }
                                        did_work = true;
                                    }
                                    SendOutcome::WouldBlock => {
                                        s.urgent_shards.push_front(shard);
                                        tx_would_block = true;
                                        break;
                                    }
                                    SendOutcome::MsgTooLong => {
                                        let max_chunk = s.active_shard_data_chunk();
                                        let _ = s.drop_oversized_shards(max_chunk, now_us);
                                        let last_f = s.last_encoded_frame_id;
                                        let srtt = s.cc.rtt_us();
                                        s.ltr.on_recovery_request_at(
                                            last_f,
                                            0,
                                            RECOVERY_EXPIRED,
                                            now_us,
                                            srtt,
                                        );
                                        loop_advice = Some(s.peek_encoder_advice(100));
                                        break;
                                    }
                                    SendOutcome::Failed => break,
                                }
                            }
                        }

                        // Expire overdue frames in pacing queue cleanly; drop parity silently.
                        // Never convert a delta-frame expiry behind an in-flight independent frame
                        // into a duplicate IDR storm, and pass `ltr.confirmed_frame_id()` (NOT
                        // `last_encoded_frame_id`) so `LtrRecoveryTracker` cooldown is respected (#74 P0-2)!
                        let mut expired_delta_data = false;
                        let mut expired_indep_data = false;
                        while let Some(front) = s.paced_shards.front() {
                            if now_us > front.deadline_us {
                                let exp_fid = front.shard.meta.frame_id;
                                while let Some(next) = s.paced_shards.front() {
                                    if next.shard.meta.frame_id == exp_fid
                                        || now_us > next.deadline_us
                                    {
                                        if let Some(drop_item) = s.paced_shards.pop_front() {
                                            s.paced_bytes = s
                                                .paced_bytes
                                                .saturating_sub(drop_item.shard.payload.len() + 64);
                                            if !drop_item.is_parity {
                                                if drop_item.shard.meta.is_independent() {
                                                    expired_indep_data = true;
                                                } else {
                                                    expired_delta_data = true;
                                                }
                                            }
                                        }
                                    } else {
                                        break;
                                    }
                                }
                            } else {
                                break;
                            }
                        }
                        let queued_after_exp = s.paced_bytes;
                        s.cc.set_queued_bytes(queued_after_exp);
                        let (indep_still_draining, _) = s.inflight_independent_state(now_us);
                        if expired_indep_data && !indep_still_draining {
                            s.ltr.on_local_indep_frame_expired();
                            loop_advice = Some(s.peek_encoder_advice(100));
                        } else if expired_delta_data && !indep_still_draining {
                            let confirmed_f = s.ltr.confirmed_frame_id();
                            let srtt = s.cc.rtt_us();
                            s.ltr.on_recovery_request_at(
                                confirmed_f,
                                0,
                                RECOVERY_EXPIRED,
                                now_us,
                                srtt,
                            );
                            loop_advice = Some(s.peek_encoder_advice(100));
                        }

                        // Priority 2-3: Microsecond-paced video data & FEC parity shards (up to 48/tick).
                        if !tx_would_block {
                            for _ in 0..48 {
                                if !s.cc.pacer_ready(now_us) {
                                    break;
                                }
                                let Some(mut item) = s.paced_shards.pop_front() else { break };
                                let item_bytes = item.shard.payload.len() + 64;
                                item.shard.send_us = now_us;
                                item.shard.encode(&mut body_buf);
                                let flags = if item.is_parity { 2 } else { 0 };
                                match send_sealed(
                                    &socket,
                                    socket_is_v6,
                                    &mut s,
                                    PKT_VIDEO_SHARD,
                                    flags,
                                    &body_buf,
                                    false,
                                    now_us,
                                    &mut wire_buf,
                                    &mut turn_scratch,
                                ) {
                                    SendOutcome::Sent => {
                                        if s.last_path_switch_us > 0
                                            && s.first_post_switch_shard_send_us == 0
                                        {
                                            s.first_post_switch_shard_send_us =
                                                item.shard.send_us.max(1);
                                        }
                                        s.paced_bytes = s.paced_bytes.saturating_sub(item_bytes);
                                        if item.shard.meta.is_independent() {
                                            s.ltr.touch_recovery_tx_us(
                                                item.shard.meta.frame_id,
                                                now_us,
                                            );
                                        }
                                        if !item.is_parity {
                                            if let Some((_, cached)) = s
                                                .retransmit_cache
                                                .iter_mut()
                                                .rev()
                                                .find(|(fid, _)| *fid == item.shard.meta.frame_id)
                                            {
                                                if let Some(entry) = cached.shards.get_mut(&(
                                                    item.shard.stripe_id,
                                                    item.shard.shard_in_stripe,
                                                )) {
                                                    if entry.first_tx_us == 0 {
                                                        entry.first_tx_us = now_us.max(1);
                                                    }
                                                }
                                            }
                                        }
                                        did_work = true;
                                    }
                                    SendOutcome::WouldBlock => {
                                        // Re-queue at front untouched so next tick retries without dropping!
                                        s.paced_shards.push_front(item);
                                        tx_would_block = true;
                                        break;
                                    }
                                    SendOutcome::MsgTooLong => {
                                        s.paced_bytes = s.paced_bytes.saturating_sub(item_bytes);
                                        let max_chunk = s.active_shard_data_chunk();
                                        let _ = s.drop_oversized_shards(max_chunk, now_us);
                                        if !item.is_parity {
                                            let last_f = s.last_encoded_frame_id;
                                            let srtt = s.cc.rtt_us();
                                            s.ltr.on_recovery_request_at(
                                                last_f,
                                                0,
                                                RECOVERY_EXPIRED,
                                                now_us,
                                                srtt,
                                            );
                                            loop_advice = Some(s.peek_encoder_advice(100));
                                        }
                                        break;
                                    }
                                    SendOutcome::Failed => {
                                        s.paced_bytes = s.paced_bytes.saturating_sub(item_bytes);
                                        break;
                                    }
                                }
                            }
                        }
                        let queued_after_tx = s.paced_bytes;
                        s.cc.set_queued_bytes(queued_after_tx);
                        let has_inflight =
                            !s.paced_shards.is_empty() || !s.urgent_shards.is_empty();
                        s.cc.on_feedback_timeout(now_us, has_inflight);

                        if tx_would_block {
                            sleep_us = 250;
                        } else if has_inflight {
                            let wait = s.cc.next_pace_us().saturating_sub(now_us);
                            sleep_us = wait.clamp(50, 1_000);
                        }
                    }

                    // Priority 3.5: Full-duplex reliable ordered multiplexed byte streams (`PKT_STREAM_DATA`).
                    {
                        let is_relayed = s.is_active_relayed();
                        let rtt_us = s.cc.rtt_us();
                        let burst_cap = if is_relayed {
                            4usize
                        } else if s.cc.is_lan() {
                            16usize
                        } else {
                            8usize
                        };
                        let burst_gap_us = if is_relayed {
                            4_000u64
                        } else if s.cc.is_lan() {
                            400u64
                        } else {
                            1_500u64
                        };
                        if s.streams.next_timeout_us(now_us, rtt_us, is_relayed) == Some(0) {
                            let since_burst = now_us.saturating_sub(s.last_stream_burst_us);
                            if s.last_stream_burst_us > 0 && since_burst < burst_gap_us {
                                sleep_us =
                                    sleep_us.min(burst_gap_us.saturating_sub(since_burst).max(150));
                            } else {
                                let mut sent_any = 0usize;
                                let mut stream_blocked = false;
                                for _ in 0..burst_cap {
                                    let Some(token) = s.streams.next_data_packet(
                                        now_us,
                                        rtt_us,
                                        is_relayed,
                                        &mut body_buf,
                                    ) else {
                                        break;
                                    };
                                    match send_sealed(
                                        &socket,
                                        socket_is_v6,
                                        &mut s,
                                        PKT_STREAM_DATA,
                                        0,
                                        &body_buf,
                                        true,
                                        now_us,
                                        &mut wire_buf,
                                        &mut turn_scratch,
                                    ) {
                                        SendOutcome::Sent => {
                                            sent_any += 1;
                                            did_work = true;
                                        }
                                        SendOutcome::WouldBlock => {
                                            s.streams.rollback_data_packet(token);
                                            stream_blocked = true;
                                            sleep_us = sleep_us.min(250);
                                            break;
                                        }
                                        SendOutcome::MsgTooLong | SendOutcome::Failed => break,
                                    }
                                }
                                if !stream_blocked && sent_any >= burst_cap {
                                    s.last_stream_burst_us = now_us.max(1);
                                    sleep_us = sleep_us.min(burst_gap_us);
                                }
                            }
                        }
                        if let Some(wait_us) = s.streams.next_timeout_us(now_us, rtt_us, is_relayed)
                        {
                            if wait_us > 0 {
                                sleep_us = sleep_us.min(wait_us.max(200));
                            }
                        }
                    }
                }
            }
        }

        for (dst, pkt) in loop_turn_outbound {
            let _ = send_udp_to(&socket, socket_is_v6, &pkt, dst);
        }
        if loop_turn_failed {
            let (lock, cvar) = &*turn_notify;
            if let Ok(mut done) = lock.lock() {
                *done = true;
                cvar.notify_all();
            }
        }
        if loop_auto_reprobe {
            let extra = trigger_reprobe_scan(
                &shared,
                &stun_notify,
                Some(&socket),
                socket_is_v6,
                is_offline_test,
                local_port,
                &stun_servers,
                true,
            );
            loop_local_candidates.extend(extra);
            did_work = true;
        }
        for cand in loop_local_candidates {
            callbacks.on_local_candidate(&cand);
        }
        for sev in loop_stream_events {
            match sev {
                StreamEvent::Data { stream_id, data } => {
                    callbacks.on_stream_data(stream_id, &data);
                }
                StreamEvent::Closed { stream_id, error } => {
                    callbacks.on_stream_closed(stream_id, error.as_deref());
                }
                StreamEvent::Writable { stream_id } => {
                    callbacks.on_stream_writable(stream_id);
                }
            }
        }
        if let Some((st, rtt, is_lan)) = loop_state_event {
            callbacks.on_state_changed(st, rtt, is_lan);
        }
        if let Some(advice) = loop_advice {
            callbacks.on_encoder_advice(advice);
        }

        if !did_work {
            waiter.wait(&socket, sleep_us);
        }
    }

    // Clean teardown on `Drop`: send a single RFC 5766 `Refresh(LIFETIME = 0)` to free
    // coturn `--user-quota=12` allocation immediately, and release any router port mapping.
    let (dealloc_pkt, nat_mapping) = shared
        .lock()
        .ok()
        .map(|mut s| {
            let pkt = s.turn.as_ref().and_then(|t| t.build_deallocate_packet());
            let map = s.nat_mapping.take();
            (pkt, map)
        })
        .unwrap_or((None, None));
    if let Some((srv, pkt)) = dealloc_pkt {
        let _ = send_udp_to(&socket, socket_is_v6, &pkt, srv);
    }
    if let Some(mapping) = nat_mapping {
        mapping.release_nonblocking();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, AtomicUsize};

    struct TestCallbacks {
        connected: AtomicBool,
        is_lan: AtomicBool,
        frames: Mutex<Vec<(VideoFrameMeta, Vec<u8>)>>,
        pointers: Mutex<Vec<CompactPointerState>>,
        inputs: Mutex<Vec<ReliableInputEvent>>,
        cursors: Mutex<Vec<(u32, u16, u16)>>,
        controls: Mutex<Vec<Vec<u8>>>,
        audio: Mutex<Vec<(u8, Vec<u8>)>>,
        local_candidates: Mutex<Vec<String>>,
        advice_ltr: AtomicU32,
        advice_calls: AtomicUsize,
    }

    impl Default for TestCallbacks {
        fn default() -> Self {
            Self {
                connected: AtomicBool::new(false),
                is_lan: AtomicBool::new(false),
                frames: Mutex::new(Vec::new()),
                pointers: Mutex::new(Vec::new()),
                inputs: Mutex::new(Vec::new()),
                cursors: Mutex::new(Vec::new()),
                controls: Mutex::new(Vec::new()),
                audio: Mutex::new(Vec::new()),
                local_candidates: Mutex::new(Vec::new()),
                advice_ltr: AtomicU32::new(0),
                advice_calls: AtomicUsize::new(0),
            }
        }
    }

    impl EngineCallbacks for TestCallbacks {
        fn on_state_changed(&self, state: TransportState, _rtt_us: u32, is_lan: bool) {
            if state == TransportState::Connected {
                self.connected.store(true, Ordering::SeqCst);
                self.is_lan.store(is_lan, Ordering::SeqCst);
            }
        }
        fn on_video_frame(&self, meta: VideoFrameMeta, data: &[u8]) {
            self.frames.lock().unwrap().push((meta, data.to_vec()));
        }
        fn on_encoder_advice(&self, advice: EncoderAdvice) {
            self.advice_calls.fetch_add(1, Ordering::SeqCst);
            if advice.has_acked_ltr {
                self.advice_ltr
                    .store(advice.acked_ltr_token, Ordering::SeqCst);
            }
        }
        fn on_pointer_event(&self, pointer: CompactPointerState) {
            self.pointers.lock().unwrap().push(pointer);
        }
        fn on_input_event(&self, event: &ReliableInputEvent) {
            self.inputs.lock().unwrap().push(event.clone());
        }
        fn on_cursor_event(&self, seq: u32, x_u16: u16, y_u16: u16, _flags: u8) {
            self.cursors.lock().unwrap().push((seq, x_u16, y_u16));
        }
        fn on_audio_packet(&self, channel: u8, data: &[u8]) {
            self.audio.lock().unwrap().push((channel, data.to_vec()));
        }
        fn on_control_message(&self, data: &[u8]) {
            self.controls.lock().unwrap().push(data.to_vec());
        }
        fn on_local_candidate(&self, json: &str) {
            self.local_candidates.lock().unwrap().push(json.to_string());
        }
    }

    #[test]
    fn real_udp_0rtt_handshake_video_ltr_input_cursor_audio_and_control_end_to_end() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();

        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let t0 = Instant::now();
        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        // Wait for 0-RTT UDP HELLO + 1-RTT HELLO_ACK (should be well under 50ms on loopback!).
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2), "handshake timed out");
            thread::sleep(Duration::from_millis(2));
        }
        let hs_ms = t0.elapsed().as_millis();
        assert!(hs_ms < 250, "expected sub-250ms 0-RTT handshake, took {hs_ms}ms");

        // 1. Send a 90 KB 4:4:4 HEVC IDR frame carrying LTR token 4242.
        let key_payload: Vec<u8> = (0..90_000usize).map(|i| ((i * 17 + 3) & 0xff) as u8).collect();
        let fid1 = sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 4242,
                    captured_us: 1_000,
                    width: 2560,
                    height: 1440,
                    codec: 2,
                    chroma: 1,
                    flags: FRAME_FLAG_KEY | crate::protocol::FRAME_FLAG_LTR_MARK | crate::protocol::FRAME_FLAG_YUV444,
                    dirty_pct: 100,
                },
                &key_payload,
            )
            .unwrap();
        assert_eq!(fid1, 1);

        let wait_start = Instant::now();
        while recv_cb.frames.lock().unwrap().is_empty() {
            assert!(wait_start.elapsed() < Duration::from_secs(2), "video frame timed out");
            thread::sleep(Duration::from_millis(2));
        }
        {
            let frames = recv_cb.frames.lock().unwrap();
            assert_eq!(frames[0].0.frame_id, 1);
            assert_eq!(frames[0].0.ltr_token, 4242);
            assert_eq!(frames[0].0.chroma, 1);
            assert_eq!(frames[0].1, key_payload);
        }

        // 2. Receiver reports hardware decode OK -> sender receives ACKed LTR token 4242!
        receiver.notify_frame_decoded(1, 4242, true).unwrap();
        let wait_ltr = Instant::now();
        while sender_cb.advice_ltr.load(Ordering::SeqCst) != 4242 {
            assert!(wait_ltr.elapsed() < Duration::from_secs(2), "LTR ACK timed out");
            thread::sleep(Duration::from_millis(5));
        }

        // 3. Receiver simulates hardware decode error on frame 2 -> sender MUST force full IDR (decoder DPB wiped!).
        receiver.notify_frame_decoded(2, 0, false).unwrap();
        let wait_rec = Instant::now();
        loop {
            let adv = sender.query_encoder_advice(50).unwrap();
            if adv.request_keyframe {
                assert!(!adv.request_ltr_refresh, "decode error must force IDR, not LTR-P");
                break;
            }
            assert!(wait_rec.elapsed() < Duration::from_secs(2), "IDR recovery request timed out");
            thread::sleep(Duration::from_millis(5));
        }

        // 4. Compact binary pointer + reliable input + cursor + multi-chunk control + audio.
        sender.set_input_generation(7, true).unwrap();
        receiver
            .send_pointer(7, 32768, 16384, 1, 2, 0, -120, 1)
            .unwrap();
        receiver
            .send_input_event(7, 5, b"KeyK".to_vec())
            .unwrap();
        sender.send_cursor(9, 12345, 54321, 0).unwrap();
        sender.send_audio(0, vec![0xaa; 128]).unwrap();
        let big_shape: Vec<u8> = (0..4500usize).map(|i| (i & 0xff) as u8).collect();
        sender.send_control(&big_shape).unwrap();

        let wait_io = Instant::now();
        loop {
            let ok_ptr = !sender_cb.pointers.lock().unwrap().is_empty();
            let ok_in = !sender_cb.inputs.lock().unwrap().is_empty();
            let ok_cur = !recv_cb.cursors.lock().unwrap().is_empty();
            let ok_aud = !recv_cb.audio.lock().unwrap().is_empty();
            let ok_ctl = !recv_cb.controls.lock().unwrap().is_empty();
            if ok_ptr && ok_in && ok_cur && ok_aud && ok_ctl {
                break;
            }
            assert!(wait_io.elapsed() < Duration::from_secs(2), "aux channels timed out");
            thread::sleep(Duration::from_millis(5));
        }

        assert_eq!(sender_cb.pointers.lock().unwrap()[0].x_u16, 32768);
        assert_eq!(sender_cb.inputs.lock().unwrap()[0].payload, b"KeyK");
        assert_eq!(recv_cb.cursors.lock().unwrap()[0], (9, 12345, 54321));
        assert_eq!(recv_cb.audio.lock().unwrap()[0].1.len(), 128);
        assert_eq!(recv_cb.controls.lock().unwrap()[0], big_shape);

        let st = sender.stats().unwrap();
        assert!(st.is_lan);
        assert!(st.frames_sent >= 1);
        assert_eq!(st.auth_rejects, 0);
        assert_eq!(st.replay_rejects, 0);
    }

    #[test]
    fn real_udp_nack_recovers_dropped_shards_through_lossy_proxy() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 350,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();

        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 350,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        // Proxy UDP socket that drops 2 specific video shard packets on the first transmission
        // (more than the 1 XOR parity shard on LAN!), proving NACK retransmission repairs the frame!
        let proxy = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy.set_nonblocking(true).unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();
        let proxy_run = Arc::new(AtomicBool::new(true));
        let pr = proxy_run.clone();
        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            let mut video_seen = 0u32;
            while pr.load(Ordering::Relaxed) {
                match proxy.recv_from(&mut buf) {
                    Ok((n, src)) => {
                        let dst = if src == sender_addr { recv_addr } else { sender_addr };
                        if src == sender_addr && n >= 20 && buf[5] == PKT_VIDEO_SHARD {
                            video_seen += 1;
                            // Drop shards #2 and #4 on initial send (exceeds 1 parity -> requires NACK!).
                            if video_seen == 2 || video_seen == 4 {
                                continue;
                            }
                        }
                        let _ = proxy.send_to(&buf[..n], dst);
                    }
                    Err(_) => thread::sleep(Duration::from_micros(200)),
                }
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        let raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();
        // Verify receiver now advertises its own candidate endpoint in NativeAnswerTicket!
        assert!(
            raw_answer.contains(&format!("127.0.0.1:{}", receiver.local_port())),
            "NativeAnswerTicket must advertise receiver endpoints for bidirectional NAT hole-punching"
        );
        let proxied_answer = raw_answer.replace(
            &format!("127.0.0.1:{}", receiver.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        sender.sender_accept_answer_json(&proxied_answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        let payload: Vec<u8> = (0..24_000usize).map(|i| ((i * 73) & 0xff) as u8).collect();
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 99,
                    captured_us: 5_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: FRAME_FLAG_KEY | crate::protocol::FRAME_FLAG_LTR_MARK,
                    dirty_pct: 100,
                },
                &payload,
            )
            .unwrap();

        let w = Instant::now();
        while recv_cb.frames.lock().unwrap().is_empty() {
            assert!(w.elapsed() < Duration::from_secs(2), "NACK repair timed out");
            thread::sleep(Duration::from_millis(3));
        }
        assert_eq!(recv_cb.frames.lock().unwrap()[0].1, payload);
        assert!(
            sender.stats().unwrap().nack_retransmits >= 1,
            "expected at least 1 NACK shard retransmission"
        );

        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();
    }

    #[test]
    fn still_desktop_with_high_rate_cursor_and_audio_keeps_zero_loss_and_lan_bitrate() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Send 1 IDR frame, then keep desktop STILL for 350ms while streaming cursor (120Hz) + audio (50Hz)
        // and occasional P-frames (interleaved with cursor/audio sharing packet_seq!).
        let key = vec![0x33u8; 8192];
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 1,
                    captured_us: 1_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 1,
                    flags: FRAME_FLAG_KEY | crate::protocol::FRAME_FLAG_LTR_MARK,
                    dirty_pct: 100,
                },
                &key,
            )
            .unwrap();

        for i in 1..=35u32 {
            sender.send_cursor(i, (i * 500) as u16, (i * 300) as u16, 0).unwrap();
            if i % 2 == 0 {
                sender.send_audio(0, vec![0x55; 96]).unwrap();
            }
            if i == 25 {
                // One small P-frame after 250ms of still desktop + cursor/audio traffic.
                sender
                    .send_video_frame(
                        VideoFrameMeta {
                            frame_id: 0,
                            ref_frame_id: 0,
                            ltr_token: 0,
                            captured_us: i as u64 * 10_000,
                            width: 1920,
                            height: 1080,
                            codec: 2,
                            chroma: 1,
                            flags: 0,
                            dirty_pct: 5,
                        },
                        &vec![0x44u8; 1024],
                    )
                    .unwrap();
            }
            thread::sleep(Duration::from_millis(10));
        }

        let st = sender.stats().unwrap();
        assert!(st.is_lan, "still desktop must NOT lose is_lan classification; rtt_us={}", st.rtt_us);
        assert!(
            st.random_loss_rate < 0.005,
            "interleaved cursor/audio must NOT create phantom loss; got {}",
            st.random_loss_rate
        );
        assert!(
            st.congestion_loss_rate < 0.005,
            "still desktop must NOT report congestion loss; got {}",
            st.congestion_loss_rate
        );
        assert!(
            st.target_bitrate_bps >= 20_000_000,
            "still desktop must NOT crash LAN bitrate; got {} bps (owd_excess_us={}, rtt_us={})",
            st.target_bitrate_bps,
            st.owd_excess_us,
            st.rtt_us
        );
        assert!(
            st.owd_excess_us < 10_000,
            "feedback hold-time compensation must prevent OWD inflation; got {} us",
            st.owd_excess_us
        );
    }

    #[test]
    fn replayed_hello_after_aead_cannot_hijack_connected_session() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        // Tap proxy that records the receiver's legitimate signed PKT_HELLO.
        let proxy = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy.set_nonblocking(true).unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();
        let captured_hello: Arc<Mutex<Option<Vec<u8>>>> = Arc::new(Mutex::new(None));
        let cap_clone = captured_hello.clone();
        let proxy_run = Arc::new(AtomicBool::new(true));
        let pr = proxy_run.clone();
        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while pr.load(Ordering::Relaxed) {
                match proxy.recv_from(&mut buf) {
                    Ok((n, src)) => {
                        if src == recv_addr && n >= 20 && buf[5] == PKT_HELLO {
                            *cap_clone.lock().unwrap() = Some(buf[..n].to_vec());
                        }
                        let dst = if src == sender_addr { recv_addr } else { sender_addr };
                        let _ = proxy.send_to(&buf[..n], dst);
                    }
                    Err(_) => thread::sleep(Duration::from_micros(200)),
                }
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        let raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();
        let proxied_answer = raw_answer.replace(
            &format!("127.0.0.1:{}", receiver.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        sender.sender_accept_answer_json(&proxied_answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Send a pointer event so sender definitely has `has_seen_aead == true`.
        receiver.send_pointer(1, 500, 500, 0, 0, 0, 0, 1).unwrap();
        let wait_ptr = Instant::now();
        while sender_cb.pointers.lock().unwrap().is_empty() {
            assert!(wait_ptr.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Rogue attacker replays the genuine captured PKT_HELLO from a DIFFERENT UDP socket!
        let hello_bytes = captured_hello.lock().unwrap().clone().expect("HELLO captured");
        let attacker = UdpSocket::bind("127.0.0.1:0").unwrap();
        attacker.send_to(&hello_bytes, sender_addr).unwrap();
        thread::sleep(Duration::from_millis(25));

        assert!(
            sender.stats().unwrap().replay_rejects >= 1,
            "replayed PKT_HELLO after AEAD must be rejected"
        );

        // Sender sends a video frame: MUST still go to the real receiver, NOT hijacked to attacker!
        let frame_data = vec![0x7au8; 2048];
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 1,
                    captured_us: 10_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: FRAME_FLAG_KEY,
                    dirty_pct: 100,
                },
                &frame_data,
            )
            .unwrap();

        let wait_frame = Instant::now();
        while recv_cb.frames.lock().unwrap().is_empty() {
            assert!(wait_frame.elapsed() < Duration::from_secs(2), "session was hijacked by replayed HELLO!");
            thread::sleep(Duration::from_millis(3));
        }
        assert_eq!(recv_cb.frames.lock().unwrap()[0].1, frame_data);

        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();
    }

    #[test]
    fn state_changed_callback_can_reenter_engine_apis_without_deadlocking() {
        struct ReentrantCb {
            engine: Mutex<Option<Arc<TransportEngine>>>,
            reentered_states: AtomicUsize,
            connected: AtomicBool,
        }
        impl EngineCallbacks for ReentrantCb {
            fn on_state_changed(&self, state: TransportState, _rtt_us: u32, _is_lan: bool) {
                if let Some(eng) = self.engine.lock().unwrap().clone() {
                    // Would deadlock immediately if on_state_changed were invoked while holding SharedState mutex!
                    let _ = eng.stats().unwrap();
                    let _ = eng.query_encoder_advice(50).unwrap();
                    self.reentered_states.fetch_add(1, Ordering::SeqCst);
                }
                if state == TransportState::Connected {
                    self.connected.store(true, Ordering::SeqCst);
                }
            }
        }

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let s_cb = Arc::new(ReentrantCb {
            engine: Mutex::new(None),
            reentered_states: AtomicUsize::new(0),
            connected: AtomicBool::new(false),
        });
        let r_cb = Arc::new(ReentrantCb {
            engine: Mutex::new(None),
            reentered_states: AtomicUsize::new(0),
            connected: AtomicBool::new(false),
        });

        let sender = Arc::new(
            TransportEngine::start(
                EngineConfig {
                    role: Role::Sender,
                    bind_addr: "127.0.0.1:0".to_string(),
                    advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                    identity: sender_id.clone(),
                    expected_peer_sign_public: Some(recv_id.sign_public),
                    cc: CcConfig::default(),
                    handshake_timeout_ms: 2000,
                    frame_deadline_ms: 200,
                    supports_hevc: true,
                    supports_yuv444: false,
                    supports_ltr: true,
                    turn_servers_json: None,
                    turn_max_kbps: 0,
                },
                s_cb.clone(),
            )
            .unwrap(),
        );
        let receiver = Arc::new(
            TransportEngine::start(
                EngineConfig {
                    role: Role::Receiver,
                    bind_addr: "127.0.0.1:0".to_string(),
                    advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                    identity: recv_id.clone(),
                    expected_peer_sign_public: Some(sender_id.sign_public),
                    cc: CcConfig::default(),
                    handshake_timeout_ms: 2000,
                    frame_deadline_ms: 200,
                    supports_hevc: true,
                    supports_yuv444: false,
                    supports_ltr: true,
                    turn_servers_json: None,
                    turn_max_kbps: 0,
                },
                r_cb.clone(),
            )
            .unwrap(),
        );
        *s_cb.engine.lock().unwrap() = Some(sender.clone());
        *r_cb.engine.lock().unwrap() = Some(receiver.clone());

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        let t0 = Instant::now();
        while !(s_cb.connected.load(Ordering::SeqCst) && r_cb.connected.load(Ordering::SeqCst)) {
            assert!(t0.elapsed() < Duration::from_secs(2), "deadlocked or timed out in on_state_changed");
            thread::sleep(Duration::from_millis(2));
        }
        assert!(s_cb.reentered_states.load(Ordering::SeqCst) >= 1);
        assert!(r_cb.reentered_states.load(Ordering::SeqCst) >= 2);
        // Break Arc reference cycles cleanly before drop.
        *s_cb.engine.lock().unwrap() = None;
        *r_cb.engine.lock().unwrap() = None;
    }

    #[test]
    fn whole_dropped_p_frame_recovers_via_nack_and_drains_chained_frames() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 350,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 350,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        // Proxy drops the SINGLE video packet of P-frame #2 completely (first time seen after IDR),
        // then lets P-frame #3 through. Without whole-frame gap NACK + multi-frame drain, both #2 and #3 stall!
        let proxy = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy.set_nonblocking(true).unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();
        let drop_next_video = Arc::new(AtomicBool::new(false));
        let drop_flag = drop_next_video.clone();
        let proxy_run = Arc::new(AtomicBool::new(true));
        let pr = proxy_run.clone();
        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while pr.load(Ordering::Relaxed) {
                match proxy.recv_from(&mut buf) {
                    Ok((n, src)) => {
                        let dst = if src == sender_addr { recv_addr } else { sender_addr };
                        if src == sender_addr
                            && n >= 20
                            && buf[5] == PKT_VIDEO_SHARD
                            && drop_flag.swap(false, Ordering::SeqCst)
                        {
                            continue; // Drop whole 1-shard P-frame #2!
                        }
                        let _ = proxy.send_to(&buf[..n], dst);
                    }
                    Err(_) => thread::sleep(Duration::from_micros(200)),
                }
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        let raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();
        let proxied_answer = raw_answer.replace(
            &format!("127.0.0.1:{}", receiver.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        sender.sender_accept_answer_json(&proxied_answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Frame 1 (IDR) arrives cleanly.
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 10,
                    captured_us: 1_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: FRAME_FLAG_KEY | crate::protocol::FRAME_FLAG_LTR_MARK,
                    dirty_pct: 100,
                },
                &vec![0x11u8; 500],
            )
            .unwrap();
        let w1 = Instant::now();
        while recv_cb.frames.lock().unwrap().is_empty() {
            assert!(w1.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Arm proxy to drop ALL shards of 1-shard P-frame #2!
        drop_next_video.store(true, Ordering::SeqCst);
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 0,
                    captured_us: 17_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: 0,
                    dirty_pct: 5,
                },
                &vec![0x22u8; 500],
            )
            .unwrap();
        thread::sleep(Duration::from_millis(8));
        // Send P-frame #3 (ref=2); desktop then goes STILL!
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 0,
                    captured_us: 33_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: 0,
                    dirty_pct: 5,
                },
                &vec![0x33u8; 500],
            )
            .unwrap();

        // BOTH frame #2 (recovered by whole-frame gap NACK) AND frame #3 (drained immediately from complete) MUST arrive!
        let w3 = Instant::now();
        while recv_cb.frames.lock().unwrap().len() < 3 {
            assert!(
                w3.elapsed() < Duration::from_secs(2),
                "whole-dropped P-frame stalled! received only {} frames",
                recv_cb.frames.lock().unwrap().len()
            );
            thread::sleep(Duration::from_millis(5));
        }
        let ids: Vec<u32> = recv_cb.frames.lock().unwrap().iter().map(|(m, _)| m.frame_id).collect();
        assert_eq!(ids, vec![1, 2, 3]);

        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();
    }

    #[test]
    fn wire_frame_expiry_triggers_ltr_refresh_over_real_udp() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 60,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 60,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        // Proxy drops ALL video packets while `blackhole` is true, forcing real wire expiry (RECOVERY_EXPIRED).
        let proxy = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy.set_nonblocking(true).unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();
        let blackhole_retrans = Arc::new(AtomicBool::new(false));
        let bh_flag = blackhole_retrans.clone();
        let proxy_run = Arc::new(AtomicBool::new(true));
        let pr = proxy_run.clone();
        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while pr.load(Ordering::Relaxed) {
                match proxy.recv_from(&mut buf) {
                    Ok((n, src)) => {
                        let dst = if src == sender_addr { recv_addr } else { sender_addr };
                        if src == sender_addr && n >= 20 && buf[5] == PKT_VIDEO_SHARD {
                            let flags = u16::from_be_bytes([buf[6], buf[7]]);
                            // Drop NACK retransmits (flags==1) AND block frame #2 when armed.
                            if bh_flag.load(Ordering::SeqCst) && (flags == 1 || n < 650) {
                                continue;
                            }
                        }
                        let _ = proxy.send_to(&buf[..n], dst);
                    }
                    Err(_) => thread::sleep(Duration::from_micros(200)),
                }
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        let raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();
        let proxied_answer = raw_answer.replace(
            &format!("127.0.0.1:{}", receiver.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        sender.sender_accept_answer_json(&proxied_answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Send IDR (large enough to pass proxy filter) with LTR token 555 and ACK it.
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 555,
                    captured_us: 1_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: FRAME_FLAG_KEY | crate::protocol::FRAME_FLAG_LTR_MARK,
                    dirty_pct: 100,
                },
                &vec![0x11u8; 900],
            )
            .unwrap();
        let w1 = Instant::now();
        while recv_cb.frames.lock().unwrap().is_empty() {
            assert!(w1.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }
        receiver.notify_frame_decoded(1, 555, true).unwrap();
        let wl = Instant::now();
        while sender_cb.advice_ltr.load(Ordering::SeqCst) != 555 {
            assert!(wl.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(5));
        }

        // Drop frame #2 completely (small payload < 650B + drop retransmits) while frame #3 (900B) arrives!
        blackhole_retrans.store(true, Ordering::SeqCst);
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 0,
                    captured_us: 17_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: 0,
                    dirty_pct: 5,
                },
                &vec![0x22u8; 400],
            )
            .unwrap();
        thread::sleep(Duration::from_millis(5));
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 0,
                    captured_us: 33_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: 0,
                    dirty_pct: 15,
                },
                &vec![0x33u8; 900],
            )
            .unwrap();

        // After 60ms frame deadline expires, receiver sends RECOVERY_EXPIRED -> sender MUST ask for LTR refresh (NOT IDR)!
        let w_ltr = Instant::now();
        loop {
            let adv = sender.query_encoder_advice(50).unwrap();
            if adv.request_ltr_refresh {
                assert!(!adv.request_keyframe, "wire expiry with acked LTR must prefer LTR-P over IDR");
                assert_eq!(adv.acked_ltr_token, 555);
                break;
            }
            assert!(w_ltr.elapsed() < Duration::from_secs(2), "wire expiry LTR refresh timed out");
            thread::sleep(Duration::from_millis(5));
        }

        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();
    }

    #[test]
    fn out_of_order_multichunk_control_messages_deliver_in_strict_order() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        // Proxy drops the very first PKT_CONTROL packet (chunk 0 of multi-chunk msg #1) once,
        // so single-chunk msg #2 completes BEFORE msg #1 finishes via retransmit!
        let proxy = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy.set_nonblocking(true).unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();
        let dropped_first_ctrl = Arc::new(AtomicBool::new(false));
        let dfc = dropped_first_ctrl.clone();
        let proxy_run = Arc::new(AtomicBool::new(true));
        let pr = proxy_run.clone();
        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while pr.load(Ordering::Relaxed) {
                match proxy.recv_from(&mut buf) {
                    Ok((n, src)) => {
                        let dst = if src == sender_addr { recv_addr } else { sender_addr };
                        if src == sender_addr
                            && n >= 20
                            && buf[5] == PKT_CONTROL
                            && !dfc.swap(true, Ordering::SeqCst)
                        {
                            continue; // Drop chunk 0 of msg #1!
                        }
                        let _ = proxy.send_to(&buf[..n], dst);
                    }
                    Err(_) => thread::sleep(Duration::from_micros(200)),
                }
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        let raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();
        let proxied_answer = raw_answer.replace(
            &format!("127.0.0.1:{}", receiver.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        sender.sender_accept_answer_json(&proxied_answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // msg #1 is 3 chunks (~3200 bytes), msg #2 is 1 chunk (16 bytes).
        let msg1: Vec<u8> = (0..3200usize).map(|i| ((i * 13 + 7) & 0xff) as u8).collect();
        let msg2: Vec<u8> = b"cursor-shape-two".to_vec();
        sender.send_control(&msg1).unwrap();
        sender.send_control(&msg2).unwrap();

        let w = Instant::now();
        while recv_cb.controls.lock().unwrap().len() < 2 {
            assert!(
                w.elapsed() < Duration::from_secs(2),
                "control msg #1 dropped or stuck! delivered={}",
                recv_cb.controls.lock().unwrap().len()
            );
            thread::sleep(Duration::from_millis(5));
        }
        let delivered = recv_cb.controls.lock().unwrap();
        assert_eq!(delivered[0], msg1, "msg #1 must arrive BEFORE msg #2 despite chunk 0 drop");
        assert_eq!(delivered[1], msg2);

        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();
    }

    #[test]
    fn real_udp_fragmented_pcm16_3848_and_8192_audio_end_to_end() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Edge bounds: empty and > MAX_AUDIO_PAYLOAD_BYTES must be rejected cleanly.
        assert!(sender.send_audio(0, Vec::new()).is_err());
        assert!(sender.send_audio(0, vec![0u8; MAX_AUDIO_PAYLOAD_BYTES + 1]).is_err());

        // 1. Exact 3848-byte ScreenAudioPacket PCM16 frame (8-byte header + 3840 bytes 48kHz stereo PCM16).
        let mut pcm16_3848 = Vec::with_capacity(3848);
        pcm16_3848.extend_from_slice(&[1, 2, 0, 1, 0, 0, 0, 20]);
        for i in 0..3840usize {
            pcm16_3848.push(((i * 31 + 7) & 0xff) as u8);
        }
        assert_eq!(pcm16_3848.len(), 3848);

        // 2. Large 8192-byte audio payload across 7 MTU-safe datagrams.
        let large_8192: Vec<u8> = (0..8192usize).map(|i| ((i * 53 + 11) & 0xff) as u8).collect();

        // 3. Single-datagram Opus-sized packet (160 bytes) + fragmented mic PCM16 packet (1928 bytes).
        let opus_160: Vec<u8> = (0..160usize).map(|i| ((i * 7 + 1) & 0xff) as u8).collect();
        let mic_1928: Vec<u8> = (0..1928usize).map(|i| ((i * 19 + 5) & 0xff) as u8).collect();

        sender.send_audio(0, pcm16_3848.clone()).unwrap();
        sender.send_audio(0, large_8192.clone()).unwrap();
        sender.send_audio(0, opus_160.clone()).unwrap();
        receiver.send_audio(1, mic_1928.clone()).unwrap();

        let w = Instant::now();
        while recv_cb.audio.lock().unwrap().len() < 3 || sender_cb.audio.lock().unwrap().is_empty()
        {
            assert!(
                w.elapsed() < Duration::from_secs(2),
                "fragmented audio timed out: recv={}, sender={}",
                recv_cb.audio.lock().unwrap().len(),
                sender_cb.audio.lock().unwrap().len()
            );
            thread::sleep(Duration::from_millis(3));
        }

        let got_recv = recv_cb.audio.lock().unwrap();
        assert_eq!(got_recv[0], (0, pcm16_3848));
        assert_eq!(got_recv[1], (0, large_8192));
        assert_eq!(got_recv[2], (0, opus_160));
        let got_sender = sender_cb.audio.lock().unwrap();
        assert_eq!(got_sender[0], (1, mic_1928));
        assert_eq!(receiver.shared.lock().unwrap().audio_rx_pending.len(), 0);
        assert_eq!(sender.shared.lock().unwrap().audio_rx_pending.len(), 0);
    }

    #[test]
    fn fragmented_audio_drops_stale_incomplete_sequences_cleanly() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        // Proxy holds fragment #2 of the first fragmented audio packet so seq 1 stays incomplete,
        // then releases that stale fragment AFTER seq #7 completes to verify it does not resurrect
        // a zombie reassembly entry in audio_rx_pending.
        let proxy = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy.set_nonblocking(true).unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();
        let proxy_run = Arc::new(AtomicBool::new(true));
        let release_stale = Arc::new(AtomicBool::new(false));
        let pr = proxy_run.clone();
        let rs = release_stale.clone();
        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            let mut audio_seen = 0u32;
            let mut held_stale: Option<Vec<u8>> = None;
            while pr.load(Ordering::Relaxed) {
                if rs.load(Ordering::SeqCst) {
                    if let Some(pkt) = held_stale.take() {
                        let _ = proxy.send_to(&pkt, recv_addr);
                    }
                }
                match proxy.recv_from(&mut buf) {
                    Ok((n, src)) => {
                        let dst = if src == sender_addr { recv_addr } else { sender_addr };
                        if src == sender_addr && n >= 20 && buf[5] == PKT_AUDIO {
                            audio_seen += 1;
                            if audio_seen == 2 {
                                held_stale = Some(buf[..n].to_vec());
                                continue; // Hold 2nd fragment of audio seq #1
                            }
                        }
                        let _ = proxy.send_to(&buf[..n], dst);
                    }
                    Err(_) => thread::sleep(Duration::from_micros(200)),
                }
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        let raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();
        let proxied_answer = raw_answer.replace(
            &format!("127.0.0.1:{}", receiver.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        sender.sender_accept_answer_json(&proxied_answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Send 7 consecutive 3848-byte PCM16 audio frames: #1 loses a fragment, #2..#7 must all complete,
        // and incomplete #1 must be pruned once #6 arrives (diff > 4).
        let mut expected = Vec::new();
        for seq in 1..=7u8 {
            let mut frame = vec![seq; 3848];
            frame[0] = 1;
            frame[1] = 2;
            frame[3] = seq;
            if seq >= 2 {
                expected.push(frame.clone());
            }
            sender.send_audio(0, frame).unwrap();
            thread::sleep(Duration::from_millis(8));
        }

        let w = Instant::now();
        while recv_cb.audio.lock().unwrap().len() < 6 {
            assert!(
                w.elapsed() < Duration::from_secs(2),
                "subsequent audio frames stalled after dropped fragment: got {}",
                recv_cb.audio.lock().unwrap().len()
            );
            thread::sleep(Duration::from_millis(3));
        }

        let delivered: Vec<Vec<u8>> = recv_cb
            .audio
            .lock()
            .unwrap()
            .iter()
            .map(|(_, data)| data.clone())
            .collect();
        assert_eq!(delivered, expected);
        assert_eq!(
            receiver.shared.lock().unwrap().audio_rx_pending.len(),
            0,
            "stale incomplete audio seq #1 must be pruned cleanly"
        );

        // Now deliver the delayed fragment of seq #1 after seq #7: it must be ignored without
        // resurrecting a stale reassembly entry.
        release_stale.store(true, Ordering::SeqCst);
        thread::sleep(Duration::from_millis(30));
        assert_eq!(
            receiver.shared.lock().unwrap().audio_rx_pending.len(),
            0,
            "delayed fragment of already-expired audio seq #1 must not resurrect pending map"
        );
        assert_eq!(recv_cb.audio.lock().unwrap().len(), 6);

        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();
    }

    #[test]
    fn unsent_paced_shards_are_never_nack_amplified() {
        let sender_id = IdentityKeys::generate();
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id,
                expected_peer_sign_public: None,
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            Arc::new(TestCallbacks::default()),
        )
        .unwrap();
        {
            let mut s = sender.shared.lock().unwrap();
            s.cc.on_handshake_rtt(10_000, 100_000);
            let make_shard = |idx: u8| VideoShard {
                meta: VideoFrameMeta {
                    frame_id: 1,
                    ref_frame_id: 0,
                    ltr_token: 0,
                    captured_us: 100_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 1,
                    flags: FRAME_FLAG_KEY,
                    dirty_pct: 100,
                },
                send_us: 0,
                frame_bytes: 3000,
                stripe_id: 0,
                total_stripes: 1,
                stripe_data_shards: 3,
                stripe_parity_shards: 0,
                shard_in_stripe: idx,
                prev_frame_total_stripes: 0,
                shard_len: 1000,
                payload: vec![idx; 1000],
            };
            let mut shards = HashMap::new();
            shards.insert(
                (0, 0),
                CachedShard {
                    shard: make_shard(0),
                    first_tx_us: 100_000,
                    last_retransmit_us: 0,
                },
            );
            shards.insert(
                (0, 1),
                CachedShard {
                    shard: make_shard(1),
                    first_tx_us: 118_000,
                    last_retransmit_us: 0,
                },
            );
            shards.insert(
                (0, 2),
                CachedShard {
                    shard: make_shard(2),
                    first_tx_us: 0, // still sitting unsent in paced_shards!
                    last_retransmit_us: 0,
                },
            );
            s.retransmit_cache.push_back((
                1,
                CachedFrameShards {
                    created_us: 100_000,
                    shards,
                },
            ));

            let nacks = [NackEntry {
                frame_id: 1,
                stripe_id: 0,
                missing_mask: 0b111,
            }];
            s.queue_nack_retransmits(&nacks, 120_000);
            let queued: Vec<u8> = s.urgent_shards.iter().map(|sh| sh.shard_in_stripe).collect();
            assert_eq!(queued, vec![0], "only shard 0 (>1 RTT since tx) may be retransmitted");
            assert_eq!(s.nack_retransmits, 1);

            // Immediate duplicate NACK 1 ms later must be suppressed by 1-RTT cooldown!
            s.urgent_shards.clear();
            s.queue_nack_retransmits(&nacks, 121_000);
            assert!(s.urgent_shards.is_empty(), "duplicate NACK inside 1 RTT must be suppressed");
            assert_eq!(s.nack_retransmits, 1);
        }
    }

    #[test]
    fn path_table_lan_beats_tailscale_and_late_hole_punch_never_hijacks() {
        let lan: SocketAddr = "192.168.1.16:50000".parse().unwrap();
        let tailscale: SocketAddr = "100.121.94.123:50000".parse().unwrap();
        let tailscale_v6: SocketAddr = "[fd7a:115c:a1e0::1]:50000".parse().unwrap();
        let wan: SocketAddr = "203.0.113.55:50000".parse().unwrap();

        assert!(classify_peer_addr(lan).0 && !classify_peer_addr(lan).1);
        assert!(!classify_peer_addr(tailscale).0 && classify_peer_addr(tailscale).1);
        assert!(!classify_peer_addr(tailscale_v6).0 && classify_peer_addr(tailscale_v6).1);
        assert!(!classify_peer_addr(wan).0 && !classify_peer_addr(wan).1);

        let mut table = PathTable::default();
        table.add_candidate(tailscale);
        table.add_candidate(lan);
        table.add_candidate(wan);

        // LAN arrives first (t=5ms) and becomes active!
        assert_eq!(table.on_rtt(lan, 6_500, 5_000), Some(lan));
        assert_eq!(table.active_addr(), Some(lan));

        // Late-arriving Tailscale hole-punch arrives at t=25ms -> MUST NEVER hijack active LAN!
        assert_eq!(table.on_rx(tailscale, 25_000), None);
        assert_eq!(table.on_rtt(tailscale, 18_000, 30_000), None);
        assert_eq!(table.active_addr(), Some(lan), "Tailscale MUST NOT hijack active RFC1918 LAN!");

        // Even a Wi-Fi scan jitter spike on LAN (srtt rises to 30ms while min_rtt=6.5ms) keeps LAN!
        assert_eq!(table.on_rtt(lan, 55_000, 50_000), None);
        assert_eq!(table.on_rtt(tailscale, 12_000, 600_000), None);
        assert_eq!(table.active_addr(), Some(lan));

        // Now test starting on Tailscale (e.g. LAN dropped during handshake), then roaming back to LAN!
        let mut roam = PathTable::default();
        roam.add_candidate(tailscale);
        roam.add_candidate(lan);
        assert_eq!(roam.on_rtt(tailscale, 30_000, 10_000), Some(tailscale));
        assert_eq!(roam.active_addr(), Some(tailscale));
        // 3s probe returns LAN RTT = 7ms -> MUST roam immediately back to LAN!
        assert_eq!(roam.on_rtt(lan, 7_000, 3_010_000), Some(lan));
        assert_eq!(roam.active_addr(), Some(lan));

        // Failover: if LAN goes completely silent for >= 2.5s while Tailscale stays alive, fail over cleanly!
        assert_eq!(roam.on_rtt(tailscale, 25_000, 5_700_000), Some(tailscale));
        assert_eq!(roam.active_addr(), Some(tailscale));

        // Same-tier hysteresis: two LAN paths (eth 1.5ms vs wifi 8ms) respect 3.0s hold & >=5ms delta.
        let lan2: SocketAddr = "192.168.1.99:50000".parse().unwrap();
        let mut same = PathTable::default();
        assert_eq!(same.on_rtt(lan, 8_000, 100_000), Some(lan));
        // Unmeasured packet on lan2 must not hijack.
        assert_eq!(same.on_rx(lan2, 110_000), None);
        // Faster RTT on lan2 within 3.0s hold must wait (keep `lan` fresh so this tests hold, not failover).
        assert_eq!(same.on_rtt(lan2, 1_500, 700_000), None);
        assert_eq!(same.on_rtt(lan, 8_000, 2_000_000), None);
        // After 3.0s hold with 6.5ms improvement (>= 5ms), switches cleanly!
        assert_eq!(same.on_rtt(lan2, 1_500, 3_200_000), Some(lan2));
        assert_eq!(same.active_addr(), Some(lan2));
    }

    #[test]
    fn sender_computes_handshake_rtt_and_sets_is_lan_before_frame_one() {
        struct LanCheckCb {
            connected: AtomicBool,
            connected_is_lan: AtomicBool,
            connected_rtt: AtomicU32,
        }
        impl EngineCallbacks for LanCheckCb {
            fn on_state_changed(&self, state: TransportState, rtt_us: u32, is_lan: bool) {
                if state == TransportState::Connected {
                    self.connected_is_lan.store(is_lan, Ordering::SeqCst);
                    self.connected_rtt.store(rtt_us, Ordering::SeqCst);
                    self.connected.store(true, Ordering::SeqCst);
                }
            }
        }

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let s_cb = Arc::new(LanCheckCb {
            connected: AtomicBool::new(false),
            connected_is_lan: AtomicBool::new(false),
            connected_rtt: AtomicU32::new(0),
        });
        let r_cb = Arc::new(LanCheckCb {
            connected: AtomicBool::new(false),
            connected_is_lan: AtomicBool::new(false),
            connected_rtt: AtomicU32::new(0),
        });

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            s_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            r_cb.clone(),
        )
        .unwrap();

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        let t0 = Instant::now();
        while !(s_cb.connected.load(Ordering::SeqCst) && r_cb.connected.load(Ordering::SeqCst)) {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // BEFORE sending frame #1, Sender MUST already report connectedIsLan=true and LAN fast-start bitrate!
        assert!(
            s_cb.connected_is_lan.load(Ordering::SeqCst),
            "Sender MUST report connected_is_lan=true on LAN handshake!"
        );
        assert!(r_cb.connected_is_lan.load(Ordering::SeqCst));
        let st = sender.stats().unwrap();
        assert!(st.is_lan);
        assert!(st.rtt_us > 0);
        assert!(
            st.target_bitrate_bps >= 16_000_000,
            "Sender must LAN fast-start BEFORE frame #1, got {}",
            st.target_bitrate_bps
        );
    }

    #[test]
    fn rx_loss_tracker_ignores_1_5_pct_wan_reordering_and_detects_real_drops() {
        let mut tracker = RxLossTracker::default();
        tracker.reset_at(1);

        // Deliver 1000 packets with 1.5% out-of-order (swapped 3 packets ahead / 1.5ms apart)
        // on a 36ms WAN link -> MUST report ZERO phantom loss!
        let mut seqs: Vec<u64> = (2..=1001).collect();
        for i in (10..990).step_by(65) {
            seqs.swap(i, i + 3);
        }
        let mut total_lost = 0u32;
        let mut total_recv = 0u32;
        for (idx, seq) in seqs.into_iter().enumerate() {
            let now_us = 100_000 + (idx as u64) * 400; // 2500 pkt/s (~25 Mbps)
            tracker.on_packet(seq, now_us);
            if idx % 37 == 36 {
                let (l, r) = tracker.take_window(now_us, 36_000);
                total_lost += l;
                total_recv += r;
            }
        }
        let (l, r) = tracker.take_window(100_000 + 1000 * 400 + 20_000, 36_000);
        total_lost += l;
        total_recv += r;
        assert_eq!(total_lost, 0, "1.5% WAN OOO must NOT trigger phantom loss!");
        assert_eq!(total_recv, 1000);

        // Now drop 5 real packets (1010..1015) and advance > 16 packets & > 15ms: MUST detect exact 5 lost!
        for seq in 1002..=1040u64 {
            if (1010..1015).contains(&seq) {
                continue;
            }
            let now_us = 1_000_000 + (seq - 1002) * 500;
            tracker.on_packet(seq, now_us);
        }
        let (real_lost, real_recv) = tracker.take_window(1_050_000, 36_000);
        assert_eq!(real_lost, 5, "real drops must be reported accurately");
        assert_eq!(real_recv, 34);
    }

    #[test]
    fn inflight_idr_suppresses_stacking_and_delta_admit_and_scales_wan_deadline() {
        // Reproduces #74 P0-2:
        // 1. While an independent recovery frame (IDR) is draining in `paced_shards`,
        //    `query_encoder_advice` suppresses duplicate `request_keyframe`/`request_ltr_refresh`
        //    AND refuses delta frame admission (`admit_frame == false`, even after 10 calls!).
        // 2. On a constrained 5 Mbps WAN link, a 200 KB IDR gets a serialization-scaled deadline
        //    (>500ms) so it never expires half-sent in `paced_shards`.
        // 3. If a newer superseding IDR IS submitted anyway, `paced_shards` holds AT MOST ONE
        //    independent frame (evicting both older deltas AND the superseded IDR — zero stacking!).
        let sender_id = IdentityKeys::generate();
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: sender_id,
                expected_peer_sign_public: None,
                cc: CcConfig {
                    initial_bitrate_bps: 4_000_000,
                    min_bitrate_bps: 350_000,
                    max_bitrate_bps: 25_000_000,
                    max_queue_ms: 60.0,
                },
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            Arc::new(TestCallbacks::default()),
        )
        .unwrap();

        {
            let mut s = sender.shared.lock().unwrap();
            s.state = TransportState::Connected;
            s.cc.on_handshake_rtt(40_000, 100_000); // 40ms WAN, pacing ~5 Mbps
            // Peer absent so io_loop does not drain paced_shards during this structural check.
        }
        let idr_meta = VideoFrameMeta {
            frame_id: 0,
            ref_frame_id: 0,
            ltr_token: 1,
            captured_us: 1_000,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags: FRAME_FLAG_KEY,
            dirty_pct: 100,
        };
        let fid1 = sender.send_video_frame(idr_meta, &vec![0x11; 200_000]).unwrap();

        // Check serialization-scaled deadline for 200 KB @ 5 Mbps pacing (>500ms, <=2000ms).
        {
            let s = sender.shared.lock().unwrap();
            let now = s.now_us();
            let front_dl = s.paced_shards.front().unwrap().deadline_us;
            let remaining = front_dl.saturating_sub(now);
            assert!(
                remaining > 550_000 && remaining <= 2_000_000,
                "200KB WAN IDR deadline must scale with serialization time (>550ms), got {}us",
                remaining
            );
        }

        // While IDR #1 is draining, repeated `query_encoder_advice` MUST refuse delta frames
        // AND suppress duplicate recovery requests!
        {
            let mut s = sender.shared.lock().unwrap();
            s.ltr.on_recovery_request(0, 0, RECOVERY_EXPIRED);
        }
        for _ in 0..10 {
            let adv = sender.query_encoder_advice(50).unwrap();
            assert!(!adv.admit_frame, "must NEVER force-admit delta frames while IDR is draining");
            assert!(!adv.request_keyframe, "must suppress duplicate IDR while IDR is draining");
            assert!(!adv.request_ltr_refresh, "must suppress LTR-P while IDR is draining");
        }

        // Sending a superseding IDR #2 must evict IDR #1 so AT MOST ONE independent frame is queued.
        let fid2 = sender.send_video_frame(idr_meta, &vec![0x33; 12_000]).unwrap();
        let s = sender.shared.lock().unwrap();
        let has_idr1 = s.paced_shards.iter().any(|q| q.shard.meta.frame_id == fid1);
        let has_idr2 = s.paced_shards.iter().any(|q| q.shard.meta.frame_id == fid2);
        assert!(!has_idr1, "superseded IDR #1 must be evicted — never stack two IDRs in paced_shards");
        assert!(has_idr2, "superseding IDR #2 must be the sole queued independent frame");
    }

    #[test]
    fn real_udp_stun_binding_discovery_appends_reflexive_endpoint() {
        // Local mock RFC 5389 STUN server returning synthetic public IPv4 198.51.100.77:49152.
        let stun_srv = UdpSocket::bind("127.0.0.1:0").unwrap();
        stun_srv.set_nonblocking(true).unwrap();
        let stun_port = stun_srv.local_addr().unwrap().port();
        let mock_public: SocketAddr = "198.51.100.77:49152".parse().unwrap();
        let run = Arc::new(AtomicBool::new(true));
        let run_c = run.clone();
        let srv_handle = thread::spawn(move || {
            let mut buf = [0u8; 512];
            while run_c.load(Ordering::Relaxed) {
                match stun_srv.recv_from(&mut buf) {
                    Ok((n, src)) if n >= 20 && stun::is_stun_packet(&buf[..n]) => {
                        let mut tx_id = [0u8; 12];
                        tx_id.copy_from_slice(&buf[8..20]);
                        let resp = stun::build_xor_mapped_response(&tx_id, mock_public);
                        let _ = stun_srv.send_to(&resp, src);
                    }
                    _ => thread::sleep(Duration::from_millis(1)),
                }
            }
        });

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some(format!("127.0.0.1:{stun_port}")),
                identity: IdentityKeys::generate(),
                expected_peer_sign_public: None,
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            Arc::new(TestCallbacks::default()),
        )
        .unwrap();

        let offer_json = sender.sender_local_offer_json().unwrap();
        assert!(
            offer_json.contains("198.51.100.77:49152"),
            "offer JSON must include STUN-discovered reflexive endpoint, got: {offer_json}"
        );

        run.store(false, Ordering::SeqCst);
        let _ = srv_handle.join();
    }

    #[test]
    fn dual_stack_socket_handles_ipv4_and_ipv6_traffic() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let s_cb = Arc::new(TestCallbacks::default());
        let r_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "0.0.0.0:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            s_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "0.0.0.0:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            r_cb.clone(),
        )
        .unwrap();

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        let t0 = Instant::now();
        while !(s_cb.connected.load(Ordering::SeqCst) && r_cb.connected.load(Ordering::SeqCst)) {
            assert!(t0.elapsed() < Duration::from_secs(2), "dual-stack handshake timed out");
            thread::sleep(Duration::from_millis(2));
        }

        let data = vec![0x99u8; 16_000];
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 1,
                    captured_us: 1_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: FRAME_FLAG_KEY,
                    dirty_pct: 100,
                },
                &data,
            )
            .unwrap();
        let w = Instant::now();
        while r_cb.frames.lock().unwrap().is_empty() {
            assert!(w.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(r_cb.frames.lock().unwrap()[0].1, data);
    }

    #[test]
    fn constrained_5_5_mbps_wan_delivers_over_95_pct_frames_without_death_spiral() {
        // Reproduces #14 Scenario 08 (5.5 Mbps constrained WAN uplink, 36ms RTT, 1.5% OOO):
        // Previously collapsed to 2/603 frames (99.7% freeze!).
        // Now must sustain steady 60fps delivery (>95% of encoded frames) with FEC <= 25% and zero freeze!
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig {
                    initial_bitrate_bps: 6_000_000,
                    min_bitrate_bps: 350_000,
                    max_bitrate_bps: 25_000_000,
                    max_queue_ms: 60.0,
                },
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        // Real UDP WAN shaper: 5.5 Mbps token-bucket uplink (sender->receiver), 36ms RTT (18ms one-way),
        // 1.5% out-of-order jitter (1-2ms swap), 64KB router buffer (tail-drop on overflow).
        let proxy = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy.set_nonblocking(true).unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();
        let proxy_run = Arc::new(AtomicBool::new(true));
        let pr = proxy_run.clone();
        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            let mut in_flight: Vec<(Instant, SocketAddr, Vec<u8>)> = Vec::new();
            let mut uplink_busy_until = Instant::now();
            let mut pkt_idx = 0u64;
            let rate_bytes_per_sec = 5_500_000.0 / 8.0; // exact 5.5 Mbps
            let max_router_q = Duration::from_millis(85);
            while pr.load(Ordering::Relaxed) {
                let now = Instant::now();
                for _ in 0..64 {
                    match proxy.recv_from(&mut buf) {
                        Ok((n, src)) => {
                            let dst = if src == sender_addr { recv_addr } else { sender_addr };
                            if src == sender_addr {
                                pkt_idx += 1;
                                let ser_us = ((n as f64) * 1_000_000.0 / rate_bytes_per_sec) as u64;
                                let start_tx = uplink_busy_until.max(now);
                                if start_tx.saturating_duration_since(now) > max_router_q {
                                    // Router buffer overflow tail-drop!
                                    continue;
                                }
                                uplink_busy_until = start_tx + Duration::from_micros(ser_us);
                                // 18ms one-way propagation + occasional 1.5% 2ms OOO reorder.
                                let extra_ooo = if pkt_idx % 67 == 0 { 2 } else { 0 };
                                let deliver_at =
                                    uplink_busy_until + Duration::from_millis(18 + extra_ooo);
                                in_flight.push((deliver_at, dst, buf[..n].to_vec()));
                            } else {
                                // Return path: 18ms propagation.
                                in_flight.push((
                                    now + Duration::from_millis(18),
                                    dst,
                                    buf[..n].to_vec(),
                                ));
                            }
                        }
                        Err(_) => break,
                    }
                }
                let now2 = Instant::now();
                let mut i = 0usize;
                while i < in_flight.len() {
                    if in_flight[i].0 <= now2 {
                        let (_, dst, pkt) = in_flight.swap_remove(i);
                        let _ = proxy.send_to(&pkt, dst);
                    } else {
                        i += 1;
                    }
                }
                thread::sleep(Duration::from_micros(300));
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        let raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();
        let proxied_answer = raw_answer.replace(
            &format!("127.0.0.1:{}", receiver.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        sender.sender_accept_answer_json(&proxied_answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(3), "WAN handshake timed out");
            thread::sleep(Duration::from_millis(3));
        }

        // Simulate 120 frames at 60fps (~2.0s) adapting frame bytes to CC's target_bitrate_bps!
        let mut sent_frames = 0u32;
        let mut ltr_seq = 1u32;
        let mut acked_count = 0usize;
        for f in 0..120u32 {
            let adv = sender.query_encoder_advice(40).unwrap();
            assert!(
                adv.fec_overhead_pct <= 25,
                "FEC overhead must stay <= 25% on constrained WAN, got {}%",
                adv.fec_overhead_pct
            );
            // Acknowledge decoded frames on receiver just like real VideoToolbox decode callback.
            {
                let frames = recv_cb.frames.lock().unwrap();
                while acked_count < frames.len() {
                    let m = frames[acked_count].0;
                    let _ = receiver.notify_frame_decoded(m.frame_id, m.ltr_token, true);
                    acked_count += 1;
                }
            }
            if !adv.admit_frame && !adv.request_keyframe && !adv.request_ltr_refresh {
                thread::sleep(Duration::from_millis(16));
                continue;
            }
            let (flags, size, token) = if adv.request_keyframe || f == 0 {
                ltr_seq += 1;
                let sz = (adv.keyframe_budget_bytes as usize).clamp(32_000, 75_000);
                (
                    FRAME_FLAG_KEY | crate::protocol::FRAME_FLAG_LTR_MARK,
                    sz,
                    ltr_seq,
                )
            } else if adv.request_ltr_refresh {
                let sz = ((adv.target_bitrate_bps as usize) / 8 / 30).clamp(8_000, 28_000);
                (FRAME_FLAG_LTR_REFRESH, sz, adv.acked_ltr_token)
            } else {
                // Realistic 60fps P-frame sized to CC's target_bitrate_bps!
                let sz = ((adv.target_bitrate_bps as usize) / 8 / 60).clamp(2_000, 14_000);
                (0, sz, 0)
            };
            let payload = vec![(f & 0xff) as u8; size];
            sender
                .send_video_frame(
                    VideoFrameMeta {
                        frame_id: 0,
                        ref_frame_id: 0,
                        ltr_token: token,
                        captured_us: f as u64 * 16_666,
                        width: 1920,
                        height: 1080,
                        codec: 2,
                        chroma: 0,
                        flags,
                        dirty_pct: 40,
                    },
                    &payload,
                )
                .unwrap();
            sent_frames += 1;
            thread::sleep(Duration::from_millis(16));
        }

        // Allow tail frames in 36ms WAN pipe to arrive.
        thread::sleep(Duration::from_millis(250));
        let delivered = recv_cb.frames.lock().unwrap().len() as u32;
        let st = sender.stats().unwrap();
        let ratio = (delivered as f64) / (sent_frames.max(1) as f64);

        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();

        assert!(
            sent_frames >= 90,
            "5.5 Mbps WAN should admit steady 60fps without lockout: sent={sent_frames}"
        );
        assert!(
            ratio >= 0.95,
            "5.5 Mbps WAN must deliver >95% of frames without death spiral! delivered={delivered}/{sent_frames} ({:.1}%), target_bps={}, fec={}%",
            ratio * 100.0,
            st.target_bitrate_bps,
            st.fec_overhead_pct
        );
        assert!(
            st.fec_overhead_pct <= 25,
            "FEC overhead exceeded 25%: {}%",
            st.fec_overhead_pct
        );
    }

    #[test]
    fn rx_loss_tracker_ignores_probe_seq_in_reset_at() {
        let mut rx = RxLossTracker::default();
        // Calling reset_at with a probe-namespace seq (`>= 1<<62`) must NEVER blind active seqs!
        rx.reset_at(crate::crypto::PROBE_SEQ_BASE + 7);
        assert!(!rx.initialized);
        assert_eq!(rx.committed_seq, 0);
        assert_eq!(rx.highest_seq, 0);

        // Active seqs 1..=25 (seq 1 sets baseline, seq 3 dropped -> 23 received, 1 lost).
        for seq in 1..=25u64 {
            if seq == 3 {
                continue;
            }
            rx.on_packet(seq, 100_000 + seq * 500);
        }
        let (lost, recvd) = rx.take_window(200_000, 10_000);
        assert_eq!(lost, 1, "active seq 3 drop must be detected after probe-seq reset_at");
        assert_eq!(recvd, 23);
    }

    #[test]
    fn v2_sender_hole_punch_connects_cleanly_to_legacy_single_replay_window_peer() {
        // Reproduces #57 Item 1: Sender sends pre-connect NAT hole-punch BEFORE receiving HELLO
        // from a legacy v0.10.153 receiver with a single ReplayWindow. Every pre-connect punch
        // MUST stay in active seq space (< PROBE_SEQ_BASE) so legacy ReplayWindow is never bumped to 1<<62!
        let sender_id = IdentityKeys::generate();
        let legacy_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                identity: sender_id,
                expected_peer_sign_public: Some(legacy_id.sign_public),
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                frame_deadline_ms: 150,
                handshake_timeout_ms: 2500,
                cc: CcConfig::default(),
                stun_servers: Some("off".to_string()),
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();

        let offer_json = sender.sender_local_offer_json().unwrap();
        let offer = NativeOfferTicket::from_json(&offer_json).unwrap();
        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();

        // Bind a raw UDP socket simulating a legacy v0.10.153 receiver.
        let legacy_sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        legacy_sock
            .set_read_timeout(Some(Duration::from_millis(800)))
            .unwrap();
        let legacy_port = legacy_sock.local_addr().unwrap().port();
        let legacy_eph = EphemeralX25519::generate();

        let sign_msg = answer_sign_message(
            offer.session_id,
            &legacy_id.box_public,
            &legacy_eph.public,
            &offer.ephemeral_key,
        );
        let answer = NativeAnswerTicket {
            version: 1,
            session_id: offer.session_id,
            endpoints: vec![format!("127.0.0.1:{legacy_port}")],
            sign_key: legacy_id.sign_public,
            box_key: legacy_id.box_public,
            ephemeral_key: legacy_eph.public,
            signature: legacy_id.sign(&sign_msg),
            supports_hevc: true,
            supports_yuv444: false,
            supports_ltr: true,
        };
        let answer_json = answer.to_json();

        // Derive the legacy receiver's single-ReplayWindow cipher.
        let sender_box = offer.box_key;
        let sender_eph = offer.ephemeral_key;
        let sender_sign = offer.sign_key;
        let mat = derive_session_keys(
            true,
            offer.session_id,
            &legacy_id,
            &legacy_eph,
            &sender_box,
            &sender_eph,
        )
        .unwrap();
        let mut legacy_cipher = PacketCipher::new(offer.session_id, &mat);

        // Give Sender the answer BEFORE legacy receiver sends HELLO -> triggers Sender NAT hole-punch!
        sender.sender_accept_answer_json(&answer_json).unwrap();

        let mut buf = [0u8; 2048];
        let mut plain = Vec::new();
        let (n, _from) = legacy_sock
            .recv_from(&mut buf)
            .expect("legacy receiver must receive Sender pre-connect hole-punch");
        let punch_hdr = legacy_cipher
            .open_into(&buf[..n], &mut plain)
            .expect("legacy receiver must decrypt hole-punch cleanly");
        assert_eq!(punch_hdr.pkt_type, PKT_KEEPALIVE);
        assert!(
            !PacketCipher::is_probe_seq(punch_hdr.packet_seq),
            "pre-connect hole-punch to unknown/legacy peer MUST NOT use probe_seq >= 1<<62 (got {})",
            punch_hdr.packet_seq
        );

        // Now legacy receiver sends a legacy PKT_HELLO (flags WITHOUT HELLO_FLAG_V2_EXT!).
        let mut hello = Vec::with_capacity(PACKET_HEADER_LEN + 168);
        let mut hdr_bytes = [0u8; PACKET_HEADER_LEN];
        PacketHeader {
            pkt_type: PKT_HELLO,
            flags: 0x05, // hevc + ltr, NO HELLO_FLAG_V2_EXT
            session_id: offer.session_id,
            packet_seq: 0,
        }
        .write_to(&mut hdr_bytes);
        hello.extend_from_slice(&hdr_bytes);
        hello.extend_from_slice(&legacy_id.sign_public);
        hello.extend_from_slice(&legacy_id.box_public);
        hello.extend_from_slice(&legacy_eph.public);
        hello.extend_from_slice(&1_000u64.to_be_bytes());
        let hello_sig_msg = hello_sign_message(
            offer.session_id,
            &sender_sign,
            &sender_eph,
            &legacy_id.box_public,
            &legacy_eph.public,
            1_000,
        );
        hello.extend_from_slice(&legacy_id.sign(&hello_sig_msg));
        legacy_sock.send_to(&hello, sender_addr).unwrap();

        // Legacy receiver must receive PKT_HELLO_ACK without Replay rejection!
        let mut got_hello_ack = false;
        let t0 = Instant::now();
        while !got_hello_ack && t0.elapsed() < Duration::from_secs(2) {
            if let Ok((rn, _)) = legacy_sock.recv_from(&mut buf) {
                let h = legacy_cipher
                    .open_into(&buf[..rn], &mut plain)
                    .expect("legacy peer must never hit CryptoError::Replay after hole-punch");
                assert!(!PacketCipher::is_probe_seq(h.packet_seq));
                if h.pkt_type == PKT_HELLO_ACK {
                    got_hello_ack = true;
                }
            }
        }
        assert!(got_hello_ack, "legacy receiver must receive PKT_HELLO_ACK cleanly");
        assert!(sender_cb.connected.load(Ordering::SeqCst), "Sender must connect to legacy receiver");

        // Send a video keyframe and verify legacy receiver decrypts every shard with zero Replay errors.
        let payload = vec![0x5a; 8_000];
        sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 1,
                    captured_us: 10_000,
                    width: 1280,
                    height: 720,
                    codec: 2,
                    chroma: 0,
                    flags: FRAME_FLAG_KEY,
                    dirty_pct: 100,
                },
                &payload,
            )
            .unwrap();
        let mut video_shards_seen = 0usize;
        let t1 = Instant::now();
        while video_shards_seen < 4 && t1.elapsed() < Duration::from_secs(2) {
            if let Ok((rn, _)) = legacy_sock.recv_from(&mut buf) {
                let h = legacy_cipher
                    .open_into(&buf[..rn], &mut plain)
                    .expect("video shard must decrypt cleanly on legacy single-ReplayWindow peer");
                assert!(!PacketCipher::is_probe_seq(h.packet_seq));
                if h.pkt_type == PKT_VIDEO_SHARD {
                    video_shards_seen += 1;
                }
            }
        }
        assert!(video_shards_seen >= 4, "legacy receiver must receive decrypted video shards");
    }

    #[test]
    fn dropped_hello_confirm_completes_handshake_without_poisoning_lan_rtt() {
        // Reproduces #57 Item 4: Receiver's single PKT_FLAG_HANDSHAKE_CONFIRM drops on Wi-Fi,
        // and the next Receiver packet arrives >35ms later. Sender must STILL connect, trigger an
        // immediate keepalive ping instead of feeding >30ms fallback delay into min_rtt_us, and
        // measure true sub-20ms LAN RTT (`is_lan == true`).
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                frame_deadline_ms: 150,
                handshake_timeout_ms: 2500,
                cc: CcConfig::default(),
                stun_servers: Some("off".to_string()),
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                frame_deadline_ms: 150,
                handshake_timeout_ms: 2500,
                cc: CcConfig::default(),
                stun_servers: Some("off".to_string()),
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();
        let proxy_sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy_sock.set_nonblocking(true).unwrap();
        let proxy_port = proxy_sock.local_addr().unwrap().port();
        let proxy_run = Arc::new(AtomicBool::new(true));
        let dropped_confirm = Arc::new(AtomicBool::new(false));
        let p_run = proxy_run.clone();
        let p_drop = dropped_confirm.clone();

        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            let mut delayed_r2s: VecDeque<(Instant, Vec<u8>)> = VecDeque::new();
            let mut delay_once_after_drop = true;
            while p_run.load(Ordering::SeqCst) {
                while let Ok((n, from)) = proxy_sock.recv_from(&mut buf) {
                    let pkt = buf[..n].to_vec();
                    if from == sender_addr {
                        let _ = proxy_sock.send_to(&pkt, recv_addr);
                    } else if from == recv_addr {
                        if pkt.len() >= PACKET_HEADER_LEN {
                            let pkt_type = pkt[5];
                            let flags = u16::from_be_bytes([pkt[6], pkt[7]]);
                            if pkt_type == PKT_KEEPALIVE
                                && (flags & PKT_FLAG_HANDSHAKE_CONFIRM) != 0
                                && !p_drop.swap(true, Ordering::SeqCst)
                            {
                                // Drop Receiver's HELLO_CONFIRM!
                                continue;
                            }
                            if p_drop.load(Ordering::SeqCst)
                                && delay_once_after_drop
                                && pkt_type != PKT_HELLO
                            {
                                // Delay first fallback packet by 45ms (> 30ms threshold!).
                                delay_once_after_drop = false;
                                delayed_r2s.push_back((Instant::now() + Duration::from_millis(45), pkt));
                                continue;
                            }
                        }
                        let _ = proxy_sock.send_to(&pkt, sender_addr);
                    }
                }
                let now = Instant::now();
                while let Some((due, _)) = delayed_r2s.front() {
                    if *due <= now {
                        let (_, pkt) = delayed_r2s.pop_front().unwrap();
                        let _ = proxy_sock.send_to(&pkt, sender_addr);
                    } else {
                        break;
                    }
                }
                thread::sleep(Duration::from_millis(1));
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        // 0-RTT connect without pre-connect hole-punch so HELLO_CONFIRM is the sole confirmation packet.
        let _raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();

        // Trigger a receiver packet (pointer) right after Receiver connects so fallback completes at >45ms.
        let t0 = Instant::now();
        while !recv_cb.connected.load(Ordering::SeqCst) {
            assert!(t0.elapsed() < Duration::from_secs(2), "receiver connect timeout");
            thread::sleep(Duration::from_millis(2));
        }
        // Wait briefly for HELLO_CONFIRM to hit proxy and be dropped before sending fallback pointer.
        let t_drop = Instant::now();
        while !dropped_confirm.load(Ordering::SeqCst) && t_drop.elapsed() < Duration::from_millis(500) {
            thread::sleep(Duration::from_millis(2));
        }
        receiver.send_pointer(1, 100, 100, 0, 0, 0, 0, 0).unwrap();

        // Wait for Sender to connect AND measure true LAN RTT via immediate keepalive ping!
        let t1 = Instant::now();
        let mut achieved_lan = false;
        while t1.elapsed() < Duration::from_secs(2) {
            if sender_cb.connected.load(Ordering::SeqCst) && sender_cb.is_lan.load(Ordering::SeqCst) {
                achieved_lan = true;
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        let st = sender.stats().unwrap();
        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();

        assert!(dropped_confirm.load(Ordering::SeqCst), "proxy must have dropped HELLO_CONFIRM");
        assert!(sender_cb.connected.load(Ordering::SeqCst), "Sender must still connect after dropped HELLO_CONFIRM");
        assert!(
            achieved_lan,
            "Sender must recover true is_lan=true via immediate keepalive without poisoning RTT (rtt_us={})",
            st.rtt_us
        );
        assert!(
            st.rtt_us > 0 && st.rtt_us < 20_000,
            "true loopback RTT must be < 20ms, got {}us",
            st.rtt_us
        );
    }

    #[test]
    fn non_active_tailscale_confirm_and_emsgsize_pmtu_fallback_and_path_switch_notify() {
        // Covers #59 Item 2 + #57 Item 3:
        // 1. Active RFC1918 LAN path uses LAN_SHARD_DATA_CHUNK (1316B), and a non-active Tailscale RTT
        //    must NOT poison CC's LAN classification.
        // 2. Latching `lan_pmtu_disabled` (EMSGSIZE on RFC1918 VPN) drops `active_shard_data_chunk()`
        //    to WAN_SHARD_DATA_CHUNK (1148B) and `drop_oversized_lan_shards` purges queued/cached 1316B shards.
        // 3. Failing over from dead RFC1918 LAN -> 45ms Tailscale via `apply_path_switch` resets CC OWD/RTT,
        //    drops oversized LAN shards, and returns a Connected state notification with `is_lan = false`.
        let sender_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                identity: sender_id,
                expected_peer_sign_public: None,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                frame_deadline_ms: 150,
                handshake_timeout_ms: 2500,
                cc: CcConfig::default(),
                stun_servers: Some("off".to_string()),
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb,
        )
        .unwrap();

        let lan_addr: SocketAddr = "192.168.1.50:5000".parse().unwrap();
        let ts_addr: SocketAddr = "100.64.10.20:5000".parse().unwrap();

        let mut s = sender.shared.lock().unwrap();
        s.peer_supports_v2 = true;
        s.state = TransportState::Connected;
        s.paths.add_candidate(lan_addr);
        s.paths.add_candidate(ts_addr);
        let _ = s.paths.on_rx(lan_addr, 100_000);
        let _ = s.paths.on_rtt(lan_addr, 3_000, 105_000);
        s.sync_cc_active_path();
        s.cc.on_handshake_rtt(3_000, 105_000);
        assert_eq!(s.paths.active_addr(), Some(lan_addr));
        assert!(s.cc.is_lan());
        assert_eq!(s.active_shard_data_chunk(), LAN_SHARD_DATA_CHUNK);

        // Non-active Tailscale RTT report arrives (45ms): active path stays LAN, CC stays LAN!
        let prev = s.paths.active_key();
        let sw = s.paths.on_rtt_key(
            PathKey {
                addr: ts_addr,
                via_turn: false,
            },
            45_000,
            120_000,
        );
        assert_eq!(sw, None);
        assert!(s.apply_path_switch(prev, sw, 120_000).is_none());
        assert_eq!(s.paths.active_addr(), Some(lan_addr));
        assert!(s.cc.is_lan());
        assert_eq!(s.cc.rtt_us(), 3_000);

        // Enqueue an oversized 1316B LAN shard into paced_shards, urgent_shards, and retransmit_cache.
        let make_lan_shard = || VideoShard {
            meta: VideoFrameMeta {
                frame_id: 7,
                ref_frame_id: 6,
                ltr_token: 0,
                captured_us: 120_000,
                width: 1920,
                height: 1080,
                codec: 2,
                chroma: 0,
                flags: 0,
                dirty_pct: 40,
            },
            frame_bytes: 1316,
            total_stripes: 1,
            stripe_id: 0,
            stripe_data_shards: 1,
            stripe_parity_shards: 0,
            shard_in_stripe: 0,
            shard_len: LAN_SHARD_DATA_CHUNK as u16,
            send_us: 120_000,
            prev_frame_total_stripes: 1,
            payload: vec![0xab; LAN_SHARD_DATA_CHUNK],
        };
        s.paced_shards.push_back(QueuedShard {
            shard: make_lan_shard(),
            deadline_us: 300_000,
            is_parity: false,
        });
        s.paced_bytes = LAN_SHARD_DATA_CHUNK + 64;
        s.urgent_shards.push_back(make_lan_shard());
        let mut cache_map = HashMap::new();
        cache_map.insert(
            (0, 0),
            CachedShard {
                shard: make_lan_shard(),
                first_tx_us: 120_000,
                last_retransmit_us: 0,
            },
        );
        s.retransmit_cache.push_back((
            7,
            CachedFrameShards {
                created_us: 120_000,
                shards: cache_map,
            },
        ));

        // Simulate RFC1918 VPN EMSGSIZE latching `lan_pmtu_disabled = true`.
        s.lan_pmtu_disabled = true;
        assert_eq!(
            s.active_shard_data_chunk(),
            WAN_SHARD_DATA_CHUNK,
            "EMSGSIZE latch must drop active chunk size to WAN_SHARD_DATA_CHUNK even on RFC1918 LAN"
        );
        assert!(s.drop_oversized_lan_shards(125_000));
        assert!(s.paced_shards.is_empty());
        assert!(s.urgent_shards.is_empty());
        assert!(s.retransmit_cache.is_empty());
        assert_eq!(s.paced_bytes, 0);

        // Reset `lan_pmtu_disabled` and simulate LAN going stale (>2.5s) -> failover to 45ms Tailscale.
        s.lan_pmtu_disabled = false;
        s.paced_shards.push_back(QueuedShard {
            shard: make_lan_shard(),
            deadline_us: 4_000_000,
            is_parity: false,
        });
        s.paced_bytes = LAN_SHARD_DATA_CHUNK + 64;
        let prev2 = s.paths.active_key();
        let sw2 = s.paths.on_rtt_key(
            PathKey {
                addr: ts_addr,
                via_turn: false,
            },
            45_000,
            3_000_000,
        );
        assert_eq!(
            sw2,
            Some(PathKey {
                addr: ts_addr,
                via_turn: false
            })
        );
        let ev = s
            .apply_path_switch(prev2, sw2, 3_000_000)
            .expect("LAN -> Tailscale failover must emit Connected state update");
        assert_eq!(ev.0, TransportState::Connected);
        assert_eq!(ev.1, 45_000);
        assert!(!ev.2, "failover to 45ms Tailscale must notify is_lan = false");
        assert!(!s.cc.is_lan());
        assert_eq!(s.active_shard_data_chunk(), WAN_SHARD_DATA_CHUNK);
        assert!(s.paced_shards.is_empty(), "oversized LAN shards must be purged on WAN failover");
    }

    #[test]
    fn receiver_decode_err_and_reset_recovery_retries_keep_demanding_true_keyframe() {
        // Reproduces #59 Item 1 end-to-end:
        // When Receiver's single PKT_RECOVERY_REQ from `notify_frame_decoded(..., false)` OR
        // `reset_recovery()` drops on UDP, the periodic retry (~150ms later) MUST keep demanding
        // a true IDR (`request_keyframe == true`, NOT downgraded to `RECOVERY_EXPIRED` / LTR-P)
        // even when Sender already holds a confirmed LTR token!
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                frame_deadline_ms: 150,
                handshake_timeout_ms: 2500,
                cc: CcConfig::default(),
                stun_servers: Some("off".to_string()),
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                frame_deadline_ms: 150,
                handshake_timeout_ms: 2500,
                cc: CcConfig::default(),
                stun_servers: Some("off".to_string()),
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();
        let proxy_sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy_sock.set_nonblocking(true).unwrap();
        let proxy_port = proxy_sock.local_addr().unwrap().port();
        let proxy_run = Arc::new(AtomicBool::new(true));
        let drop_next_recovery = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let p_run = proxy_run.clone();
        let p_drop = drop_next_recovery.clone();

        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while p_run.load(Ordering::SeqCst) {
                while let Ok((n, from)) = proxy_sock.recv_from(&mut buf) {
                    if from == sender_addr {
                        let _ = proxy_sock.send_to(&buf[..n], recv_addr);
                    } else if from == recv_addr {
                        if n >= PACKET_HEADER_LEN && buf[5] == PKT_RECOVERY_REQ {
                            let rem = p_drop.load(Ordering::SeqCst);
                            if rem > 0 {
                                p_drop.fetch_sub(1, Ordering::SeqCst);
                                continue;
                            }
                        }
                        let _ = proxy_sock.send_to(&buf[..n], sender_addr);
                    }
                }
                thread::sleep(Duration::from_millis(1));
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        let raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();
        let proxied_answer = raw_answer.replace(
            &format!("127.0.0.1:{}", receiver.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        sender.sender_accept_answer_json(&proxied_answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2), "handshake timeout");
            thread::sleep(Duration::from_millis(3));
        }

        // 1. Send IDR frame #1 with LTR token 77 and delta frame #2, confirm decode on receiver.
        let payload = vec![0x33; 4_000];
        let f1 = sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 77,
                    captured_us: 10_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: FRAME_FLAG_KEY | crate::protocol::FRAME_FLAG_LTR_MARK,
                    dirty_pct: 100,
                },
                &payload,
            )
            .unwrap();
        let f2 = sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: f1,
                    ltr_token: 0,
                    captured_us: 26_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: 0,
                    dirty_pct: 20,
                },
                &payload,
            )
            .unwrap();

        let t1 = Instant::now();
        while recv_cb.frames.lock().unwrap().len() < 2 {
            assert!(t1.elapsed() < Duration::from_secs(2), "frames 1..2 not received");
            thread::sleep(Duration::from_millis(3));
        }
        receiver.notify_frame_decoded(f1, 77, true).unwrap();
        receiver.notify_frame_decoded(f2, 0, true).unwrap();

        // Wait until Sender confirms LTR token 77!
        let t2 = Instant::now();
        while sender.query_encoder_advice(20).unwrap().acked_ltr_token != 77 {
            assert!(t2.elapsed() < Duration::from_secs(2), "Sender did not confirm LTR token 77");
            thread::sleep(Duration::from_millis(5));
        }

        // 2. Arm proxy to drop the initial RECOVERY_DECODE_ERR packet, then trigger decode failure!
        drop_next_recovery.store(1, Ordering::SeqCst);
        receiver.notify_frame_decoded(f2, 0, false).unwrap();

        // Periodic retry (~150ms) MUST arrive as RECOVERY_KEY_NEEDED (NOT downgraded to LTR-P)!
        let t3 = Instant::now();
        let mut got_true_idr_req = false;
        while t3.elapsed() < Duration::from_secs(2) {
            let adv = sender.query_encoder_advice(50).unwrap();
            if adv.request_keyframe {
                assert!(
                    !adv.request_ltr_refresh,
                    "dropped decode_err retry must demand true IDR, never LTR-P"
                );
                got_true_idr_req = true;
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            got_true_idr_req,
            "periodic retry after dropped RECOVERY_DECODE_ERR must trigger request_keyframe=true"
        );
        assert_eq!(drop_next_recovery.load(Ordering::SeqCst), 0, "first recovery packet must have been dropped");

        // 3. Deliver fresh IDR #3 with LTR token 88, confirm decode cleanly clears needs_true_keyframe.
        let f3 = sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 88,
                    captured_us: 250_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: FRAME_FLAG_KEY | crate::protocol::FRAME_FLAG_LTR_MARK,
                    dirty_pct: 100,
                },
                &payload,
            )
            .unwrap();
        let t4 = Instant::now();
        while recv_cb.frames.lock().unwrap().len() < 3 {
            assert!(t4.elapsed() < Duration::from_secs(2), "IDR #3 not received");
            thread::sleep(Duration::from_millis(3));
        }
        receiver.notify_frame_decoded(f3, 88, true).unwrap();
        let t5 = Instant::now();
        while sender.query_encoder_advice(20).unwrap().acked_ltr_token != 88 {
            assert!(t5.elapsed() < Duration::from_secs(2), "Sender did not confirm LTR token 88");
            thread::sleep(Duration::from_millis(5));
        }

        // 4. Arm proxy to drop initial `reset_recovery()` packet -> periodic retry must STILL demand true IDR
        //    and MUST NOT be suppressed by Sender's cooldown after IDR #3!
        drop_next_recovery.store(1, Ordering::SeqCst);
        receiver.reset_recovery().unwrap();
        let t6 = Instant::now();
        let mut got_reset_idr_req = false;
        while t6.elapsed() < Duration::from_secs(2) {
            let adv = sender.query_encoder_advice(50).unwrap();
            if adv.request_keyframe {
                assert!(!adv.request_ltr_refresh);
                got_reset_idr_req = true;
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();

        assert!(
            got_reset_idr_req,
            "periodic retry after dropped reset_recovery() must trigger request_keyframe=true"
        );
        assert_eq!(drop_next_recovery.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn decode_ok_2_soft_discontinuity_preserves_ltr_and_triggers_ltr_refresh() {
        // Verifies #75 `decode_ok == 2`:
        // Receiver reporting status=2 (decode queue shed / refFrameId gap without VT/MF DPB corruption)
        // preserves `confirmed_ltr_token` on Sender, requests a small LTR-P refresh (`request_ltr_refresh=true`,
        // `request_keyframe=false`), and Receiver accepts the resulting LTR-P frame cleanly!
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                frame_deadline_ms: 150,
                handshake_timeout_ms: 2500,
                cc: CcConfig::default(),
                stun_servers: Some("off".to_string()),
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                frame_deadline_ms: 150,
                handshake_timeout_ms: 2500,
                cc: CcConfig::default(),
                stun_servers: Some("off".to_string()),
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2), "handshake timeout");
            thread::sleep(Duration::from_millis(2));
        }

        let payload = vec![0x42; 3_000];
        let f1 = sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 99,
                    captured_us: 10_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: FRAME_FLAG_KEY | crate::protocol::FRAME_FLAG_LTR_MARK,
                    dirty_pct: 100,
                },
                &payload,
            )
            .unwrap();
        let f2 = sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: f1,
                    ltr_token: 0,
                    captured_us: 26_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: 0,
                    dirty_pct: 20,
                },
                &payload,
            )
            .unwrap();

        let t1 = Instant::now();
        while recv_cb.frames.lock().unwrap().len() < 2 {
            assert!(t1.elapsed() < Duration::from_secs(2), "frames 1..2 not received");
            thread::sleep(Duration::from_millis(2));
        }
        receiver.notify_frame_decoded_status(f1, 99, 1).unwrap();
        receiver.notify_frame_decoded_status(f2, 0, 1).unwrap();

        let t2 = Instant::now();
        while sender.query_encoder_advice(20).unwrap().acked_ltr_token != 99 {
            assert!(t2.elapsed() < Duration::from_secs(2), "Sender did not confirm LTR token 99");
            thread::sleep(Duration::from_millis(3));
        }

        // Wait past initial IDR #1's 120ms recovery cooldown so RECOVERY_EXPIRED is accepted immediately.
        thread::sleep(Duration::from_millis(140));

        // Trigger soft discontinuity (`decode_ok == 2`): MUST preserve LTR and ask for LTR-P!
        receiver.notify_frame_decoded_status(f2, 99, 2).unwrap();
        let t3 = Instant::now();
        let mut got_ltr_req = false;
        while t3.elapsed() < Duration::from_secs(2) {
            let adv = sender.query_encoder_advice(30).unwrap();
            if adv.request_ltr_refresh {
                assert!(
                    !adv.request_keyframe,
                    "decode_ok == 2 must NOT wipe LTR or demand full IDR!"
                );
                assert_eq!(adv.acked_ltr_token, 99);
                got_ltr_req = true;
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert!(got_ltr_req, "decode_ok == 2 must trigger LTR-P refresh on Sender");

        // Sender emits a small LTR-P refresh frame #3 -> Receiver MUST accept and deliver it!
        let f3 = sender
            .send_video_frame(
                VideoFrameMeta {
                    frame_id: 0,
                    ref_frame_id: 0,
                    ltr_token: 99,
                    captured_us: 200_000,
                    width: 1920,
                    height: 1080,
                    codec: 2,
                    chroma: 0,
                    flags: FRAME_FLAG_LTR_REFRESH,
                    dirty_pct: 40,
                },
                &payload,
            )
            .unwrap();
        let t4 = Instant::now();
        while recv_cb.frames.lock().unwrap().len() < 3 {
            assert!(t4.elapsed() < Duration::from_secs(2), "Receiver must accept LTR-P after decode_ok == 2");
            thread::sleep(Duration::from_millis(3));
        }
        assert_eq!(recv_cb.frames.lock().unwrap()[2].0.frame_id, f3);

        // Contrast with hard decode error (`decode_ok == 0`): MUST invalidate LTR and demand true IDR!
        receiver.notify_frame_decoded_status(f3, 0, 0).unwrap();
        let t5 = Instant::now();
        let mut got_hard_idr = false;
        while t5.elapsed() < Duration::from_secs(2) {
            let adv = sender.query_encoder_advice(30).unwrap();
            if adv.request_keyframe {
                assert!(!adv.request_ltr_refresh);
                got_hard_idr = true;
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert!(got_hard_idr, "decode_ok == 0 must wipe LTR and demand true IDR");
    }

    #[test]
    fn fast_lan_connect_under_60ms_with_dead_stun_and_receiver_is_lan_true() {
        // Reproduces #74 Secondary #2:
        // 1. Even with a completely dead/blackholed STUN server (e.g. blocked STUN in China),
        //    private-LAN offer + answer + handshake completes fast (<60ms STUN wait total,
        //    vs 300ms before!) instead of adding +220ms per side.
        // 2. Both Sender AND Receiver report `is_lan == true` on LAN!
        let dead_stun = UdpSocket::bind("127.0.0.1:0").unwrap();
        let dead_stun_ep = format!("127.0.0.1:{}", dead_stun.local_addr().unwrap().port());

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let t_start = Instant::now();
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                frame_deadline_ms: 150,
                handshake_timeout_ms: 2500,
                cc: CcConfig::default(),
                stun_servers: Some(dead_stun_ep.clone()),
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                frame_deadline_ms: 150,
                handshake_timeout_ms: 2500,
                cc: CcConfig::default(),
                stun_servers: Some(dead_stun_ep),
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();
        let offer_answer_ms = t_start.elapsed().as_millis();

        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t_start.elapsed() < Duration::from_secs(2), "LAN handshake timeout");
            thread::sleep(Duration::from_millis(1));
        }
        let connect_ms = t_start.elapsed().as_millis();

        assert!(
            offer_answer_ms <= 90,
            "dead STUN must NOT block LAN offer/answer for 220-300ms (took {offer_answer_ms}ms)"
        );
        assert!(
            connect_ms <= 120,
            "LAN connect with dead STUN must stay fast (<120ms, took {connect_ms}ms)"
        );
        assert!(
            sender_cb.is_lan.load(Ordering::SeqCst),
            "Sender must report is_lan == true on LAN connect"
        );
        assert!(
            recv_cb.is_lan.load(Ordering::SeqCst),
            "Receiver must report is_lan == true on LAN connect"
        );
        assert!(receiver.stats().unwrap().is_lan);
        assert!(sender.stats().unwrap().is_lan);
    }

    // -----------------------------------------------------------------------
    // Phase 6A: In-Process RFC 5766 Mock Coturn Server + NAT Traversal Tests
    // -----------------------------------------------------------------------

    #[derive(Default)]
    struct MockCoturnMetrics {
        auth_401_count: AtomicUsize,
        stale_438_count: AtomicUsize,
        alloc_ok_count: AtomicUsize,
        channel_bind_ok_count: AtomicUsize,
        channel_data_relayed_count: AtomicUsize,
        denied_peer_attempts: AtomicUsize,
        dealloc_zero_count: AtomicUsize,
    }

    struct MockCoturnServer {
        addr: SocketAddr,
        metrics: Arc<MockCoturnMetrics>,
        running: Arc<AtomicBool>,
        handle: Option<JoinHandle<()>>,
    }

    impl MockCoturnServer {
        fn start(username: &str, password: &str, force_one_stale_nonce: bool) -> Self {
            let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
            sock.set_read_timeout(Some(Duration::from_millis(25))).unwrap();
            let addr = sock.local_addr().unwrap();
            let metrics = Arc::new(MockCoturnMetrics::default());
            let running = Arc::new(AtomicBool::new(true));

            let m = Arc::clone(&metrics);
            let run = Arc::clone(&running);
            let user = username.to_string();
            let pass = password.to_string();

            let handle = thread::spawn(move || {
                const REALM: &str = "linkshell";
                const NONCE_V1: &str = "coturn-nonce-v1";
                const NONCE_V2: &str = "coturn-nonce-v2";
                let key = turn::long_term_key(&user, REALM, &pass);

                struct AllocEntry {
                    client_addr: SocketAddr,
                    relayed_addr: SocketAddr,
                    active_nonce: &'static str,
                    forced_stale_once: bool,
                    perms: Vec<IpAddr>,
                    ch_to_peer: HashMap<u16, SocketAddr>,
                    peer_to_ch: HashMap<SocketAddr, u16>,
                }

                let mut allocs_by_client: HashMap<SocketAddr, AllocEntry> = HashMap::new();
                let mut relayed_to_client: HashMap<SocketAddr, SocketAddr> = HashMap::new();
                let mut next_relay_idx: u8 = 1;

                let build_error_resp = |msg_type: u16,
                                        tx_id: &[u8; 12],
                                        code: u16,
                                        nonce: Option<&str>|
                 -> Vec<u8> {
                    let mut out = Vec::with_capacity(96);
                    out.extend_from_slice(&msg_type.to_be_bytes());
                    out.extend_from_slice(&0u16.to_be_bytes());
                    out.extend_from_slice(&stun::STUN_MAGIC_BYTES);
                    out.extend_from_slice(tx_id);
                    let class = (code / 100) as u8;
                    let num = (code % 100) as u8;
                    turn::append_attr(&mut out, turn::ATTR_ERROR_CODE, &[0, 0, class, num]);
                    if let Some(n) = nonce {
                        turn::append_attr(&mut out, turn::ATTR_REALM, REALM.as_bytes());
                        turn::append_attr(&mut out, turn::ATTR_NONCE, n.as_bytes());
                    }
                    turn::finalize_stun_message(&mut out, None);
                    out
                };

                let extract_channel_attr = |raw: &[u8]| -> Option<u16> {
                    let msg_len = u16::from_be_bytes([raw[2], raw[3]]) as usize;
                    let end = (stun::STUN_HEADER_LEN + msg_len).min(raw.len());
                    let mut off = stun::STUN_HEADER_LEN;
                    while off + 4 <= end {
                        let at = u16::from_be_bytes([raw[off], raw[off + 1]]);
                        let al = u16::from_be_bytes([raw[off + 2], raw[off + 3]]) as usize;
                        off += 4;
                        if off + al > end {
                            break;
                        }
                        if at == turn::ATTR_CHANNEL_NUMBER && al >= 2 {
                            return Some(u16::from_be_bytes([raw[off], raw[off + 1]]));
                        }
                        off += (al + 3) & !3;
                    }
                    None
                };

                let mut buf = [0u8; 4096];
                while run.load(Ordering::Relaxed) {
                    let Ok((n, raw_from)) = sock.recv_from(&mut buf) else {
                        continue;
                    };
                    let from = normalize_addr(raw_from);
                    let pkt = &buf[..n];
                    if pkt.len() < 4 {
                        continue;
                    }

                    // Fast path: ChannelData relay (`0x4000..=0x7FFF`).
                    if (pkt[0] & 0xc0) == 0x40 {
                        let ch = u16::from_be_bytes([pkt[0], pkt[1]]);
                        let plen = u16::from_be_bytes([pkt[2], pkt[3]]) as usize;
                        if 4 + plen <= pkt.len() {
                            let payload = &pkt[4..4 + plen];
                            let route = allocs_by_client.get(&from).and_then(|src| {
                                let dst_relayed = *src.ch_to_peer.get(&ch)?;
                                let dst_client = *relayed_to_client.get(&dst_relayed)?;
                                Some((src.relayed_addr, dst_client))
                            });
                            if let Some((src_relayed, dst_client)) = route {
                                if let Some(dst_alloc) = allocs_by_client.get(&dst_client) {
                                    if dst_alloc.perms.contains(&src_relayed.ip()) {
                                        m.channel_data_relayed_count.fetch_add(1, Ordering::SeqCst);
                                        if let Some(&dst_ch) = dst_alloc.peer_to_ch.get(&src_relayed)
                                        {
                                            let mut framed = Vec::with_capacity(4 + payload.len());
                                            turn::wrap_channel_data(dst_ch, payload, &mut framed);
                                            let _ = sock.send_to(&framed, dst_alloc.client_addr);
                                        } else {
                                            let tx = turn::gen_tx_id();
                                            let mut ind = Vec::with_capacity(64 + payload.len());
                                            ind.extend_from_slice(
                                                &turn::TURN_DATA_INDICATION.to_be_bytes(),
                                            );
                                            ind.extend_from_slice(&0u16.to_be_bytes());
                                            ind.extend_from_slice(&stun::STUN_MAGIC_BYTES);
                                            ind.extend_from_slice(&tx);
                                            let xp = turn::encode_xor_address(src_relayed, &tx);
                                            turn::append_attr(
                                                &mut ind,
                                                turn::ATTR_XOR_PEER_ADDRESS,
                                                &xp,
                                            );
                                            turn::append_attr(&mut ind, turn::ATTR_DATA, payload);
                                            turn::finalize_stun_message(&mut ind, None);
                                            let _ = sock.send_to(&ind, dst_alloc.client_addr);
                                        }
                                    }
                                }
                            }
                        }
                        continue;
                    }

                    let Some((msg_type, tx_id, attrs)) = turn::parse_stun_message(pkt) else {
                        continue;
                    };
                    // Enforce coturn `--fingerprint` strictly on EVERY message!
                    if !attrs.has_fingerprint || !attrs.fingerprint_valid {
                        continue;
                    }

                    if msg_type == turn::TURN_SEND_INDICATION {
                        if let (Some(dst_relayed), Some(payload)) = (attrs.xor_peer, attrs.data) {
                            let route = allocs_by_client.get(&from).and_then(|src| {
                                if !src.perms.contains(&dst_relayed.ip()) {
                                    return None;
                                }
                                let dst_client = *relayed_to_client.get(&dst_relayed)?;
                                Some((src.relayed_addr, dst_client))
                            });
                            if let Some((src_relayed, dst_client)) = route {
                                if let Some(dst_alloc) = allocs_by_client.get(&dst_client) {
                                    if dst_alloc.perms.contains(&src_relayed.ip()) {
                                        if let Some(&dst_ch) = dst_alloc.peer_to_ch.get(&src_relayed)
                                        {
                                            let mut framed = Vec::with_capacity(4 + payload.len());
                                            turn::wrap_channel_data(dst_ch, payload, &mut framed);
                                            let _ = sock.send_to(&framed, dst_alloc.client_addr);
                                        } else {
                                            let tx = turn::gen_tx_id();
                                            let mut ind = Vec::with_capacity(64 + payload.len());
                                            ind.extend_from_slice(
                                                &turn::TURN_DATA_INDICATION.to_be_bytes(),
                                            );
                                            ind.extend_from_slice(&0u16.to_be_bytes());
                                            ind.extend_from_slice(&stun::STUN_MAGIC_BYTES);
                                            ind.extend_from_slice(&tx);
                                            let xp = turn::encode_xor_address(src_relayed, &tx);
                                            turn::append_attr(
                                                &mut ind,
                                                turn::ATTR_XOR_PEER_ADDRESS,
                                                &xp,
                                            );
                                            turn::append_attr(&mut ind, turn::ATTR_DATA, payload);
                                            turn::finalize_stun_message(&mut ind, None);
                                            let _ = sock.send_to(&ind, dst_alloc.client_addr);
                                        }
                                    }
                                }
                            }
                        }
                        continue;
                    }

                    match msg_type {
                        stun::STUN_BINDING_REQUEST => {
                            let resp = stun::build_xor_mapped_response(
                                &tx_id,
                                SocketAddr::new(
                                    IpAddr::V4(Ipv4Addr::new(203, 0, 113, 222)),
                                    from.port(),
                                ),
                            );
                            let _ = sock.send_to(&resp, from);
                        }
                        turn::TURN_ALLOCATE_REQUEST => {
                            if !turn::verify_message_integrity(pkt, &key)
                                || attrs.nonce.as_deref() != Some(NONCE_V1)
                                    && attrs.nonce.as_deref() != Some(NONCE_V2)
                            {
                                m.auth_401_count.fetch_add(1, Ordering::SeqCst);
                                let err = build_error_resp(
                                    turn::TURN_ALLOCATE_ERROR,
                                    &tx_id,
                                    401,
                                    Some(NONCE_V1),
                                );
                                let _ = sock.send_to(&err, from);
                                continue;
                            }
                            let relayed_addr = if let Some(existing) = allocs_by_client.get(&from) {
                                existing.relayed_addr
                            } else {
                                let idx = next_relay_idx;
                                next_relay_idx = next_relay_idx.saturating_add(1);
                                let ra = SocketAddr::new(
                                    IpAddr::V4(Ipv4Addr::new(198, 51, 100, idx)),
                                    49160 + idx as u16,
                                );
                                allocs_by_client.insert(
                                    from,
                                    AllocEntry {
                                        client_addr: from,
                                        relayed_addr: ra,
                                        active_nonce: NONCE_V1,
                                        forced_stale_once: false,
                                        perms: Vec::new(),
                                        ch_to_peer: HashMap::new(),
                                        peer_to_ch: HashMap::new(),
                                    },
                                );
                                relayed_to_client.insert(ra, from);
                                m.alloc_ok_count.fetch_add(1, Ordering::SeqCst);
                                ra
                            };
                            let mut resp = Vec::with_capacity(96);
                            resp.extend_from_slice(&turn::TURN_ALLOCATE_SUCCESS.to_be_bytes());
                            resp.extend_from_slice(&0u16.to_be_bytes());
                            resp.extend_from_slice(&stun::STUN_MAGIC_BYTES);
                            resp.extend_from_slice(&tx_id);
                            let xr = turn::encode_xor_address(relayed_addr, &tx_id);
                            turn::append_attr(&mut resp, turn::ATTR_XOR_RELAYED_ADDRESS, &xr);
                            let xm = turn::encode_xor_address(
                                SocketAddr::new(
                                    IpAddr::V4(Ipv4Addr::new(203, 0, 113, 200)),
                                    from.port(),
                                ),
                                &tx_id,
                            );
                            turn::append_attr(&mut resp, turn::ATTR_XOR_MAPPED_ADDRESS, &xm);
                            turn::append_attr(&mut resp, turn::ATTR_LIFETIME, &600u32.to_be_bytes());
                            turn::finalize_stun_message(&mut resp, None);
                            let _ = sock.send_to(&resp, from);
                        }
                        turn::TURN_CREATE_PERM_REQUEST => {
                            if !turn::verify_message_integrity(pkt, &key) {
                                continue;
                            }
                            let Some(peer) = attrs.xor_peer else { continue };
                            if !turn::is_turn_allowed_peer_ip(peer.ip()) {
                                m.denied_peer_attempts.fetch_add(1, Ordering::SeqCst);
                                let err =
                                    build_error_resp(turn::TURN_CREATE_PERM_ERROR, &tx_id, 403, None);
                                let _ = sock.send_to(&err, from);
                                continue;
                            }
                            if let Some(alloc) = allocs_by_client.get_mut(&from) {
                                if attrs.nonce.as_deref() != Some(alloc.active_nonce) {
                                    let err = build_error_resp(
                                        turn::TURN_CREATE_PERM_ERROR,
                                        &tx_id,
                                        438,
                                        Some(alloc.active_nonce),
                                    );
                                    let _ = sock.send_to(&err, from);
                                    continue;
                                }
                                if !alloc.perms.contains(&peer.ip()) {
                                    alloc.perms.push(peer.ip());
                                }
                                let mut resp = Vec::with_capacity(48);
                                resp.extend_from_slice(&turn::TURN_CREATE_PERM_SUCCESS.to_be_bytes());
                                resp.extend_from_slice(&0u16.to_be_bytes());
                                resp.extend_from_slice(&stun::STUN_MAGIC_BYTES);
                                resp.extend_from_slice(&tx_id);
                                turn::finalize_stun_message(&mut resp, None);
                                let _ = sock.send_to(&resp, from);
                            }
                        }
                        turn::TURN_CHANNEL_BIND_REQUEST => {
                            if !turn::verify_message_integrity(pkt, &key) {
                                continue;
                            }
                            let (Some(peer), Some(ch)) = (attrs.xor_peer, extract_channel_attr(pkt))
                            else {
                                continue;
                            };
                            if !turn::is_turn_allowed_peer_ip(peer.ip()) {
                                m.denied_peer_attempts.fetch_add(1, Ordering::SeqCst);
                                let err = build_error_resp(
                                    turn::TURN_CHANNEL_BIND_ERROR,
                                    &tx_id,
                                    403,
                                    None,
                                );
                                let _ = sock.send_to(&err, from);
                                continue;
                            }
                            if let Some(alloc) = allocs_by_client.get_mut(&from) {
                                // Simulate coturn `--stale-nonce` rotation ONCE per allocation!
                                if force_one_stale_nonce && !alloc.forced_stale_once {
                                    alloc.forced_stale_once = true;
                                    alloc.active_nonce = NONCE_V2;
                                    m.stale_438_count.fetch_add(1, Ordering::SeqCst);
                                    let err = build_error_resp(
                                        turn::TURN_CHANNEL_BIND_ERROR,
                                        &tx_id,
                                        438,
                                        Some(NONCE_V2),
                                    );
                                    let _ = sock.send_to(&err, from);
                                    continue;
                                }
                                if attrs.nonce.as_deref() != Some(alloc.active_nonce) {
                                    let err = build_error_resp(
                                        turn::TURN_CHANNEL_BIND_ERROR,
                                        &tx_id,
                                        438,
                                        Some(alloc.active_nonce),
                                    );
                                    let _ = sock.send_to(&err, from);
                                    continue;
                                }
                                if !alloc.perms.contains(&peer.ip()) {
                                    alloc.perms.push(peer.ip());
                                }
                                alloc.ch_to_peer.insert(ch, peer);
                                alloc.peer_to_ch.insert(peer, ch);
                                m.channel_bind_ok_count.fetch_add(1, Ordering::SeqCst);
                                let mut resp = Vec::with_capacity(48);
                                resp.extend_from_slice(&turn::TURN_CHANNEL_BIND_SUCCESS.to_be_bytes());
                                resp.extend_from_slice(&0u16.to_be_bytes());
                                resp.extend_from_slice(&stun::STUN_MAGIC_BYTES);
                                resp.extend_from_slice(&tx_id);
                                turn::finalize_stun_message(&mut resp, None);
                                let _ = sock.send_to(&resp, from);
                            }
                        }
                        turn::TURN_REFRESH_REQUEST => {
                            if !turn::verify_message_integrity(pkt, &key) {
                                continue;
                            }
                            let lt = attrs.lifetime_s.unwrap_or(600);
                            if lt == 0 {
                                m.dealloc_zero_count.fetch_add(1, Ordering::SeqCst);
                                if let Some(removed) = allocs_by_client.remove(&from) {
                                    relayed_to_client.remove(&removed.relayed_addr);
                                }
                            }
                            let mut resp = Vec::with_capacity(48);
                            resp.extend_from_slice(&turn::TURN_REFRESH_SUCCESS.to_be_bytes());
                            resp.extend_from_slice(&0u16.to_be_bytes());
                            resp.extend_from_slice(&stun::STUN_MAGIC_BYTES);
                            resp.extend_from_slice(&tx_id);
                            turn::append_attr(&mut resp, turn::ATTR_LIFETIME, &lt.to_be_bytes());
                            turn::finalize_stun_message(&mut resp, None);
                            let _ = sock.send_to(&resp, from);
                        }
                        _ => {}
                    }
                }
            });

            Self {
                addr,
                metrics,
                running,
                handle: Some(handle),
            }
        }

        fn turn_servers_json(&self, username: &str, password: &str) -> String {
            format!(
                "[{{\"urls\":[\"turn:{}:{}?transport=udp\",\"turn:{}:{}?transport=tcp\"],\"username\":\"{}\",\"credential\":\"{}\"}}]",
                self.addr.ip(),
                self.addr.port(),
                self.addr.ip(),
                self.addr.port(),
                username,
                password
            )
        }
    }

    impl Drop for MockCoturnServer {
        fn drop(&mut self) {
            self.running.store(false, Ordering::SeqCst);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    #[test]
    fn path_table_tiers_lan_direct_ipv6_tailscale_and_turn_roam_up() {
        let mut pt = PathTable::default();
        let lan: SocketAddr = "192.168.1.10:50000".parse().unwrap();
        let v6_direct: SocketAddr = "[2001:4860:4860::8888]:50000".parse().unwrap();
        let ts: SocketAddr = "100.64.0.10:50000".parse().unwrap();
        let relay: SocketAddr = "198.51.100.1:49160".parse().unwrap();
        let predicted: SocketAddr = "203.0.113.10:42004".parse().unwrap();

        pt.add_candidate_ex(relay, true, true, false);
        pt.add_candidate_ex(ts, false, false, false);
        pt.add_candidate_ex(v6_direct, false, false, false);
        pt.add_candidate_ex(lan, false, false, false);
        pt.add_candidate_ex(predicted, false, false, true);

        // Start on Tier 4 TURN Relay.
        let relay_key = PathKey {
            addr: relay,
            via_turn: true,
        };
        assert_eq!(pt.on_rtt_key(relay_key, 25_000, 100_000), Some(relay_key));
        assert!(pt.active_entry().unwrap().is_relayed());
        assert_eq!(pt.active_entry().unwrap().tier(), 4);

        // Tailscale (Tier 3) beats TURN immediately (roam UP from Tier 4!).
        let ts_key = PathKey {
            addr: ts,
            via_turn: false,
        };
        assert_eq!(pt.on_rtt_key(ts_key, 30_000, 150_000), Some(ts_key));
        assert!(!pt.active_entry().unwrap().is_relayed());
        assert_eq!(pt.active_entry().unwrap().tier(), 3);

        // Global IPv6 Direct (Tier 2) holds during 3.0s hold, then beats Tailscale (Tier 3) cleanly!
        let v6_key = PathKey {
            addr: v6_direct,
            via_turn: false,
        };
        assert_eq!(pt.on_rtt_key(v6_key, 32_000, 700_000), None);
        assert_eq!(pt.on_rtt_key(ts_key, 30_000, 2_000_000), None);
        assert_eq!(pt.on_rtt_key(v6_key, 32_000, 3_200_000), Some(v6_key));
        assert_eq!(pt.active_entry().unwrap().tier(), 2);

        // Late TURN packet can NEVER hijack active Global IPv6 Direct!
        assert_eq!(pt.on_rtt_key(relay_key, 10_000, 3_250_000), None);
        assert_eq!(pt.active_key(), Some(v6_key));

        // Healthy LAN (Tier 0) beats Global IPv6 Direct immediately!
        let lan_key = PathKey {
            addr: lan,
            via_turn: false,
        };
        assert_eq!(pt.on_rtt_key(lan_key, 4_000, 3_260_000), Some(lan_key));
        assert_eq!(pt.active_entry().unwrap().tier(), 0);

        // While LAN is fresh, `take_due_probes_keys` skips Tier 4 TURN AND unresponded predicted guesses!
        let probes = pt.take_due_probes_keys(3_300_000);
        assert!(!probes.contains(&relay_key), "must not probe TURN while LAN is fresh");
        assert!(
            !probes.iter().any(|k| k.addr == predicted),
            "must not keep probing unresponded predicted ports after connect"
        );
    }

    #[test]
    fn real_udp_turn_relay_end_to_end_video_audio_mic_input_cap_and_dealloc() {
        let coturn = MockCoturnServer::start("1799999999:ls-test", "super-secret-turn", true);
        let turn_json = coturn.turn_servers_json("1799999999:ls-test", "super-secret-turn");

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        {
            let sender = TransportEngine::start(
                EngineConfig {
                    role: Role::Sender,
                    bind_addr: "127.0.0.1:0".to_string(),
                    // Advertise an unreachable RFC 5737 TEST-NET address so direct UDP CANNOT succeed
                    // and traffic MUST traverse our in-process RFC 5766 Mock Coturn server!
                    advertised_ips: vec!["198.51.100.250".to_string()],
                    stun_servers: Some("off".to_string()),
                    identity: sender_id.clone(),
                    expected_peer_sign_public: Some(recv_id.sign_public),
                    cc: CcConfig::default(),
                    handshake_timeout_ms: 4000,
                    frame_deadline_ms: 250,
                    supports_hevc: true,
                    supports_yuv444: true,
                    supports_ltr: true,
                    turn_servers_json: Some(turn_json.clone()),
                    turn_max_kbps: 4_500,
                },
                sender_cb.clone(),
            )
            .unwrap();

            let receiver = TransportEngine::start(
                EngineConfig {
                    role: Role::Receiver,
                    bind_addr: "127.0.0.1:0".to_string(),
                    advertised_ips: vec!["198.51.100.251".to_string()],
                    stun_servers: Some("off".to_string()),
                    identity: recv_id.clone(),
                    expected_peer_sign_public: Some(sender_id.sign_public),
                    cc: CcConfig::default(),
                    handshake_timeout_ms: 4000,
                    frame_deadline_ms: 250,
                    supports_hevc: true,
                    supports_yuv444: true,
                    supports_ltr: true,
                    turn_servers_json: Some(turn_json),
                    turn_max_kbps: 4_500,
                },
                recv_cb.clone(),
            )
            .unwrap();

            let t_offer = Instant::now();
            let offer = sender.sender_local_offer_json().unwrap();
            let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
            sender.sender_accept_answer_json(&answer).unwrap();

            // Pre-offer TURN allocations MUST be embedded as tagged `"turn:<addr>"` entries inside
            // `offer`/`answer` with ZERO premature `on_local_candidate` callbacks racing ahead!
            let parsed_offer = NativeOfferTicket::from_json(&offer).unwrap();
            let parsed_answer = NativeAnswerTicket::from_json(&answer).unwrap();
            assert!(
                parsed_offer.endpoints.iter().any(|e| e.starts_with("turn:")),
                "offer.endpoints must carry tagged turn:<addr> (got {:?})",
                parsed_offer.endpoints
            );
            assert!(
                parsed_answer.endpoints.iter().any(|e| e.starts_with("turn:")),
                "answer.endpoints must carry tagged turn:<addr> (got {:?})",
                parsed_answer.endpoints
            );
            assert!(
                sender_cb.local_candidates.lock().unwrap().is_empty(),
                "pre-offer candidates must not fire premature on_local_candidate before offer"
            );
            assert!(
                recv_cb.local_candidates.lock().unwrap().is_empty(),
                "pre-answer candidates must not fire premature on_local_candidate before answer"
            );

            // Wait for full encrypted 3-way handshake through Mock Coturn PURELY from tagged
            // `offer`/`answer` endpoints (no manual trickle!). Verify 380ms direct head-start!
            let wait_conn = Instant::now();
            while !(sender_cb.connected.load(Ordering::SeqCst)
                && recv_cb.connected.load(Ordering::SeqCst))
            {
                assert!(
                    wait_conn.elapsed() < Duration::from_secs(3),
                    "TURN-relayed handshake timed out"
                );
                thread::sleep(Duration::from_millis(10));
            }
            let elapsed_ms = t_offer.elapsed().as_millis();
            assert!(
                elapsed_ms >= 340,
                "tagged turn: endpoint in offer must honor 380ms direct-first head-start (connected in {elapsed_ms}ms)"
            );

            // Verify relay telemetry, TURN MTU chunking, bitrate cap, 401 + 438 + ChannelBind!
            let s_stats = sender.stats().unwrap();
            let r_stats = receiver.stats().unwrap();
            assert!(s_stats.is_relayed, "Sender must report is_relayed == true");
            assert!(r_stats.is_relayed, "Receiver must report is_relayed == true");
            assert!(!s_stats.is_lan, "TURN relay must never report is_lan == true");
            assert!(
                s_stats.target_bitrate_bps <= 4_500_000,
                "TURN relay must enforce turn_max_kbps cap (got {})",
                s_stats.target_bitrate_bps
            );
            assert!(
                sender.active_peer_addr().unwrap().starts_with("turn:"),
                "active_peer_addr must carry turn: prefix (got {:?})",
                sender.active_peer_addr()
            );
            assert!(
                receiver.active_peer_addr().unwrap().starts_with("turn:"),
                "receiver active_peer_addr must carry turn: prefix (got {:?})",
                receiver.active_peer_addr()
            );
            assert_eq!(
                sender.shared.lock().unwrap().active_shard_data_chunk(),
                TURN_SHARD_DATA_CHUNK
            );

            // Send encrypted video IDR (40 KB) + delta + screen audio + virtual mic + pointer + input over TURN!
            let key_payload: Vec<u8> = (0..40_000usize).map(|i| ((i * 13 + 7) & 0xff) as u8).collect();
            sender
                .send_video_frame(
                    VideoFrameMeta {
                        frame_id: 0,
                        ref_frame_id: 0,
                        ltr_token: 77,
                        captured_us: 10_000,
                        width: 1920,
                        height: 1080,
                        codec: 2,
                        chroma: 0,
                        flags: FRAME_FLAG_KEY,
                        dirty_pct: 100,
                    },
                    &key_payload,
                )
                .unwrap();
            let delta_payload = vec![0x5a; 8_000];
            sender
                .send_video_frame(
                    VideoFrameMeta {
                        frame_id: 0,
                        ref_frame_id: 1,
                        ltr_token: 0,
                        captured_us: 26_000,
                        width: 1920,
                        height: 1080,
                        codec: 2,
                        chroma: 0,
                        flags: 0,
                        dirty_pct: 25,
                    },
                    &delta_payload,
                )
                .unwrap();
            sender.send_audio(0, vec![0x11; 320]).unwrap(); // screen audio
            receiver.send_audio(1, vec![0x22; 320]).unwrap(); // virtual mic
            receiver.send_pointer(1, 12345, 54321, 1, 0, 0, 0, 1).unwrap();
            receiver.send_input_event(1, 2, b"key-down-A".to_vec()).unwrap();

            let wait_media = Instant::now();
            while recv_cb.frames.lock().unwrap().len() < 2
                || recv_cb.audio.lock().unwrap().is_empty()
                || sender_cb.audio.lock().unwrap().is_empty()
                || sender_cb.pointers.lock().unwrap().is_empty()
                || sender_cb.inputs.lock().unwrap().is_empty()
            {
                assert!(
                    wait_media.elapsed() < Duration::from_secs(3),
                    "TURN media/audio/input delivery timed out"
                );
                thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(recv_cb.frames.lock().unwrap()[0].1, key_payload);
            assert_eq!(recv_cb.frames.lock().unwrap()[1].1, delta_payload);
            assert_eq!(recv_cb.audio.lock().unwrap()[0], (0, vec![0x11; 320]));
            assert_eq!(sender_cb.audio.lock().unwrap()[0], (1, vec![0x22; 320]));
            assert_eq!(sender_cb.inputs.lock().unwrap()[0].payload, b"key-down-A");

            // Verify coturn wire invariants: 401 auth, 438 stale-nonce retry, ChannelData, zero denied peers!
            assert!(coturn.metrics.auth_401_count.load(Ordering::SeqCst) >= 2);
            assert!(
                coturn.metrics.stale_438_count.load(Ordering::SeqCst) >= 2,
                "both peers must transparently recover from 438 Stale Nonce"
            );
            assert!(
                coturn.metrics.channel_data_relayed_count.load(Ordering::SeqCst) > 10,
                "media must ride 4-byte ChannelData once ChannelBind completes"
            );
            assert_eq!(
                coturn.metrics.denied_peer_attempts.load(Ordering::SeqCst),
                0,
                "client must never send CreatePermission/ChannelBind for denied peer IPs"
            );
        }

        // After BOTH engines Drop, wait briefly for Refresh(LIFETIME=0) deallocation packets!
        let wait_dealloc = Instant::now();
        while coturn.metrics.dealloc_zero_count.load(Ordering::SeqCst) < 2 {
            assert!(
                wait_dealloc.elapsed() < Duration::from_secs(1),
                "expected 2 TURN Refresh(LIFETIME=0) deallocations on Drop, got {}",
                coturn.metrics.dealloc_zero_count.load(Ordering::SeqCst)
            );
            thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn turn_relay_roams_up_to_direct_path_and_clears_is_relayed() {
        let coturn = MockCoturnServer::start("1799999999:roam", "roam-secret", false);
        let turn_json = coturn.turn_servers_json("1799999999:roam", "roam-secret");

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["198.51.100.250".to_string()],
                stun_servers: Some("off".to_string()),
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 4000,
                frame_deadline_ms: 250,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(turn_json.clone()),
                turn_max_kbps: 4_500,
            },
            sender_cb.clone(),
        )
        .unwrap();

        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["198.51.100.251".to_string()],
                stun_servers: Some("off".to_string()),
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 4000,
                frame_deadline_ms: 250,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(turn_json),
                turn_max_kbps: 4_500,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        // Forward any late post-offer trickled candidates if emitted.
        for c in sender_cb.local_candidates.lock().unwrap().iter() {
            receiver.add_remote_candidate_json(c).unwrap();
        }
        for c in recv_cb.local_candidates.lock().unwrap().iter() {
            sender.add_remote_candidate_json(c).unwrap();
        }

        let wait_conn = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(wait_conn.elapsed() < Duration::from_secs(3));
            thread::sleep(Duration::from_millis(10));
        }
        assert!(sender.stats().unwrap().is_relayed);
        assert!(receiver.stats().unwrap().is_relayed);

        // Now trickle direct reachable candidates -> both sides MUST roam UP from TURN to direct!
        let direct_sender = format!(
            "{{\"ip\":\"127.0.0.1\",\"port\":{},\"relayed\":false}}",
            sender.local_port()
        );
        let direct_recv = format!(
            "{{\"ip\":\"127.0.0.1\",\"port\":{},\"relayed\":false}}",
            receiver.local_port()
        );
        receiver.add_remote_candidate_json(&direct_sender).unwrap();
        sender.add_remote_candidate_json(&direct_recv).unwrap();

        let wait_roam = Instant::now();
        while sender.stats().unwrap().is_relayed || receiver.stats().unwrap().is_relayed {
            assert!(
                wait_roam.elapsed() < Duration::from_secs(2),
                "expected roam-up from TURN -> direct (sender={}, recv={})",
                sender.stats().unwrap().is_relayed,
                receiver.stats().unwrap().is_relayed
            );
            thread::sleep(Duration::from_millis(10));
        }
        assert!(sender.active_peer_addr().unwrap().starts_with("127.0.0.1:"));
        assert!(receiver.active_peer_addr().unwrap().starts_with("127.0.0.1:"));
    }

    #[test]
    fn dual_stun_symmetric_nat_stride_predicts_and_punches_direct_over_udp() {
        // Spin up 2 distinct mock STUN servers simulating a +2 linear-stride symmetric NAT.
        let stun1 = UdpSocket::bind("127.0.0.1:0").unwrap();
        let stun2 = UdpSocket::bind("127.0.0.1:0").unwrap();
        let stun1_addr = stun1.local_addr().unwrap();
        let stun2_addr = stun2.local_addr().unwrap();

        let spawn_mock_stun = |sock: UdpSocket, mapped_port: u16| {
            thread::spawn(move || {
                let _ = sock.set_read_timeout(Some(Duration::from_secs(2)));
                let mut buf = [0u8; 512];
                if let Ok((n, from)) = sock.recv_from(&mut buf) {
                    if stun::is_stun_packet(&buf[..n]) {
                        let mut tx_id = [0u8; 12];
                        tx_id.copy_from_slice(&buf[8..20]);
                        let resp = stun::build_xor_mapped_response(
                            &tx_id,
                            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 44)), mapped_port),
                        );
                        let _ = sock.send_to(&resp, from);
                    }
                }
            })
        };
        let h1 = spawn_mock_stun(stun1, 42000);
        let h2 = spawn_mock_stun(stun2, 42002);

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let stun_csv = format!("{},{}", stun1_addr, stun2_addr);
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["198.51.100.250".to_string()],
                stun_servers: Some(stun_csv),
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();

        let offer_json = sender.sender_local_offer_json().unwrap();
        let _ = h1.join();
        let _ = h2.join();

        let offer = NativeOfferTicket::from_json(&offer_json).unwrap();
        assert!(offer.endpoints.contains(&"203.0.113.44:42000".to_string()));
        assert!(offer.endpoints.contains(&"203.0.113.44:42002".to_string()));
        assert!(
            offer.endpoints.contains(&"pred:203.0.113.44:42004".to_string()),
            "dual-STUN +2 stride must embed tagged pred:203.0.113.44:42004 in offer: {:?}",
            offer.endpoints
        );

        let predicted_eps: Vec<&String> = offer
            .endpoints
            .iter()
            .filter(|e| e.starts_with("pred:"))
            .collect();
        assert!(
            (10..=12).contains(&predicted_eps.len()),
            "predicted endpoints must be capped at 10..=12 (got {})",
            predicted_eps.len()
        );
        assert!(
            sender_cb.local_candidates.lock().unwrap().is_empty(),
            "pre-offer STUN candidates must not fire premature on_local_candidate before offer"
        );

        // Verify a Receiver punches directly to a trickled `"predicted":true` candidate!
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: recv_id,
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let answer = receiver.receiver_connect_offer_json(&offer_json).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();
        let predicted_direct = format!(
            "{{\"ip\":\"127.0.0.1\",\"port\":{},\"relayed\":false,\"predicted\":true}}",
            sender.local_port()
        );
        receiver.add_remote_candidate_json(&predicted_direct).unwrap();

        let wait_direct = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(wait_direct.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(5));
        }
        assert!(!receiver.stats().unwrap().is_relayed);
        assert!(!sender.stats().unwrap().is_relayed);
        // Verify Receiver preserved `is_predicted = true` for `"pred:"` entries from `offer.endpoints`
        // so post-connect `take_due_probes_keys` skips all unresponded predicted ports!
        {
            let mut rs = receiver.shared.lock().unwrap();
            let probes = rs.paths.take_due_probes_keys(10_000_000);
            assert!(
                !probes.iter().any(|k| k.addr.ip() == IpAddr::V4(Ipv4Addr::new(203, 0, 113, 44)) && k.addr.port() >= 42004),
                "post-connect probes must skip unresponded pred: endpoints from offer (got {:?})",
                probes
            );
        }
    }

    #[test]
    fn post_offer_late_turn_candidates_trickle_via_callback_and_connect() {
        // Real-world LAN-host + 5G-phone flow:
        // Host advertises a private LAN IP (`192.168.254.254` unreachable from remote phone),
        // so `sender_local_offer_json()` returns immediately (0ms TURN wait) BEFORE TURN allocates!
        // When TURN finishes allocating AFTER `offer_or_answer_emitted == true`, `on_local_candidate`
        // fires cleanly and trickling via `add_remote_candidate_json` connects over TURN!
        let coturn = MockCoturnServer::start("1799999999:late", "late-secret", false);
        let turn_json = coturn.turn_servers_json("1799999999:late", "late-secret");

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        // Start Sender with private LAN IP (triggers 0ms TURN wait in `sender_local_offer_json`),
        // immediately emit offer BEFORE TURN Allocate finishes, then connect Receiver!
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["192.168.254.254".to_string()],
                stun_servers: Some("off".to_string()),
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 4000,
                frame_deadline_ms: 250,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(turn_json.clone()),
                turn_max_kbps: 4_500,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let offer = sender.sender_local_offer_json().unwrap();

        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["192.168.253.253".to_string()],
                stun_servers: Some("off".to_string()),
                identity: recv_id,
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 4000,
                frame_deadline_ms: 250,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(turn_json),
                turn_max_kbps: 4_500,
            },
            recv_cb.clone(),
        )
        .unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        // Both sides returned offer/answer in <10ms before TURN finished -> post-offer TURN
        // allocation MUST fire `on_local_candidate` with `"relayed":true`!
        let wait_trickle = Instant::now();
        let mut s_forwarded = 0usize;
        let mut r_forwarded = 0usize;
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(
                wait_trickle.elapsed() < Duration::from_secs(3),
                "post-offer trickled TURN handshake timed out (s_cands={s_forwarded}, r_cands={r_forwarded})"
            );
            {
                let sc = sender_cb.local_candidates.lock().unwrap();
                while s_forwarded < sc.len() {
                    receiver.add_remote_candidate_json(&sc[s_forwarded]).unwrap();
                    s_forwarded += 1;
                }
            }
            {
                let rc = recv_cb.local_candidates.lock().unwrap();
                while r_forwarded < rc.len() {
                    sender.add_remote_candidate_json(&rc[r_forwarded]).unwrap();
                    r_forwarded += 1;
                }
            }
            thread::sleep(Duration::from_millis(10));
        }

        // At least one side emitted a post-offer trickled candidate, and both connected via TURN!
        let offer_had_turn = NativeOfferTicket::from_json(&offer)
            .unwrap()
            .endpoints
            .iter()
            .any(|e| e.starts_with("turn:"));
        let answer_had_turn = NativeAnswerTicket::from_json(&answer)
            .unwrap()
            .endpoints
            .iter()
            .any(|e| e.starts_with("turn:"));
        if !offer_had_turn {
            assert!(
                s_forwarded > 0,
                "post-offer TURN allocation on Sender must fire on_local_candidate"
            );
        }
        if !answer_had_turn {
            assert!(
                r_forwarded > 0,
                "post-offer TURN allocation on Receiver must fire on_local_candidate"
            );
        }
        assert!(sender.stats().unwrap().is_relayed);
        assert!(receiver.stats().unwrap().is_relayed);
        assert!(sender.active_peer_addr().unwrap().starts_with("turn:"));
    }

    #[test]
    fn late_relayed_candidate_on_active_path_enforces_cap_chunk_and_roams_off() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: sender_id,
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 4_500,
            },
            sender_cb.clone(),
        )
        .unwrap();

        let relay_peer: SocketAddr = "198.51.100.55:49160".parse().unwrap();
        let direct_peer: SocketAddr = "203.0.113.88:50000".parse().unwrap();
        {
            let mut s = sender.shared.lock().unwrap();
            s.state = TransportState::Connected;
            s.peer_supports_v2 = true;
            // Suppose a UDP packet arrived from peer's TURN relay BEFORE its `{"relayed":true}` trickle:
            let _ = s.paths.on_rtt_key(
                PathKey {
                    addr: relay_peer,
                    via_turn: false,
                },
                5_000,
                100_000,
            );
            s.sync_cc_active_path();
            s.cc.on_handshake_rtt(5_000, 100_000);
            assert!(!s.paths.active_entry().unwrap().is_relayed());
            assert_eq!(s.active_shard_data_chunk(), WAN_SHARD_DATA_CHUNK);
            // Queue an oversized 1148B WAN shard that exceeds TURN_SHARD_DATA_CHUNK (1140B).
            s.paced_shards.push_back(QueuedShard {
                shard: VideoShard {
                    meta: VideoFrameMeta {
                        frame_id: 1,
                        ref_frame_id: 0,
                        ltr_token: 0,
                        captured_us: 100_000,
                        width: 1920,
                        height: 1080,
                        codec: 2,
                        chroma: 0,
                        flags: FRAME_FLAG_KEY,
                        dirty_pct: 100,
                    },
                    frame_bytes: WAN_SHARD_DATA_CHUNK as u32,
                    total_stripes: 1,
                    stripe_id: 0,
                    stripe_data_shards: 1,
                    stripe_parity_shards: 0,
                    shard_in_stripe: 0,
                    shard_len: WAN_SHARD_DATA_CHUNK as u16,
                    send_us: 100_000,
                    prev_frame_total_stripes: 0,
                    payload: vec![0xaa; WAN_SHARD_DATA_CHUNK],
                },
                deadline_us: 500_000,
                is_parity: false,
            });
            s.paced_bytes = WAN_SHARD_DATA_CHUNK + 64;
        }

        // 1. Late `{"relayed":true}` trickle arrives -> immediately enforces is_relayed, 4500 kbps cap,
        //    TURN_SHARD_DATA_CHUNK (1140B), purges oversized 1148B shards, and notifies callbacks!
        let cand_json = format!(
            "{{\"ip\":\"{}\",\"port\":{},\"relayed\":true}}",
            relay_peer.ip(),
            relay_peer.port()
        );
        sender.add_remote_candidate_json(&cand_json).unwrap();
        let st = sender.stats().unwrap();
        assert!(st.is_relayed);
        assert!(!st.is_lan);
        assert!(st.target_bitrate_bps <= 4_500_000);
        assert!(sender.active_peer_addr().unwrap().starts_with("turn:"));
        assert!(sender_cb.connected.load(Ordering::SeqCst));
        {
            let s = sender.shared.lock().unwrap();
            assert_eq!(s.active_shard_data_chunk(), TURN_SHARD_DATA_CHUNK);
            assert!(
                s.paced_shards.is_empty(),
                "oversized 1148B WAN shard must be purged when active path flips to TURN"
            );
        }

        // 2. If a live direct path already existed before the late `{"relayed":true}` arrives,
        //    `add_remote_candidate_json` immediately roams OFF Tier 4 onto the live direct path!
        {
            let mut s = sender.shared.lock().unwrap();
            // Reset relay_peer to non-relayed, add a live direct peer with slightly worse RTT so relay_peer stays active.
            s.paths = PathTable::default();
            let now = s.now_us();
            let _ = s.paths.on_rtt_key(
                PathKey {
                    addr: relay_peer,
                    via_turn: false,
                },
                20_000,
                now,
            );
            let _ = s.paths.on_rtt_key(
                PathKey {
                    addr: direct_peer,
                    via_turn: false,
                },
                30_000,
                now,
            );
            assert_eq!(s.paths.active_addr(), Some(relay_peer));
        }
        sender.add_remote_candidate_json(&cand_json).unwrap();
        assert!(!sender.stats().unwrap().is_relayed);
        assert_eq!(
            sender.active_peer_addr().as_deref(),
            Some("203.0.113.88:50000")
        );
    }

    #[test]
    fn colocated_stun_and_turn_on_same_port_both_succeed() {
        let coturn = MockCoturnServer::start("1799999999:coloc", "coloc-secret", false);
        let turn_json = coturn.turn_servers_json("1799999999:coloc", "coloc-secret");
        let stun_csv = format!("{}:{}", coturn.addr.ip(), coturn.addr.port());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["198.51.100.250".to_string()],
                stun_servers: Some(stun_csv),
                identity: IdentityKeys::generate(),
                expected_peer_sign_public: None,
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(turn_json),
                turn_max_kbps: 4_500,
            },
            Arc::new(TestCallbacks::default()),
        )
        .unwrap();

        let offer = NativeOfferTicket::from_json(&sender.sender_local_offer_json().unwrap()).unwrap();
        let expected_stun = format!("203.0.113.222:{}", sender.local_port());
        assert!(
            offer.endpoints.contains(&expected_stun),
            "co-located STUN 0x0101 Binding Response from TURN server port must not be swallowed (got {:?})",
            offer.endpoints
        );
        assert!(
            offer.endpoints.iter().any(|e| e.starts_with("turn:")),
            "co-located TURN allocation must also succeed (got {:?})",
            offer.endpoints
        );
    }

    #[test]
    fn lan_offer_and_answer_never_block_on_dead_turn_server() {
        // Blackholed TURN UDP socket (never replies) must add ZERO latency to LAN offer/answer/connect!
        let dead_turn = UdpSocket::bind("127.0.0.1:0").unwrap();
        let dead_addr = dead_turn.local_addr().unwrap();
        let dead_turn_json = format!(
            "[{{\"urls\":[\"turn:{}:{}?transport=udp\"],\"username\":\"u\",\"credential\":\"p\"}}]",
            dead_addr.ip(),
            dead_addr.port()
        );

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let t0 = Instant::now();
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(dead_turn_json.clone()),
                turn_max_kbps: 6_000,
            },
            sender_cb.clone(),
        )
        .unwrap();

        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: recv_id,
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 150,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(dead_turn_json),
                turn_max_kbps: 6_000,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();
        let offer_answer_ms = t0.elapsed().as_millis();

        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }
        let connect_ms = t0.elapsed().as_millis();

        assert!(
            offer_answer_ms <= 60,
            "dead TURN server must NOT block LAN offer/answer (took {offer_answer_ms}ms)"
        );
        assert!(
            connect_ms <= 100,
            "LAN connect with dead TURN must stay <100ms (took {connect_ms}ms)"
        );
        assert!(sender.stats().unwrap().is_lan);
        assert!(!sender.stats().unwrap().is_relayed);
        assert!(receiver.stats().unwrap().is_lan);
        assert!(!receiver.stats().unwrap().is_relayed);
    }

    #[test]
    fn path_table_rtt_aware_tier2_vs_tier3_blocks_proxy_hijack_and_demotes_slow_proxy() {
        let lan = PathKey {
            addr: "192.168.1.9:50000".parse().unwrap(),
            via_turn: false,
        };
        let ts = PathKey {
            addr: "100.100.10.2:50000".parse().unwrap(),
            via_turn: false,
        };
        let proxy_t2 = PathKey {
            addr: "34.1.139.127:50000".parse().unwrap(),
            via_turn: false,
        };
        let domestic_t2 = PathKey {
            addr: "183.221.18.51:50000".parse().unwrap(),
            via_turn: false,
        };

        // 1. Active 37ms Tailscale MUST reject unmeasured & 440ms proxy Tier 2,
        //    hold within 3.0s, and MUST promote 34ms domestic ISP Tier 2 after 3.0s hold!
        let mut pt = PathTable::default();
        assert_eq!(pt.on_rtt_key(ts, 37_000, 100_000), Some(ts));
        // Keep `ts` fresh while testing non-failover Tier 2 transitions.
        assert_eq!(pt.on_rtt_key(ts, 37_000, 2_000_000), None);
        // Unmeasured Tier 2 packet after hold must NOT hijack verified Tailscale!
        assert_eq!(pt.on_rx_key(proxy_t2, 3_200_000), None);
        assert_eq!(pt.active_key(), Some(ts));
        // Measured 440ms overseas Clash/Surge proxy exit must NOT hijack 37ms Tailscale!
        assert_eq!(pt.on_rtt_key(proxy_t2, 440_000, 3_300_000), None);
        assert_eq!(pt.active_key(), Some(ts));
        // Real 34ms China domestic ISP direct Tier 2 promotes cleanly over 37ms Tailscale!
        assert_eq!(pt.on_rtt_key(domestic_t2, 34_000, 3_400_000), Some(domestic_t2));
        assert_eq!(pt.active_key(), Some(domestic_t2));

        // 2. Active 440ms Tier 2 proxy MUST actively demote to verified 37ms Tier 3 Tailscale
        //    after 3.0s hold, and MUST NOT flap back inside the hysteresis dead-band!
        let mut pt2 = PathTable::default();
        assert_eq!(pt2.on_rtt_key(proxy_t2, 440_000, 100_000), Some(proxy_t2));
        // Before 3.0s hold: holds steady (even at 700ms).
        assert_eq!(pt2.on_rtt_key(ts, 37_000, 700_000), None);
        assert_eq!(pt2.on_rtt_key(proxy_t2, 440_000, 2_000_000), None);
        // After 3.0s hold (`440ms > 37ms * 2 + 40ms = 114ms`, structural min_rtt proxy gap): demotes!
        assert_eq!(pt2.on_rtt_key(ts, 37_000, 3_200_000), Some(ts));
        assert_eq!(pt2.active_key(), Some(ts));
        // Keepalive sample on proxy (even improving to 95ms, still > 37*1.35+30 = 79.95ms): NO flap!
        // Keep `ts` fresh (<2.5s) so this tests anti-flap dead-band rather than stale failover.
        assert_eq!(pt2.on_rtt_key(ts, 37_000, 9_000_000), None);
        assert_eq!(pt2.on_rtt_key(proxy_t2, 95_000, 9_500_000), None);
        assert_eq!(pt2.active_key(), Some(ts));

        // 3. Active 440ms Tier 2 proxy switches straight to faster 34ms domestic ISP Tier 2 after 3.0s hold!
        let mut pt3 = PathTable::default();
        assert_eq!(pt3.on_rtt_key(proxy_t2, 440_000, 100_000), Some(proxy_t2));
        assert_eq!(pt3.on_rtt_key(proxy_t2, 440_000, 2_000_000), None);
        assert_eq!(pt3.on_rtt_key(domestic_t2, 34_000, 3_200_000), Some(domestic_t2));
        assert_eq!(pt3.active_key(), Some(domestic_t2));

        // 4. Verified LAN Tier 0 anti-hijack stays 100% intact against both Tier 2 & Tier 3!
        let mut pt4 = PathTable::default();
        assert_eq!(pt4.on_rtt_key(lan, 8_000, 100_000), Some(lan));
        assert_eq!(pt4.on_rtt_key(lan, 8_000, 2_000_000), None);
        assert_eq!(pt4.on_rtt_key(domestic_t2, 5_000, 3_300_000), None);
        assert_eq!(pt4.on_rtt_key(ts, 5_000, 3_400_000), None);
        assert_eq!(pt4.active_key(), Some(lan));
    }

    #[test]
    fn same_64_global_ipv6_tier0_and_wifi_pause_storm_zero_switches() {
        let same_lan_v6 = PathKey {
            addr: "[2409:8a62:e42:e4f0:4850:26a3:cecb:72ad]:54719".parse().unwrap(),
            via_turn: false,
        };
        let remote_wan_v6 = PathKey {
            addr: "[2409:8a62:e42:dead::1]:54719".parse().unwrap(),
            via_turn: false,
        };
        let ts = PathKey {
            addr: "100.116.180.12:54719".parse().unwrap(),
            via_turn: false,
        };

        // 1. Same-/64 Global IPv6 classifies as Tier 0 on-link LAN and NEVER demotes to Tailscale!
        let mut pt = PathTable::default();
        pt.set_local_v6_lan_prefixes(vec![[0x2409, 0x8a62, 0x0e42, 0xe4f0]]);
        pt.add_candidate_ex(same_lan_v6.addr, false, false, false);
        pt.add_candidate_ex(remote_wan_v6.addr, false, false, false);
        pt.add_candidate_ex(ts.addr, false, false, false);
        assert_eq!(pt.on_rtt_key(same_lan_v6, 14_000, 100_000), Some(same_lan_v6));
        assert_eq!(pt.active_entry().unwrap().tier(), 0);
        assert!(pt.active_entry().unwrap().is_private_lan);
        assert!(pt.active_entry().unwrap().is_same_lan_v6);

        // Simulate 10s of 524ms-period 250ms Wi-Fi pauses + 500ms keepalives + 3s idle Tailscale 14ms probes!
        let mut switches = 0u32;
        for step in 1..=20u64 {
            let t = 100_000 + step * 500_000;
            // Every 500ms keepalive lands on a 250ms Wi-Fi spike while 15ms feedbacks measure 14ms in between.
            pt.update_active_rtt(14_000, t - 200_000);
            pt.update_active_rtt(14_000, t - 100_000);
            if pt.on_rtt_key(same_lan_v6, 250_000, t).is_some() {
                switches += 1;
            }
            if step % 6 == 0 && pt.on_rtt_key(ts, 14_000, t + 10_000).is_some() {
                switches += 1;
            }
        }
        assert_eq!(switches, 0, "same-/64 Global IPv6 LAN must suffer ZERO switches under 500ms Wi-Fi pauses");
        assert_eq!(pt.active_key(), Some(same_lan_v6));

        // 2. Even cross-subnet Tier 2 IPv6 (14ms baseline) vs idle 14ms Tailscale must NOT ping-pong
        //    on 500ms 250ms Wi-Fi radio pauses!
        let mut pt2 = PathTable::default();
        pt2.set_local_v6_lan_prefixes(vec![[0x2409, 0x8a62, 0x0e42, 0xe4f0]]);
        assert_eq!(pt2.on_rtt_key(remote_wan_v6, 14_000, 100_000), Some(remote_wan_v6));
        assert_eq!(pt2.active_entry().unwrap().tier(), 2);
        let mut t2_switches = 0u32;
        for step in 1..=20u64 {
            let t = 100_000 + step * 500_000;
            pt2.update_active_rtt(14_000, t - 200_000);
            pt2.update_active_rtt(14_000, t - 100_000);
            if pt2.on_rtt_key(remote_wan_v6, 250_000, t).is_some() {
                t2_switches += 1;
            }
            if step % 6 == 0 && pt2.on_rtt_key(ts, 14_000, t + 10_000).is_some() {
                t2_switches += 1;
            }
        }
        assert_eq!(t2_switches, 0, "Tier 2 direct IPv6 (14ms baseline) must NOT ping-pong with Tailscale on 250ms Wi-Fi pauses");
        assert_eq!(pt2.active_key(), Some(remote_wan_v6));
    }

    #[test]
    fn rfc1918_ipv4_lan_pinned_against_same_64_global_ipv6_flapping() {
        let lan_v4 = PathKey {
            addr: "192.168.1.9:55403".parse().unwrap(),
            via_turn: false,
        };
        let same_lan_v6 = PathKey {
            addr: "[2409:8a62:e42:e4f0:4850:26a3:cecb:72ad]:55403"
                .parse()
                .unwrap(),
            via_turn: false,
        };

        // 1. Live RFC1918 IPv4 LAN carrying 65 Mbps video (16-24ms RTT) must NEVER be hijacked by
        //    an idle same-/64 global IPv6 probe measuring 8ms RTT!
        let mut pt = PathTable::default();
        pt.set_local_v6_lan_prefixes(vec![[0x2409, 0x8a62, 0x0e42, 0xe4f0]]);
        pt.add_candidate_ex(lan_v4.addr, false, false, false);
        pt.add_candidate_ex(same_lan_v6.addr, false, false, false);
        assert_eq!(pt.on_rtt_key(lan_v4, 16_000, 100_000), Some(lan_v4));
        assert_eq!(pt.active_key(), Some(lan_v4));
        assert!(!pt.active_entry().unwrap().is_same_lan_v6);

        let mut switches = 0u32;
        for step in 1..=20u64 {
            let t = 100_000 + step * 1_000_000;
            if pt.on_rtt_key(lan_v4, 18_000 + (step % 3) * 3_000, t).is_some() {
                switches += 1;
            }
            if pt.on_rtt_key(same_lan_v6, 7_500, t + 50_000).is_some() {
                switches += 1;
            }
        }
        assert_eq!(
            switches, 0,
            "idle same-/64 Global IPv6 probes must NEVER hijack active RFC1918 IPv4 LAN"
        );
        assert_eq!(pt.active_key(), Some(lan_v4));

        // 2. Probing same-/64 IPv6 relaxes to 10s while RFC1918 IPv4 LAN stays fresh.
        let t_base = 25_000_000;
        pt.on_rx_key(lan_v4, t_base);
        let first_probe = pt.take_due_probes_keys(t_base);
        assert_eq!(first_probe, vec![same_lan_v6]);
        pt.on_rx_key(lan_v4, t_base + 4_000_000);
        assert!(
            pt.take_due_probes_keys(t_base + 4_000_000).is_empty(),
            "same-/64 IPv6 must not be probed every 3s while RFC1918 IPv4 LAN is fresh"
        );
        pt.on_rx_key(lan_v4, t_base + 10_100_000);
        assert_eq!(
            pt.take_due_probes_keys(t_base + 10_100_000),
            vec![same_lan_v6]
        );

        // 3. If RFC1918 IPv4 genuinely goes stale (>2.5s), instant failover to warm same-/64 IPv6 works.
        let t_failover = t_base + 13_000_000;
        assert_eq!(pt.on_rtt_key(same_lan_v6, 10_000, t_failover), Some(same_lan_v6));
        assert_eq!(pt.active_key(), Some(same_lan_v6));

        // 4. When RFC1918 IPv4 recovers cleanly after hold, it promotes back to RFC1918 IPv4 and stays pinned.
        let t_recover = t_failover + 4_000_000;
        assert_eq!(pt.on_rtt_key(lan_v4, 14_000, t_recover), Some(lan_v4));
        assert_eq!(pt.active_key(), Some(lan_v4));

        // 5. Even if active RFC1918 IPv4 transiently slips into Tier 1 (e.g. Wi-Fi loss burst >= 15%
        //    or min_rtt >= 35ms), an idle Tier 0 same-/64 Global IPv6 probe must NEVER hijack it!
        pt.update_active_loss(0.8);
        pt.update_active_loss(0.8);
        assert_eq!(pt.active_entry().unwrap().tier(), 1);
        let t_blip = t_recover + 1_000_000;
        assert_eq!(pt.on_rx_key(lan_v4, t_blip), None);
        assert_eq!(
            pt.on_rtt_key(same_lan_v6, 9_000, t_blip + 10_000),
            None,
            "idle same-/64 Global IPv6 must NEVER hijack fresh Tier 1 RFC1918 IPv4 LAN"
        );
        assert_eq!(pt.active_key(), Some(lan_v4));

        // 6. If RFC1918 IPv4 had high loss_ewma right before going stale and failing over to IPv6,
        //    clean standby probe replies on RFC1918 IPv4 decay loss_ewma so it recovers back to Tier 0!
        let t_stale2 = t_blip + 3_000_000;
        assert_eq!(pt.on_rtt_key(same_lan_v6, 12_000, t_stale2), Some(same_lan_v6));
        assert_eq!(pt.active_key(), Some(same_lan_v6));
        let mut recovered = false;
        for step in 1..=6u64 {
            let t_probe = t_stale2 + 3_500_000 + step * 1_000_000;
            if pt.on_rtt_key(lan_v4, 11_000, t_probe) == Some(lan_v4) {
                recovered = true;
                break;
            }
        }
        assert!(recovered, "RFC1918 IPv4 must decay stale loss_ewma on standby probes and recover from IPv6");
        assert_eq!(pt.active_key(), Some(lan_v4));

        // 7. If initial handshake arrives on same-/64 Global IPv6 1ms ahead of RFC1918 IPv4,
        //    verified healthy RFC1918 IPv4 promotes immediately without waiting 3s!
        let mut pt_init = PathTable::default();
        pt_init.set_local_v6_lan_prefixes(vec![[0x2409, 0x8a62, 0x0e42, 0xe4f0]]);
        assert_eq!(pt_init.on_rtt_key(same_lan_v6, 14_000, 100_000), Some(same_lan_v6));
        assert_eq!(
            pt_init.on_rtt_key(lan_v4, 12_000, 115_000),
            Some(lan_v4),
            "initial same-/64 IPv6 connect must promote immediately to healthy RFC1918 IPv4"
        );
        assert_eq!(pt_init.active_key(), Some(lan_v4));
    }

    #[test]
    fn connected_state_callback_deduplicates_unchanged_peer_and_defaults_400ms_deadline() {
        let sender_cb = Arc::new(TestCallbacks::default());
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: IdentityKeys::generate(),
                expected_peer_sign_public: None,
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 0, // Must default to 400ms!
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb,
        )
        .unwrap();

        let mut s = sender.shared.lock().unwrap();
        assert_eq!(
            s.frame_deadline_us, 400_000,
            "default frame_deadline_ms must be 400ms to survive 150-332ms Wi-Fi pauses"
        );
        let peer_v6 = PathKey {
            addr: "[2409:8a62:e42:e4f0:4850:26a3:cecb:72ad]:54719".parse().unwrap(),
            via_turn: false,
        };
        s.paths.set_local_v6_lan_prefixes(vec![[0x2409, 0x8a62, 0x0e42, 0xe4f0]]);
        let _ = s.paths.on_rtt_key(peer_v6, 14_000, 100_000);
        s.sync_cc_active_path();
        s.cc.on_handshake_rtt(14_000, 100_000);

        // Initial Connected transition fires exactly once.
        let ev0 = s.transition_state(TransportState::Connected);
        assert!(ev0.is_some());
        assert!(ev0.unwrap().2, "same-/64 IPv6 peer must report is_lan == true");

        // Repeated keepalives/feedbacks with 25ms..180ms Wi-Fi spikes on the SAME peer emit ZERO duplicates!
        for step in 1..=20u64 {
            let rtt = if step % 2 == 0 { 180_000 } else { 24_600 };
            s.cc.on_keepalive_rtt(rtt);
            assert!(
                s.emit_connected_if_changed().is_none(),
                "must NEVER emit duplicate Connected callback for unchanged (peer, is_lan, is_relayed)"
            );
        }

        // Switching to a genuinely different path (e.g. Tailscale WAN) emits exactly once, then deduplicates.
        let ts_peer = PathKey {
            addr: "100.116.180.12:54719".parse().unwrap(),
            via_turn: false,
        };
        let prev = s.paths.active_key();
        // Force failover after >2.5s silence on peer_v6.
        let sw = s.paths.on_rtt_key(ts_peer, 38_000, 4_000_000);
        let ev1 = s.apply_path_switch(prev, sw, 4_000_000);
        assert!(ev1.is_some(), "genuine path switch must notify Connected once");
        assert!(!ev1.unwrap().2, "38ms Tailscale failover must report is_lan == false");
        assert!(
            s.emit_connected_if_changed().is_none(),
            "subsequent check on same Tailscale peer must deduplicate"
        );
    }

    #[test]
    fn multichunk_control_above_4736_bytes_reassembles_and_backs_off_without_flood() {
        use std::sync::atomic::AtomicUsize;

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let proxy = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy.set_nonblocking(true).unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();

        let drop_sender_ctrl_indices = Arc::new(Mutex::new(vec![0usize, 11usize, 30usize]));
        let blackhole_ctrl_acks = Arc::new(AtomicBool::new(false));
        let sender_ctrl_tx_count = Arc::new(AtomicUsize::new(0));
        let proxy_run = Arc::new(AtomicBool::new(true));

        let drops_t = Arc::clone(&drop_sender_ctrl_indices);
        let bh_t = Arc::clone(&blackhole_ctrl_acks);
        let cnt_t = Arc::clone(&sender_ctrl_tx_count);
        let pr_t = Arc::clone(&proxy_run);
        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            let mut seen_sender_ctrl = 0usize;
            while pr_t.load(Ordering::Relaxed) {
                match proxy.recv_from(&mut buf) {
                    Ok((n, src)) => {
                        let dst = if src == sender_addr { recv_addr } else { sender_addr };
                        if n >= 20 && buf[5] == PKT_CONTROL {
                            if src == sender_addr {
                                let seq_idx = seen_sender_ctrl;
                                seen_sender_ctrl += 1;
                                cnt_t.fetch_add(1, Ordering::SeqCst);
                                if drops_t.lock().unwrap().contains(&seq_idx) {
                                    continue;
                                }
                            } else if bh_t.load(Ordering::SeqCst) {
                                // Drop receiver's PKT_CONTROL ACKs during anti-flood test phase.
                                continue;
                            }
                        }
                        let _ = proxy.send_to(&buf[..n], dst);
                    }
                    Err(_) => thread::sleep(Duration::from_micros(200)),
                }
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        let raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();
        let proxied_answer = raw_answer.replace(
            &format!("127.0.0.1:{}", receiver.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        sender.sender_accept_answer_json(&proxied_answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // 1. Send >=5-chunk (6,500B Retina cursor PNG JSON), 15-chunk (16,000B), and max 65,536B (59-chunk)
        //    messages with packet drops across chunks; ALL must reassemble cleanly with ZERO deadlock!
        let msg_6k: Vec<u8> = (0..6_500usize).map(|i| ((i * 17 + 3) & 0xff) as u8).collect();
        let msg_16k: Vec<u8> = (0..16_000usize).map(|i| ((i * 31 + 11) & 0xff) as u8).collect();
        let msg_64k: Vec<u8> = (0..65_536usize).map(|i| ((i * 7 + 29) & 0xff) as u8).collect();
        sender.send_control(&msg_6k).unwrap();
        sender.send_control(&msg_16k).unwrap();
        sender.send_control(&msg_64k).unwrap();

        let w = Instant::now();
        while recv_cb.controls.lock().unwrap().len() < 3
            || !sender.shared.lock().unwrap().ctrl_tx.is_empty()
        {
            assert!(
                w.elapsed() < Duration::from_secs(3),
                "large multi-chunk PKT_CONTROL deadlocked! delivered={} ctrl_tx_rem={}",
                recv_cb.controls.lock().unwrap().len(),
                sender.shared.lock().unwrap().ctrl_tx.len()
            );
            thread::sleep(Duration::from_millis(5));
        }
        {
            let delivered = recv_cb.controls.lock().unwrap();
            assert_eq!(delivered[0], msg_6k);
            assert_eq!(delivered[1], msg_16k);
            assert_eq!(delivered[2], msg_64k);
        }

        // 2. Anti-flood check: with ACKs blackholed, a 6-chunk message (~6,500B) must back off
        //    exponentially (35ms -> 70ms -> 140ms -> 280ms) instead of flooding every 25ms!
        blackhole_ctrl_acks.store(true, Ordering::SeqCst);
        sender_ctrl_tx_count.store(0, Ordering::SeqCst);
        sender.send_control(&msg_6k).unwrap();
        thread::sleep(Duration::from_millis(400));
        let sent_400ms = sender_ctrl_tx_count.load(Ordering::SeqCst);
        // 6 chunks * (initial + ~4 backed-off retransmits) <= 36 pkts (vs ~96 pkts under fixed 25ms flood).
        assert!(
            sent_400ms >= 6 && sent_400ms <= 42,
            "6-chunk unacked control must back off cleanly without flooding (sent {sent_400ms} pkts in 400ms)"
        );

        // Re-enable ACKs -> receiver re-ACKs duplicate msg_id and drains sender's ctrl_tx cleanly!
        blackhole_ctrl_acks.store(false, Ordering::SeqCst);
        let w2 = Instant::now();
        while !sender.shared.lock().unwrap().ctrl_tx.is_empty() {
            assert!(w2.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(5));
        }

        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();
    }

    #[test]
    fn symmetric_nat_preserves_turn_candidate_ahead_of_12_pred_candidates_and_connects() {
        let coturn = MockCoturnServer::start("1799999999:symturn", "sym-secret", false);
        let turn_json = coturn.turn_servers_json("1799999999:symturn", "sym-secret");

        // 2 mock STUN servers creating a +2 linear-stride symmetric NAT (generates 12 `pred:` entries).
        let stun1 = UdpSocket::bind("127.0.0.1:0").unwrap();
        let stun2 = UdpSocket::bind("127.0.0.1:0").unwrap();
        let stun1_addr = stun1.local_addr().unwrap();
        let stun2_addr = stun2.local_addr().unwrap();
        let spawn_stun = |sock: UdpSocket, port: u16| {
            thread::spawn(move || {
                let _ = sock.set_read_timeout(Some(Duration::from_secs(2)));
                let mut buf = [0u8; 512];
                if let Ok((n, from)) = sock.recv_from(&mut buf) {
                    if stun::is_stun_packet(&buf[..n]) {
                        let mut tx_id = [0u8; 12];
                        tx_id.copy_from_slice(&buf[8..20]);
                        let resp = stun::build_xor_mapped_response(
                            &tx_id,
                            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 44)), port),
                        );
                        let _ = sock.send_to(&resp, from);
                    }
                }
            })
        };
        let h1 = spawn_stun(stun1, 42000);
        let h2 = spawn_stun(stun2, 42002);

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        // Multi-homed symmetric-NAT host: 4 unreachable non-LAN/Tailscale/IPv6 IPs + 2 STUN reflexive
        // + 12 `pred:` + 1 `turn:` = 19 total endpoints (> legacy 16-entry truncation limit!).
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec![
                    "198.51.100.250".to_string(),
                    "198.51.100.251".to_string(),
                    "198.51.100.252".to_string(),
                    "100.64.10.20".to_string(),
                ],
                stun_servers: Some(format!("{stun1_addr},{stun2_addr}")),
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 4000,
                frame_deadline_ms: 250,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(turn_json.clone()),
                turn_max_kbps: 4_500,
            },
            sender_cb.clone(),
        )
        .unwrap();

        let offer_json = sender.sender_local_offer_json().unwrap();
        let _ = h1.join();
        let _ = h2.join();

        let offer = NativeOfferTicket::from_json(&offer_json).unwrap();
        assert!(
            offer.endpoints.len() >= 19,
            "expected >=19 endpoints preserved without 16-cap truncation (got {}: {:?})",
            offer.endpoints.len(),
            offer.endpoints
        );
        let turn_pos = offer
            .endpoints
            .iter()
            .position(|e| e.starts_with("turn:"))
            .expect("symmetric-NAT offer MUST preserve turn: relay candidate");
        let first_pred_pos = offer
            .endpoints
            .iter()
            .position(|e| e.starts_with("pred:"))
            .expect("symmetric-NAT offer must include pred: candidates");
        let pred_count = offer
            .endpoints
            .iter()
            .filter(|e| e.starts_with("pred:"))
            .count();
        assert!(pred_count >= 10, "expected >=10 pred: entries, got {pred_count}");
        assert!(
            turn_pos < first_pred_pos && turn_pos < 16,
            "turn: candidate (idx {turn_pos}) must be ordered BEFORE pred: (idx {first_pred_pos}) and <16 for legacy peers: {:?}",
            offer.endpoints
        );

        // Receiver connects end-to-end purely from the offer/answer tickets over TURN!
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["198.51.100.253".to_string()],
                stun_servers: Some("off".to_string()),
                identity: recv_id,
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 4000,
                frame_deadline_ms: 250,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(turn_json),
                turn_max_kbps: 4_500,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let answer_json = receiver.receiver_connect_offer_json(&offer_json).unwrap();
        sender.sender_accept_answer_json(&answer_json).unwrap();

        let wait = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(
                wait.elapsed() < Duration::from_secs(3),
                "symmetric-NAT TURN fallback handshake timed out"
            );
            thread::sleep(Duration::from_millis(10));
        }
        assert!(sender.stats().unwrap().is_relayed);
        assert!(receiver.stats().unwrap().is_relayed);
    }

    #[test]
    fn clash_fake_ip_filtered_from_advertised_and_remote_candidates() {
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec![
                    "198.18.0.1".to_string(),
                    "198.19.255.254".to_string(),
                    "::ffff:198.18.1.2".to_string(),
                    "127.0.0.1".to_string(),
                ],
                stun_servers: Some("off".to_string()),
                identity: IdentityKeys::generate(),
                expected_peer_sign_public: None,
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            Arc::new(TestCallbacks::default()),
        )
        .unwrap();

        let offer = NativeOfferTicket::from_json(&sender.sender_local_offer_json().unwrap()).unwrap();
        assert!(
            offer
                .endpoints
                .iter()
                .all(|e| !e.contains("198.18.") && !e.contains("198.19.")),
            "Clash Fake-IP must never appear in offer.endpoints: {:?}",
            offer.endpoints
        );

        sender
            .add_remote_candidate_json(r#"{"ip":"198.18.0.5","port":50000,"relayed":false}"#)
            .unwrap();
        sender
            .add_remote_candidate_json(r#"{"ip":"198.19.12.34","port":50001,"relayed":false}"#)
            .unwrap();
        let s = sender.shared.lock().unwrap();
        assert!(
            s.paths.candidate_keys(true).is_empty(),
            "Fake-IP remote candidates must not enter PathTable"
        );
    }

    #[test]
    fn send_video_frame_reset_recovery_race_discards_stale_encoded_shards() {
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: IdentityKeys::generate(),
                expected_peer_sign_public: None,
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            Arc::new(TestCallbacks::default()),
        )
        .unwrap();

        {
            let mut s = sender.shared.lock().unwrap();
            s.state = TransportState::Connected;
        }

        let old_idr = VideoFrameMeta {
            frame_id: 0,
            ref_frame_id: 0,
            ltr_token: 10,
            captured_us: 100_000,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags: FRAME_FLAG_KEY,
            dirty_pct: 100,
        };
        let old_payload = vec![0xaa; 24_000];

        // Phase 1 (locked) + Phase 2 (unlocked RS-FEC encode) for pre-reset stream.
        let prepared = sender
            .shared
            .lock()
            .unwrap()
            .prepare_video_frame(old_idr, old_payload.len())
            .unwrap();
        let encoded = encode_video_frame_shards(prepared, &old_payload).unwrap();

        // Concurrently during Phase 2, display/codec change invokes `reset_recovery()`.
        sender.reset_recovery().unwrap();

        // Phase 3 MUST reject committing the stale pre-reset shards and preserve clean reset state!
        let res = sender
            .shared
            .lock()
            .unwrap()
            .commit_video_frame_shards(encoded);
        assert!(
            res.is_err(),
            "stale pre-reset shards must be rejected after reset_recovery()"
        );
        {
            let s = sender.shared.lock().unwrap();
            assert!(s.paced_shards.is_empty(), "paced_shards must stay empty after rejected stale commit");
            assert_eq!(s.paced_bytes, 0);
            assert!(s.retransmit_cache.is_empty());
            assert_eq!(s.frames_sent, 0);
            assert!(
                s.ltr.advice().0,
                "LTR must still require a fresh keyframe after reset_recovery()"
            );
        }

        // A new-epoch IDR after reset_recovery() commits cleanly!
        let new_idr = VideoFrameMeta {
            frame_id: 0,
            ref_frame_id: 0,
            ltr_token: 20,
            captured_us: 200_000,
            width: 2560,
            height: 1440,
            codec: 2,
            chroma: 0,
            flags: FRAME_FLAG_KEY,
            dirty_pct: 100,
        };
        let fid = sender.send_video_frame(new_idr, &vec![0xbb; 16_000]).unwrap();
        assert!(fid > 0);
        let s = sender.shared.lock().unwrap();
        assert_eq!(s.frames_sent, 1);
        assert!(!s.paced_shards.is_empty());
        assert_eq!(s.retransmit_cache.len(), 1);
        assert_eq!(s.retransmit_cache.front().unwrap().0, fid);
    }

    #[test]
    fn pkt_feedback_rejects_inactive_path_and_pre_switch_samples_from_cc() {
        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: Some("off".to_string()),
                identity: IdentityKeys::generate(),
                expected_peer_sign_public: None,
                cc: CcConfig::default(),
                handshake_timeout_ms: 2500,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 4_500,
            },
            Arc::new(TestCallbacks::default()),
        )
        .unwrap();

        let turn_key = PathKey {
            addr: "198.51.100.20:49160".parse().unwrap(),
            via_turn: true,
        };
        let lan_key = PathKey {
            addr: "192.168.1.50:50000".parse().unwrap(),
            via_turn: false,
        };

        let mut s = sender.shared.lock().unwrap();
        s.state = TransportState::Connected;
        s.paths.add_candidate_ex(turn_key.addr, true, true, false);
        s.paths.add_candidate_ex(lan_key.addr, false, false, false);
        s.ltr.on_frame_encoded_at(
            12,
            &VideoFrameMeta {
                frame_id: 12,
                ref_frame_id: 0,
                ltr_token: 99,
                captured_us: 1_000_000,
                width: 1920,
                height: 1080,
                codec: 2,
                chroma: 0,
                flags: FRAME_FLAG_KEY | crate::protocol::FRAME_FLAG_LTR_MARK,
                dirty_pct: 100,
            },
            1_000_000,
        );

        // Start on 120ms TURN relay, then roam UP to 2ms LAN at t = 5_000_000.
        let _ = s.paths.on_rtt_key(turn_key, 120_000, 1_000_000);
        s.sync_cc_active_path();
        s.cc.on_handshake_rtt(120_000, 1_000_000);

        let prev = s.paths.active_key();
        let sw = s.paths.on_rtt_key(lan_key, 2_000, 5_000_000);
        assert_eq!(sw, Some(lan_key));
        let _ = s.apply_path_switch(prev, sw, 5_000_000);
        assert!(s.cc.is_lan());
        let rtt_after_switch = s.cc.rtt_us();
        let bps_after_switch = s.cc.target_bitrate_bps();
        assert!(rtt_after_switch <= 5_000, "LAN RTT should be ~2ms, got {rtt_after_switch}");

        // 1. Late PKT_FEEDBACK arriving on old TURN path (120ms RTT + 25% loss + LTR ACK 99):
        //    MUST NOT poison LAN RTT, loss, or CC bitrate, while STILL honoring LTR ACK!
        let stale_turn_fb = FeedbackWire {
            echoed_send_us: 4_920_000,
            recv_now_us: 4_980_000,
            highest_pkt_seq: 100,
            acked_bytes_total: 50_000,
            lost_packets: 10,
            received_packets: 30,
            last_decoded_frame: 12,
            last_acked_ltr_token: 99,
            nacks: Vec::new(),
        };
        let _ = s.ingest_feedback(turn_key, &stale_turn_fb, 5_040_000);
        assert_eq!(s.cc.rtt_us(), rtt_after_switch, "inactive TURN feedback must not poison CC RTT");
        assert_eq!(s.cc.target_bitrate_bps(), bps_after_switch);
        assert!(s.cc.is_lan());
        assert_eq!(s.paths.active_entry().unwrap().loss_ewma, 0.0);
        assert_eq!(
            s.ltr.advice().2,
            Some(99),
            "end-to-end LTR decode ACK must still be honored regardless of feedback path"
        );

        // 2. PKT_FEEDBACK arriving on the new LAN path carrying a pre-switch shard timestamp
        //    (before any post-switch shard has been sent) MUST ALSO NOT poison LAN RTT/CC!
        let pre_switch_lan_fb = FeedbackWire {
            echoed_send_us: 4_940_000,
            recv_now_us: 5_040_000,
            highest_pkt_seq: 101,
            acked_bytes_total: 52_000,
            lost_packets: 8,
            received_packets: 24,
            last_decoded_frame: 12,
            last_acked_ltr_token: 99,
            nacks: Vec::new(),
        };
        let _ = s.ingest_feedback(lan_key, &pre_switch_lan_fb, 5_060_000);
        assert_eq!(s.cc.rtt_us(), rtt_after_switch, "pre-switch shard timestamp must not poison new LAN path");
        assert_eq!(s.paths.active_entry().unwrap().loss_ewma, 0.0);

        // 3. Once a post-switch video shard is transmitted at t = 5_070_000, fresh LAN feedback
        //    with echoed_send_us >= 5_070_000 updates RTT & CC cleanly!
        s.first_post_switch_shard_send_us = 5_070_000;
        let fresh_lan_fb = FeedbackWire {
            echoed_send_us: 5_070_000,
            recv_now_us: 5_072_000,
            highest_pkt_seq: 110,
            acked_bytes_total: 64_000,
            lost_packets: 0,
            received_packets: 20,
            last_decoded_frame: 13,
            last_acked_ltr_token: 99,
            nacks: Vec::new(),
        };
        let _ = s.ingest_feedback(lan_key, &fresh_lan_fb, 5_074_000);
        assert!(s.cc.is_lan());
        assert!(
            s.cc.rtt_us() > 0 && s.cc.rtt_us() <= 5_000,
            "fresh LAN feedback must update active RTT cleanly (got {})",
            s.cc.rtt_us()
        );
    }

    #[test]
    fn silent_active_path_triggers_emergency_failover_probes_including_turn() {
        let mut pt = PathTable::default();
        let lan = PathKey {
            addr: "192.168.1.10:50000".parse().unwrap(),
            via_turn: false,
        };
        let wan = PathKey {
            addr: "203.0.113.10:50000".parse().unwrap(),
            via_turn: false,
        };
        let relay = PathKey {
            addr: "198.51.100.20:49160".parse().unwrap(),
            via_turn: true,
        };
        pt.add_candidate_ex(lan.addr, false, false, false);
        pt.add_candidate_ex(wan.addr, false, false, false);
        pt.add_candidate_ex(relay.addr, true, true, false);

        assert_eq!(pt.on_rtt_key(lan, 4_000, 1_000_000), Some(lan));
        // While LAN is fresh (t = 1.5s, 0.5s since rx), TURN is NOT probed.
        let p_fresh = pt.take_due_probes_keys(1_500_000);
        assert!(p_fresh.contains(&wan));
        assert!(!p_fresh.contains(&relay), "fresh LAN must skip TURN probes");

        // Once LAN goes silent >=1.2s (e.g. Wi-Fi -> 5G drop at t = 2.3s), emergency failover probes
        // MUST immediately include TURN and re-probe WAN every 500ms!
        let p_emerg = pt.take_due_probes_keys(2_300_000);
        assert!(p_emerg.contains(&wan), "silent LAN must rapidly re-probe WAN standby");
        assert!(p_emerg.contains(&relay), "silent LAN must wake TURN standby before 6s disconnect");
    }

    #[test]
    fn four_channel_simultaneous_audio_rx_and_reassembly_without_collision() {
        use crate::protocol::{
            AUDIO_CH_DESKTOP, AUDIO_CH_LIVE_AI, AUDIO_CH_LIVE_MIC, AUDIO_CH_VIRTUAL_MIC,
        };

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Concurrent fragmented (>1196B) + single-datagram frames on ch 0 (desktop) & ch 2 (live AI)
        // downlink, and ch 1 (virtual mic) & ch 3 (live mic) uplink: both fragmented ch 0 and ch 2
        // start at seq=1 in their own per-channel sequence space, proving (channel, seq) isolation!
        let desktop_frag: Vec<u8> = (0..3848usize).map(|i| (i & 0xff) as u8).collect();
        let live_ai_frag: Vec<u8> = (0..2600usize).map(|i| ((i * 5 + 3) & 0xff) as u8).collect();
        let desktop_opus = vec![0x10u8; 96];
        let live_ai_opus = vec![0x20u8; 88];
        let vmic_frag: Vec<u8> = (0..1928usize).map(|i| ((i * 7 + 1) & 0xff) as u8).collect();
        let live_mic_frag: Vec<u8> = (0..1928usize).map(|i| ((i * 11 + 9) & 0xff) as u8).collect();

        sender.send_audio(AUDIO_CH_DESKTOP, desktop_frag.clone()).unwrap();
        sender.send_audio(AUDIO_CH_LIVE_AI, live_ai_frag.clone()).unwrap();
        sender.send_audio(AUDIO_CH_DESKTOP, desktop_opus.clone()).unwrap();
        sender.send_audio(AUDIO_CH_LIVE_AI, live_ai_opus.clone()).unwrap();

        receiver.send_audio(AUDIO_CH_VIRTUAL_MIC, vmic_frag.clone()).unwrap();
        receiver.send_audio(AUDIO_CH_LIVE_MIC, live_mic_frag.clone()).unwrap();

        let w = Instant::now();
        while recv_cb.audio.lock().unwrap().len() < 4
            || sender_cb.audio.lock().unwrap().len() < 2
        {
            assert!(
                w.elapsed() < Duration::from_secs(2),
                "4-channel audio timed out: recv={}, sender={}",
                recv_cb.audio.lock().unwrap().len(),
                sender_cb.audio.lock().unwrap().len()
            );
            thread::sleep(Duration::from_millis(3));
        }

        let got_recv = recv_cb.audio.lock().unwrap();
        assert!(got_recv.contains(&(AUDIO_CH_DESKTOP, desktop_frag)));
        assert!(got_recv.contains(&(AUDIO_CH_LIVE_AI, live_ai_frag)));
        assert!(got_recv.contains(&(AUDIO_CH_DESKTOP, desktop_opus)));
        assert!(got_recv.contains(&(AUDIO_CH_LIVE_AI, live_ai_opus)));

        let got_sender = sender_cb.audio.lock().unwrap();
        assert!(got_sender.contains(&(AUDIO_CH_VIRTUAL_MIC, vmic_frag)));
        assert!(got_sender.contains(&(AUDIO_CH_LIVE_MIC, live_mic_frag)));

        assert_eq!(receiver.shared.lock().unwrap().audio_rx_pending.len(), 0);
        assert_eq!(sender.shared.lock().unwrap().audio_rx_pending.len(), 0);
        assert_eq!(receiver.shared.lock().unwrap().audio_rx_highest_seq[0], 1);
        assert_eq!(receiver.shared.lock().unwrap().audio_rx_highest_seq[2], 1);
        assert_eq!(sender.shared.lock().unwrap().audio_rx_highest_seq[1], 1);
        assert_eq!(sender.shared.lock().unwrap().audio_rx_highest_seq[3], 1);
    }

    #[test]
    fn priority_0_5_audio_beats_video_shard_bursts_and_live_beats_desktop() {
        use crate::protocol::{AUDIO_CH_DESKTOP, AUDIO_CH_LIVE_AI};

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 400,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 400,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        // Intercept proxy records exact wire transmit order from sender -> receiver.
        let proxy = UdpSocket::bind("127.0.0.1:0").unwrap();
        proxy.set_nonblocking(true).unwrap();
        let proxy_port = proxy.local_addr().unwrap().port();
        let sender_addr: SocketAddr = format!("127.0.0.1:{}", sender.local_port()).parse().unwrap();
        let recv_addr: SocketAddr = format!("127.0.0.1:{}", receiver.local_port()).parse().unwrap();
        let proxy_run = Arc::new(AtomicBool::new(true));
        let wire_order: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
        let pr = proxy_run.clone();
        let wo = wire_order.clone();
        let proxy_handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while pr.load(Ordering::Relaxed) {
                match proxy.recv_from(&mut buf) {
                    Ok((n, src)) => {
                        let dst = if src == sender_addr { recv_addr } else { sender_addr };
                        if src == sender_addr
                            && n >= 20
                            && (buf[5] == PKT_AUDIO || buf[5] == PKT_VIDEO_SHARD)
                        {
                            wo.lock().unwrap().push(buf[5]);
                        }
                        let _ = proxy.send_to(&buf[..n], dst);
                    }
                    Err(_) => thread::sleep(Duration::from_micros(100)),
                }
            }
        });

        let raw_offer = sender.sender_local_offer_json().unwrap();
        let proxied_offer = raw_offer.replace(
            &format!("127.0.0.1:{}", sender.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        let raw_answer = receiver.receiver_connect_offer_json(&proxied_offer).unwrap();
        let proxied_answer = raw_answer.replace(
            &format!("127.0.0.1:{}", receiver.local_port()),
            &format!("127.0.0.1:{proxy_port}"),
        );
        sender.sender_accept_answer_json(&proxied_answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Enqueue a large IDR burst (urgent + paced shards), desktop audio (ch 0), and live AI
        // audio (ch 2) atomically under the shared lock so one I/O loop tick sees all of them.
        let idr_bytes = vec![0x77u8; 40_000];
        let meta = VideoFrameMeta {
            frame_id: 1,
            ref_frame_id: 0,
            ltr_token: 1,
            captured_us: 1_000,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags: FRAME_FLAG_KEY,
            dirty_pct: 100,
        };
        let shards =
            fragment_video_frame_ex(meta, &idr_bytes, 1_000, WAN_SHARD_DATA_CHUNK, 0, |_| 2)
                .unwrap();
        assert!(shards.len() >= 30);

        {
            let mut s = sender.shared.lock().unwrap();
            let now_us = s.now_us();
            let deadline = now_us + 400_000;
            // Put first shard in urgent_shards (Priority 1) and rest in paced_shards (Priority 2-3).
            let mut iter = shards.into_iter();
            if let Some(first) = iter.next() {
                s.urgent_shards.push_back(first);
            }
            for sh in iter {
                let is_parity = sh.shard_in_stripe >= sh.stripe_data_shards;
                s.paced_bytes += sh.payload.len() + 64;
                s.paced_shards.push_back(QueuedShard {
                    shard: sh,
                    deadline_us: deadline,
                    is_parity,
                });
            }
            // Enqueue desktop audio FIRST, then live AI audio SECOND — Priority 0.5 must still
            // drain ALL live AI packets ahead of desktop audio, and ALL audio ahead of video shards!
            s.desktop_audio_tx.push_back((AUDIO_CH_DESKTOP, vec![0xD0; 80]));
            s.desktop_audio_tx.push_back((AUDIO_CH_DESKTOP, vec![0xD1; 80]));
            s.live_audio_tx.push_back((AUDIO_CH_LIVE_AI, vec![0xA0; 80]));
            s.live_audio_tx.push_back((AUDIO_CH_LIVE_AI, vec![0xA1; 80]));
        }
        sender.wake_io();

        let w = Instant::now();
        while recv_cb.audio.lock().unwrap().len() < 4 || wire_order.lock().unwrap().len() < 10 {
            assert!(
                w.elapsed() < Duration::from_secs(2),
                "priority 0.5 test timed out: audio={}, wire={}",
                recv_cb.audio.lock().unwrap().len(),
                wire_order.lock().unwrap().len()
            );
            thread::sleep(Duration::from_millis(3));
        }

        // All 4 audio packets MUST hit the wire strictly BEFORE the first video shard!
        let order = wire_order.lock().unwrap().clone();
        assert_eq!(
            &order[..4],
            &[PKT_AUDIO, PKT_AUDIO, PKT_AUDIO, PKT_AUDIO],
            "Priority 0.5 audio must beat urgent & paced video shards; wire order: {:?}",
            &order[..order.len().min(12)]
        );
        assert!(
            order[4..].contains(&PKT_VIDEO_SHARD),
            "video shards must follow after audio burst"
        );

        // Within Priority 0.5, live_audio_tx (ch 2) MUST drain before desktop_audio_tx (ch 0)!
        let audio = recv_cb.audio.lock().unwrap().clone();
        assert_eq!(audio[0], (AUDIO_CH_LIVE_AI, vec![0xA0; 80]));
        assert_eq!(audio[1], (AUDIO_CH_LIVE_AI, vec![0xA1; 80]));
        assert_eq!(audio[2], (AUDIO_CH_DESKTOP, vec![0xD0; 80]));
        assert_eq!(audio[3], (AUDIO_CH_DESKTOP, vec![0xD1; 80]));

        proxy_run.store(false, Ordering::SeqCst);
        let _ = proxy_handle.join();
    }

    #[test]
    fn bounded_live_audio_tx_and_desktop_audio_tx_drop_oldest_on_overflow() {
        use crate::protocol::{
            AUDIO_CH_DESKTOP, AUDIO_CH_LIVE_AI, AUDIO_CH_LIVE_MIC, AUDIO_CH_VIRTUAL_MIC,
        };

        let engine = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: IdentityKeys::generate(),
                expected_peer_sign_public: None,
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            Arc::new(TestCallbacks::default()),
        )
        .unwrap();

        // While disconnected, the I/O loop does not drain audio queues; push past each queue's cap
        // to verify independent drop-oldest bounds (live=128 absorbs bursts, desktop=8 stays real-time).
        for i in 0..140u8 {
            let live_ch = if i % 2 == 0 { AUDIO_CH_LIVE_AI } else { AUDIO_CH_LIVE_MIC };
            engine.send_audio(live_ch, vec![i; 40]).unwrap();
        }
        for i in 0..12u8 {
            let desk_ch = if i % 2 == 0 { AUDIO_CH_DESKTOP } else { AUDIO_CH_VIRTUAL_MIC };
            engine.send_audio(desk_ch, vec![100 + i; 40]).unwrap();
        }

        let s = engine.shared.lock().unwrap();
        assert_eq!(s.live_audio_tx.len(), LIVE_AUDIO_TX_QUEUE_CAP);
        assert_eq!(s.desktop_audio_tx.len(), AUDIO_TX_QUEUE_CAP);

        let live_tags: Vec<u8> = s.live_audio_tx.iter().map(|(_, d)| d[0]).collect();
        let desk_tags: Vec<u8> = s.desktop_audio_tx.iter().map(|(_, d)| d[0]).collect();
        assert_eq!(live_tags.first().copied(), Some(12));
        assert_eq!(live_tags.last().copied(), Some(139));
        assert_eq!(desk_tags, vec![104, 105, 106, 107, 108, 109, 110, 111]);
    }

    #[test]
    fn live_barge_in_bypasses_stale_input_generation_end_to_end() {
        use crate::protocol::{INPUT_KIND_LIVE_BARGE_IN, LIVE_BARGE_IN_EMERGENCY_STOP};

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            sender_cb.clone(),
        )
        .unwrap();
        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["127.0.0.1".to_string()],
                stun_servers: None,
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: None,
                turn_max_kbps: 0,
            },
            recv_cb.clone(),
        )
        .unwrap();

        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        let t0 = Instant::now();
        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(2));
        }

        // Enforce generation 9 on sender, then send a stale-generation normal key (dropped)
        // followed by LIVE_BARGE_IN emergency_stop with stale generation 4 (must deliver!).
        sender.set_input_generation(9, true).unwrap();
        receiver.send_input_event(4, 5, b"KeyA".to_vec()).unwrap();
        receiver
            .send_input_event(4, INPUT_KIND_LIVE_BARGE_IN, vec![LIVE_BARGE_IN_EMERGENCY_STOP])
            .unwrap();

        let w = Instant::now();
        while sender_cb.inputs.lock().unwrap().is_empty() {
            assert!(w.elapsed() < Duration::from_secs(2), "LIVE_BARGE_IN timed out");
            thread::sleep(Duration::from_millis(3));
        }
        let got = sender_cb.inputs.lock().unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].kind, INPUT_KIND_LIVE_BARGE_IN);
        assert_eq!(got[0].payload, vec![LIVE_BARGE_IN_EMERGENCY_STOP]);
    }

    #[test]
    fn dual_stack_wan_ipv6_and_ipv4_zero_ping_pong_and_stale_failover_works() {
        let wan_v6 = PathKey {
            addr: "[240e:476:ffe8:168:d0b4:73c8:4d84:5143]:52884"
                .parse()
                .unwrap(),
            via_turn: false,
        };
        let wan_v4 = PathKey {
            addr: "182.143.145.227:12603".parse().unwrap(),
            via_turn: false,
        };

        // 1. Loaded active IPv6 (46-65ms RTT + 2-4% real video loss) must NEVER be hijacked
        //    by idle 9-byte IPv4 keepalive probes (46ms RTT, 0% loss) over 60 seconds!
        let mut pt = PathTable::default();
        pt.add_candidate_ex(wan_v6.addr, false, false, false);
        pt.add_candidate_ex(wan_v4.addr, false, false, false);
        assert_eq!(pt.on_rtt_key(wan_v6, 46_000, 100_000), Some(wan_v6));
        assert_eq!(pt.active_key(), Some(wan_v6));

        let mut switches = 0u32;
        for step in 1..=60u64 {
            let t = 100_000 + step * 1_000_000;
            // Loaded video traffic on IPv6 experiences 10-20ms queuing jitter + mild 3% loss.
            let loaded_rtt = 52_000 + (step % 4) * 4_500;
            pt.update_active_loss(0.03);
            if pt.on_rtt_key(wan_v6, loaded_rtt, t).is_some() {
                switches += 1;
            }
            // Idle IPv4 standby probe arrives every 3s with clean 46ms RTT and 0% loss.
            if step % 3 == 0 && pt.on_rtt_key(wan_v4, 46_000, t + 50_000).is_some() {
                switches += 1;
            }
        }
        assert_eq!(
            switches, 0,
            "idle dual-stack IPv4 probe must NOT hijack healthy loaded IPv6 WAN path"
        );
        assert_eq!(pt.active_key(), Some(wan_v6));

        // 2. If IPv6 suffers severe >=15% loss while IPv4 is clean (<5% loss), switch cleanly.
        let t_loss = 65_000_000;
        for _ in 0..8 {
            pt.update_active_loss(0.25);
        }
        assert_eq!(pt.on_rx_key(wan_v6, t_loss), None);
        assert_eq!(
            pt.on_rtt_key(wan_v4, 47_000, t_loss + 100_000),
            Some(wan_v4),
            "severe >=15% active WAN loss should switch to clean standby WAN path"
        );
        assert_eq!(pt.active_key(), Some(wan_v4));

        // 3. If active IPv4 goes silent >= 2.5s while IPv6 already has a fresh/alive timestamp,
        //    tick-driven `select_best_key` fails over immediately without waiting for another RX.
        let t_v6_warm = t_loss + 1_500_000;
        assert_eq!(pt.on_rtt_key(wan_v6, 46_000, t_v6_warm), None);
        let t_v4_stale = t_loss + 2_700_000; // IPv4 silent for 2.6s (>= 2.5s), IPv6 warm (1.2s ago)
        assert_eq!(
            pt.select_best_key(t_v4_stale),
            Some(wan_v6),
            "tick-driven select_best_key must fail over from stale active path to warm standby"
        );
        assert_eq!(pt.active_key(), Some(wan_v6));
    }

    #[test]
    fn switch_backoff_reaches_level_3_without_premature_15s_reset_and_follow_media_converges() {
        let wan_a = PathKey {
            addr: "[240e:476:ffe8:168::1]:50000".parse().unwrap(),
            via_turn: false,
        };
        let wan_b = PathKey {
            addr: "182.143.145.227:50000".parse().unwrap(),
            via_turn: false,
        };

        let mut pt = PathTable::default();
        assert_eq!(pt.on_rtt_key(wan_a, 440_000, 100_000), Some(wan_a));
        // Force backoff level 3 (`3s << 3 = 24s` hold) via structural switches.
        pt.switch_backoff_level = 3;
        pt.active_switched_us = 100_000;

        // At t = 16.1s (since_switch = 16s > old buggy 15s reset, but < 24s hold):
        // must NOT reset backoff or switch prematurely!
        assert_eq!(pt.on_rtt_key(wan_a, 440_000, 16_000_000), None);
        assert_eq!(
            pt.on_rtt_key(wan_b, 34_000, 16_100_000),
            None,
            "level-3 24s hold must NOT prematurely reset at 15s"
        );
        assert_eq!(pt.active_key(), Some(wan_a));

        // After full 24s hold (t = 24.3s), structural 440ms -> 34ms switch succeeds.
        assert_eq!(pt.on_rtt_key(wan_a, 440_000, 24_000_000), None);
        assert_eq!(pt.on_rtt_key(wan_b, 34_000, 24_300_000), Some(wan_b));
        assert_eq!(pt.active_key(), Some(wan_b));

        // Receiver `follow_media_path` immediately converges onto Sender's live media path
        // without waiting for hold or incrementing switch backoff.
        let level_before = pt.switch_backoff_level;
        assert_eq!(pt.follow_media_path(wan_a, 24_500_000), Some(wan_a));
        assert_eq!(pt.active_key(), Some(wan_a));
        assert_eq!(pt.switch_backoff_level, level_before);
    }

    #[test]
    fn connected_sender_reemits_hello_ack_for_same_peer_without_hijacking_paths() {
        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_eph = EphemeralX25519::generate();
        let recv_eph = EphemeralX25519::generate();
        let session_id = 0x55AA_1234;

        let sender_sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        let recv_sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        recv_sock
            .set_read_timeout(Some(Duration::from_millis(500)))
            .unwrap();
        let recv_addr = recv_sock.local_addr().unwrap();
        let primary_addr: SocketAddr = "192.168.1.10:50000".parse().unwrap();

        let mat = derive_session_keys(
            false,
            session_id,
            &sender_id,
            &sender_eph,
            &recv_id.box_public,
            &recv_eph.public,
        )
        .unwrap();
        let recv_mat = derive_session_keys(
            true,
            session_id,
            &recv_id,
            &recv_eph,
            &sender_id.box_public,
            &sender_eph.public,
        )
        .unwrap();
        let mut recv_cipher = PacketCipher::new(session_id, &recv_mat);

        let mut s = SharedState {
            role: Role::Sender,
            state: TransportState::Connected,
            origin: Instant::now(),
            session_id,
            identity: sender_id.clone(),
            local_eph: sender_eph.clone(),
            expected_peer_sign: Some(recv_id.sign_public),
            supports_hevc: true,
            supports_yuv444: false,
            supports_ltr: true,
            peer_supports_v2: true,
            local_endpoints: Vec::new(),
            offer_or_answer_emitted: true,
            dual_stun: None,
            stun_done: true,
            turn: None,
            turn_max_kbps: DEFAULT_TURN_MAX_KBPS,
            nat_mapping: None,
            pending_local_candidates: VecDeque::new(),
            remote_sign_pub: Some(recv_id.sign_public),
            remote_box_pub: Some(recv_id.box_public),
            remote_eph_pub: Some(recv_eph.public),
            paths: PathTable::default(),
            prefer_relay_fast_start: false,
            last_reprobe_scan_us: 0,
            last_auto_reprobe_us: 0,
            last_path_switch_us: 0,
            first_post_switch_shard_send_us: 0,
            last_notified_connected: None,
            cipher: Some(PacketCipher::new(session_id, &mat)),
            handshake_started_us: 1,
            handshake_timeout_us: 6_000_000,
            handshake_ack_sent_us: 100,
            connected_since_us: 200,
            last_hello_tx_us: 0,
            last_punch_tx_us: 0,
            last_hello_client_us: 1000,
            has_seen_aead: true,
            last_rx_us: 500,
            last_keepalive_tx_us: 0,
            hello_packet_bytes: None,
            cc: DesktopCongestionController::new(CcConfig::default()),
            fec: AdaptiveFecPolicy::default(),
            ltr: LtrRecoveryTracker::new(true),
            recovery_epoch: 0,
            next_frame_id: 0,
            last_encoded_frame_id: 0,
            last_encoded_total_stripes: 0,
            urgent_shards: VecDeque::new(),
            paced_shards: VecDeque::new(),
            paced_bytes: 0,
            retransmit_cache: VecDeque::new(),
            frame_deadline_us: 400_000,
            last_fec_overhead_pct: 0,
            lan_pmtu_disabled: false,
            pending_cursor: None,
            reassembler: FrameReassembler::new(400),
            last_decoded_frame: 0,
            last_acked_ltr_token: 0,
            last_fb_decoded_frame: 0,
            last_fb_ltr_token: 0,
            needs_true_keyframe: false,
            last_post_req_keyframe_id: 0,
            pending_recovery_req: None,
            last_shard_send_us: 0,
            last_shard_recv_us: 0,
            has_fresh_shard_sample: false,
            last_active_video_shard_us: 0,
            off_path_video_shards: None,
            last_feedback_tx_us: 0,
            recv_acked_bytes: 0,
            recv_rate_bps: 0.0,
            last_rate_acked_bytes: 0,
            last_rate_sample_us: 0,
            rx_jitter_samples: VecDeque::new(),
            rx_loss: RxLossTracker::default(),
            input_tx: InputSenderQueue::default(),
            input_rx: InputReceiverGate::default(),
            pending_input_ack: None,
            live_audio_tx: VecDeque::new(),
            desktop_audio_tx: VecDeque::new(),
            next_audio_seq: [0; AUDIO_CHANNEL_COUNT],
            audio_rx_highest_seq: [0; AUDIO_CHANNEL_COUNT],
            audio_rx_pending: HashMap::new(),
            next_ctrl_msg_id: 0,
            ctrl_tx: VecDeque::new(),
            last_ctrl_burst_us: 0,
            ctrl_acked_id: 0,
            ctrl_rx_highest_delivered: 0,
            ctrl_rx_pending: HashMap::new(),
            ctrl_rx_ready: BTreeMap::new(),
            pending_ctrl_ack: None,
            streams: StreamMux::new(false),
            last_stream_burst_us: 0,
            packets_sent: 0,
            packets_received: 0,
            bytes_sent: 0,
            bytes_received: 0,
            frames_sent: 0,
            frames_received: 0,
            nack_retransmits: 0,
            replay_rejects: 0,
            auth_rejects: 0,
        };
        let primary_key = PathKey {
            addr: primary_addr,
            via_turn: false,
        };
        let _ = s.paths.on_rtt_key(primary_key, 8_000, 100);
        assert_eq!(s.paths.active_key(), Some(primary_key));

        // Legitimate peer retries HELLO with fresh timestamp `client_us = 2000` after earlier
        // `PKT_HELLO_ACK` dropped on WAN. Sender must re-emit `PKT_HELLO_ACK` to `recv_addr`
        // WITHOUT letting that HELLO mutate `s.paths.active_key()`.
        let retry_hello = build_hello_datagram(
            session_id,
            &recv_id,
            &recv_eph,
            &sender_id.sign_public,
            &sender_eph.public,
            2000,
            true,
            false,
            true,
        );
        let mut wire_buf = Vec::new();
        let mut turn_scratch = Vec::new();
        let ev = handle_incoming_hello(
            &sender_sock,
            false,
            &mut s,
            &retry_hello,
            PathKey {
                addr: recv_addr,
                via_turn: false,
            },
            3000,
            &mut wire_buf,
            &mut turn_scratch,
        );
        assert!(ev.is_none());
        assert_eq!(
            s.paths.active_key(),
            Some(primary_key),
            "HELLO_ACK re-emit must never hijack active path"
        );

        let mut rx_buf = [0u8; 512];
        let (n, _) = recv_sock
            .recv_from(&mut rx_buf)
            .expect("Receiver must receive re-emitted PKT_HELLO_ACK");
        let mut plain = Vec::new();
        let hdr = recv_cipher.open_into(&rx_buf[..n], &mut plain).unwrap();
        assert_eq!(hdr.pkt_type, PKT_HELLO_ACK);
        assert_eq!(u64::from_be_bytes(plain[0..8].try_into().unwrap()), 2000);

        // Different ephemeral key (spoofed/stale attempt) must be rejected and NOT answered.
        let other_eph = EphemeralX25519::generate();
        let spoof_hello = build_hello_datagram(
            session_id,
            &recv_id,
            &other_eph,
            &sender_id.sign_public,
            &sender_eph.public,
            3000,
            true,
            false,
            true,
        );
        let before_rejects = s.replay_rejects;
        let _ = handle_incoming_hello(
            &sender_sock,
            false,
            &mut s,
            &spoof_hello,
            PathKey {
                addr: recv_addr,
                via_turn: false,
            },
            4000,
            &mut wire_buf,
            &mut turn_scratch,
        );
        assert_eq!(s.replay_rejects, before_rejects + 1);
    }

    #[test]
    fn tier4_turn_quality_gate_blocks_slow_or_lossy_direct_and_promotes_better_direct() {
        let mut pt = PathTable::default();
        let relay_key = PathKey {
            addr: "198.51.100.1:49160".parse().unwrap(),
            via_turn: true,
        };
        let proxy_direct_key = PathKey {
            addr: "203.0.113.20:50000".parse().unwrap(),
            via_turn: false,
        };
        let fast_direct_key = PathKey {
            addr: "203.0.113.30:50001".parse().unwrap(),
            via_turn: false,
        };
        let lan_key = PathKey {
            addr: "192.168.1.44:50002".parse().unwrap(),
            via_turn: false,
        };
        pt.add_candidate_ex(relay_key.addr, true, true, false);
        pt.add_candidate_ex(proxy_direct_key.addr, false, false, false);
        pt.add_candidate_ex(fast_direct_key.addr, false, false, false);
        pt.add_candidate_ex(lan_key.addr, false, false, false);

        // Active healthy domestic TURN at 25ms.
        assert_eq!(pt.on_rtt_key(relay_key, 25_000, 100_000), Some(relay_key));
        assert!(pt.active_entry().unwrap().is_relayed());

        // Unmeasured direct packet must NOT blindly hijack measured TURN before RTT is known.
        assert_eq!(pt.on_rx_key(fast_direct_key, 120_000), None);
        assert_eq!(pt.active_key(), Some(relay_key));

        // Unmeasured LAN packet also waits for RTT sample when TURN is already measured.
        assert_eq!(pt.on_rx_key(lan_key, 125_000), None);
        assert_eq!(pt.active_key(), Some(relay_key));

        // Slow direct (e.g. 120ms / 440ms overseas proxy exit) must NOT downgrade 25ms TURN!
        assert_eq!(pt.on_rtt_key(proxy_direct_key, 120_000, 150_000), None);
        assert_eq!(pt.on_rtt_key(proxy_direct_key, 440_000, 200_000), None);
        assert_eq!(pt.active_key(), Some(relay_key));

        // Lossy direct candidate (20% loss) must NOT downgrade clean TURN even at lower RTT.
        let _ = pt.on_rtt_key(fast_direct_key, 20_000, 210_000);
        // Reset back to relay first to test lossy direct rejection explicitly:
        let mut pt_loss = PathTable::default();
        pt_loss.add_candidate_ex(relay_key.addr, true, true, false);
        pt_loss.add_candidate_ex(fast_direct_key.addr, false, false, false);
        assert_eq!(pt_loss.on_rtt_key(relay_key, 25_000, 100_000), Some(relay_key));
        pt_loss
            .entries
            .iter_mut()
            .find(|e| e.key() == fast_direct_key)
            .unwrap()
            .loss_ewma = 0.20;
        // Single RTT reply decays loss_ewma by 0.5 -> 0.10, still >= 0.08 and > relay + 0.03!
        assert_eq!(pt_loss.on_rtt_key(fast_direct_key, 20_000, 150_000), None);
        assert_eq!(pt_loss.active_key(), Some(relay_key));

        // Clean faster direct (20ms vs 25ms TURN) promotes cleanly!
        assert_eq!(pt.active_key(), Some(fast_direct_key));

        // Clean LAN (3ms) promotes over active TURN immediately once measured.
        let mut pt_lan = PathTable::default();
        pt_lan.add_candidate_ex(relay_key.addr, true, true, false);
        pt_lan.add_candidate_ex(lan_key.addr, false, false, false);
        assert_eq!(pt_lan.on_rtt_key(relay_key, 25_000, 100_000), Some(relay_key));
        assert_eq!(pt_lan.on_rtt_key(lan_key, 3_000, 150_000), Some(lan_key));
        assert_eq!(pt_lan.active_key(), Some(lan_key));

        // Triggering direct reprobe enables immediate zero-cooldown burst probes even for
        // previously unresponded predicted ports.
        let pred_key = PathKey {
            addr: "203.0.113.55:42010".parse().unwrap(),
            via_turn: false,
        };
        pt_loss.add_candidate_ex(pred_key.addr, false, false, true);
        pt_loss.trigger_direct_reprobe(500_000);
        let burst = pt_loss.take_due_probes_keys(500_000);
        assert!(burst.contains(&fast_direct_key));
        assert!(burst.contains(&pred_key));
    }

    #[test]
    fn relay_fast_start_connects_without_headstart_and_reprobe_upgrades_to_direct() {
        let coturn = MockCoturnServer::start("1799999999:fast", "fast-secret", false);
        let turn_json = coturn.turn_servers_json("1799999999:fast", "fast-secret");

        let sender_id = IdentityKeys::generate();
        let recv_id = IdentityKeys::generate();
        let sender_cb = Arc::new(TestCallbacks::default());
        let recv_cb = Arc::new(TestCallbacks::default());

        let sender = TransportEngine::start(
            EngineConfig {
                role: Role::Sender,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["198.51.100.250".to_string()],
                stun_servers: Some("off".to_string()),
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 4000,
                frame_deadline_ms: 250,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(turn_json.clone()),
                turn_max_kbps: 20_000,
            },
            sender_cb.clone(),
        )
        .unwrap();

        let receiver = TransportEngine::start(
            EngineConfig {
                role: Role::Receiver,
                bind_addr: "127.0.0.1:0".to_string(),
                advertised_ips: vec!["198.51.100.251".to_string()],
                stun_servers: Some("off".to_string()),
                identity: recv_id.clone(),
                expected_peer_sign_public: Some(sender_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 4000,
                frame_deadline_ms: 250,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
                turn_servers_json: Some(turn_json),
                turn_max_kbps: 20_000,
            },
            recv_cb.clone(),
        )
        .unwrap();

        // Remembered relay route: enable parallel TURN + direct fast-start (no 380ms stall).
        sender.enable_relay_fast_start().unwrap();
        receiver.enable_relay_fast_start().unwrap();

        let t0 = Instant::now();
        let offer = sender.sender_local_offer_json().unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        sender.sender_accept_answer_json(&answer).unwrap();

        for c in sender_cb.local_candidates.lock().unwrap().iter() {
            receiver.add_remote_candidate_json(c).unwrap();
        }
        for c in recv_cb.local_candidates.lock().unwrap().iter() {
            sender.add_remote_candidate_json(c).unwrap();
        }

        while !(sender_cb.connected.load(Ordering::SeqCst)
            && recv_cb.connected.load(Ordering::SeqCst))
        {
            assert!(t0.elapsed() < Duration::from_secs(3));
            thread::sleep(Duration::from_millis(5));
        }
        let elapsed_ms = t0.elapsed().as_millis();
        assert!(
            elapsed_ms < 340,
            "relay fast-start must bypass 380ms direct head-start (connected in {elapsed_ms}ms)"
        );
        assert!(sender.stats().unwrap().is_relayed);
        assert!(receiver.stats().unwrap().is_relayed);

        // Call reprobe_direct repeatedly (must never lock into cooldown), then make direct reachable.
        receiver.reprobe_direct().unwrap();
        sender.reprobe_direct().unwrap();
        let direct_sender = format!(
            "{{\"ip\":\"127.0.0.1\",\"port\":{},\"relayed\":false}}",
            sender.local_port()
        );
        let direct_recv = format!(
            "{{\"ip\":\"127.0.0.1\",\"port\":{},\"relayed\":false}}",
            receiver.local_port()
        );
        receiver.add_remote_candidate_json(&direct_sender).unwrap();
        sender.add_remote_candidate_json(&direct_recv).unwrap();
        receiver.reprobe_direct().unwrap();
        sender.reprobe_direct().unwrap();

        let wait_roam = Instant::now();
        while sender.stats().unwrap().is_relayed || receiver.stats().unwrap().is_relayed {
            assert!(
                wait_roam.elapsed() < Duration::from_secs(2),
                "reprobe_direct must upgrade TURN -> direct cleanly (sender={}, recv={})",
                sender.stats().unwrap().is_relayed,
                receiver.stats().unwrap().is_relayed
            );
            thread::sleep(Duration::from_millis(10));
        }
    }
}
