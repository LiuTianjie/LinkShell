use std::collections::{BTreeMap, VecDeque};

use crate::crypto::{
    b64u_decode_32, b64u_decode_64, b64u_encode, LAN_PLAINTEXT_BYTES, MAX_PLAINTEXT_BYTES,
};
use crate::fec::{rs_encode_parity, rs_reconstruct_data, MAX_FEC_DATA_SHARDS, MAX_FEC_PARITY_SHARDS};

pub const PKT_HELLO: u8 = 0x01;
pub const PKT_HELLO_ACK: u8 = 0x02;
pub const PKT_VIDEO_SHARD: u8 = 0x03;
pub const PKT_FEEDBACK: u8 = 0x04;
pub const PKT_INPUT_BUNDLE: u8 = 0x05;
pub const PKT_INPUT_ACK: u8 = 0x06;
pub const PKT_RECOVERY_REQ: u8 = 0x07;
pub const PKT_AUDIO: u8 = 0x08;
pub const PKT_CONTROL: u8 = 0x09;
pub const PKT_KEEPALIVE: u8 = 0x0A;

/// `PKT_AUDIO` logical stream channels (byte 0 of audio plaintext).
pub const AUDIO_CH_DESKTOP: u8 = 0;
pub const AUDIO_CH_VIRTUAL_MIC: u8 = 1;
pub const AUDIO_CH_LIVE_AI: u8 = 2;
pub const AUDIO_CH_LIVE_MIC: u8 = 3;
pub const AUDIO_CHANNEL_COUNT: usize = 4;

#[inline]
pub const fn audio_channel_index(channel: u8) -> usize {
    (channel & 3) as usize
}

#[inline]
pub const fn is_live_audio_channel(channel: u8) -> bool {
    channel == AUDIO_CH_LIVE_AI || channel == AUDIO_CH_LIVE_MIC
}

/// Compact reliable input kind for instant LinkShell Live preemption / emergency stop.
/// Compact input kinds 1..=9 are encoded in platform codecs (Swift/Kotlin/C header `LsInputKind`);
/// kind 10 carries a 1-byte `LIVE_BARGE_IN_*` reason payload (`[kind=10][reason]`) and bypasses
/// generation gating in `InputReceiverGate` so emergency stops are never dropped mid-reconfigure.
pub const INPUT_KIND_LIVE_BARGE_IN: u8 = 10;
pub const LIVE_BARGE_IN_TOUCH_OR_MOUSE: u8 = 0;
pub const LIVE_BARGE_IN_KEYBOARD: u8 = 1;
pub const LIVE_BARGE_IN_EMERGENCY_STOP: u8 = 2;
pub const LIVE_BARGE_IN_SPEECH_END: u8 = 3;

pub const FRAME_FLAG_KEY: u8 = 1 << 0;
pub const FRAME_FLAG_LTR_REFRESH: u8 = 1 << 1;
pub const FRAME_FLAG_LTR_MARK: u8 = 1 << 2;
pub const FRAME_FLAG_YUV444: u8 = 1 << 3;

pub const RECOVERY_EXPIRED: u8 = 1;
pub const RECOVERY_DECODE_ERR: u8 = 2;
pub const RECOVERY_KEY_NEEDED: u8 = 3;

pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
pub const VIDEO_SHARD_HEADER_LEN: usize = 48;
pub const TURN_SHARD_DATA_CHUNK: usize = 1140; // 1140 + 48 + 36 = 1224B LSU2 + 4B ChannelData = 1228B UDP
pub const WAN_SHARD_DATA_CHUNK: usize = MAX_PLAINTEXT_BYTES - VIDEO_SHARD_HEADER_LEN; // 1148 bytes
pub const LAN_SHARD_DATA_CHUNK: usize = LAN_PLAINTEXT_BYTES - VIDEO_SHARD_HEADER_LEN; // 1316 bytes
pub const SHARD_DATA_CHUNK: usize = WAN_SHARD_DATA_CHUNK;
pub const MAX_STRIPES_PER_FRAME: usize = 64;
pub const MAX_REASM_PENDING_FRAMES: usize = 48;
pub const MAX_REASM_COMPLETE_FRAMES: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VideoFrameMeta {
    pub frame_id: u32,
    pub ref_frame_id: u32,
    pub ltr_token: u32,
    pub captured_us: u64,
    pub width: u16,
    pub height: u16,
    pub codec: u8,
    pub chroma: u8,
    pub flags: u8,
    pub dirty_pct: u8,
}

impl VideoFrameMeta {
    pub fn is_key(&self) -> bool {
        (self.flags & FRAME_FLAG_KEY) != 0
    }
    pub fn is_ltr_refresh(&self) -> bool {
        (self.flags & FRAME_FLAG_LTR_REFRESH) != 0
    }
    pub fn is_independent(&self) -> bool {
        self.is_key() || self.is_ltr_refresh()
    }
}

#[derive(Debug, Clone)]
pub struct VideoShard {
    pub meta: VideoFrameMeta,
    pub send_us: u64,
    pub frame_bytes: u32,
    pub stripe_id: u8,
    pub total_stripes: u8,
    pub stripe_data_shards: u8,
    pub stripe_parity_shards: u8,
    pub shard_in_stripe: u8,
    /// Total stripes of the immediately preceding frame (`frame_id - 1`), 0 if unknown.
    /// Packed into header byte 45 (previously reserved 0) for wire-compatible vanished-frame NACKs.
    pub prev_frame_total_stripes: u8,
    pub shard_len: u16,
    pub payload: Vec<u8>,
}

impl VideoShard {
    pub fn encode(&self, out: &mut Vec<u8>) {
        out.clear();
        out.reserve(VIDEO_SHARD_HEADER_LEN + self.payload.len());
        out.extend_from_slice(&self.meta.frame_id.to_be_bytes());
        out.extend_from_slice(&self.meta.ref_frame_id.to_be_bytes());
        out.extend_from_slice(&self.meta.ltr_token.to_be_bytes());
        out.extend_from_slice(&self.meta.captured_us.to_be_bytes());
        out.extend_from_slice(&self.send_us.to_be_bytes());
        out.extend_from_slice(&self.frame_bytes.to_be_bytes());
        out.extend_from_slice(&self.meta.width.to_be_bytes());
        out.extend_from_slice(&self.meta.height.to_be_bytes());
        out.push(self.meta.codec);
        out.push(self.meta.chroma);
        out.push(self.meta.flags);
        out.push(self.meta.dirty_pct);
        out.push(self.stripe_id);
        out.push(self.total_stripes);
        out.push(self.stripe_data_shards);
        out.push(self.stripe_parity_shards);
        out.push(self.shard_in_stripe);
        out.push(self.prev_frame_total_stripes);
        out.extend_from_slice(&self.shard_len.to_be_bytes());
        out.extend_from_slice(&self.payload);
    }

    pub fn decode(raw: &[u8]) -> Option<Self> {
        if raw.len() < 48 {
            return None;
        }
        let frame_id = u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]);
        let ref_frame_id = u32::from_be_bytes([raw[4], raw[5], raw[6], raw[7]]);
        let ltr_token = u32::from_be_bytes([raw[8], raw[9], raw[10], raw[11]]);
        let captured_us = u64::from_be_bytes(raw[12..20].try_into().ok()?);
        let send_us = u64::from_be_bytes(raw[20..28].try_into().ok()?);
        let frame_bytes = u32::from_be_bytes([raw[28], raw[29], raw[30], raw[31]]);
        let width = u16::from_be_bytes([raw[32], raw[33]]);
        let height = u16::from_be_bytes([raw[34], raw[35]]);
        let codec = raw[36];
        let chroma = raw[37];
        let flags = raw[38];
        let dirty_pct = raw[39];
        let stripe_id = raw[40];
        let total_stripes = raw[41];
        let stripe_data_shards = raw[42];
        let stripe_parity_shards = raw[43];
        let shard_in_stripe = raw[44];
        let prev_frame_total_stripes = raw[45];
        let shard_len = u16::from_be_bytes([raw[46], raw[47]]);
        let payload = raw[48..].to_vec();
        if frame_id == 0
            || frame_bytes == 0
            || (frame_bytes as usize) > MAX_FRAME_BYTES
            || total_stripes == 0
            || (total_stripes as usize) > MAX_STRIPES_PER_FRAME
            || stripe_id >= total_stripes
            || stripe_data_shards == 0
            || (stripe_data_shards as usize) > MAX_FEC_DATA_SHARDS
            || (stripe_parity_shards as usize) > MAX_FEC_PARITY_SHARDS
            || shard_in_stripe >= stripe_data_shards.saturating_add(stripe_parity_shards)
            || payload.len() != (shard_len as usize)
            || payload.is_empty()
        {
            return None;
        }
        Some(Self {
            meta: VideoFrameMeta {
                frame_id,
                ref_frame_id,
                ltr_token,
                captured_us,
                width,
                height,
                codec,
                chroma,
                flags,
                dirty_pct,
            },
            send_us,
            frame_bytes,
            stripe_id,
            total_stripes,
            stripe_data_shards,
            stripe_parity_shards,
            shard_in_stripe,
            prev_frame_total_stripes,
            shard_len,
            payload,
        })
    }
}

/// Splits an encoded Annex-B frame (up to 4 MiB) into 1..=64 RS-FEC-protected stripes
/// using the default safe WAN/Tailscale shard chunk size (`SHARD_DATA_CHUNK`).
pub fn fragment_video_frame<F>(
    meta: VideoFrameMeta,
    frame_data: &[u8],
    send_us: u64,
    parity_for_stripe: F,
) -> Option<Vec<VideoShard>>
where
    F: Fn(usize) -> usize,
{
    fragment_video_frame_ex(meta, frame_data, send_us, SHARD_DATA_CHUNK, 0, parity_for_stripe)
}

/// Splits an encoded Annex-B frame (up to 4 MiB) into 1..=64 RS-FEC-protected stripes
/// with configurable dynamic PMTU chunk size (`WAN_SHARD_DATA_CHUNK` or `LAN_SHARD_DATA_CHUNK`).
pub fn fragment_video_frame_ex<F>(
    meta: VideoFrameMeta,
    frame_data: &[u8],
    send_us: u64,
    max_shard_chunk: usize,
    prev_frame_total_stripes: u8,
    parity_for_stripe: F,
) -> Option<Vec<VideoShard>>
where
    F: Fn(usize) -> usize,
{
    if frame_data.is_empty() || frame_data.len() > MAX_FRAME_BYTES {
        return None;
    }
    let chunk_cap = max_shard_chunk.clamp(512, LAN_SHARD_DATA_CHUNK);
    let total_data_shards = frame_data.len().div_ceil(chunk_cap);
    let total_stripes = total_data_shards.div_ceil(MAX_FEC_DATA_SHARDS);
    if total_stripes == 0 || total_stripes > MAX_STRIPES_PER_FRAME {
        return None;
    }

    let mut out = Vec::with_capacity(total_data_shards + total_stripes * 4);
    let mut byte_offset = 0usize;
    let mut shards_left = total_data_shards;

    for stripe_id in 0..total_stripes {
        let stripes_left = total_stripes - stripe_id;
        let k = shards_left.div_ceil(stripes_left).min(MAX_FEC_DATA_SHARDS);
        shards_left -= k;

        let stripe_bytes_end = (byte_offset + k * chunk_cap).min(frame_data.len());
        let stripe_slice = &frame_data[byte_offset..stripe_bytes_end];
        byte_offset = stripe_bytes_end;

        // Uniform shard length within this stripe (required by RS matrix math).
        let shard_len = stripe_slice.len().div_ceil(k).clamp(1, chunk_cap);
        let m = parity_for_stripe(k).min(MAX_FEC_PARITY_SHARDS);

        let mut data_bufs: Vec<Vec<u8>> = Vec::with_capacity(k);
        for d in 0..k {
            let start = (d * shard_len).min(stripe_slice.len());
            let end = ((d + 1) * shard_len).min(stripe_slice.len());
            let mut buf = vec![0u8; shard_len];
            let chunk = &stripe_slice[start..end];
            buf[..chunk.len()].copy_from_slice(chunk);
            data_bufs.push(buf);
        }

        let parity_bufs = if m > 0 {
            let refs: Vec<&[u8]> = data_bufs.iter().map(|v| v.as_slice()).collect();
            rs_encode_parity(&refs, m).ok()?
        } else {
            Vec::new()
        };

        for (idx, payload) in data_bufs.into_iter().enumerate() {
            out.push(VideoShard {
                meta,
                send_us,
                frame_bytes: frame_data.len() as u32,
                stripe_id: stripe_id as u8,
                total_stripes: total_stripes as u8,
                stripe_data_shards: k as u8,
                stripe_parity_shards: m as u8,
                shard_in_stripe: idx as u8,
                prev_frame_total_stripes,
                shard_len: shard_len as u16,
                payload,
            });
        }
        for (p_idx, payload) in parity_bufs.into_iter().enumerate() {
            out.push(VideoShard {
                meta,
                send_us,
                frame_bytes: frame_data.len() as u32,
                stripe_id: stripe_id as u8,
                total_stripes: total_stripes as u8,
                stripe_data_shards: k as u8,
                stripe_parity_shards: m as u8,
                shard_in_stripe: (k + p_idx) as u8,
                prev_frame_total_stripes,
                shard_len: shard_len as u16,
                payload,
            });
        }
    }
    Some(out)
}

