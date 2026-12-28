//! Portable control-loop primitives, Annex-B parameter-set caching, candidate IP ranking,
//! color conversion, audio packetizing, cursor PNG encoding, and length-framed stream records.
//!
//! Mirrors the policies in `apps/mac/Sources/LinkShell/NativeScreenSender.swift` and
//! `apps/windows/media/src/native_core.hpp` so Linux achieves identical latency, recovery,
//! and quality behavior.

use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::{Duration, Instant};

use serde_json::Value;

pub const CODEC_H264: u8 = 1;
pub const CODEC_HEVC: u8 = 2;

pub const CHROMA_420: u8 = 0;
pub const CHROMA_444: u8 = 1;

pub const AUDIO_VERSION: u8 = 1;
pub const AUDIO_CODEC_PCM16: u8 = 2;
pub const AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const AUDIO_CHANNELS: usize = 2;
pub const AUDIO_FRAME_SAMPLES: usize = 960; // 20 ms at 48 kHz
pub const AUDIO_FRAME_PCM_BYTES: usize = AUDIO_FRAME_SAMPLES * AUDIO_CHANNELS * 2;
pub const AUDIO_HEADER_BYTES: usize = 8;

/// Binary record kinds over the Host <-> Engine length-framed Unix socket (`stream.open`).
pub const STREAM_RECORD_VIDEO: u8 = 0;
pub const STREAM_RECORD_AUDIO: u8 = 1;
pub const STREAM_RECORD_CURSOR: u8 = 2;
pub const STREAM_RECORD_SHAPE: u8 = 3;

pub const STREAM_RECORD_HEADER_LEN: usize = 8;
#[allow(dead_code)]
pub const STREAM_RECORD_MAX_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoCodec {
    H264,
    Hevc,
}