#[derive(Debug, Clone)]
pub struct AssembledFrame {
    pub meta: VideoFrameMeta,
    pub data: Vec<u8>,
    pub fec_recovered_shards: usize,
    pub total_stripes: u8,
    pub prev_frame_total_stripes: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NackEntry {
    pub frame_id: u32,
    pub stripe_id: u8,
    pub missing_mask: u64,
}

struct StripeAssembly {
    k: usize,
    m: usize,
    shard_len: usize,
    slots: Vec<Option<Vec<u8>>>,
    received_total: usize,
    received_data: usize,
    highest_idx: usize,
    completed: bool,
    fec_recovered: usize,
}

impl StripeAssembly {
    fn new(k: usize, m: usize, shard_len: usize) -> Self {
        Self {
            k,
            m,
            shard_len,
            slots: vec![None; k + m],
            received_total: 0,
            received_data: 0,
            highest_idx: 0,
            completed: false,
            fec_recovered: 0,
        }
    }

    fn insert(&mut self, idx: usize, payload: Vec<u8>) -> bool {
        if self.completed || idx >= self.slots.len() || payload.len() != self.shard_len {
            return false;
        }
        if self.slots[idx].is_some() {
            return false;
        }
        self.slots[idx] = Some(payload);
        self.received_total += 1;
        if idx < self.k {
            self.received_data += 1;
        }
        if idx > self.highest_idx {
            self.highest_idx = idx;
        }
        if self.received_data == self.k {
            self.completed = true;
            return true;
        }
        if self.m > 0 && self.received_total >= self.k {
            if let Ok(recovered) = rs_reconstruct_data(&mut self.slots, self.k, self.m) {
                self.fec_recovered += recovered;
                self.received_data = self.k;
                self.completed = true;
                return true;
            }
        }
        false
    }

    fn missing_data_mask(&self, nack_all_missing: bool) -> u64 {
        if self.completed {
            return 0;
        }
        let limit = if nack_all_missing {
            self.k
        } else {
            self.highest_idx.min(self.k)
        };
        let mut mask = 0u64;
        for i in 0..limit {
            if self.slots[i].is_none() {
                mask |= 1u64 << i;
            }
        }
        mask
    }
}

struct FrameAssembly {
    meta: VideoFrameMeta,
    frame_bytes: usize,
    total_stripes: usize,
    prev_frame_total_stripes: u8,
    first_arrived_us: u64,
    last_arrived_us: u64,
    stripes: Vec<Option<StripeAssembly>>,
    completed_stripes: usize,
    last_nack_us: u64,
}

impl FrameAssembly {
    fn assemble_if_complete(&self) -> Option<AssembledFrame> {
        if self.completed_stripes != self.total_stripes {
            return None;
        }
        let mut data = Vec::with_capacity(self.frame_bytes);
        let mut fec_recovered = 0usize;
        let mut remaining = self.frame_bytes;
        for stripe_opt in &self.stripes {
            let stripe = stripe_opt.as_ref()?;
            fec_recovered += stripe.fec_recovered;
            // Every non-final stripe carries exact `stripe.k * stripe.shard_len` bytes regardless
            // of dynamic PMTU chunk size; the final stripe is bounded by `remaining`.
            let stripe_max = stripe.k * stripe.shard_len;
            let stripe_actual = remaining.min(stripe_max);
            let mut stripe_rem = stripe_actual;
            for d in 0..stripe.k {
                let buf = stripe.slots[d].as_ref()?;
                let take = stripe_rem.min(buf.len());
                data.extend_from_slice(&buf[..take]);
                stripe_rem -= take;
            }
            remaining -= stripe_actual;
        }
        data.truncate(self.frame_bytes);
        Some(AssembledFrame {
            meta: self.meta,
            data,
            fec_recovered_shards: fec_recovered,
            total_stripes: self.total_stripes as u8,
            prev_frame_total_stripes: self.prev_frame_total_stripes,
        })
    }
}

/// Bounded RS-FEC + NACK video frame reassembler with strict dependency & deadline enforcement.
pub struct FrameReassembler {
    pending: BTreeMap<u32, FrameAssembly>,
    complete: BTreeMap<u32, (u64, AssembledFrame)>, // (completed_at_us, frame)
    last_released_frame: u32,
    needs_recovery: bool,
    /// Set by `mark_decode_error()` / `reset()` so an in-flight LTR-P frame can never satisfy
    /// a broken/reset decoder that requires a true `FRAME_FLAG_KEY` IDR.
    needs_keyframe: bool,
    recovery_pending_notify: bool,
    last_recovery_req_us: u64,
    frame_deadline_us: u64,
    complete_gap_since_us: Option<u64>,
    last_gap_nack_us: u64,
    pub total_fec_recovered: u64,
    pub total_expired: u64,
}

impl FrameReassembler {
    pub fn new(frame_deadline_ms: u32) -> Self {
        Self {
            pending: BTreeMap::new(),
            complete: BTreeMap::new(),
            last_released_frame: 0,
            needs_recovery: true,
            needs_keyframe: false,
            recovery_pending_notify: false,
            last_recovery_req_us: 0,
            frame_deadline_us: (frame_deadline_ms.clamp(40, 1000) as u64) * 1000,
            complete_gap_since_us: None,
            last_gap_nack_us: 0,
            total_fec_recovered: 0,
            total_expired: 0,
        }
    }

    pub fn needs_recovery(&self) -> bool {
        self.needs_recovery
    }

    pub fn needs_keyframe(&self) -> bool {
        self.needs_keyframe
    }

    /// Stamps when an explicit `PKT_RECOVERY_REQ` (e.g. from `reset_recovery()` or
    /// `notify_frame_decoded(..., false)`) was transmitted so periodic retries fire cleanly
    /// every `max(2*srtt, 150ms)` if that packet drops.
    pub fn note_recovery_req_sent(&mut self, now_us: u64) {
        self.recovery_pending_notify = false;
        self.last_recovery_req_us = now_us.max(1);
    }

    /// Periodic + immediate recovery request gate.
    /// Guarantees `PKT_RECOVERY_REQ` is emitted immediately whenever `on_shard` or expiry sets
    /// `needs_recovery`, AND resent every `max(2*srtt, 150ms)` while `needs_recovery == true`
    /// so a lost recovery request or lost recovery frame can NEVER permanently freeze video.
    pub fn should_send_recovery_req(
        &mut self,
        now_us: u64,
        srtt_us: u32,
        connected_since_us: u64,
    ) -> bool {
        if !self.needs_recovery {
            return false;
        }
        if self.recovery_pending_notify {
            self.recovery_pending_notify = false;
            self.last_recovery_req_us = now_us;
            return true;
        }
        let interval_us = (srtt_us as u64).saturating_mul(2).clamp(150_000, 600_000);
        // Suppress periodic `PKT_RECOVERY_REQ` while a valid recovery frame is actively arriving
        // in `self.pending` (e.g. a 300-400ms IDR on 5.5 Mbps WAN) so Receiver lets NACKs finish
        // assembling it instead of triggering a redundant back-to-back IDR (#82).
        let active_recovery_arriving = self.pending.values().any(|a| {
            let valid = if self.needs_keyframe {
                a.meta.is_key()
            } else {
                a.meta.is_independent()
            };
            valid && now_us.saturating_sub(a.last_arrived_us) < interval_us
        });
        if active_recovery_arriving {
            return false;
        }
        if self.last_released_frame == 0 && self.last_recovery_req_us == 0 {
            if now_us.saturating_sub(connected_since_us) < interval_us.max(200_000) {
                return false;
            }
            self.last_recovery_req_us = now_us;
            return true;
        }
        if self.last_recovery_req_us == 0
            || now_us.saturating_sub(self.last_recovery_req_us) >= interval_us
        {
            self.last_recovery_req_us = now_us;
            return true;
        }
        false
    }

    pub fn on_shard(&mut self, shard: VideoShard, now_us: u64) -> Option<AssembledFrame> {
        let fid = shard.meta.frame_id;
        if fid <= self.last_released_frame || self.complete.contains_key(&fid) {
            return None;
        }

        // An independent recovery frame clears stale pre-recovery partial frames.
        // When waiting specifically for a true IDR (`needs_keyframe`), only an IDR resets the chain.
        let can_reset_chain = if self.needs_keyframe {
            shard.meta.is_key()
        } else {
            shard.meta.is_independent()
        };
        if can_reset_chain {
            self.pending.retain(|&id, _| id >= fid);
            self.complete.retain(|&id, _| id >= fid);
        }

        if !self.pending.contains_key(&fid) {
            // Bound buffered incomplete frames (48 = 400 ms at 120 fps) to prevent memory bloat
            // while never evicting frames prematurely ahead of `frame_deadline_us`.
            while self.pending.len() >= MAX_REASM_PENDING_FRAMES {
                if let Some((&oldest, _)) = self.pending.iter().next() {
                    self.pending.remove(&oldest);
                    self.total_expired += 1;
                    if oldest > self.last_released_frame {
                        self.needs_recovery = true;
                        self.recovery_pending_notify = true;
                    }
                } else {
                    break;
                }
            }
            self.pending.insert(
                fid,
                FrameAssembly {
                    meta: shard.meta,
                    frame_bytes: shard.frame_bytes as usize,
                    total_stripes: shard.total_stripes as usize,
                    prev_frame_total_stripes: shard.prev_frame_total_stripes,
                    first_arrived_us: now_us,
                    last_arrived_us: now_us,
                    stripes: (0..shard.total_stripes).map(|_| None).collect(),
                    completed_stripes: 0,
                    last_nack_us: 0,
                },
            );
        }

        let entry = self.pending.get_mut(&fid)?;
        if entry.frame_bytes != (shard.frame_bytes as usize)
            || entry.total_stripes != (shard.total_stripes as usize)
        {
            return None;
        }
        if entry.prev_frame_total_stripes == 0 && shard.prev_frame_total_stripes > 0 {
            entry.prev_frame_total_stripes = shard.prev_frame_total_stripes;
        }
        entry.last_arrived_us = now_us;
        let s_idx = shard.stripe_id as usize;
        let stripe = entry.stripes[s_idx].get_or_insert_with(|| {
            StripeAssembly::new(
                shard.stripe_data_shards as usize,
                shard.stripe_parity_shards as usize,
                shard.shard_len as usize,
            )
        });
        if stripe.insert(shard.shard_in_stripe as usize, shard.payload) {
            entry.completed_stripes += 1;
        }

        if let Some(assembled) = entry.assemble_if_complete() {
            self.total_fec_recovered += assembled.fec_recovered_shards as u64;
            self.pending.remove(&fid);
            // Bound complete buffer (64 = 533 ms at 120 fps); if an eviction forces recovery,
            // IMMEDIATELY arm `recovery_pending_notify` so `PKT_RECOVERY_REQ` is never skipped!
            while self.complete.len() >= MAX_REASM_COMPLETE_FRAMES {
                if let Some((&oldest, _)) = self.complete.iter().next() {
                    self.complete.remove(&oldest);
                    self.total_expired += 1;
                    self.needs_recovery = true;
                    self.recovery_pending_notify = true;
                } else {
                    break;
                }
            }
            self.complete.insert(fid, (now_us, assembled));
            let ready = self.take_ready();
            if ready.is_none() && !self.complete.is_empty() && !self.needs_recovery {
                self.complete_gap_since_us.get_or_insert(now_us);
            }
            return ready;
        }
        None
    }

    /// Releases the next decodable frame in dependency order (or jumps straight to newest IDR/LTR-refresh).
    pub fn take_ready(&mut self) -> Option<AssembledFrame> {
        // Prefer the newest complete independent recovery frame (true IDR only when `needs_keyframe`).
        let latest_indep = self
            .complete
            .iter()
            .rev()
            .find(|(_, (_, f))| {
                if self.needs_keyframe {
                    f.meta.is_key()
                } else {
                    f.meta.is_independent()
                }
            })
            .map(|(&id, _)| id);

        let chosen_id = if let Some(indep_id) = latest_indep {
            Some(indep_id)
        } else if self.needs_recovery {
            None
        } else {
            // Look for the next delta frame whose reference matches `last_released_frame`.
            self.complete
                .iter()
                .find(|(&id, (_, f))| {
                    id > self.last_released_frame && f.meta.ref_frame_id == self.last_released_frame
                })
                .map(|(&id, _)| id)
        }?;

        let (_, frame) = self.complete.remove(&chosen_id)?;
        self.last_released_frame = chosen_id;
        self.needs_recovery = false;
        self.needs_keyframe = false;
        self.recovery_pending_notify = false;
        self.last_recovery_req_us = 0;
        self.pending.retain(|&id, _| id > chosen_id);
        self.complete.retain(|&id, _| id > chosen_id);
        if self.complete.is_empty() {
            self.complete_gap_since_us = None;
            self.last_gap_nack_us = 0;
        }
        Some(frame)
    }

    /// Generates fine-grained per-stripe NACK bitmasks and expires overdue unrecoverable frames.
    /// Returns `(nacks, needs_recovery_now)`.
    pub fn collect_nacks_and_expire(&mut self, now_us: u64, rtt_us: u32) -> (Vec<NackEntry>, bool) {
        self.collect_nacks_and_expire_with_rate(now_us, rtt_us, 0.0)
    }

    /// Rate-aware variant that scales independent recovery frame deadlines with actual frame size
    /// and observed receive bitrate so large IDRs on 5.5-25 Mbps WAN links never expire half-sent.
    pub fn collect_nacks_and_expire_with_rate(
        &mut self,
        now_us: u64,
        rtt_us: u32,
        rx_rate_bps: f64,
    ) -> (Vec<NackEntry>, bool) {
        self.collect_nacks_and_expire_with_jitter(now_us, rtt_us, rx_rate_bps, 0)
    }

    /// Rate- and jitter-aware variant that additionally adapts delta abandonment deadlines to
    /// observed recent Wi-Fi/radio pauses (`recent_jitter_us`) so 150-332ms 512-TU radio pauses
    /// do not prematurely expire in-flight GOPs even when callers specify a shorter base deadline.
    pub fn collect_nacks_and_expire_with_jitter(
        &mut self,
        now_us: u64,
        rtt_us: u32,
        rx_rate_bps: f64,
        recent_jitter_us: u64,
    ) -> (Vec<NackEntry>, bool) {
        let mut nacks = Vec::new();
        let mut expired_any = false;
        if self.recovery_pending_notify {
            self.recovery_pending_notify = false;
            expired_any = true;
        }

        let highest_seen = self
            .pending
            .keys()
            .chain(self.complete.keys())
            .copied()
            .max()
            .unwrap_or(0);
        // Never NACK faster than 1 full RTT (min 6 ms): sub-RTT NACKs guarantee duplicate storms.
        let nack_interval_us = (rtt_us as u64).max(6_000).clamp(6_000, 40_000);
        // Wait at least 2*RTT (clamped 8-35 ms) of silence before assuming tail/unseen stripes dropped,
        // so normal Wi-Fi aggregation jitter and multi-stripe pacing never trigger premature u64::MAX NACKs.
        let tail_quiet_us = (rtt_us as u64).saturating_mul(2).clamp(8_000, 35_000);
        // Scale effective deadlines cleanly with SRTT + serialization time + recent radio pause jitter
        // so constrained WAN links & 512-TU Wi-Fi pauses never expire valid frames mid-flight (#74 P0-2).
        let jitter_limit = if recent_jitter_us > 0 {
            recent_jitter_us.min(360_000).saturating_add(80_000)
        } else {
            0
        };
        let delta_limit = self
            .frame_deadline_us
            .max((rtt_us as u64).saturating_mul(2).saturating_add(40_000))
            .max(jitter_limit);
        let indep_base = (self.frame_deadline_us * 3)
            .max((rtt_us as u64).saturating_mul(3).saturating_add(150_000))
            .max(500_000);
        let serial_bps = if rx_rate_bps > 500_000.0 {
            rx_rate_bps
        } else {
            3_000_000.0
        };
        let mut to_remove = Vec::new();

        for (&fid, assembly) in self.pending.iter_mut() {
            let age = now_us.saturating_sub(assembly.first_arrived_us);
            let limit = if assembly.meta.is_independent() {
                let est_serial_us = ((assembly.frame_bytes as f64) * 1.35 * 8.0 * 1_000_000.0
                    / serial_bps) as u64;
                indep_base
                    .max(
                        est_serial_us
                            .saturating_add((rtt_us as u64).saturating_mul(3))
                            .saturating_add(150_000),
                    )
                    .clamp(500_000, 2_000_000)
            } else {
                delta_limit
            };
            if age > limit {
                to_remove.push(fid);
                continue;
            }
            // While waiting for recovery, don't waste NACK bandwidth on useless delta frames
            // (or LTR-P frames when a true IDR is required); still NACK valid recovery frames!
            if self.needs_recovery {
                let valid_recovery = if self.needs_keyframe {
                    assembly.meta.is_key()
                } else {
                    assembly.meta.is_independent()
                };
                if !valid_recovery {
                    continue;
                }
            }
            let newer_frame_started = highest_seen > fid;
            let quiet_us = now_us.saturating_sub(assembly.last_arrived_us);
            if now_us.saturating_sub(assembly.last_nack_us) < nack_interval_us {
                continue;
            }
            let nack_tail = newer_frame_started || quiet_us >= tail_quiet_us;
            let highest_arrived_stripe = assembly
                .stripes
                .iter()
                .enumerate()
                .rev()
                .find_map(|(idx, s)| s.is_some().then_some(idx))
                .unwrap_or(0);
            let mut emitted_for_frame = false;
            for (s_idx, stripe_opt) in assembly.stripes.iter().enumerate() {
                let mask = match stripe_opt {
                    Some(stripe) => {
                        stripe.missing_data_mask(nack_tail || s_idx < highest_arrived_stripe)
                    }
                    // Entire stripe missing: NACK only when a later stripe already arrived,
                    // a newer frame started, or the quiet tail timeout elapsed.
                    None if s_idx < highest_arrived_stripe || nack_tail => u64::MAX,
                    None => 0,
                };
                if mask != 0 && nacks.len() < 16 {
                    nacks.push(NackEntry {
                        frame_id: fid,
                        stripe_id: s_idx as u8,
                        missing_mask: mask,
                    });
                    emitted_for_frame = true;
                }
            }
            if emitted_for_frame {
                assembly.last_nack_us = now_us;
            }
        }

        for fid in to_remove {
            self.pending.remove(&fid);
            self.total_expired += 1;
            expired_any = true;
        }

        // Time-bound `complete` buffer too: drop stale undeliverable non-independent frames past deadline.
        if !self.complete.is_empty() {
            let before = self.complete.len();
            self.complete.retain(|_, (completed_at, frame)| {
                frame.meta.is_independent()
                    || now_us.saturating_sub(*completed_at) <= delta_limit.saturating_mul(2)
            });
            if self.complete.len() < before {
                self.total_expired += (before - self.complete.len()) as u64;
                expired_any = true;
            }
        }

        // Detect completely vanished predecessor frames (e.g. a 1-shard or multi-stripe P-frame dropped whole):
        // newer frames sit in `self.complete`, `self.pending` has no entry for `missing_fid`.
        if !self.complete.is_empty() {
            if let Some((&_earliest_id, (_, earliest))) = self.complete.iter().next() {
                if !earliest.meta.is_independent()
                    && earliest.meta.ref_frame_id > self.last_released_frame
                {
                    let missing_fid = self.last_released_frame.saturating_add(1);
                    if !self.pending.contains_key(&missing_fid) {
                        if self.needs_recovery {
                            // Unusable delta frames waiting behind an already-broken chain: clear cleanly.
                            self.complete.retain(|_, (_, f)| f.meta.is_independent());
                            self.complete_gap_since_us = None;
                            self.last_gap_nack_us = 0;
                        } else {
                            let gap_since = *self.complete_gap_since_us.get_or_insert(now_us);
                            if now_us.saturating_sub(gap_since) > delta_limit {
                                self.complete.clear();
                                self.complete_gap_since_us = None;
                                self.last_gap_nack_us = 0;
                                self.total_expired += 1;
                                expired_any = true;
                            } else if now_us.saturating_sub(self.last_gap_nack_us)
                                >= nack_interval_us
                                && nacks.len() < 16
                            {
                                // NACK stripes 0..min(3, prev_total) cleanly in a single RTT.
                                let est_stripes = if earliest.prev_frame_total_stripes > 0 {
                                    (earliest.prev_frame_total_stripes as usize).min(3)
                                } else {
                                    (earliest.total_stripes as usize).clamp(1, 3)
                                };
                                for stripe_id in 0..est_stripes {
                                    if nacks.len() >= 16 {
                                        break;
                                    }
                                    nacks.push(NackEntry {
                                        frame_id: missing_fid,
                                        stripe_id: stripe_id as u8,
                                        missing_mask: u64::MAX,
                                    });
                                }
                                self.last_gap_nack_us = now_us;
                            }
                        }
                    }
                }
            }
        } else {
            self.complete_gap_since_us = None;
            self.last_gap_nack_us = 0;
        }

        if expired_any {
            self.needs_recovery = true;
            self.last_recovery_req_us = now_us;
        }
        (nacks, expired_any)
    }

    pub fn mark_decode_error(&mut self) {
        self.needs_recovery = true;
        self.needs_keyframe = true;
        self.recovery_pending_notify = true;
        self.complete.clear();
        self.complete_gap_since_us = None;
        self.last_gap_nack_us = 0;
    }

    /// Marks an LTR-preserving soft receiver discontinuity (e.g. decode mailbox shed or
    /// `ref_frame_id` gap without hardware DPB corruption) so Sender can recover via a small
    /// LTR-P refresh instead of wiping LTR and blasting a huge IDR.
    pub fn mark_soft_discontinuity(&mut self) {
        self.needs_recovery = true;
        self.recovery_pending_notify = true;
        self.complete.clear();
        self.complete_gap_since_us = None;
        self.last_gap_nack_us = 0;
    }

    pub fn reset(&mut self) {
        self.pending.clear();
        self.complete.clear();
        self.last_released_frame = 0;
        self.needs_recovery = true;
        self.needs_keyframe = true;
        self.recovery_pending_notify = false;
        self.last_recovery_req_us = 0;
        self.complete_gap_since_us = None;
        self.last_gap_nack_us = 0;
    }
}

/// Sender-side ACK-driven LTR (Long-Term Reference) recovery controller.
#[derive(Debug, Default)]
pub struct LtrRecoveryTracker {
    pub supports_ltr: bool,
    confirmed_ltr_token: Option<u32>,
    confirmed_frame_id: u32,
    pending_tokens: VecDeque<(u32, u32)>, // (frame_id, ltr_token)
    pending_keyframe: bool,
    pending_ltr_refresh: bool,
    last_recovery_sent_frame: u32,
    last_recovery_sent_us: u64,
    last_recovery_was_key: bool,
    pub ltr_recoveries: u64,
    pub keyframe_recoveries: u64,
}

impl LtrRecoveryTracker {
    pub fn new(supports_ltr: bool) -> Self {
        Self {
            supports_ltr,
            pending_keyframe: true,
            ..Self::default()
        }
    }

    pub fn on_frame_encoded(&mut self, frame_id: u32, meta: &VideoFrameMeta) {
        self.on_frame_encoded_at(frame_id, meta, 0);
    }

    pub fn on_frame_encoded_at(&mut self, frame_id: u32, meta: &VideoFrameMeta, now_us: u64) {
        if (meta.flags & FRAME_FLAG_LTR_MARK) != 0 {
            self.pending_tokens.push_back((frame_id, meta.ltr_token));
            while self.pending_tokens.len() > 64 {
                self.pending_tokens.pop_front();
            }
        }
        if meta.is_key() {
            self.pending_keyframe = false;
            self.pending_ltr_refresh = false;
            self.last_recovery_sent_frame = frame_id;
            self.last_recovery_sent_us = now_us;
            self.last_recovery_was_key = true;
            self.keyframe_recoveries += 1;
        } else if meta.is_ltr_refresh() {
            self.pending_ltr_refresh = false;
            self.last_recovery_sent_frame = frame_id;
            self.last_recovery_sent_us = now_us;
            self.last_recovery_was_key = false;
            self.ltr_recoveries += 1;
        }
    }

    /// Receiver reports that `frame_id` decoded cleanly in hardware, confirming its LTR token.
    pub fn on_frame_decoded_ack(&mut self, decoded_frame_id: u32, acked_ltr_token: u32) {
        if decoded_frame_id > self.confirmed_frame_id {
            self.confirmed_frame_id = decoded_frame_id;
        }
        if self.supports_ltr && acked_ltr_token > 0 {
            if self
                .pending_tokens
                .iter()
                .any(|&(fid, tok)| tok == acked_ltr_token && fid <= decoded_frame_id)
            {
                self.confirmed_ltr_token = Some(acked_ltr_token);
            }
        }
    }

    /// Receiver requests recovery due to expired unrecoverable loss or decode error.
    pub fn on_recovery_request(&mut self, last_good_frame: u32, last_good_ltr: u32, reason: u8) {
        self.on_recovery_request_at(last_good_frame, last_good_ltr, reason, u64::MAX, 0);
    }