impl VideoCodec {
    pub const fn wire_id(self) -> u8 {
        match self {
            Self::H264 => CODEC_H264,
            Self::Hevc => CODEC_HEVC,
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Hevc => "hevc",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChromaMode {
    Yuv420,
    Yuv444,
}

impl ChromaMode {
    pub const fn wire_id(self) -> u8 {
        match self {
            Self::Yuv420 => CHROMA_420,
            Self::Yuv444 => CHROMA_444,
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Yuv420 => "420",
            Self::Yuv444 => "444",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum H264Profile {
    ConstrainedBaseline,
    Main,
    High,
}

/// Computes even-aligned output dimensions preserving aspect ratio without upscaling.
pub fn compute_picture_size(src_w: u32, src_h: u32, max_width: u32) -> (u32, u32) {
    let sw = src_w.max(64);
    let sh = src_h.max(64);
    let cap_w = max_width.clamp(320, 3840);
    let cap_h = if cap_w > 2560 {
        2160
    } else if cap_w > 1920 {
        1440
    } else {
        1080
    };
    let scale = (1.0_f64)
        .min(f64::from(cap_w) / f64::from(sw))
        .min(f64::from(cap_h) / f64::from(sh));
    let w = (((f64::from(sw) * scale).floor() as u32) & !1).clamp(64, 3840);
    let h = (((f64::from(sh) * scale).floor() as u32) & !1).clamp(64, 2160);
    (w, h)
}

/// Bitrate ceiling (bps) scaled by pixel count and frame rate, bounded to [2 Mbps, 65 Mbps].
pub fn compute_bitrate_ceiling(width: u32, height: u32, fps: u32, yuv444: bool) -> u32 {
    let pixels = f64::from(width.max(320)) * f64::from(height.max(240));
    let ref_1080p = 1920.0 * 1080.0;
    let pixel_scale = if pixels <= ref_1080p {
        (pixels / ref_1080p).max(0.25)
    } else {
        (pixels / ref_1080p).sqrt()
    };
    let fps_base = match fps {
        0..=30 => 8_000_000.0,
        31..=60 => 16_000_000.0,
        61..=90 => 24_000_000.0,
        _ => 32_000_000.0,
    };
    let chroma_mul = if yuv444 { 1.45 } else { 1.0 };
    (fps_base * pixel_scale * chroma_mul)
        .round()
        .clamp(2_000_000.0, 65_000_000.0) as u32
}

/// Computes ~125 ms low-latency VBV buffer size in bytes (prevents IDR spikes on Wi-Fi / TURN).
pub fn low_latency_vbv_bytes(bitrate_bps: u32) -> u32 {
    let clamped = bitrate_bps.clamp(350_000, 65_000_000);
    (clamped / 64).max(65_536)
}

// ── Single-Flight Recovery Gate ─────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryAction {
    None,
    Keyframe,
    LtrRefresh,
}

/// Prevents startup multi-IDR bombs and resend storms while ensuring prompt recovery on loss.
pub struct RecoveryGate {
    force_key: bool,
    last_recovery_at: Option<Instant>,
}

impl Default for RecoveryGate {
    fn default() -> Self {
        Self::new()
    }
}

impl RecoveryGate {
    pub fn new() -> Self {
        Self {
            force_key: true,
            last_recovery_at: None,
        }
    }

    pub fn cooldown(rtt_us: u32) -> Duration {
        let rtt_ms = (f64::from(rtt_us) / 1000.0).max(0.0);
        let cd_ms = (rtt_ms * 1.5).clamp(120.0, 500.0);
        Duration::from_micros((cd_ms * 1000.0) as u64)
    }

    pub fn request_keyframe(&mut self) {
        self.force_key = true;
    }

    pub fn reset(&mut self) {
        self.force_key = true;
        self.last_recovery_at = None;
    }

    pub fn decide(
        &mut self,
        request_keyframe: bool,
        request_ltr_refresh: bool,
        can_ltr_refresh: bool,
        now: Instant,
        rtt_us: u32,
    ) -> RecoveryAction {
        if self.force_key {
            return RecoveryAction::Keyframe;
        }
        if !request_keyframe && !request_ltr_refresh {
            return RecoveryAction::None;
        }
        let cd = Self::cooldown(rtt_us);
        if let Some(last) = self.last_recovery_at {
            if now.saturating_duration_since(last) < cd {
                return RecoveryAction::None;
            }
        }
        if request_keyframe || !can_ltr_refresh {
            RecoveryAction::Keyframe
        } else {
            RecoveryAction::LtrRefresh
        }
    }

    pub fn record_emitted(&mut self, action: RecoveryAction, now: Instant) {
        if action != RecoveryAction::None {
            self.force_key = false;
            self.last_recovery_at = Some(now);
        }
    }
}

// ── 2-Slot Long-Term Reference (LTR) Tracker ────────────────────────────────

pub struct LtrTracker {
    slot_tokens: [u32; 2],
    confirmed_slot: u32,
    has_confirmed: bool,
    next_token: u32,
    frames_since_mark: u32,
}

impl Default for LtrTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl LtrTracker {
    pub fn new() -> Self {
        Self {
            slot_tokens: [0, 0],
            confirmed_slot: 0,
            has_confirmed: false,
            next_token: 1,
            frames_since_mark: 0,
        }
    }

    pub fn reset(&mut self) {
        self.slot_tokens = [0, 0];
        self.confirmed_slot = 0;
        self.has_confirmed = false;
        self.frames_since_mark = 0;
    }

    pub fn observe_ack(&mut self, has_acked_ltr: bool, acked_token: u32) {
        if !has_acked_ltr || acked_token == 0 {
            return;
        }
        if acked_token == self.slot_tokens[0] {
            self.confirmed_slot = 0;
            self.has_confirmed = true;
        } else if acked_token == self.slot_tokens[1] {
            self.confirmed_slot = 1;
            self.has_confirmed = true;
        }
    }

    pub fn can_refresh(&self) -> bool {
        self.has_confirmed
    }

    pub fn confirmed_slot(&self) -> u32 {
        self.confirmed_slot
    }

    /// Returns `(should_mark, mark_slot, ltr_token)` for this frame.
    pub fn plan_mark(&mut self, ltr_enabled: bool, is_key: bool) -> (bool, u32, u32) {
        if !ltr_enabled {
            return (false, 0, 0);
        }
        self.frames_since_mark = self.frames_since_mark.saturating_add(1);
        let should_mark = is_key || self.frames_since_mark >= 30;
        if !should_mark {
            return (false, 0, 0);
        }
        self.frames_since_mark = 0;
        let mark_slot = if self.has_confirmed {
            self.confirmed_slot ^ 1
        } else {
            0
        };
        let mut token = self.next_token;
        if token == 0 {
            token = 1;
        }
        self.next_token = token.wrapping_add(1);
        if self.next_token == 0 {
            self.next_token = 1;
        }
        (true, mark_slot, token)
    }

    pub fn record_marked(&mut self, slot: u32, token: u32) {
        if token != 0 {
            self.slot_tokens[(slot & 1) as usize] = token;
        }
    }
}

// ── Monotonic Microsecond Frame-Rate Pacer ──────────────────────────────────

pub struct FrameRateCapper {
    last_emit_us: Option<u64>,
}

impl Default for FrameRateCapper {
    fn default() -> Self {
        Self::new()
    }
}

impl FrameRateCapper {
    pub fn new() -> Self {
        Self { last_emit_us: None }
    }

    pub fn reset(&mut self) {
        self.last_emit_us = None;
    }

    pub fn remaining_wait_us(&self, now_us: u64, target_fps: u32) -> u64 {
        let Some(last) = self.last_emit_us else {
            return 0;
        };
        let interval = 1_000_000u64 / u64::from(target_fps.max(1));
        let due = last.saturating_add(interval);
        due.saturating_sub(now_us)
    }

    pub fn try_consume(&mut self, now_us: u64, target_fps: u32, urgent: bool) -> bool {
        if urgent || self.remaining_wait_us(now_us, target_fps) == 0 {
            self.last_emit_us = Some(now_us);
            true
        } else {
            false
        }
    }
}

// ── Adaptive Chroma (4:4:4 <-> 4:2:0) & Frame Rate (120 -> 90 -> 60) Policies ─

pub struct ChromaPolicy {
    low_bw_since: Option<Instant>,
    high_bw_since: Option<Instant>,
    high_enc_since: Option<Instant>,
    last_switch_at: Option<Instant>,
    encode_ms_ema: f64,
}

impl Default for ChromaPolicy {
    fn default() -> Self {
        Self::new()
    }
}

impl ChromaPolicy {
    const DOWNGRADE_BPS: u32 = 8_000_000;
    const UPGRADE_BPS: u32 = 16_000_000;
    const WAN_UPGRADE_DELIVERED_BPS: u32 = 14_000_000;

    pub fn new() -> Self {
        Self {
            low_bw_since: None,
            high_bw_since: None,
            high_enc_since: None,
            last_switch_at: None,
            encode_ms_ema: 0.0,
        }
    }

    #[allow(dead_code)]
    pub fn reset(&mut self) {
        self.low_bw_since = None;
        self.high_bw_since = None;
        self.high_enc_since = None;
        self.last_switch_at = None;
        self.encode_ms_ema = 0.0;
    }

    pub fn record_encode_ms(&mut self, ms: f64) {
        if ms.is_finite() && ms > 0.0 {
            self.encode_ms_ema = if self.encode_ms_ema == 0.0 {
                ms
            } else {
                self.encode_ms_ema * 0.8 + ms * 0.2
            };
        }
    }

    pub fn auto_supports_444(width: u32, height: u32, fps: u32) -> bool {
        width.max(height) <= 2560 && fps <= 60
    }

    #[allow(clippy::too_many_arguments)]
    pub fn initial_chroma(
        preference: &str,
        local_444: bool,
        peer_444: bool,
        width: u32,
        height: u32,
        fps: u32,
        is_lan: bool,
        bitrate_bps: u32,
    ) -> ChromaMode {
        if !local_444 || !peer_444 || preference == "420" {
            return ChromaMode::Yuv420;
        }
        if preference == "444" {
            return ChromaMode::Yuv444;
        }
        if !Self::auto_supports_444(width, height, fps) || !is_lan {
            return ChromaMode::Yuv420;
        }
        let min_bps = if width.max(height) > 1920 {
            14_000_000
        } else {
            10_000_000
        };
        if bitrate_bps >= min_bps {
            ChromaMode::Yuv444
        } else {
            ChromaMode::Yuv420
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn evaluate(
        &mut self,
        preference: &str,
        local_444: bool,
        peer_444: bool,
        current: ChromaMode,
        width: u32,
        height: u32,
        fps: u32,
        is_lan: bool,
        target_bps: u32,
        delivered_bps: u32,
        rtt_ms: f64,
        loss_rate: f32,
        now: Instant,
    ) -> ChromaMode {
        if !local_444 || !peer_444 || preference == "420" {
            return ChromaMode::Yuv420;
        }
        if preference == "444" {
            return ChromaMode::Yuv444;
        }
        if !Self::auto_supports_444(width, height, fps) {
            return ChromaMode::Yuv420;
        }
        let cooled = self
            .last_switch_at
            .map_or(true, |t| now.saturating_duration_since(t) >= Duration::from_secs(3));
        let frame_budget_ms = 1000.0 / f64::from(fps.max(1));

        match current {
            ChromaMode::Yuv444 => {
                self.high_bw_since = None;
                let bw_low = target_bps < Self::DOWNGRADE_BPS
                    || (width.max(height) > 1920 && !is_lan && target_bps < 14_000_000);
                if bw_low {
                    self.low_bw_since.get_or_insert(now);
                } else {
                    self.low_bw_since = None;
                }
                if self.encode_ms_ema > frame_budget_ms * 1.15 {
                    self.high_enc_since.get_or_insert(now);
                } else {
                    self.high_enc_since = None;
                }
                let down = cooled
                    && (self
                        .high_enc_since
                        .is_some_and(|t| now.saturating_duration_since(t) >= Duration::from_millis(1500))
                        || self
                            .low_bw_since
                            .is_some_and(|t| now.saturating_duration_since(t) >= Duration::from_millis(1500)));
                if down {
                    self.low_bw_since = None;
                    self.high_enc_since = None;
                    self.last_switch_at = Some(now);
                    ChromaMode::Yuv420
                } else {
                    ChromaMode::Yuv444
                }
            }
            ChromaMode::Yuv420 => {
                self.low_bw_since = None;
                self.high_enc_since = None;
                let clean = rtt_ms.is_finite() && rtt_ms <= 120.0 && loss_rate <= 0.02;
                let healthy = if is_lan {
                    target_bps >= Self::UPGRADE_BPS && loss_rate <= 0.02
                } else {
                    width.max(height) <= 1920
                        && target_bps >= Self::UPGRADE_BPS
                        && delivered_bps >= Self::WAN_UPGRADE_DELIVERED_BPS
                        && clean
                };
                if healthy {
                    self.high_bw_since.get_or_insert(now);
                } else {
                    self.high_bw_since = None;
                }
                if cooled
                    && self
                        .high_bw_since
                        .is_some_and(|t| now.saturating_duration_since(t) >= Duration::from_secs(3))
                {
                    self.high_bw_since = None;
                    self.last_switch_at = Some(now);
                    ChromaMode::Yuv444
                } else {
                    ChromaMode::Yuv420
                }
            }
        }
    }
}

pub struct FpsPolicy {
    ceiling_fps: u32,
    current_fps: u32,
    encode_ms_ema: f64,
    overload_since: Option<Instant>,
    headroom_since: Option<Instant>,
    last_switch_at: Option<Instant>,
}

impl FpsPolicy {
    pub fn new(ceiling_fps: u32) -> Self {
        let clamped = ceiling_fps.clamp(1, 120);
        Self {
            ceiling_fps: clamped,
            current_fps: clamped,
            encode_ms_ema: 0.0,
            overload_since: None,
            headroom_since: None,
            last_switch_at: None,
        }
    }

    pub fn configure(&mut self, ceiling_fps: u32) {
        let clamped = ceiling_fps.clamp(1, 120);
        self.ceiling_fps = clamped;
        self.current_fps = clamped;
        self.encode_ms_ema = 0.0;
        self.overload_since = None;
        self.headroom_since = None;
        self.last_switch_at = None;
    }

    pub fn current_fps(&self) -> u32 {
        self.current_fps
    }

    pub fn observe(&mut self, encode_ms: f64, target_bps: u32, pixels: u32, now: Instant) -> u32 {
        if encode_ms.is_finite() && encode_ms > 0.0 {
            self.encode_ms_ema = if self.encode_ms_ema == 0.0 {
                encode_ms
            } else {
                self.encode_ms_ema * 0.8 + encode_ms * 0.2
            };
        }
        if self.ceiling_fps <= 60 {
            return self.current_fps;
        }
        let budget_ms = 1000.0 / f64::from(self.current_fps.max(1));
        let scale = (f64::from(pixels.max(1)) / (2560.0 * 1440.0)).clamp(0.5, 2.0);
        let low_bps = if self.current_fps > 90 {
            (14_000_000.0 * scale) as u32
        } else {
            (10_000_000.0 * scale) as u32
        };

        let overloaded = self.encode_ms_ema > budget_ms * 0.95 || target_bps < low_bps;
        if overloaded && self.current_fps > 60 {
            self.headroom_since = None;
            let since = *self.overload_since.get_or_insert(now);
            let cooled = self
                .last_switch_at
                .map_or(true, |t| now.saturating_duration_since(t) >= Duration::from_millis(1500));
            if cooled && now.saturating_duration_since(since) >= Duration::from_millis(700) {
                self.current_fps = if self.current_fps > 90 { 90 } else { 60 };
                self.overload_since = None;
                self.last_switch_at = Some(now);
            }
        } else {
            self.overload_since = None;
            let next_fps = if self.current_fps < 90 && self.ceiling_fps >= 90 {
                90
            } else {
                self.ceiling_fps
            };
            let next_budget_ms = 1000.0 / f64::from(next_fps.max(1));
            let up_bps = if next_fps >= 120 {
                (20_000_000.0 * scale) as u32
            } else {
                (14_000_000.0 * scale) as u32
            };
            if self.current_fps < self.ceiling_fps
                && self.encode_ms_ema > 0.0
                && self.encode_ms_ema <= next_budget_ms * 0.72
                && target_bps >= up_bps
            {
                let since = *self.headroom_since.get_or_insert(now);
                if now.saturating_duration_since(since) >= Duration::from_secs(5) {
                    self.current_fps = next_fps;
                    self.headroom_since = None;
                    self.last_switch_at = Some(now);
                }
            } else {
                self.headroom_since = None;
            }
        }
        self.current_fps
    }
}

// ── Annex-B Parameter Set Cache & Keyframe Inspector (H.264 + HEVC) ─────────

#[derive(Default)]
pub struct AnnexBCache {
    vps: Vec<u8>,
    sps: Vec<u8>,
    pps: Vec<u8>,
}

impl AnnexBCache {
    pub fn reset(&mut self) {
        self.vps.clear();
        self.sps.clear();
        self.pps.clear();
    }

    /// Scans an encoded Annex-B frame, caches VPS/SPS/PPS, detects true IDR/IRAP keyframe,
    /// and prepends missing parameter sets before every keyframe.
    pub fn process(&mut self, codec: VideoCodec, annex_b: Vec<u8>) -> (Vec<u8>, bool) {
        let mut is_key = false;
        let mut has_vps = codec == VideoCodec::H264;
        let mut has_sps = false;
        let mut has_pps = false;

        for nal in split_annex_b_nals(&annex_b) {
            if nal.is_empty() {
                continue;
            }
            match codec {
                VideoCodec::H264 => {
                    let kind = nal[0] & 0x1f;
                    match kind {
                        7 => {
                            self.sps.clear();
                            self.sps.extend_from_slice(nal);
                            has_sps = true;
                        }
                        8 => {
                            self.pps.clear();
                            self.pps.extend_from_slice(nal);
                            has_pps = true;
                        }
                        5 => is_key = true,
                        _ => {}
                    }
                }
                VideoCodec::Hevc => {
                    let kind = (nal[0] >> 1) & 0x3f;
                    match kind {
                        32 => {
                            self.vps.clear();
                            self.vps.extend_from_slice(nal);
                            has_vps = true;
                        }
                        33 => {
                            self.sps.clear();
                            self.sps.extend_from_slice(nal);
                            has_sps = true;
                        }
                        34 => {
                            self.pps.clear();
                            self.pps.extend_from_slice(nal);
                            has_pps = true;
                        }
                        16..=21 => is_key = true,
                        _ => {}
                    }
                }
            }
        }

        if is_key
            && !(has_vps && has_sps && has_pps)
            && !self.sps.is_empty()
            && !self.pps.is_empty()
            && (codec == VideoCodec::H264 || !self.vps.is_empty())
        {
            let extra = self.vps.len() + self.sps.len() + self.pps.len() + 16;
            let mut out = Vec::with_capacity(annex_b.len() + extra);
            if codec == VideoCodec::Hevc && !has_vps {
                out.extend_from_slice(&[0, 0, 0, 1]);
                out.extend_from_slice(&self.vps);
            }
            if !has_sps {
                out.extend_from_slice(&[0, 0, 0, 1]);
                out.extend_from_slice(&self.sps);
            }
            if !has_pps {
                out.extend_from_slice(&[0, 0, 0, 1]);
                out.extend_from_slice(&self.pps);
            }
            out.extend_from_slice(&annex_b);
            return (out, true);
        }

        (annex_b, is_key)
    }
}

pub fn split_annex_b_nals(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if i + 4 <= data.len() && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1 {
            starts.push(i + 4);
            i += 4;
        } else if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut nals = Vec::with_capacity(starts.len());
    for (idx, &start) in starts.iter().enumerate() {
        let mut end = starts.get(idx + 1).map_or(data.len(), |&next| next - 3);
        while end > start && data[end - 1] == 0 {
            end -= 1;
        }
        if end > start {
            nals.push(&data[start..end]);
        }
    }
    nals
}

// ── Candidate IP Ranking & ICE Server Inspection ────────────────────────────

#[derive(Debug, Clone)]
pub struct CandidateIpEntry {
    pub ip: String,
    pub iface: String,
    pub is_tunnel: bool,
    pub has_gateway: bool,
}

pub fn is_useless_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 0
        || a == 127
        || (a == 169 && b == 254) // APIPA link-local
        || (a == 198 && (b == 18 || b == 19)) // Clash/Surge Fake-IP (RFC 2544)
        || a >= 224 // Multicast / reserved
}

pub fn is_rfc1918_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 10 || (a == 192 && b == 168) || (a == 172 && (16..=31).contains(&b))
}

pub fn is_tailscale_cgnat_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 100 && (64..=127).contains(&b)
}

pub fn is_global_unicast_ipv6(ip: Ipv6Addr) -> bool {
    let b = ip.octets();
    if (b[0] & 0xe0) != 0x20 {
        return false;
    }
    if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && b[3] == 0x00 {
        return false; // Teredo
    }
    if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && b[3] == 0x02 && b[4] == 0x00 && b[5] == 0x00 {
        return false; // RFC 5180 benchmarking
    }
    if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8 {
        return false; // RFC 3849 doc
    }
    if b[0] == 0x20 && b[1] == 0x02 {
        return false; // 6to4
    }
    true
}

fn is_overlay_iface(iface: &str) -> bool {
    let lower = iface.to_ascii_lowercase();
    ["tailscale", "wg", "wireguard", "zt", "zerotier", "nebula", "tun"]
        .iter()
        .any(|p| lower.starts_with(p) || lower.contains(p))
}

fn is_virtual_linux_iface(iface: &str) -> bool {
    let lower = iface.to_ascii_lowercase();
    [
        "docker", "br-", "veth", "virbr", "vmnet", "vbox", "cni", "flannel", "kube", "podman",
        "lxc", "lxd", "incus", "lo",
    ]
    .iter()
    .any(|p| lower == *p || lower.starts_with(p))
}

/// Filters virtual/fake Linux interfaces while prioritizing physical RFC1918 LAN IPv4 first,
/// then Global IPv6 (max 2) / Public IPv4, then Tailscale/WireGuard overlay tunnels.
pub fn select_candidate_ips(entries: &[CandidateIpEntry], max_ips: usize) -> Vec<String> {
    let mut ranked: Vec<(i32, usize, bool, String)> = Vec::new();
    let mut vm_fallback: Vec<(i32, usize, bool, String)> = Vec::new();

    for (idx, e) in entries.iter().enumerate() {
        if let Ok(v6) = e.ip.parse::<Ipv6Addr>() {
            if !is_global_unicast_ipv6(v6) {
                continue;
            }
            if is_virtual_linux_iface(&e.iface) {
                if e.has_gateway && !e.is_tunnel {
                    vm_fallback.push((4, idx, true, e.ip.clone()));
                }
                continue;
            }
            let score = if e.is_tunnel || is_overlay_iface(&e.iface) {
                3
            } else if e.has_gateway {
                1
            } else {
                2
            };
            ranked.push((score, idx, true, e.ip.clone()));
        } else if let Ok(v4) = e.ip.parse::<Ipv4Addr>() {
            if is_useless_ipv4(v4) {
                continue;
            }
            let overlay = e.is_tunnel || is_tailscale_cgnat_ipv4(v4) || is_overlay_iface(&e.iface);
            let virt = is_virtual_linux_iface(&e.iface);
            if virt && !overlay {
                if e.has_gateway {
                    vm_fallback.push((4, idx, false, e.ip.clone()));
                }
                continue;
            }
            let score = if overlay {
                3
            } else if is_rfc1918_ipv4(v4) {
                if e.has_gateway { 0 } else { 1 }
            } else if e.has_gateway {
                1
            } else {
                2
            };
            ranked.push((score, idx, false, e.ip.clone()));
        }
    }

    if ranked.is_empty() {
        ranked = vm_fallback;
    }
    ranked.sort_by_key(|(rank, idx, _, _)| (*rank, *idx));

    let mut out = Vec::with_capacity(max_ips.min(ranked.len()));
    let mut v6_count = 0usize;
    for (_, _, is_v6, ip) in ranked {
        if is_v6 && v6_count >= 2 {
            continue;
        }
        if !out.contains(&ip) {
            out.push(ip);
            if is_v6 {
                v6_count += 1;
            }
            if out.len() >= max_ips {
                break;
            }
        }
    }
    out
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ParsedIceServers {
    pub stun_servers: Option<String>,
    pub turn_servers_json: Option<String>,
    pub has_turn_relay: bool,
}

/// Extracts UDP STUN and authenticated UDP TURN servers from WebRTC-shaped `turnServers` JSON.
pub fn inspect_ice_servers(value: &Value) -> ParsedIceServers {
    let Some(servers) = value.as_array() else {
        return ParsedIceServers::default();
    };
    let mut stun: Vec<String> = Vec::new();
    let mut has_turn_relay = false;

    for server in servers {
        let Some(obj) = server.as_object() else {
            continue;
        };
        let has_creds = obj
            .get("username")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
            && obj
                .get("credential")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty());

        let urls: Vec<&str> = match obj.get("urls") {
            Some(Value::String(s)) => vec![s.as_str()],
            Some(Value::Array(arr)) => arr.iter().filter_map(Value::as_str).collect(),
            _ => continue,
        };
        for raw in urls {
            let url = raw.trim();
            let lower = url.to_ascii_lowercase();
            let (scheme, rest) = if let Some(r) = lower.strip_prefix("stun:") {
                ("stun", &url[5..5 + r.len()])
            } else if let Some(r) = lower.strip_prefix("turn:") {
                ("turn", &url[5..5 + r.len()])
            } else {
                continue;
            };
            let mut parts = rest.splitn(2, '?');
            let addr = parts.next().unwrap_or("").trim();
            let query = parts.next().unwrap_or("");
            if addr.is_empty() || query.to_ascii_lowercase().contains("transport=tcp") {
                continue;
            }
            if scheme == "stun" && !addr.contains(',') {
                if !stun.iter().any(|known| known.eq_ignore_ascii_case(addr)) {
                    stun.push(addr.to_owned());
                }
            } else if scheme == "turn" && has_creds {
                has_turn_relay = true;
            }
        }
    }

    ParsedIceServers {
        stun_servers: (!stun.is_empty()).then(|| stun.join(",")),
        turn_servers_json: has_turn_relay.then(|| value.to_string()),
        has_turn_relay,
    }
}

/// Enumerates local network interface candidate IPs on Unix via `getifaddrs` (no external tools).
#[cfg(unix)]
pub fn local_candidate_ips() -> Vec<String> {
    let mut entries = Vec::new();
    let default_ifaces = default_gateway_ifaces();
    unsafe {
        let mut addrs: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut addrs) != 0 || addrs.is_null() {
            return vec!["127.0.0.1".to_owned()];
        }
        let mut cur = addrs;
        while !cur.is_null() {
            let ifa = &*cur;
            cur = ifa.ifa_next;
            if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
                continue;
            }
            let flags = ifa.ifa_flags as i32;
            if (flags & libc::IFF_UP) == 0 || (flags & libc::IFF_LOOPBACK) != 0 {
                continue;
            }
            let iface = std::ffi::CStr::from_ptr(ifa.ifa_name)
                .to_string_lossy()
                .into_owned();
            let is_tunnel = (flags & libc::IFF_POINTOPOINT) != 0;
            let has_gateway = default_ifaces.iter().any(|d| d == &iface);
            let family = i32::from((*ifa.ifa_addr).sa_family);
            if family == libc::AF_INET {
                let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                entries.push(CandidateIpEntry {
                    ip: ip.to_string(),
                    iface,
                    is_tunnel,
                    has_gateway,
                });
            } else if family == libc::AF_INET6 {
                let sin6 = &*(ifa.ifa_addr as *const libc::sockaddr_in6);
                let ip = Ipv6Addr::from(sin6.sin6_addr.s6_addr);
                entries.push(CandidateIpEntry {
                    ip: ip.to_string(),
                    iface,
                    is_tunnel,
                    has_gateway,
                });
            }
        }
        libc::freeifaddrs(addrs);
    }
    let selected = select_candidate_ips(&entries, 10);
    if selected.is_empty() {
        vec!["127.0.0.1".to_owned()]
    } else {
        selected
    }
}

#[cfg(target_os = "linux")]
fn default_gateway_ifaces() -> Vec<String> {
    let Ok(text) = std::fs::read_to_string("/proc/net/route") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in text.lines().skip(1) {
        let mut cols = line.split_whitespace();
        let Some(iface) = cols.next() else { continue };
        let Some(dest) = cols.next() else { continue };
        if dest == "00000000" && !out.iter().any(|s: &String| s == iface) {
            out.push(iface.to_owned());
        }
    }
    out
}

#[cfg(all(unix, not(target_os = "linux")))]
fn default_gateway_ifaces() -> Vec<String> {
    Vec::new()
}

// ── Pixel Format Conversion & Scaling (BT.709 Video Range, Software Fallback) ─

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PixelFormat {
    Bgrx,
    Rgbx,
    Nv12,
}

/// Converts BGRx/RGBx into BT.709 video-range (16..235 / 16..240) I420 planes `(y, u, v)`
/// with nearest/bilinear downscaling when `dst_w != src_w || dst_h != src_h`.
#[allow(clippy::too_many_arguments)]
pub fn rgbx_to_i420(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    src_stride: u32,
    rgb_order: bool,
    dst_w: u32,
    dst_h: u32,
    y_out: &mut Vec<u8>,
    u_out: &mut Vec<u8>,
    v_out: &mut Vec<u8>,
) {
    let dw = (dst_w & !1) as usize;
    let dh = (dst_h & !1) as usize;
    let sw = src_w as usize;
    let sh = src_h as usize;
    let stride = src_stride as usize;

    y_out.resize(dw * dh, 16);
    u_out.resize((dw / 2) * (dh / 2), 128);
    v_out.resize((dw / 2) * (dh / 2), 128);

    if sw == 0 || sh == 0 || dw == 0 || dh == 0 || src.len() < sh.saturating_sub(1) * stride + sw * 4 {
        return;
    }

    let (r_off, g_off, b_off) = if rgb_order { (0usize, 1usize, 2usize) } else { (2usize, 1usize, 0usize) };
    let x_map: Vec<usize> = (0..dw).map(|x| ((x * sw) / dw).min(sw - 1) * 4).collect();

    for row in (0..dh).step_by(2) {
        let sy0 = ((row * sh) / dh).min(sh - 1);
        let sy1 = (((row + 1) * sh) / dh).min(sh - 1);
        let srow0 = &src[sy0 * stride..];
        let srow1 = &src[sy1 * stride..];
        let (yrow0, yrow1) = y_out[row * dw..(row + 2) * dw].split_at_mut(dw);
        let uv_idx_base = (row / 2) * (dw / 2);

        for col in (0..dw).step_by(2) {
            let sx0 = x_map[col];
            let sx1 = x_map[col + 1];

            let (r00, g00, b00) = (i32::from(srow0[sx0 + r_off]), i32::from(srow0[sx0 + g_off]), i32::from(srow0[sx0 + b_off]));
            let (r01, g01, b01) = (i32::from(srow0[sx1 + r_off]), i32::from(srow0[sx1 + g_off]), i32::from(srow0[sx1 + b_off]));
            let (r10, g10, b10) = (i32::from(srow1[sx0 + r_off]), i32::from(srow1[sx0 + g_off]), i32::from(srow1[sx0 + b_off]));
            let (r11, g11, b11) = (i32::from(srow1[sx1 + r_off]), i32::from(srow1[sx1 + g_off]), i32::from(srow1[sx1 + b_off]));

            // BT.709 video range fixed-point (<< 8):
            // Y =  (47*R + 157*G + 16*B + 128) >> 8 + 16
            // U = (-26*R -  87*G + 112*B + 128) >> 8 + 128
            // V = (112*R - 102*G -  10*B + 128) >> 8 + 128
            yrow0[col] = (((47 * r00 + 157 * g00 + 16 * b00 + 128) >> 8) + 16).clamp(16, 235) as u8;
            yrow0[col + 1] = (((47 * r01 + 157 * g01 + 16 * b01 + 128) >> 8) + 16).clamp(16, 235) as u8;
            yrow1[col] = (((47 * r10 + 157 * g10 + 16 * b10 + 128) >> 8) + 16).clamp(16, 235) as u8;
            yrow1[col + 1] = (((47 * r11 + 157 * g11 + 16 * b11 + 128) >> 8) + 16).clamp(16, 235) as u8;

            let r_avg = (r00 + r01 + r10 + r11 + 2) >> 2;
            let g_avg = (g00 + g01 + g10 + g11 + 2) >> 2;
            let b_avg = (b00 + b01 + b10 + b11 + 2) >> 2;
            let uv_idx = uv_idx_base + (col / 2);
            u_out[uv_idx] = (((-26 * r_avg - 87 * g_avg + 112 * b_avg + 128) >> 8) + 128).clamp(16, 240) as u8;
            v_out[uv_idx] = (((112 * r_avg - 102 * g_avg - 10 * b_avg + 128) >> 8) + 128).clamp(16, 240) as u8;
        }
    }
}

/// Converts BGRx/RGBx into BT.709 video-range planar I444 `(y, u, v)` for 4:4:4 crisp text.
#[allow(clippy::too_many_arguments)]
pub fn rgbx_to_i444(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    src_stride: u32,
    rgb_order: bool,
    dst_w: u32,
    dst_h: u32,
    y_out: &mut Vec<u8>,
    u_out: &mut Vec<u8>,
    v_out: &mut Vec<u8>,
) {
    let dw = (dst_w & !1) as usize;
    let dh = (dst_h & !1) as usize;
    let sw = src_w as usize;
    let sh = src_h as usize;
    let stride = src_stride as usize;

    y_out.resize(dw * dh, 16);
    u_out.resize(dw * dh, 128);
    v_out.resize(dw * dh, 128);

    if sw == 0 || sh == 0 || dw == 0 || dh == 0 || src.len() < sh.saturating_sub(1) * stride + sw * 4 {
        return;
    }

    let (r_off, g_off, b_off) = if rgb_order { (0usize, 1usize, 2usize) } else { (2usize, 1usize, 0usize) };
    let x_map: Vec<usize> = (0..dw).map(|x| ((x * sw) / dw).min(sw - 1) * 4).collect();

    for row in 0..dh {
        let sy = ((row * sh) / dh).min(sh - 1);
        let srow = &src[sy * stride..];
        let base = row * dw;
        for (col, &sx) in x_map.iter().enumerate() {
            let r = i32::from(srow[sx + r_off]);
            let g = i32::from(srow[sx + g_off]);
            let b = i32::from(srow[sx + b_off]);
            let idx = base + col;
            y_out[idx] = (((47 * r + 157 * g + 16 * b + 128) >> 8) + 16).clamp(16, 235) as u8;
            u_out[idx] = (((-26 * r - 87 * g + 112 * b + 128) >> 8) + 128).clamp(16, 240) as u8;
            v_out[idx] = (((112 * r - 102 * g - 10 * b + 128) >> 8) + 128).clamp(16, 240) as u8;
        }
    }
}

/// Scales BGRx/RGBx into a tightly packed BGRx buffer (for GPU upload when scaling is needed).
#[allow(clippy::too_many_arguments)]
pub fn scale_rgbx(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    src_stride: u32,
    swap_rb: bool,
    dst_w: u32,
    dst_h: u32,
    dst: &mut Vec<u8>,
) {
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let sw = src_w as usize;
    let sh = src_h as usize;
    let stride = src_stride as usize;
    dst.resize(dw * dh * 4, 0);
    if sw == 0 || sh == 0 || dw == 0 || dh == 0 || src.len() < sh.saturating_sub(1) * stride + sw * 4 {
        return;
    }
    if sw == dw && sh == dh && !swap_rb {
        for row in 0..dh {
            let s = &src[row * stride..row * stride + dw * 4];
            dst[row * dw * 4..(row + 1) * dw * 4].copy_from_slice(s);
        }
        return;
    }
    let x_map: Vec<usize> = (0..dw).map(|x| ((x * sw) / dw).min(sw - 1) * 4).collect();
    for row in 0..dh {
        let sy = ((row * sh) / dh).min(sh - 1);
        let srow = &src[sy * stride..];
        let drow = &mut dst[row * dw * 4..(row + 1) * dw * 4];
        if !swap_rb {
            for (col, &sx) in x_map.iter().enumerate() {
                let d = col * 4;
                drow[d..d + 4].copy_from_slice(&srow[sx..sx + 4]);
            }
        } else {
            for (col, &sx) in x_map.iter().enumerate() {
                let d = col * 4;
                drow[d] = srow[sx + 2];
                drow[d + 1] = srow[sx + 1];
                drow[d + 2] = srow[sx];
                drow[d + 3] = srow[sx + 3];
            }
        }
    }
}

/// Converts NV12 source into planar I420 (used when PipeWire delivers NV12 to software x264).
#[allow(clippy::too_many_arguments)]
pub fn nv12_to_i420(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    src_stride: u32,
    dst_w: u32,
    dst_h: u32,
    y_out: &mut Vec<u8>,
    u_out: &mut Vec<u8>,
    v_out: &mut Vec<u8>,
) {
    let dw = (dst_w & !1) as usize;
    let dh = (dst_h & !1) as usize;
    let sw = src_w as usize;
    let sh = src_h as usize;
    let stride = src_stride as usize;
    y_out.resize(dw * dh, 16);
    u_out.resize((dw / 2) * (dh / 2), 128);
    v_out.resize((dw / 2) * (dh / 2), 128);
    let uv_base = stride * sh;
    if sw == 0 || sh == 0 || src.len() < uv_base + stride * (sh / 2) {
        return;
    }
    for row in 0..dh {
        let sy = ((row * sh) / dh).min(sh - 1);
        let srow = &src[sy * stride..];
        let yrow = &mut y_out[row * dw..(row + 1) * dw];
        if sw == dw {
            yrow.copy_from_slice(&srow[..dw]);
        } else {
            for (col, out) in yrow.iter_mut().enumerate() {
                *out = srow[((col * sw) / dw).min(sw - 1)];
            }
        }
    }
    let half_w = dw / 2;
    let half_h = dh / 2;
    let src_half_w = (sw / 2).max(1);
    let src_half_h = (sh / 2).max(1);
    for row in 0..half_h {
        let sy = ((row * src_half_h) / half_h).min(src_half_h - 1);
        let srow = &src[uv_base + sy * stride..];
        let urow = &mut u_out[row * half_w..(row + 1) * half_w];
        let vrow = &mut v_out[row * half_w..(row + 1) * half_w];
        for col in 0..half_w {
            let sx = (((col * src_half_w) / half_w).min(src_half_w - 1)) * 2;
            urow[col] = srow[sx];
            vrow[col] = srow[sx + 1];
        }
    }
}

// ── Desktop Audio Packetizer (Exact LinkShell 8-byte Header + 20ms PCM16) ───

pub struct AudioPacketizer {
    seq: u16,
    next_ts_ms: u64,
    accum: Vec<i16>,
    resample_phase: f64,
    prev_l: f32,
    prev_r: f32,
    has_prev: bool,
}

impl Default for AudioPacketizer {
    fn default() -> Self {
        Self::new()
    }
}

impl AudioPacketizer {
    pub fn new() -> Self {
        Self {
            seq: 0,
            next_ts_ms: 0,
            accum: Vec::with_capacity(AUDIO_FRAME_SAMPLES * AUDIO_CHANNELS * 4),
            resample_phase: 0.0,
            prev_l: 0.0,
            prev_r: 0.0,
            has_prev: false,
        }
    }

    #[allow(dead_code)]
    pub fn reset(&mut self) {
        self.accum.clear();
        self.resample_phase = 0.0;
        self.has_prev = false;
        self.next_ts_ms = 0;
    }

    fn float_to_pcm16(v: f32) -> i16 {
        (v.clamp(-1.0, 1.0) * 32767.0).round().clamp(-32768.0, 32767.0) as i16
    }

    /// Feeds interleaved float32 samples at `(src_rate, src_channels)` and emits 20 ms
    /// LinkShell audio packets (`[ver=1, codec=2, seq:u16 BE, ts_ms:u32 BE, 3840B PCM16]`).
    pub fn push_f32(
        &mut self,
        samples: &[f32],
        src_rate: u32,
        src_channels: usize,
        now_ms: u64,
        mut emit: impl FnMut(Vec<u8>),
    ) {
        if samples.is_empty() || src_channels == 0 || src_rate == 0 {
            return;
        }
        let num_frames = samples.len() / src_channels;
        if num_frames == 0 {
            return;
        }
        let mut stereo = Vec::with_capacity(num_frames * 2);
        for i in 0..num_frames {
            let base = i * src_channels;
            let (l, r) = match src_channels {
                1 => (samples[base], samples[base]),
                2 => (samples[base], samples[base + 1]),
                _ => {
                    let mut l = samples[base];
                    let mut r = samples[base + 1];
                    if src_channels >= 3 {
                        l += samples[base + 2] * 0.707_106_77;
                        r += samples[base + 2] * 0.707_106_77;
                    }
                    if src_channels >= 6 {
                        l += samples[base + 4] * 0.707_106_77;
                        r += samples[base + 5] * 0.707_106_77;
                    }
                    (l, r)
                }
            };
            stereo.push(l);
            stereo.push(r);
        }

        if src_rate == AUDIO_SAMPLE_RATE {
            for s in stereo {
                self.accum.push(Self::float_to_pcm16(s));
            }
        } else {
            let step = f64::from(src_rate) / f64::from(AUDIO_SAMPLE_RATE);
            let mut pos = if self.has_prev {
                self.resample_phase
            } else {
                self.resample_phase.max(0.0)
            };
            let end_pos = (num_frames as f64) - 1.0;
            while pos < end_pos {
                let (l, r) = if pos < 0.0 {
                    let frac = (pos + 1.0).clamp(0.0, 1.0) as f32;
                    (
                        self.prev_l * (1.0 - frac) + stereo[0] * frac,
                        self.prev_r * (1.0 - frac) + stereo[1] * frac,
                    )
                } else {
                    let idx0 = pos as usize;
                    let idx1 = (idx0 + 1).min(num_frames - 1);
                    let frac = (pos - (idx0 as f64)) as f32;
                    (
                        stereo[idx0 * 2] * (1.0 - frac) + stereo[idx1 * 2] * frac,
                        stereo[idx0 * 2 + 1] * (1.0 - frac) + stereo[idx1 * 2 + 1] * frac,
                    )
                };
                self.accum.push(Self::float_to_pcm16(l));
                self.accum.push(Self::float_to_pcm16(r));
                pos += step;
            }
            self.prev_l = stereo[(num_frames - 1) * 2];
            self.prev_r = stereo[(num_frames - 1) * 2 + 1];
            self.has_prev = true;
            self.resample_phase = pos - (num_frames as f64);
        }

        let needed = AUDIO_FRAME_SAMPLES * AUDIO_CHANNELS;
        while self.accum.len() >= needed {
            if self.next_ts_ms == 0 || now_ms.abs_diff(self.next_ts_ms) > 200 {
                self.next_ts_ms = now_ms;
            }
            let ts_ms = (self.next_ts_ms & 0xffff_ffff) as u32;
            self.next_ts_ms = self.next_ts_ms.wrapping_add(20);
            let mut pkt = Vec::with_capacity(AUDIO_HEADER_BYTES + AUDIO_FRAME_PCM_BYTES);
            pkt.push(AUDIO_VERSION);
            pkt.push(AUDIO_CODEC_PCM16);
            pkt.extend_from_slice(&self.seq.to_be_bytes());
            pkt.extend_from_slice(&ts_ms.to_be_bytes());
            for sample in self.accum.drain(..needed) {
                pkt.extend_from_slice(&sample.to_le_bytes());
            }
            self.seq = self.seq.wrapping_add(1);
            emit(pkt);
        }
    }
}

// ── Minimal Pure-Rust RGBA PNG Encoder (for Cursor Shapes, Zero Extra Deps) ─

/// Encodes an RGBA8 cursor bitmap (`width * height * 4` bytes) into a valid PNG buffer
/// using uncompressed zlib stored blocks (fast, deterministic, ideal for tiny <=64x64 cursors).
pub fn encode_rgba_png(width: u32, height: u32, rgba: &[u8]) -> Option<Vec<u8>> {
    if width == 0 || height == 0 || width > 256 || height > 256 {
        return None;
    }
    let row_bytes = (width as usize) * 4;
    if rgba.len() < row_bytes * (height as usize) {
        return None;
    }
    let raw_len = (row_bytes + 1) * (height as usize);
    let mut raw = Vec::with_capacity(raw_len);
    for row in 0..height as usize {
        raw.push(0); // PNG filter type 0 (None)
        raw.extend_from_slice(&rgba[row * row_bytes..(row + 1) * row_bytes]);
    }

    // Wrap raw scanlines in RFC 1950 zlib stream with stored DEFLATE blocks (max 65535 bytes/block).
    let mut zlib = Vec::with_capacity(raw.len() + 32);
    zlib.extend_from_slice(&[0x78, 0x01]); // CMF=8 (deflate), CINFO=7 (32K), FCHECK
    let mut offset = 0usize;
    while offset < raw.len() {
        let chunk_len = (raw.len() - offset).min(65535);
        let is_final = offset + chunk_len == raw.len();
        zlib.push(u8::from(is_final));
        let len16 = chunk_len as u16;
        zlib.extend_from_slice(&len16.to_le_bytes());
        zlib.extend_from_slice(&(!len16).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + chunk_len]);
        offset += chunk_len;
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type: RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    write_png_chunk(&mut png, b"IHDR", &ihdr);
    write_png_chunk(&mut png, b"IDAT", &zlib);
    write_png_chunk(&mut png, b"IEND", &[]);
    Some(png)
}

fn write_png_chunk(dst: &mut Vec<u8>, tag: &[u8; 4], data: &[u8]) {
    dst.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = dst.len();
    dst.extend_from_slice(tag);
    dst.extend_from_slice(data);
    let crc = crc32_ieee(&dst[start..]);
    dst.extend_from_slice(&crc.to_be_bytes());
}

fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = if (crc & 1) != 0 {
                (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn adler32(bytes: &[u8]) -> u32 {
    let mut s1 = 1u32;
    let mut s2 = 0u32;
    for &b in bytes {
        s1 = (s1 + u32::from(b)) % 65521;
        s2 = (s2 + s1) % 65521;
    }
    (s2 << 16) | s1
}

/// Minimal standard base64 encoder (for cursor shape PNG strings, zero extra crates).
pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 0x3f) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 0x3f) as usize] as char } else { '=' });
    }
    out
}