    /// Time-bounded recovery request handler: suppresses duplicate requests ONLY during the
    /// in-flight cooldown window `max(2*srtt, 120ms)` since the last recovery frame TX, so a
    /// dropped IDR or LTR-refresh frame ALWAYS recovers cleanly instead of deadlocking forever.
    pub fn on_recovery_request_at(
        &mut self,
        last_good_frame: u32,
        last_good_ltr: u32,
        reason: u8,
        now_us: u64,
        srtt_us: u32,
    ) {
        let cooldown_us = (srtt_us as u64).saturating_mul(2).clamp(120_000, 600_000);
        let in_flight_cooldown = self.last_recovery_sent_frame > last_good_frame
            && self.last_recovery_sent_us > 0
            && now_us < u64::MAX
            && now_us.saturating_sub(self.last_recovery_sent_us) < cooldown_us;

        // Hardware decode error or explicit keyframe request invalidates the receiver DPB
        // (e.g., VideoToolbox/MF decoder reset), so an LTR-P frame cannot be decoded — force a true IDR!
        if reason == RECOVERY_KEY_NEEDED || reason == RECOVERY_DECODE_ERR {
            // An in-flight LTR-P NEVER satisfies a true IDR request, and a post-start receiver reset
            // (`last_good_frame == 0 && last_recovery_sent_frame > 1`, e.g. display/chroma switch)
            // must NEVER be suppressed by a prior IDR cooldown!
            let is_post_start_reset = reason == RECOVERY_KEY_NEEDED
                && last_good_frame == 0
                && self.last_recovery_sent_frame > 1;
            let suppress = if reason == RECOVERY_DECODE_ERR {
                // Only dedupe pre-IDR pipeline decode errors arriving within < 1 RTT of a true IDR
                // (never suppress if an LTR-P was sent or if >= 1 RTT elapsed so the IDR itself may have failed).
                let one_rtt_guard_us = (srtt_us as u64).clamp(15_000, 120_000);
                in_flight_cooldown
                    && self.last_recovery_was_key
                    && self.confirmed_ltr_token.is_none()
                    && now_us.saturating_sub(self.last_recovery_sent_us) < one_rtt_guard_us
            } else {
                in_flight_cooldown
                    && self.last_recovery_was_key
                    && self.confirmed_ltr_token.is_none()
                    && !is_post_start_reset
            };
            if suppress {
                return;
            }
            self.confirmed_ltr_token = None;
            self.pending_keyframe = true;
            self.pending_ltr_refresh = false;
            return;
        }

        // Suppress duplicate wire-expiry requests ONLY while the previously emitted recovery frame
        // is still within its in-flight cooldown window; once elapsed, recover even if it was lost!
        if in_flight_cooldown {
            return;
        }
        if self.supports_ltr && last_good_ltr > 0 {
            self.on_frame_decoded_ack(last_good_frame, last_good_ltr);
        }
        if self.supports_ltr && self.confirmed_ltr_token.is_some() {
            self.pending_ltr_refresh = true;
        } else {
            self.pending_keyframe = true;
            self.pending_ltr_refresh = false;
        }
    }

    pub fn confirmed_frame_id(&self) -> u32 {
        self.confirmed_frame_id
    }

    pub fn last_recovery_sent_frame(&self) -> u32 {
        self.last_recovery_sent_frame
    }

    /// Advances `last_recovery_sent_us` as shards of the latest independent recovery frame
    /// actually leave `paced_shards`, anchoring the `max(2*srtt, 120ms)` cooldown to TX
    /// completion rather than encode-start so >150ms WAN IDRs never trigger a back-to-back IDR (#82).
    pub fn touch_recovery_tx_us(&mut self, frame_id: u32, now_us: u64) {
        if frame_id == self.last_recovery_sent_frame && self.last_recovery_sent_us > 0 {
            self.last_recovery_sent_us = self.last_recovery_sent_us.max(now_us);
        }
    }

    /// Invoked when an independent recovery frame expired locally inside Sender's own pacing queue
    /// before finishing transmission, so Sender immediately re-arms recovery without waiting for
    /// that aborted frame's in-flight cooldown.
    pub fn on_local_indep_frame_expired(&mut self) {
        self.last_recovery_sent_us = 0;
        if self.supports_ltr && self.confirmed_ltr_token.is_some() {
            self.pending_ltr_refresh = true;
        } else {
            self.pending_keyframe = true;
            self.pending_ltr_refresh = false;
        }
    }

    pub fn reset_require_keyframe(&mut self) {
        self.confirmed_ltr_token = None;
        self.pending_tokens.clear();
        self.pending_keyframe = true;
        self.pending_ltr_refresh = false;
        self.last_recovery_sent_us = 0;
        self.last_recovery_was_key = false;
    }

    pub fn advice(&self) -> (bool, bool, Option<u32>) {
        (
            self.pending_keyframe,
            self.pending_ltr_refresh && self.confirmed_ltr_token.is_some(),
            self.confirmed_ltr_token,
        )
    }
}

// ── Compact Fixed Binary Input Protocol ──────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompactPointerState {
    pub generation: u32,
    pub seq: u32,
    pub x_u16: u16,
    pub y_u16: u16,
    pub buttons_mask: u8,
    pub mods_mask: u8,
    pub scroll_dx: i16,
    pub scroll_dy: i16,
    pub flags: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReliableInputEvent {
    pub generation: u32,
    pub seq: u32,
    pub kind: u8,
    pub payload: Vec<u8>,
}

pub const MAX_PIGGYBACK_INPUTS: usize = 8;

/// Sender-side (viewer) compact binary input queue:
/// - Latest-state overwrite slot for high-rate pointer motion (zero stale move backlog).
/// - Piggybacked ring buffer of recent unacked reliable events for 0-RTT loss recovery without SCTP HoL.
pub struct InputSenderQueue {
    latest_pointer: Option<CompactPointerState>,
    pointer_dirty: bool,
    reliable_dirty: bool,
    next_pointer_seq: u32,
    next_reliable_seq: u32,
    acked_reliable_seq: u32,
    unacked_reliable: VecDeque<ReliableInputEvent>,
    last_tx_us: u64,
}

impl Default for InputSenderQueue {
    fn default() -> Self {
        Self {
            latest_pointer: None,
            pointer_dirty: false,
            reliable_dirty: false,
            next_pointer_seq: 0,
            next_reliable_seq: 0,
            acked_reliable_seq: 0,
            unacked_reliable: VecDeque::with_capacity(32),
            last_tx_us: 0,
        }
    }
}

impl InputSenderQueue {
    pub fn set_pointer(
        &mut self,
        generation: u32,
        x_u16: u16,
        y_u16: u16,
        buttons_mask: u8,
        mods_mask: u8,
        scroll_dx: i16,
        scroll_dy: i16,
        flags: u8,
    ) -> u32 {
        self.next_pointer_seq = self.next_pointer_seq.wrapping_add(1).max(1);
        self.latest_pointer = Some(CompactPointerState {
            generation,
            seq: self.next_pointer_seq,
            x_u16,
            y_u16,
            buttons_mask,
            mods_mask,
            scroll_dx,
            scroll_dy,
            flags,
        });
        self.pointer_dirty = true;
        self.next_pointer_seq
    }

    pub fn push_reliable(&mut self, generation: u32, kind: u8, payload: Vec<u8>) -> u32 {
        self.next_reliable_seq = self.next_reliable_seq.wrapping_add(1).max(1);
        let seq = self.next_reliable_seq;
        // Bound queue to 128 events to avoid unbounded growth during total disconnect.
        while self.unacked_reliable.len() >= 128 {
            self.unacked_reliable.pop_front();
        }
        self.unacked_reliable.push_back(ReliableInputEvent {
            generation,
            seq,
            kind,
            payload,
        });
        self.reliable_dirty = true;
        seq
    }

    pub fn on_ack(&mut self, acked_reliable_seq: u32) {
        if acked_reliable_seq > self.acked_reliable_seq {
            self.acked_reliable_seq = acked_reliable_seq;
            while let Some(front) = self.unacked_reliable.front() {
                if front.seq <= acked_reliable_seq {
                    self.unacked_reliable.pop_front();
                } else {
                    break;
                }
            }
            if self.unacked_reliable.is_empty() {
                self.reliable_dirty = false;
            }
        }
    }

    pub fn should_transmit(&self, now_us: u64) -> bool {
        if self.pointer_dirty || self.reliable_dirty {
            return true;
        }
        if !self.unacked_reliable.is_empty() && now_us.saturating_sub(self.last_tx_us) >= 8_000 {
            return true;
        }
        false
    }

    pub fn has_pending_reliable(&self) -> bool {
        !self.unacked_reliable.is_empty()
    }

    /// Encodes a compact binary `PKT_INPUT_BUNDLE` carrying the latest pointer state plus up to 8
    /// unacked reliable events fitting inside a single UDP datagram.
    pub fn build_bundle(&mut self, now_us: u64, out: &mut Vec<u8>) -> bool {
        if !self.pointer_dirty && self.unacked_reliable.is_empty() {
            return false;
        }
        out.clear();
        let include_pointer = self.latest_pointer.is_some();
        out.push(if include_pointer { 1 } else { 0 });
        let count_pos = out.len();
        out.push(0); // reliable count placeholder

        if let Some(p) = self.latest_pointer {
            out.extend_from_slice(&p.generation.to_be_bytes());
            out.extend_from_slice(&p.seq.to_be_bytes());
            out.extend_from_slice(&p.x_u16.to_be_bytes());
            out.extend_from_slice(&p.y_u16.to_be_bytes());
            out.push(p.buttons_mask);
            out.push(p.mods_mask);
            out.extend_from_slice(&p.scroll_dx.to_be_bytes());
            out.extend_from_slice(&p.scroll_dy.to_be_bytes());
            out.push(p.flags);
            out.push(0);
        }

        let mut count = 0u8;
        for ev in self.unacked_reliable.iter().take(MAX_PIGGYBACK_INPUTS) {
            let needed = 4 + 4 + 1 + 2 + ev.payload.len();
            if out.len() + needed > MAX_PLAINTEXT_BYTES {
                break;
            }
            out.extend_from_slice(&ev.generation.to_be_bytes());
            out.extend_from_slice(&ev.seq.to_be_bytes());
            out.push(ev.kind);
            out.extend_from_slice(&(ev.payload.len() as u16).to_be_bytes());
            out.extend_from_slice(&ev.payload);
            count += 1;
        }
        out[count_pos] = count;
        self.pointer_dirty = false;
        self.reliable_dirty = false;
        self.last_tx_us = now_us;
        true
    }
}

pub struct DecodedInputBundle {
    pub pointer: Option<CompactPointerState>,
    pub reliable: Vec<ReliableInputEvent>,
}

pub fn decode_input_bundle(raw: &[u8]) -> Option<DecodedInputBundle> {
    if raw.len() < 2 {
        return None;
    }
    let has_pointer = raw[0] != 0;
    let reliable_count = raw[1] as usize;
    let mut off = 2usize;

    let pointer = if has_pointer {
        if off + 20 > raw.len() {
            return None;
        }
        let p = CompactPointerState {
            generation: u32::from_be_bytes(raw[off..off + 4].try_into().ok()?),
            seq: u32::from_be_bytes(raw[off + 4..off + 8].try_into().ok()?),
            x_u16: u16::from_be_bytes(raw[off + 8..off + 10].try_into().ok()?),
            y_u16: u16::from_be_bytes(raw[off + 10..off + 12].try_into().ok()?),
            buttons_mask: raw[off + 12],
            mods_mask: raw[off + 13],
            scroll_dx: i16::from_be_bytes(raw[off + 14..off + 16].try_into().ok()?),
            scroll_dy: i16::from_be_bytes(raw[off + 16..off + 18].try_into().ok()?),
            flags: raw[off + 18],
        };
        off += 20;
        Some(p)
    } else {
        None
    };

    let mut reliable = Vec::with_capacity(reliable_count.min(MAX_PIGGYBACK_INPUTS));
    for _ in 0..reliable_count {
        if off + 11 > raw.len() {
            return None;
        }
        let generation = u32::from_be_bytes(raw[off..off + 4].try_into().ok()?);
        let seq = u32::from_be_bytes(raw[off + 4..off + 8].try_into().ok()?);
        let kind = raw[off + 8];
        let len = u16::from_be_bytes(raw[off + 9..off + 11].try_into().ok()?) as usize;
        off += 11;
        if off + len > raw.len() {
            return None;
        }
        reliable.push(ReliableInputEvent {
            generation,
            seq,
            kind,
            payload: raw[off..off + len].to_vec(),
        });
        off += len;
    }

    Some(DecodedInputBundle { pointer, reliable })
}

/// Receiver-side (host) deduplicator & generation gate for compact binary input bundles.
#[derive(Default)]
pub struct InputReceiverGate {
    active_generation: u32,
    generation_enforced: bool,
    highest_pointer_seq: u32,
    highest_reliable_seq: u32,
    pending_ooo: BTreeMap<u32, ReliableInputEvent>,
}

impl InputReceiverGate {
    pub fn set_generation(&mut self, generation: u32, enforced: bool) {
        self.active_generation = generation;
        self.generation_enforced = enforced;
        self.pending_ooo.clear();
    }

    fn accepts_generation(&self, gen: u32) -> bool {
        !self.generation_enforced || gen == self.active_generation
    }

    fn accepts_event(&self, ev: &ReliableInputEvent) -> bool {
        ev.kind == INPUT_KIND_LIVE_BARGE_IN || self.accepts_generation(ev.generation)
    }

    pub fn ingest(
        &mut self,
        bundle: DecodedInputBundle,
    ) -> (Option<CompactPointerState>, Vec<ReliableInputEvent>, u32, u32) {
        let mut out_pointer = None;
        if let Some(p) = bundle.pointer {
            if p.seq > self.highest_pointer_seq && self.accepts_generation(p.generation) {
                self.highest_pointer_seq = p.seq;
                out_pointer = Some(p);
            }
        }

        let mut out_reliable = Vec::new();
        for ev in bundle.reliable {
            if ev.seq <= self.highest_reliable_seq {
                continue;
            }
            if ev.seq == self.highest_reliable_seq + 1 {
                self.highest_reliable_seq = ev.seq;
                if self.accepts_event(&ev) {
                    out_reliable.push(ev);
                }
                while let Some(next) = self.pending_ooo.remove(&(self.highest_reliable_seq + 1)) {
                    self.highest_reliable_seq = next.seq;
                    if self.accepts_event(&next) {
                        out_reliable.push(next);
                    }
                }
            } else {
                if self.pending_ooo.len() >= 32 {
                    // Sender overflowed and dropped an ancient unacked seq; skip across the gap
                    // to the lowest buffered event rather than permanently stalling all future input.
                    if let Some((&lowest_seq, _)) = self.pending_ooo.iter().next() {
                        if let Some(first) = self.pending_ooo.remove(&lowest_seq) {
                            self.highest_reliable_seq = first.seq;
                            if self.accepts_event(&first) {
                                out_reliable.push(first);
                            }
                            while let Some(next) =
                                self.pending_ooo.remove(&(self.highest_reliable_seq + 1))
                            {
                                self.highest_reliable_seq = next.seq;
                                if self.accepts_event(&next) {
                                    out_reliable.push(next);
                                }
                            }
                        }
                    }
                }
                if ev.seq == self.highest_reliable_seq + 1 {
                    self.highest_reliable_seq = ev.seq;
                    if self.accepts_event(&ev) {
                        out_reliable.push(ev);
                    }
                } else if ev.seq > self.highest_reliable_seq + 1 && self.pending_ooo.len() < 32 {
                    self.pending_ooo.entry(ev.seq).or_insert(ev);
                }
            }
        }

        (
            out_pointer,
            out_reliable,
            self.highest_reliable_seq,
            self.highest_pointer_seq,
        )
    }
}

// ── Feedback, Recovery & Control Serialization ───────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct FeedbackWire {
    pub echoed_send_us: u64,
    pub recv_now_us: u64,
    pub highest_pkt_seq: u64,
    pub acked_bytes_total: u64,
    pub lost_packets: u32,
    pub received_packets: u32,
    pub last_decoded_frame: u32,
    pub last_acked_ltr_token: u32,
    pub nacks: Vec<NackEntry>,
}

impl FeedbackWire {
    pub fn encode(&self, out: &mut Vec<u8>) {
        out.clear();
        out.extend_from_slice(&self.echoed_send_us.to_be_bytes());
        out.extend_from_slice(&self.recv_now_us.to_be_bytes());
        out.extend_from_slice(&self.highest_pkt_seq.to_be_bytes());
        out.extend_from_slice(&self.acked_bytes_total.to_be_bytes());
        out.extend_from_slice(&self.lost_packets.to_be_bytes());
        out.extend_from_slice(&self.received_packets.to_be_bytes());
        out.extend_from_slice(&self.last_decoded_frame.to_be_bytes());
        out.extend_from_slice(&self.last_acked_ltr_token.to_be_bytes());
        let count = self.nacks.len().min(16) as u8;
        out.push(count);
        for n in self.nacks.iter().take(count as usize) {
            out.extend_from_slice(&n.frame_id.to_be_bytes());
            out.push(n.stripe_id);
            out.extend_from_slice(&n.missing_mask.to_be_bytes());
        }
    }

    pub fn decode(raw: &[u8]) -> Option<Self> {
        if raw.len() < 49 {
            return None;
        }
        let echoed_send_us = u64::from_be_bytes(raw[0..8].try_into().ok()?);
        let recv_now_us = u64::from_be_bytes(raw[8..16].try_into().ok()?);
        let highest_pkt_seq = u64::from_be_bytes(raw[16..24].try_into().ok()?);
        let acked_bytes_total = u64::from_be_bytes(raw[24..32].try_into().ok()?);
        let lost_packets = u32::from_be_bytes(raw[32..36].try_into().ok()?);
        let received_packets = u32::from_be_bytes(raw[36..40].try_into().ok()?);
        let last_decoded_frame = u32::from_be_bytes(raw[40..44].try_into().ok()?);
        let last_acked_ltr_token = u32::from_be_bytes(raw[44..48].try_into().ok()?);
        let count = raw[48] as usize;
        if raw.len() < 49 + count * 13 {
            return None;
        }
        let mut nacks = Vec::with_capacity(count);
        let mut off = 49;
        for _ in 0..count {
            let frame_id = u32::from_be_bytes(raw[off..off + 4].try_into().ok()?);
            let stripe_id = raw[off + 4];
            let missing_mask = u64::from_be_bytes(raw[off + 5..off + 13].try_into().ok()?);
            nacks.push(NackEntry {
                frame_id,
                stripe_id,
                missing_mask,
            });
            off += 13;
        }
        Some(Self {
            echoed_send_us,
            recv_now_us,
            highest_pkt_seq,
            acked_bytes_total,
            lost_packets,
            received_packets,
            last_decoded_frame,
            last_acked_ltr_token,
            nacks,
        })
    }
}

// ── Zero-Dependency Offer / Answer Signaling JSON ────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct NativeOfferTicket {
    pub version: u8,
    pub session_id: u32,
    pub endpoints: Vec<String>,
    pub sign_key: [u8; 32],
    pub box_key: [u8; 32],
    pub ephemeral_key: [u8; 32],
    pub timestamp_ms: u64,
    pub signature: [u8; 64],
    pub supports_hevc: bool,
    pub supports_yuv444: bool,
    pub supports_ltr: bool,
}

#[derive(Debug, Clone)]
pub struct NativeAnswerTicket {
    pub version: u8,
    pub session_id: u32,
    pub endpoints: Vec<String>,
    pub sign_key: [u8; 32],
    pub box_key: [u8; 32],
    pub ephemeral_key: [u8; 32],
    pub signature: [u8; 64],
    pub supports_hevc: bool,
    pub supports_yuv444: bool,
    pub supports_ltr: bool,
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
    out
}

fn extract_json_str(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let start = json.find(&needle)? + needle.len();
    let rest = json[start..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(esc) = chars.next() {
                out.push(esc);
            }
        } else if c == '"' {
            return Some(out);
        } else {
            out.push(c);
        }
    }
    None
}