/// Encodes one length-framed binary record for the Unix domain socket stream (`stream.open`).
pub fn encode_stream_record(kind: u8, flags: u8, generation: u8, payload: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(STREAM_RECORD_HEADER_LEN + payload.len());
    buf.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    buf.push(kind);
    buf.push(flags);
    buf.push(generation);
    buf.push(0);
    buf.extend_from_slice(payload);
    buf
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn picture_size_preserves_aspect_and_even_alignment() {
        assert_eq!(compute_picture_size(1920, 1080, 1280), (1280, 720));
        assert_eq!(compute_picture_size(3840, 2160, 3840), (3840, 2160));
        assert_eq!(compute_picture_size(1920, 1080, 2560), (1920, 1080));
        assert_eq!(compute_picture_size(2560, 1600, 1920), (1728, 1080));
    }

    #[test]
    fn recovery_gate_is_single_flight_and_respects_rtt_cooldown() {
        let mut gate = RecoveryGate::new();
        let t0 = Instant::now();
        assert_eq!(gate.decide(false, false, true, t0, 20_000), RecoveryAction::Keyframe);
        gate.record_emitted(RecoveryAction::Keyframe, t0);
        // Immediate duplicate recovery request during cooldown is suppressed.
        assert_eq!(gate.decide(true, false, true, t0 + Duration::from_millis(50), 20_000), RecoveryAction::None);
        // After cooldown (>= 120 ms), LTR refresh is preferred when available.
        let t1 = t0 + Duration::from_millis(130);
        assert_eq!(gate.decide(false, true, true, t1, 20_000), RecoveryAction::LtrRefresh);
        assert_eq!(gate.decide(false, true, false, t1, 20_000), RecoveryAction::Keyframe);
    }

    #[test]
    fn ltr_tracker_rotates_slots_and_tracks_acks() {
        let mut ltr = LtrTracker::new();
        assert!(!ltr.can_refresh());
        let (mark, slot, tok1) = ltr.plan_mark(true, true);
        assert!(mark && slot == 0 && tok1 == 1);
        ltr.record_marked(slot, tok1);
        ltr.observe_ack(true, tok1);
        assert!(ltr.can_refresh());
        assert_eq!(ltr.confirmed_slot(), 0);
        // Next LTR mark chooses alternate slot 1 so confirmed slot 0 stays intact.
        let (mark2, slot2, tok2) = ltr.plan_mark(true, true);
        assert!(mark2 && slot2 == 1 && tok2 == 2);
    }

    #[test]
    fn annex_b_cache_prepends_sps_pps_before_idr() {
        let mut cache = AnnexBCache::default();
        let first = vec![0, 0, 0, 1, 0x67, 1, 2, 0, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 9, 9];
        let (out1, key1) = cache.process(VideoCodec::H264, first.clone());
        assert!(key1);
        assert_eq!(out1, first);

        // Second IDR missing SPS/PPS must automatically get them prepended.
        let bare_idr = vec![0, 0, 0, 1, 0x65, 7, 7];
        let (out2, key2) = cache.process(VideoCodec::H264, bare_idr);
        assert!(key2);
        let nals = split_annex_b_nals(&out2);
        assert_eq!(nals.len(), 3);
        assert_eq!(nals[0][0] & 0x1f, 7);
        assert_eq!(nals[1][0] & 0x1f, 8);
        assert_eq!(nals[2][0] & 0x1f, 5);
    }

    #[test]
    fn candidate_ip_selection_filters_docker_fakeip_and_ranks_lan_first() {
        let entries = vec![
            CandidateIpEntry { ip: "172.17.0.1".into(), iface: "docker0".into(), is_tunnel: false, has_gateway: false },
            CandidateIpEntry { ip: "198.18.0.1".into(), iface: "utun0".into(), is_tunnel: true, has_gateway: false },
            CandidateIpEntry { ip: "100.64.0.5".into(), iface: "tailscale0".into(), is_tunnel: true, has_gateway: false },
            CandidateIpEntry { ip: "fe80::1".into(), iface: "eth0".into(), is_tunnel: false, has_gateway: true },
            CandidateIpEntry { ip: "2408:8207::1".into(), iface: "eth0".into(), is_tunnel: false, has_gateway: true },
            CandidateIpEntry { ip: "192.168.1.50".into(), iface: "eth0".into(), is_tunnel: false, has_gateway: true },
        ];
        assert_eq!(
            select_candidate_ips(&entries, 8),
            vec!["192.168.1.50", "2408:8207::1", "100.64.0.5"]
        );
    }

    #[test]
    fn ice_server_inspector_filters_udp_only() {
        let servers = json!([
            { "urls": ["stun:stun.example.com:3478", "stun:tcp.example.com:3478?transport=tcp"] },
            { "urls": ["turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp"], "username": "u", "credential": "p" }
        ]);
        let parsed = inspect_ice_servers(&servers);
        assert_eq!(parsed.stun_servers.as_deref(), Some("stun.example.com:3478"));
        assert!(parsed.has_turn_relay);
        assert!(parsed.turn_servers_json.is_some());
    }

    #[test]
    fn audio_packetizer_emits_exact_20ms_packets() {
        let mut p = AudioPacketizer::new();
        let samples = vec![0.25f32; 960 * 2];
        let mut packets = Vec::new();
        p.push_f32(&samples, 48_000, 2, 1000, |pkt| packets.push(pkt));
        assert_eq!(packets.len(), 1);
        assert_eq!(packets[0].len(), AUDIO_HEADER_BYTES + AUDIO_FRAME_PCM_BYTES);
        assert_eq!(packets[0][0], AUDIO_VERSION);
        assert_eq!(packets[0][1], AUDIO_CODEC_PCM16);
    }

    #[test]
    fn png_encoder_produces_valid_signature_and_chunks() {
        let rgba = vec![255u8; 4 * 4 * 4];
        let png = encode_rgba_png(4, 4, &rgba).unwrap();
        assert_eq!(&png[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        assert_eq!(&png[12..16], b"IHDR");
        assert!(png.windows(4).any(|w| w == b"IDAT"));
        assert_eq!(&png[png.len() - 8..png.len() - 4], b"IEND");
        assert!(!base64_encode(&png).is_empty());
    }

    #[test]
    fn color_convert_i420_and_i444_dimensions() {
        let bgrx = vec![128u8; 16 * 16 * 4];
        let (mut y, mut u, mut v) = (Vec::new(), Vec::new(), Vec::new());
        rgbx_to_i420(&bgrx, 16, 16, 64, false, 8, 8, &mut y, &mut u, &mut v);
        assert_eq!(y.len(), 64);
        assert_eq!(u.len(), 16);
        assert_eq!(v.len(), 16);

        rgbx_to_i444(&bgrx, 16, 16, 64, false, 8, 8, &mut y, &mut u, &mut v);
        assert_eq!(y.len(), 64);
        assert_eq!(u.len(), 64);
        assert_eq!(v.len(), 64);
    }
}