fn extract_json_u64(json: &str, key: &str) -> Option<u64> {
    let needle = format!("\"{key}\"");
    let start = json.find(&needle)? + needle.len();
    let rest = json[start..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u64>().ok()
}

fn extract_json_bool(json: &str, key: &str) -> Option<bool> {
    let needle = format!("\"{key}\"");
    let start = json.find(&needle)? + needle.len();
    let rest = json[start..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    if rest.starts_with("true") {
        Some(true)
    } else if rest.starts_with("false") {
        Some(false)
    } else {
        None
    }
}

fn extract_json_str_array(json: &str, key: &str) -> Option<Vec<String>> {
    let needle = format!("\"{key}\"");
    let start = json.find(&needle)? + needle.len();
    let rest = json[start..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('[')?;
    let mut out = Vec::new();
    let mut i = 0usize;
    let bytes = rest.as_bytes();
    while i < bytes.len() {
        match bytes[i] {
            b']' => return Some(out),
            b'"' => {
                i += 1;
                let mut item = String::new();
                while i < bytes.len() {
                    if bytes[i] == b'\\' && i + 1 < bytes.len() {
                        item.push(bytes[i + 1] as char);
                        i += 2;
                    } else if bytes[i] == b'"' {
                        i += 1;
                        break;
                    } else {
                        item.push(bytes[i] as char);
                        i += 1;
                    }
                }
                if !item.is_empty() && out.len() < 64 {
                    out.push(item);
                }
            }
            _ => i += 1,
        }
    }
    None
}

impl NativeOfferTicket {
    pub fn to_json(&self) -> String {
        let eps: Vec<String> = self
            .endpoints
            .iter()
            .map(|e| format!("\"{}\"", json_escape(e)))
            .collect();
        format!(
            "{{\"v\":{},\"sessionId\":{},\"endpoints\":[{}],\"signKey\":\"{}\",\"boxKey\":\"{}\",\"ephemeralKey\":\"{}\",\"timestampMs\":{},\"signature\":\"{}\",\"hevc\":{},\"yuv444\":{},\"ltr\":{}}}",
            self.version,
            self.session_id,
            eps.join(","),
            b64u_encode(&self.sign_key),
            b64u_encode(&self.box_key),
            b64u_encode(&self.ephemeral_key),
            self.timestamp_ms,
            b64u_encode(&self.signature),
            self.supports_hevc,
            self.supports_yuv444,
            self.supports_ltr,
        )
    }

    pub fn from_json(json: &str) -> Option<Self> {
        Some(Self {
            version: extract_json_u64(json, "v")? as u8,
            session_id: extract_json_u64(json, "sessionId")? as u32,
            endpoints: extract_json_str_array(json, "endpoints")?,
            sign_key: b64u_decode_32(&extract_json_str(json, "signKey")?).ok()?,
            box_key: b64u_decode_32(&extract_json_str(json, "boxKey")?).ok()?,
            ephemeral_key: b64u_decode_32(&extract_json_str(json, "ephemeralKey")?).ok()?,
            timestamp_ms: extract_json_u64(json, "timestampMs")?,
            signature: b64u_decode_64(&extract_json_str(json, "signature")?).ok()?,
            supports_hevc: extract_json_bool(json, "hevc").unwrap_or(false),
            supports_yuv444: extract_json_bool(json, "yuv444").unwrap_or(false),
            supports_ltr: extract_json_bool(json, "ltr").unwrap_or(false),
        })
    }
}

impl NativeAnswerTicket {
    pub fn to_json(&self) -> String {
        let eps: Vec<String> = self
            .endpoints
            .iter()
            .map(|e| format!("\"{}\"", json_escape(e)))
            .collect();
        format!(
            "{{\"v\":{},\"sessionId\":{},\"endpoints\":[{}],\"signKey\":\"{}\",\"boxKey\":\"{}\",\"ephemeralKey\":\"{}\",\"signature\":\"{}\",\"hevc\":{},\"yuv444\":{},\"ltr\":{}}}",
            self.version,
            self.session_id,
            eps.join(","),
            b64u_encode(&self.sign_key),
            b64u_encode(&self.box_key),
            b64u_encode(&self.ephemeral_key),
            b64u_encode(&self.signature),
            self.supports_hevc,
            self.supports_yuv444,
            self.supports_ltr,
        )
    }

    pub fn from_json(json: &str) -> Option<Self> {
        Some(Self {
            version: extract_json_u64(json, "v")? as u8,
            session_id: extract_json_u64(json, "sessionId")? as u32,
            endpoints: extract_json_str_array(json, "endpoints")?,
            sign_key: b64u_decode_32(&extract_json_str(json, "signKey")?).ok()?,
            box_key: b64u_decode_32(&extract_json_str(json, "boxKey")?).ok()?,
            ephemeral_key: b64u_decode_32(&extract_json_str(json, "ephemeralKey")?).ok()?,
            signature: b64u_decode_64(&extract_json_str(json, "signature")?).ok()?,
            supports_hevc: extract_json_bool(json, "hevc").unwrap_or(false),
            supports_yuv444: extract_json_bool(json, "yuv444").unwrap_or(false),
            supports_ltr: extract_json_bool(json, "ltr").unwrap_or(false),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_350kb_keyframe_fragments_across_multiple_fec_stripes_and_recovers_drops() {
        // 350 KB realistic dense-text desktop keyframe (exceeds single 64-shard stripe).
        let payload: Vec<u8> = (0..350_123usize)
            .map(|i| ((i.wrapping_mul(31) ^ (i >> 5)) & 0xff) as u8)
            .collect();
        let meta = VideoFrameMeta {
            frame_id: 1,
            ref_frame_id: 0,
            ltr_token: 77,
            captured_us: 1_000_000,
            width: 2560,
            height: 1440,
            codec: 2,
            chroma: 1,
            flags: FRAME_FLAG_KEY | FRAME_FLAG_LTR_MARK | FRAME_FLAG_YUV444,
            dirty_pct: 100,
        };
        let shards = fragment_video_frame(meta, &payload, 1_000_500, |_| 4).unwrap();
        assert!(shards[0].total_stripes >= 5);

        let mut reassembler = FrameReassembler::new(200);
        let mut wire = Vec::new();
        let mut assembled = None;
        for (idx, shard) in shards.iter().enumerate() {
            // Drop 3 data shards in every stripe (well within 4 parity shards!).
            if shard.shard_in_stripe < 3 {
                continue;
            }
            shard.encode(&mut wire);
            let decoded = VideoShard::decode(&wire).unwrap();
            if let Some(frame) = reassembler.on_shard(decoded, 1_001_000 + idx as u64) {
                assembled = Some(frame);
            }
        }
        let frame = assembled.expect("multi-stripe RS-FEC should recover all drops");
        assert_eq!(frame.data, payload);
        assert_eq!(frame.meta.ltr_token, 77);
        assert!(frame.fec_recovered_shards >= 15);
    }

    #[test]
    fn compact_binary_input_overwrites_stale_pointer_and_piggybacks_reliable_events() {
        let mut tx = InputSenderQueue::default();
        let mut rx = InputReceiverGate::default();
        rx.set_generation(3, true);

        // High-rate pointer moves overwrite older state in a single slot.
        tx.set_pointer(3, 100, 200, 0, 0, 0, 0, 1);
        tx.set_pointer(3, 400, 500, 0, 0, 0, 0, 1);
        tx.set_pointer(3, 900, 950, 0, 0, 0, 0, 1);

        // Two reliable clicks/keys queued.
        let s1 = tx.push_reliable(3, 1, vec![1, 1, 0]);
        let s2 = tx.push_reliable(3, 5, b"KeyA".to_vec());
        assert_eq!(s1, 1);
        assert_eq!(s2, 2);

        // First bundle is DROPPED by simulated network!
        let mut dropped = Vec::new();
        assert!(tx.build_bundle(10_000, &mut dropped));

        // Next mouse move arrives 4ms later — bundle piggybacks BOTH unacked reliable events!
        tx.set_pointer(3, 910, 960, 0, 0, 0, 0, 1);
        let mut second = Vec::new();
        assert!(tx.build_bundle(14_000, &mut second));

        let parsed = decode_input_bundle(&second).unwrap();
        let (ptr, rel, ack_rel, ack_ptr) = rx.ingest(parsed);
        assert_eq!(ptr.unwrap().x_u16, 910);
        assert_eq!(ack_ptr, 4);
        assert_eq!(ack_rel, 2);
        assert_eq!(rel.len(), 2);
        assert_eq!(rel[0].seq, 1);
        assert_eq!(rel[1].seq, 2);
        assert_eq!(rel[1].payload, b"KeyA");

        // Duplicate delivery of the same bundle must NOT re-execute reliable events!
        let dup = decode_input_bundle(&second).unwrap();
        let (ptr2, rel2, _, _) = rx.ingest(dup);
        assert!(ptr2.is_none());
        assert!(rel2.is_empty());

        // Ack clears sender queue.
        tx.on_ack(ack_rel);
        assert!(!tx.has_pending_reliable());
    }

    #[test]
    fn ltr_recovery_prefers_small_ltr_refresh_over_idr_when_token_acked() {
        let mut ltr = LtrRecoveryTracker::new(true);
        let key_meta = VideoFrameMeta {
            frame_id: 1,
            ref_frame_id: 0,
            ltr_token: 1001,
            captured_us: 0,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 1,
            flags: FRAME_FLAG_KEY | FRAME_FLAG_LTR_MARK,
            dirty_pct: 100,
        };
        ltr.on_frame_encoded(1, &key_meta);
        ltr.on_frame_decoded_ack(1, 1001);

        // Packet loss on frame 5 triggers recovery request!
        ltr.on_recovery_request(1, 1001, RECOVERY_EXPIRED);
        let (need_key, need_ltr, token) = ltr.advice();
        assert!(!need_key, "should NOT force giant IDR when LTR token is acked");
        assert!(need_ltr);
        assert_eq!(token, Some(1001));

        // Reset (e.g. display switch) clears LTR and requires full IDR.
        ltr.reset_require_keyframe();
        let (need_key2, need_ltr2, token2) = ltr.advice();
        assert!(need_key2);
        assert!(!need_ltr2);
        assert!(token2.is_none());
    }

    #[test]
    fn decode_error_forces_full_idr_while_wire_expiry_uses_ltr_refresh() {
        let mut ltr = LtrRecoveryTracker::new(true);
        let key_meta = VideoFrameMeta {
            frame_id: 1,
            ref_frame_id: 0,
            ltr_token: 77,
            captured_us: 0,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags: FRAME_FLAG_KEY | FRAME_FLAG_LTR_MARK,
            dirty_pct: 100,
        };
        ltr.on_frame_encoded(1, &key_meta);
        ltr.on_frame_decoded_ack(1, 77);

        // Wire expiry leaves decoder DPB intact -> small LTR-P refresh.
        ltr.on_recovery_request(1, 77, RECOVERY_EXPIRED);
        assert_eq!(ltr.advice(), (false, true, Some(77)));

        // Hardware decode error wipes decoder DPB -> MUST force full IDR and clear confirmed LTR!
        ltr.on_recovery_request(1, 77, RECOVERY_DECODE_ERR);
        assert_eq!(ltr.advice(), (true, false, None));
    }

    #[test]
    fn whole_dropped_small_p_frame_triggers_nack_and_expires_without_freezing() {
        let mut reassembler = FrameReassembler::new(80);
        let make_meta = |fid: u32, ref_id: u32, flags: u8| VideoFrameMeta {
            frame_id: fid,
            ref_frame_id: ref_id,
            ltr_token: 0,
            captured_us: fid as u64 * 16_000,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags,
            dirty_pct: 10,
        };

        // Frame 1 (IDR) arrives and is released.
        let s1 = fragment_video_frame(make_meta(1, 0, FRAME_FLAG_KEY), &[1u8; 400], 1_000, |_| 0).unwrap();
        assert_eq!(reassembler.on_shard(s1[0].clone(), 1_000).unwrap().meta.frame_id, 1);

        // Frame 2 (1-shard P-frame) is COMPLETELY DROPPED on the wire!
        // Frame 3 (ref=2) arrives cleanly and waits in `complete`.
        let s3 = fragment_video_frame(make_meta(3, 2, 0), &[3u8; 400], 17_000, |_| 0).unwrap();
        assert!(reassembler.on_shard(s3[0].clone(), 17_000).is_none());

        // Immediately emits NACK for vanished frame 2 stripe 0!
        let (nacks, expired) = reassembler.collect_nacks_and_expire(25_000, 2_000);
        assert!(!expired);
        assert_eq!(nacks.len(), 1);
        assert_eq!(nacks[0].frame_id, 2);
        assert_eq!(nacks[0].stripe_id, 0);
        assert_eq!(nacks[0].missing_mask, u64::MAX);

        // If frame 2 never arrives past deadline, gap expires and triggers LTR recovery instead of wedging forever!
        let (_nacks2, expired2) = reassembler.collect_nacks_and_expire(120_000, 2_000);
        assert!(expired2, "vanished predecessor must expire and request recovery");
        assert!(reassembler.complete.is_empty(), "complete queue must not leak");
    }

    #[test]
    fn missing_entire_stripe_in_multistripe_frame_emits_nack() {
        let mut reassembler = FrameReassembler::new(200);
        let payload = vec![0x5a; 160_000]; // Spans multiple stripes (> 64 * 1160 bytes)
        let meta = VideoFrameMeta {
            frame_id: 1,
            ref_frame_id: 0,
            ltr_token: 0,
            captured_us: 1_000,
            width: 3840,
            height: 2160,
            codec: 2,
            chroma: 0,
            flags: FRAME_FLAG_KEY,
            dirty_pct: 100,
        };
        let shards = fragment_video_frame(meta, &payload, 1_000, |_| 0).unwrap();
        assert!(shards[0].total_stripes >= 2);

        // Feed only stripe 0 shards; drop EVERY shard of stripe 1!
        for sh in shards {
            if sh.stripe_id == 0 {
                assert!(reassembler.on_shard(sh, 1_000).is_none());
            }
        }
        let (nacks, expired) = reassembler.collect_nacks_and_expire(10_000, 2_000);
        assert!(!expired);
        assert!(
            nacks.iter().any(|n| n.frame_id == 1 && n.stripe_id == 1 && n.missing_mask == u64::MAX),
            "entire missing stripe 1 must be NACKed, got: {nacks:?}"
        );
    }

    #[test]
    fn push_reliable_transmits_immediately_and_receiver_recovers_from_gap_overflow() {
        let mut tx = InputSenderQueue::default();
        let mut buf = Vec::new();
        tx.set_pointer(1, 100, 100, 0, 0, 0, 0, 1);
        assert!(tx.build_bundle(10_000, &mut buf));

        // Click arrives just 500 us after mouse move: MUST transmit immediately, NOT wait 8ms!
        tx.push_reliable(1, 1, vec![1, 1, 0]);
        assert!(tx.should_transmit(10_500), "reliable input must not suffer 8ms stall");

        // Receiver gap overflow recovery: seq 1 is lost forever; seqs 2..36 arrive.
        let mut rx = InputReceiverGate::default();
        let mut delivered = 0usize;
        for seq in 2..=36u32 {
            let bundle = DecodedInputBundle {
                pointer: None,
                reliable: vec![ReliableInputEvent {
                    generation: 1,
                    seq,
                    kind: 5,
                    payload: vec![b'A'],
                }],
            };
            let (_, rel, _, _) = rx.ingest(bundle);
            delivered += rel.len();
        }
        assert!(delivered > 0, "receiver must skip permanent overflow gap instead of wedging");
    }

    #[test]
    fn fragmentation_boundary_sizes_roundtrip_exactly() {
        let sizes = [
            1usize,
            2,
            SHARD_DATA_CHUNK - 1,
            SHARD_DATA_CHUNK,
            SHARD_DATA_CHUNK + 1,
            64 * SHARD_DATA_CHUNK - 1,
            64 * SHARD_DATA_CHUNK,
            64 * SHARD_DATA_CHUNK + 1,
        ];
        for (idx, &size) in sizes.iter().enumerate() {
            let payload: Vec<u8> = (0..size).map(|i| ((i * 251 + idx) & 0xff) as u8).collect();
            let meta = VideoFrameMeta {
                frame_id: (idx + 1) as u32,
                ref_frame_id: 0,
                ltr_token: 0,
                captured_us: 1000,
                width: 1920,
                height: 1080,
                codec: 2,
                chroma: 0,
                flags: FRAME_FLAG_KEY,
                dirty_pct: 50,
            };
            let shards = fragment_video_frame(meta, &payload, 2000, |_| 2).unwrap();
            let mut reassembler = FrameReassembler::new(200);
            let mut got = None;
            let mut wire = Vec::new();
            for sh in shards {
                // Drop shard 0 in every stripe to exercise FEC at every boundary size!
                if sh.shard_in_stripe == 0 && sh.stripe_parity_shards >= 1 {
                    continue;
                }
                sh.encode(&mut wire);
                let dec = VideoShard::decode(&wire).unwrap();
                if let Some(f) = reassembler.on_shard(dec, 2100) {
                    got = Some(f);
                }
            }
            let frame = got.expect("boundary frame must reassemble");
            assert_eq!(frame.data.len(), size, "length mismatch for size={size}");
            assert_eq!(frame.data, payload, "content mismatch for size={size}");
        }

        // Empty and >MAX_FRAME_BYTES must be rejected cleanly.
        let meta = VideoFrameMeta {
            frame_id: 1,
            ref_frame_id: 0,
            ltr_token: 0,
            captured_us: 0,
            width: 1920,
            height: 1080,
            codec: 1,
            chroma: 0,
            flags: FRAME_FLAG_KEY,
            dirty_pct: 0,
        };
        assert!(fragment_video_frame(meta, &[], 0, |_| 0).is_none());
        let huge = vec![0u8; MAX_FRAME_BYTES + 1];
        assert!(fragment_video_frame(meta, &huge, 0, |_| 0).is_none());
    }

    #[test]
    fn lan_pmtu_dynamic_chunk_roundtrips_all_boundaries() {
        let sizes = [
            1usize,
            LAN_SHARD_DATA_CHUNK - 1,
            LAN_SHARD_DATA_CHUNK,
            LAN_SHARD_DATA_CHUNK + 1,
            64 * LAN_SHARD_DATA_CHUNK - 1,
            64 * LAN_SHARD_DATA_CHUNK,
            64 * LAN_SHARD_DATA_CHUNK + 1,
            350_000,
        ];
        for (idx, &size) in sizes.iter().enumerate() {
            let payload: Vec<u8> = (0..size).map(|i| ((i * 131 + idx) & 0xff) as u8).collect();
            let meta = VideoFrameMeta {
                frame_id: (idx + 1) as u32,
                ref_frame_id: 0,
                ltr_token: 0,
                captured_us: 1000,
                width: 2560,
                height: 1440,
                codec: 2,
                chroma: 1,
                flags: FRAME_FLAG_KEY,
                dirty_pct: 100,
            };
            let shards =
                fragment_video_frame_ex(meta, &payload, 2000, LAN_SHARD_DATA_CHUNK, 3, |_| 1)
                    .unwrap();
            assert_eq!(shards[0].prev_frame_total_stripes, 3);
            let mut reassembler = FrameReassembler::new(200);
            let mut got = None;
            let mut wire = Vec::new();
            for sh in shards {
                sh.encode(&mut wire);
                let dec = VideoShard::decode(&wire).unwrap();
                assert_eq!(dec.prev_frame_total_stripes, 3);
                if let Some(f) = reassembler.on_shard(dec, 2100) {
                    got = Some(f);
                }
            }
            let frame = got.expect("LAN PMTU frame must reassemble");
            assert_eq!(frame.data, payload);
        }
    }

    #[test]
    fn deadlock1_120fps_complete_overflow_immediately_requests_recovery_and_retries() {
        // Reproduces exact 120fps Deadlock #1 from #7 P0-1: frame 2 drops whole while frames 3..80
        // arrive rapidly (8.3ms apart). Even if complete buffer fills and evicts, recovery MUST
        // be triggered immediately AND resent periodically until recovered!
        let mut reassembler = FrameReassembler::new(150);
        let make_meta = |fid: u32, ref_id: u32, flags: u8| VideoFrameMeta {
            frame_id: fid,
            ref_frame_id: ref_id,
            ltr_token: 0,
            captured_us: fid as u64 * 8_333,
            width: 2560,
            height: 1440,
            codec: 2,
            chroma: 1,
            flags,
            dirty_pct: 20,
        };

        // Frame 1 (IDR) released.
        let s1 = fragment_video_frame(make_meta(1, 0, FRAME_FLAG_KEY), &[1u8; 400], 1_000, |_| 0).unwrap();
        assert_eq!(reassembler.on_shard(s1[0].clone(), 1_000).unwrap().meta.frame_id, 1);

        // Frame 2 drops whole. Feed 70 consecutive delta frames (exceeds MAX_REASM_COMPLETE_FRAMES=64)
        // in under 100ms (faster than frame_deadline_us=150ms!).
        for fid in 3..=72u32 {
            let t = 1_000 + (fid as u64 - 1) * 1_000;
            let sh = fragment_video_frame(make_meta(fid, fid - 1, 0), &[fid as u8; 400], t, |_| 0).unwrap();
            assert!(reassembler.on_shard(sh[0].clone(), t).is_none());
        }
        assert!(reassembler.needs_recovery());

        // Previously `collect_nacks_and_expire` returned `expired_any == false` FOREVER!
        // Now it MUST immediately report `expired_any == true`!
        let (_, expired_now) = reassembler.collect_nacks_and_expire(75_000, 10_000);
        assert!(expired_now, "complete-buffer overflow MUST immediately trigger PKT_RECOVERY_REQ");

        // And while still unrecovered, periodic resend fires after max(2*srtt, 150ms).
        assert!(!reassembler.should_send_recovery_req(100_000, 10_000, 0));
        assert!(
            reassembler.should_send_recovery_req(230_000, 10_000, 0),
            "periodic PKT_RECOVERY_REQ must fire every max(2*srtt, 150ms)"
        );

        // Fresh IDR clears recovery cleanly.
        let idr = fragment_video_frame(make_meta(73, 0, FRAME_FLAG_KEY), &[0xaa; 500], 240_000, |_| 0).unwrap();
        let recovered = reassembler.on_shard(idr[0].clone(), 240_000).unwrap();
        assert_eq!(recovered.meta.frame_id, 73);
        assert!(!reassembler.needs_recovery());
    }

    #[test]
    fn deadlock2_lost_idr_recovers_after_time_based_cooldown() {
        // Reproduces exact Deadlock #2 from #7 P0-2: Sender emits recovery frame R=10,
        // which itself drops on Wi-Fi. Receiver's last_good=5 < 10.
        let mut ltr = LtrRecoveryTracker::new(true);
        let idr1 = VideoFrameMeta {
            frame_id: 1,
            ref_frame_id: 0,
            ltr_token: 100,
            captured_us: 0,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags: FRAME_FLAG_KEY | FRAME_FLAG_LTR_MARK,
            dirty_pct: 100,
        };
        ltr.on_frame_encoded_at(1, &idr1, 10_000);
        ltr.on_frame_decoded_ack(5, 100);

        // Sender emits LTR-refresh frame R=10 at t=100ms, which DROPS on Wi-Fi!
        let ltr_refresh = VideoFrameMeta {
            frame_id: 10,
            ref_frame_id: 0,
            ltr_token: 100,
            captured_us: 100_000,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags: FRAME_FLAG_LTR_REFRESH,
            dirty_pct: 50,
        };
        ltr.on_frame_encoded_at(10, &ltr_refresh, 100_000);
        assert_eq!(ltr.advice(), (false, false, Some(100)));

        // Inside cooldown (srtt=20ms -> cooldown=max(40ms, 120ms)=120ms): t=150ms is suppressed (anti-storm).
        ltr.on_recovery_request_at(5, 100, RECOVERY_EXPIRED, 150_000, 20_000);
        assert_eq!(ltr.advice(), (false, false, Some(100)), "must suppress duplicate inside cooldown");

        // After cooldown (t=225ms >= 100ms + 120ms): MUST accept and trigger fresh recovery!
        ltr.on_recovery_request_at(5, 100, RECOVERY_EXPIRED, 225_000, 20_000);
        assert_eq!(ltr.advice(), (false, true, Some(100)), "lost recovery frame MUST recover after cooldown");

        // Also test lost initial IDR #1 (last_good=0 < 1, no confirmed LTR)!
        let mut ltr_init = LtrRecoveryTracker::new(true);
        ltr_init.on_frame_encoded_at(1, &idr1, 10_000);
        assert_eq!(ltr_init.advice().0, false);
        ltr_init.on_recovery_request_at(0, 0, RECOVERY_EXPIRED, 80_000, 10_000);
        assert_eq!(ltr_init.advice().0, false, "suppressed inside 120ms cooldown");
        ltr_init.on_recovery_request_at(0, 0, RECOVERY_EXPIRED, 135_000, 10_000);
        assert_eq!(ltr_init.advice().0, true, "dropped initial IDR #1 MUST recover cleanly!");
    }

    #[test]
    fn vanished_multistripe_predecessor_nacks_up_to_three_stripes() {
        let mut reassembler = FrameReassembler::new(150);
        let make_meta = |fid: u32, ref_id: u32, flags: u8| VideoFrameMeta {
            frame_id: fid,
            ref_frame_id: ref_id,
            ltr_token: 0,
            captured_us: fid as u64 * 16_000,
            width: 2560,
            height: 1440,
            codec: 2,
            chroma: 0,
            flags,
            dirty_pct: 50,
        };
        let s1 = fragment_video_frame(make_meta(1, 0, FRAME_FLAG_KEY), &[1u8; 400], 1_000, |_| 0).unwrap();
        assert_eq!(reassembler.on_shard(s1[0].clone(), 1_000).unwrap().meta.frame_id, 1);

        // Frame 2 had 5 stripes and completely vanished; Frame 3 advertises prev_frame_total_stripes = 5.
        let s3 = fragment_video_frame_ex(make_meta(3, 2, 0), &[3u8; 400], 17_000, SHARD_DATA_CHUNK, 5, |_| 0).unwrap();
        assert!(reassembler.on_shard(s3[0].clone(), 17_000).is_none());

        let (nacks, expired) = reassembler.collect_nacks_and_expire(25_000, 5_000);
        assert!(!expired);
        assert_eq!(nacks.len(), 3, "vanished 5-stripe predecessor should NACK stripes 0..3");
        assert_eq!(nacks[0].stripe_id, 0);
        assert_eq!(nacks[1].stripe_id, 1);
        assert_eq!(nacks[2].stripe_id, 2);
    }

    #[test]
    fn ltr_recovery_never_suppresses_true_idr_after_ltr_p_or_post_start_reset() {
        let make_meta = |fid: u32, flags: u8, token: u32| VideoFrameMeta {
            frame_id: fid,
            ref_frame_id: 0,
            ltr_token: token,
            captured_us: fid as u64 * 16_000,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags,
            dirty_pct: 100,
        };

        // 1. An in-flight LTR-P must NEVER suppress RECOVERY_KEY_NEEDED or RECOVERY_DECODE_ERR
        //    even inside the cooldown window and even when confirmed_ltr_token is None.
        let mut ltr = LtrRecoveryTracker::new(true);
        ltr.on_frame_encoded_at(1, &make_meta(1, FRAME_FLAG_KEY | FRAME_FLAG_LTR_MARK, 10), 10_000);
        ltr.on_frame_decoded_ack(1, 10);
        ltr.on_frame_encoded_at(20, &make_meta(20, FRAME_FLAG_LTR_REFRESH, 10), 100_000);
        assert_eq!(ltr.advice(), (false, false, Some(10)));
        ltr.on_recovery_request_at(15, 0, RECOVERY_KEY_NEEDED, 110_000, 20_000);
        assert_eq!(
            ltr.advice(),
            (true, false, None),
            "in-flight LTR-P must NOT suppress explicit RECOVERY_KEY_NEEDED"
        );

        // 2. Post-start receiver reset (`last_good_frame == 0 && last_recovery_sent_frame > 1`)
        //    must NEVER be suppressed by a prior IDR cooldown (e.g. display/chroma switch).
        let mut ltr_reset = LtrRecoveryTracker::new(false);
        ltr_reset.on_frame_encoded_at(25, &make_meta(25, FRAME_FLAG_KEY, 0), 200_000);
        assert_eq!(ltr_reset.advice(), (false, false, None));
        ltr_reset.on_recovery_request_at(0, 0, RECOVERY_KEY_NEEDED, 220_000, 20_000);
        assert_eq!(
            ltr_reset.advice(),
            (true, false, None),
            "post-start receiver reset (last_good=0, last_recovery_sent_frame>1) must trigger immediate IDR"
        );

        // 3. Startup frame #1 IDR duplicate `RECOVERY_KEY_NEEDED` within cooldown IS still deduped.
        let mut ltr_start = LtrRecoveryTracker::new(false);
        ltr_start.on_frame_encoded_at(1, &make_meta(1, FRAME_FLAG_KEY, 0), 10_000);
        ltr_start.on_recovery_request_at(0, 0, RECOVERY_KEY_NEEDED, 30_000, 20_000);
        assert_eq!(ltr_start.advice(), (false, false, None), "startup IDR duplicate should be deduped inside cooldown");

        // 4. `supports_ltr == false`: RECOVERY_DECODE_ERR >= 1 RTT after an IDR (meaning the IDR itself
        //    could have failed decode) MUST NOT be suppressed for 120-600ms!
        let mut ltr_noltr = LtrRecoveryTracker::new(false);
        ltr_noltr.on_frame_encoded_at(10, &make_meta(10, FRAME_FLAG_KEY, 0), 100_000);
        ltr_noltr.on_recovery_request_at(9, 0, RECOVERY_DECODE_ERR, 130_000, 20_000);
        assert_eq!(
            ltr_noltr.advice(),
            (true, false, None),
            "RECOVERY_DECODE_ERR after >= 1 RTT must immediately force a fresh IDR even when supports_ltr==false"
        );
    }

    #[test]
    fn reassembler_mark_decode_error_and_reset_require_true_keyframe_not_ltr_p() {
        let mut reassembler = FrameReassembler::new(150);
        let make_meta = |fid: u32, ref_id: u32, flags: u8| VideoFrameMeta {
            frame_id: fid,
            ref_frame_id: ref_id,
            ltr_token: 5,
            captured_us: fid as u64 * 16_000,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags,
            dirty_pct: 50,
        };
        let s1 = fragment_video_frame(make_meta(1, 0, FRAME_FLAG_KEY), &[1u8; 400], 1_000, |_| 0).unwrap();
        assert_eq!(reassembler.on_shard(s1[0].clone(), 1_000).unwrap().meta.frame_id, 1);

        // Hardware decode error invalidates DPB -> an in-flight LTR-P MUST NOT satisfy recovery!
        reassembler.mark_decode_error();
        assert!(reassembler.needs_recovery());
        assert!(reassembler.needs_keyframe());
        let ltr_p = fragment_video_frame(make_meta(2, 0, FRAME_FLAG_LTR_REFRESH), &[2u8; 400], 17_000, |_| 0).unwrap();
        assert!(
            reassembler.on_shard(ltr_p[0].clone(), 17_000).is_none(),
            "in-flight LTR-P must NOT clear mark_decode_error() recovery"
        );
        assert!(reassembler.needs_recovery());
        assert!(reassembler.needs_keyframe());

        // Real IDR clears both flags and releases cleanly.
        let idr3 = fragment_video_frame(make_meta(3, 0, FRAME_FLAG_KEY), &[3u8; 400], 33_000, |_| 0).unwrap();
        assert_eq!(reassembler.on_shard(idr3[0].clone(), 33_000).unwrap().meta.frame_id, 3);
        assert!(!reassembler.needs_recovery());
        assert!(!reassembler.needs_keyframe());

        // Same guarantee for `reset()` (display/chroma switch).
        reassembler.reset();
        assert!(reassembler.needs_keyframe());
        let ltr_p4 = fragment_video_frame(make_meta(4, 0, FRAME_FLAG_LTR_REFRESH), &[4u8; 400], 50_000, |_| 0).unwrap();
        assert!(reassembler.on_shard(ltr_p4[0].clone(), 50_000).is_none());
        let idr5 = fragment_video_frame(make_meta(5, 0, FRAME_FLAG_KEY), &[5u8; 400], 66_000, |_| 0).unwrap();
        assert_eq!(reassembler.on_shard(idr5[0].clone(), 66_000).unwrap().meta.frame_id, 5);
        assert!(!reassembler.needs_keyframe());
    }

    #[test]
    fn reassembler_scales_indep_deadline_for_large_wan_idr_and_soft_discontinuity_accepts_ltr_p() {
        let mut reassembler = FrameReassembler::new(150);
        let make_meta = |fid: u32, flags: u8| VideoFrameMeta {
            frame_id: fid,
            ref_frame_id: 0,
            ltr_token: 42,
            captured_us: fid as u64 * 16_000,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags,
            dirty_pct: 100,
        };

        // Large 200 KB IDR on a 3 Mbps constrained WAN link takes ~720ms wire serialization.
        // Deliver all shards except the last at t=0; at t=600ms (> old 450ms cliff!), it MUST NOT expire!
        let big_payload = vec![0x55; 200_000];
        let shards = fragment_video_frame(make_meta(1, FRAME_FLAG_KEY), &big_payload, 10_000, |_| 0).unwrap();
        assert!(shards.len() > 100);
        for sh in &shards[..shards.len() - 1] {
            assert!(reassembler.on_shard(sh.clone(), 10_000).is_none());
        }
        let (_nacks, expired_at_600ms) =
            reassembler.collect_nacks_and_expire_with_rate(610_000, 40_000, 3_000_000.0);
        assert!(
            !expired_at_600ms,
            "200KB WAN IDR must NOT expire at 600ms on 3 Mbps link (serialization-scaled deadline)"
        );
        // Delivering the final shard at t=650ms completes the IDR cleanly!
        let completed = reassembler
            .on_shard(shards.last().unwrap().clone(), 650_000)
            .expect("200KB WAN IDR must still be pending and complete at 650ms");
        assert_eq!(completed.meta.frame_id, 1);
        assert_eq!(completed.data.len(), big_payload.len());

        // Soft discontinuity (decode_ok == 2) sets needs_recovery without requiring a full IDR,
        // so an incoming LTR-P refresh frame recovers cleanly!
        reassembler.mark_soft_discontinuity();
        assert!(reassembler.needs_recovery());
        assert!(!reassembler.needs_keyframe());
        let ltr_p = fragment_video_frame(make_meta(2, FRAME_FLAG_LTR_REFRESH), &[0x77; 400], 700_000, |_| 0).unwrap();
        let recovered = reassembler
            .on_shard(ltr_p[0].clone(), 700_000)
            .expect("soft discontinuity MUST accept LTR-P refresh frame");
        assert_eq!(recovered.meta.frame_id, 2);
        assert!(!reassembler.needs_recovery());
    }

    #[test]
    fn slow_300ms_wan_idr_suppresses_premature_recovery_req_and_anchors_tx_tail_cooldown() {
        // Reproduces #82: a 150 KB IDR taking 300ms over 5.5 Mbps WAN (srtt=40ms).
        // 1. Receiver `should_send_recovery_req` MUST stay false while IDR shards actively arrive
        //    at t=160ms..280ms, and resume if shards actually stall for >= interval_us.
        let mut reassembler = FrameReassembler::new(150);
        let idr_meta = VideoFrameMeta {
            frame_id: 1,
            ref_frame_id: 0,
            ltr_token: 10,
            captured_us: 0,
            width: 1920,
            height: 1080,
            codec: 2,
            chroma: 0,
            flags: FRAME_FLAG_KEY | FRAME_FLAG_LTR_MARK,
            dirty_pct: 100,
        };
        let shards = fragment_video_frame(idr_meta, &vec![0xaa; 150_000], 0, |_| 0).unwrap();
        assert!(shards.len() >= 120);

        // Drip shards from t=20ms through t=300ms: should_send_recovery_req must stay false!
        for (i, sh) in shards[..shards.len() - 1].iter().enumerate() {
            let t = 20_000 + (i as u64) * 2_000;
            assert!(reassembler.on_shard(sh.clone(), t).is_none());
            if t >= 150_000 {
                assert!(
                    !reassembler.should_send_recovery_req(t, 40_000, 0),
                    "must NOT fire premature PKT_RECOVERY_REQ at t={}ms while IDR shards actively arrive",
                    t / 1_000
                );
            }
        }
        // If final shard arrives at t=310ms, frame completes cleanly without ever asking for a 2nd IDR.
        let done = reassembler
            .on_shard(shards.last().unwrap().clone(), 310_000)
            .expect("300ms WAN IDR should complete cleanly");
        assert_eq!(done.meta.frame_id, 1);

        // Also verify stalled partial IDR DOES trigger retry after >= interval_us (150ms) of silence.
        reassembler.mark_decode_error();
        let _ = reassembler.should_send_recovery_req(400_000, 40_000, 0); // consume immediate notify
        let idr2_shards = fragment_video_frame(
            VideoFrameMeta { frame_id: 2, ..idr_meta },
            &vec![0xbb; 60_000],
            420_000,
            |_| 0,
        )
        .unwrap();
        assert!(reassembler.on_shard(idr2_shards[0].clone(), 420_000).is_none());
        assert!(!reassembler.should_send_recovery_req(500_000, 40_000, 0));
        assert!(
            reassembler.should_send_recovery_req(580_000, 40_000, 0),
            "stalled partial IDR (>150ms silence) must resume periodic PKT_RECOVERY_REQ"
        );

        // 2. Sender `touch_recovery_tx_us` anchors cooldown to TX tail (320ms), NOT encode start (0ms):
        //    a recovery request arriving at t=220ms or t=360ms (40ms after TX tail) must NOT latch
        //    a redundant back-to-back IDR, whereas t=450ms (>120ms after TX tail) DOES recover!
        let mut ltr = LtrRecoveryTracker::new(true);
        ltr.on_frame_encoded_at(1, &idr_meta, 1_000);
        ltr.touch_recovery_tx_us(1, 200_000);
        ltr.on_recovery_request_at(0, 0, RECOVERY_KEY_NEEDED, 220_000, 40_000);
        assert_eq!(
            ltr.advice().0,
            false,
            "touch_recovery_tx_us must prevent latching duplicate IDR while 300ms IDR is draining at t=220ms"
        );
        ltr.touch_recovery_tx_us(1, 320_000);
        ltr.on_recovery_request_at(0, 0, RECOVERY_EXPIRED, 360_000, 40_000);
        assert_eq!(
            ltr.advice().0,
            false,
            "delayed recovery request 40ms after TX tail must stay inside 120ms cooldown"
        );
        ltr.on_recovery_request_at(0, 0, RECOVERY_EXPIRED, 450_000, 40_000);
        assert_eq!(
            ltr.advice().0,
            true,
            "genuine recovery request >120ms after TX tail must still recover cleanly"
        );
    }

    #[test]
    fn jitter_aware_deadline_survives_332ms_wifi_radio_pause_without_gop_expiry() {
        let mut reassembler = FrameReassembler::new(150);
        let make_meta = |fid: u32, ref_id: u32, flags: u8| VideoFrameMeta {
            frame_id: fid,
            ref_frame_id: ref_id,
            ltr_token: 0,
            captured_us: fid as u64 * 8_333,
            width: 2560,
            height: 1440,
            codec: 2,
            chroma: 0,
            flags,
            dirty_pct: 30,
        };
        let s1 = fragment_video_frame(make_meta(1, 0, FRAME_FLAG_KEY), &[1u8; 500], 1_000, |_| 0)
            .unwrap();
        assert_eq!(reassembler.on_shard(s1[0].clone(), 1_000).unwrap().meta.frame_id, 1);

        // Delta frame #2 splits across 4 shards; first 2 arrive before a 332ms Wi-Fi pause.
        let payload2 = vec![0x22u8; 4_200];
        let s2 = fragment_video_frame(make_meta(2, 1, 0), &payload2, 10_000, |_| 0).unwrap();
        assert!(s2.len() >= 4);
        assert!(reassembler.on_shard(s2[0].clone(), 10_000).is_none());
        assert!(reassembler.on_shard(s2[1].clone(), 10_500).is_none());

        // At t=350ms (340ms elapsed > legacy 150ms!), observed recent_jitter_us=332ms keeps GOP intact!
        let (_nacks, expired) =
            reassembler.collect_nacks_and_expire_with_jitter(350_000, 14_000, 20_000_000.0, 332_000);
        assert!(
            !expired,
            "332ms Wi-Fi pause must NOT expire in-flight delta frame when jitter-aware deadline adapts"
        );
        assert!(!reassembler.needs_recovery());

        // Remaining shards arrive at t=355ms -> frame #2 completes with ZERO keyframe storm!
        assert!(reassembler.on_shard(s2[2].clone(), 354_000).is_none());
        let done = reassembler
            .on_shard(s2[3].clone(), 355_000)
            .expect("delta frame must assemble cleanly after 332ms Wi-Fi radio pause");
        assert_eq!(done.meta.frame_id, 2);
        assert_eq!(done.data, payload2);
    }

    #[test]
    fn offer_and_answer_json_preserve_more_than_16_endpoints_including_pred_and_turn() {
        let mut endpoints = vec![
            "192.168.1.10:50000".to_string(),
            "192.168.2.10:50000".to_string(),
            "[2409:8a62:e42:e4f0::10]:50000".to_string(),
            "203.0.113.44:42000".to_string(),
            "203.0.113.44:42002".to_string(),
            "100.64.0.10:50000".to_string(),
        ];
        for k in 1..=12u16 {
            endpoints.push(format!("pred:203.0.113.44:{}", 42002 + k * 2));
        }
        endpoints.push("turn:198.51.100.20:49160".to_string());
        assert_eq!(endpoints.len(), 19);

        let offer = NativeOfferTicket {
            version: 1,
            session_id: 42,
            endpoints: endpoints.clone(),
            sign_key: [1u8; 32],
            box_key: [2u8; 32],
            ephemeral_key: [3u8; 32],
            timestamp_ms: 1_700_000_000_000,
            signature: [4u8; 64],
            supports_hevc: true,
            supports_yuv444: true,
            supports_ltr: true,
        };
        let parsed_offer = NativeOfferTicket::from_json(&offer.to_json()).unwrap();
        assert_eq!(parsed_offer.endpoints, endpoints);
        assert!(parsed_offer
            .endpoints
            .contains(&"turn:198.51.100.20:49160".to_string()));

        let answer = NativeAnswerTicket {
            version: 1,
            session_id: 42,
            endpoints: endpoints.clone(),
            sign_key: [5u8; 32],
            box_key: [6u8; 32],
            ephemeral_key: [7u8; 32],
            signature: [8u8; 64],
            supports_hevc: true,
            supports_yuv444: false,
            supports_ltr: true,
        };
        let parsed_answer = NativeAnswerTicket::from_json(&answer.to_json()).unwrap();
        assert_eq!(parsed_answer.endpoints, endpoints);
        assert!(parsed_answer
            .endpoints
            .contains(&"turn:198.51.100.20:49160".to_string()));
    }

    #[test]
    fn live_barge_in_bypasses_stale_input_generation_while_normal_events_drop() {
        let mut tx = InputSenderQueue::default();
        let mut rx = InputReceiverGate::default();
        rx.set_generation(9, true);

        // Stale-generation key event must be suppressed, whereas LIVE_BARGE_IN (kind 10)
        // with emergency_stop reason must still be delivered unconditionally.
        tx.push_reliable(4, 5, b"KeyX".to_vec());
        tx.push_reliable(4, INPUT_KIND_LIVE_BARGE_IN, vec![LIVE_BARGE_IN_EMERGENCY_STOP]);
        tx.push_reliable(9, 5, b"KeyY".to_vec());

        let mut wire = Vec::new();
        assert!(tx.build_bundle(10_000, &mut wire));
        let parsed = decode_input_bundle(&wire).unwrap();
        let (_ptr, rel, ack_rel, _ack_ptr) = rx.ingest(parsed);

        assert_eq!(ack_rel, 3);
        assert_eq!(rel.len(), 2);
        assert_eq!(rel[0].kind, INPUT_KIND_LIVE_BARGE_IN);
        assert_eq!(rel[0].payload, vec![LIVE_BARGE_IN_EMERGENCY_STOP]);
        assert_eq!(rel[1].kind, 5);
        assert_eq!(rel[1].payload, b"KeyY");
    }
}
