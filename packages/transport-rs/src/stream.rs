//! Reliable, ordered, multiplexed P2P byte-stream layer over encrypted `LSU2` UDP / TURN.
//!
//! Matches `@linkshell/wire` `DirectFrame` semantics (`open` / `write` / `close(error?)` /
//! `on_data` / `on_close` / `on_writable`) for bulk P2P streams such as port previews and
//! file transfers without WebRTC SCTP overhead.
//!
//! Key mechanisms:
//! - Concurrent `stream_id: u32` streams with round-robin fair TX scheduling (no head-of-line
//!   blocking across distinct streams).
//! - 64-bit sliding-window Selective ACK (`sack_mask` covering `[cum_ack + 1 ..= cum_ack + 64]`)
//!   + RACK / 3-packet-threshold fast retransmit + exponential-backoff PTO/RTO tail recovery.
//! - Contiguous in-order reassembly buffer with anti-deadlock `rcv_nxt` admission and bounded
//!   closed-stream tombstones (re-ACKing late duplicate packets after `FIN` without zombie re-open).
//! - Per-stream and connection-wide hysteresis backpressure watermarks (`high_water` / `low_water`).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

/// `LSU2` packet types for reliable multiplexed byte streams.
pub const PKT_STREAM_DATA: u8 = 0x0B;
pub const PKT_STREAM_ACK: u8 = 0x0C;

pub const STREAM_DATA_HEADER_LEN: usize = 13;
pub const STREAM_ACK_ENTRY_LEN: usize = 18;
pub const MAX_ACK_ENTRIES_PER_PKT: usize = 32;

/// Safe segment payload cap: `1088 + 13 (stream) + 20 (LSU2) + 16 (Poly1305) + 48 (TURN SendInd)
/// + 48 (IPv6/UDP) = 1233 <= 1280` bytes minimum IPv6 MTU across LAN, WAN, Tailscale, and TURN.
pub const STREAM_MAX_SEG_PAYLOAD: usize = 1088;
pub const STREAM_MAX_ERROR_BYTES: usize = 512;
pub const STREAM_MAX_WINDOW_SEGS: u32 = 256;

const MAX_CONCURRENT_RX_STREAMS: usize = 1024;
const MAX_TOMBSTONES: usize = 512;

pub const STREAM_FLAG_DATA: u8 = 1 << 0;
pub const STREAM_FLAG_FIN: u8 = 1 << 1;
pub const STREAM_FLAG_ERR: u8 = 1 << 2;
pub const STREAM_FLAG_OPEN: u8 = 1 << 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamError {
    InvalidStreamId,
    AlreadyExists,
    StreamClosed,
    BufferFull,
    ErrorTooLong,
    MalformedPacket,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamEvent {
    Data {
        stream_id: u32,
        data: Vec<u8>,
    },
    Closed {
        stream_id: u32,
        error: Option<String>,
    },
    Writable {
        stream_id: u32,
    },
}

#[derive(Debug, Clone, Copy)]
pub struct StreamMuxConfig {
    pub stream_high_water_bytes: usize,
    pub stream_low_water_bytes: usize,
    pub max_stream_tx_bytes: usize,
    pub conn_high_water_bytes: usize,
    pub conn_low_water_bytes: usize,
    pub max_conn_tx_bytes: usize,
    pub max_stream_rx_bytes: usize,
    pub cwnd_direct_segs: u32,
    pub cwnd_relayed_segs: u32,
}

impl Default for StreamMuxConfig {
    fn default() -> Self {
        Self {
            stream_high_water_bytes: 512 * 1024,
            stream_low_water_bytes: 128 * 1024,
            max_stream_tx_bytes: 2 * 1024 * 1024,
            conn_high_water_bytes: 2 * 1024 * 1024,
            conn_low_water_bytes: 512 * 1024,
            max_conn_tx_bytes: 8 * 1024 * 1024,
            max_stream_rx_bytes: 1024 * 1024,
            cwnd_direct_segs: 64,
            cwnd_relayed_segs: 32,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamDataPacket {
    pub stream_id: u32,
    pub seg_seq: u32,
    pub flags: u8,
    pub rx_window_segs: u16,
    pub payload: Vec<u8>,
}

impl StreamDataPacket {
    pub fn encode(&self, out: &mut Vec<u8>) {
        out.clear();
        out.reserve(STREAM_DATA_HEADER_LEN + self.payload.len());
        out.extend_from_slice(&self.stream_id.to_be_bytes());
        out.extend_from_slice(&self.seg_seq.to_be_bytes());
        out.push(self.flags);
        out.extend_from_slice(&self.rx_window_segs.to_be_bytes());
        out.extend_from_slice(&(self.payload.len() as u16).to_be_bytes());
        out.extend_from_slice(&self.payload);
    }

    pub fn decode(raw: &[u8]) -> Option<Self> {
        if raw.len() < STREAM_DATA_HEADER_LEN {
            return None;
        }
        let stream_id = u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]);
        if stream_id == 0 {
            return None;
        }
        let seg_seq = u32::from_be_bytes([raw[4], raw[5], raw[6], raw[7]]);
        let flags = raw[8];
        let rx_window_segs = u16::from_be_bytes([raw[9], raw[10]]);
        let payload_len = u16::from_be_bytes([raw[11], raw[12]]) as usize;
        if payload_len > STREAM_MAX_SEG_PAYLOAD
            || raw.len() != STREAM_DATA_HEADER_LEN + payload_len
        {
            return None;
        }
        if (flags & (STREAM_FLAG_DATA | STREAM_FLAG_FIN | STREAM_FLAG_OPEN)) == 0 {
            return None;
        }
        if (flags & STREAM_FLAG_ERR) != 0
            && ((flags & STREAM_FLAG_FIN) == 0 || payload_len > STREAM_MAX_ERROR_BYTES)
        {
            return None;
        }
        Some(Self {
            stream_id,
            seg_seq,
            flags,
            rx_window_segs,
            payload: raw[STREAM_DATA_HEADER_LEN..].to_vec(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamAckEntry {
    pub stream_id: u32,
    pub cum_ack: u32,
    pub sack_mask: u64,
    pub rx_window_segs: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamAckPacket {
    pub entries: Vec<StreamAckEntry>,
}

impl StreamAckPacket {
    pub fn encode(&self, out: &mut Vec<u8>) {
        let count = self.entries.len().min(MAX_ACK_ENTRIES_PER_PKT);
        out.clear();
        out.reserve(1 + count * STREAM_ACK_ENTRY_LEN);
        out.push(count as u8);
        for entry in self.entries.iter().take(count) {
            out.extend_from_slice(&entry.stream_id.to_be_bytes());
            out.extend_from_slice(&entry.cum_ack.to_be_bytes());
            out.extend_from_slice(&entry.sack_mask.to_be_bytes());
            out.extend_from_slice(&entry.rx_window_segs.to_be_bytes());
        }
    }

    pub fn decode(raw: &[u8]) -> Option<Self> {
        if raw.is_empty() {
            return None;
        }
        let count = raw[0] as usize;
        if count == 0
            || count > MAX_ACK_ENTRIES_PER_PKT
            || raw.len() != 1 + count * STREAM_ACK_ENTRY_LEN
        {
            return None;
        }
        let mut entries = Vec::with_capacity(count);
        for i in 0..count {
            let off = 1 + i * STREAM_ACK_ENTRY_LEN;
            let stream_id = u32::from_be_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]);
            if stream_id == 0 {
                return None;
            }
            let cum_ack =
                u32::from_be_bytes([raw[off + 4], raw[off + 5], raw[off + 6], raw[off + 7]]);
            let sack_mask = u64::from_be_bytes(raw[off + 8..off + 16].try_into().ok()?);
            let rx_window_segs = u16::from_be_bytes([raw[off + 16], raw[off + 17]]);
            entries.push(StreamAckEntry {
                stream_id,
                cum_ack,
                sack_mask,
                rx_window_segs,
            });
        }
        Some(Self { entries })
    }
}

#[derive(Debug, Clone)]
struct PendingSeg {
    seg_seq: u32,
    flags: u8,
    payload: Vec<u8>,
}

#[derive(Debug, Clone)]
struct InflightSeg {
    seg_seq: u32,
    flags: u8,
    payload: Vec<u8>,
    first_tx_us: u64,
    last_tx_us: u64,
    tx_count: u16,
    sacked: bool,
    retransmit_queued: bool,
}

#[derive(Debug)]
struct TxStream {
    next_seq: u32,
    send_una: u32,
    peer_rx_window: u16,
    fin_queued: bool,
    backed_up: bool,
    buffered_bytes: usize,
    queued: VecDeque<PendingSeg>,
    inflight: BTreeMap<u32, InflightSeg>,
}

impl TxStream {
    fn new() -> Self {
        Self {
            next_seq: 0,
            send_una: 0,
            peer_rx_window: STREAM_MAX_WINDOW_SEGS as u16,
            fin_queued: false,
            backed_up: false,
            buffered_bytes: 0,
            queued: VecDeque::new(),
            inflight: BTreeMap::new(),
        }
    }
}

#[derive(Debug)]
struct RxStream {
    rcv_nxt: u32,
    ooo: BTreeMap<u32, (u8, Vec<u8>)>,
    ooo_bytes: usize,
}

impl RxStream {
    fn new() -> Self {
        Self {
            rcv_nxt: 0,
            ooo: BTreeMap::new(),
            ooo_bytes: 0,
        }
    }

    fn sack_mask(&self) -> u64 {
        let mut mask = 0u64;
        for (&seq, _) in &self.ooo {
            if seq > self.rcv_nxt {
                let bit = seq - self.rcv_nxt - 1;
                if bit < 64 {
                    mask |= 1u64 << bit;
                } else {
                    break;
                }
            }
        }
        mask
    }

    fn advertised_window(&self, max_rx_bytes: usize) -> u16 {
        let rem_bytes = max_rx_bytes.saturating_sub(self.ooo_bytes);
        let by_bytes = (rem_bytes / STREAM_MAX_SEG_PAYLOAD) as u32;
        let ooo_span = self
            .ooo
            .keys()
            .next_back()
            .map(|&hi| hi.saturating_sub(self.rcv_nxt))
            .unwrap_or(0);
        let by_segs = STREAM_MAX_WINDOW_SEGS.saturating_sub(ooo_span);
        // Always advertise at least 1 segment so the missing hole `rcv_nxt` can always be sent
        // to drain `self.ooo` without flow-control deadlock.
        by_bytes.min(by_segs).clamp(1, u16::MAX as u32) as u16
    }
}

/// Token returned by `next_data_packet` so socket `WouldBlock` (`EAGAIN` / `ENOBUFS`) can roll back
/// transmission state cleanly without dropping segments or burning retransmit counters.
#[derive(Debug, Clone)]
pub struct StreamTxToken {
    stream_id: u32,
    seg_seq: u32,
    was_fresh: bool,
    prev_last_tx_us: u64,
    prev_tx_count: u16,
}

/// Multiplexed reliable ordered byte-stream engine.
pub struct StreamMux {
    cfg: StreamMuxConfig,
    next_auto_id: u32,
    tx_streams: HashMap<u32, TxStream>,
    rx_streams: HashMap<u32, RxStream>,
    rr_order: VecDeque<u32>,
    rr_set: HashSet<u32>,
    dirty_acks: VecDeque<u32>,
    dirty_ack_set: HashSet<u32>,
    closed_rx: HashMap<u32, u32>, // stream_id -> final cum_ack
    closed_rx_fifo: VecDeque<u32>,
    closed_tx: HashSet<u32>,
    closed_tx_fifo: VecDeque<u32>,
    total_tx_bytes: usize,
    conn_backed_up: bool,
    srtt_us: u64,
    rttvar_us: u64,
}

impl StreamMux {
    pub fn new(is_initiator: bool) -> Self {
        Self::with_config(is_initiator, StreamMuxConfig::default())
    }

    pub fn with_config(is_initiator: bool, cfg: StreamMuxConfig) -> Self {
        Self {
            cfg,
            // Initiator (Receiver) allocates even stream IDs (2, 4, ...); Responder (Sender)
            // allocates odd stream IDs (1, 3, ...), avoiding auto-ID collisions in full-duplex use.
            next_auto_id: if is_initiator { 2 } else { 1 },
            tx_streams: HashMap::new(),
            rx_streams: HashMap::new(),
            rr_order: VecDeque::new(),
            rr_set: HashSet::new(),
            dirty_acks: VecDeque::new(),
            dirty_ack_set: HashSet::new(),
            closed_rx: HashMap::new(),
            closed_rx_fifo: VecDeque::new(),
            closed_tx: HashSet::new(),
            closed_tx_fifo: VecDeque::new(),
            total_tx_bytes: 0,
            conn_backed_up: false,
            srtt_us: 0,
            rttvar_us: 0,
        }
    }

    fn schedule_rr(&mut self, stream_id: u32) {
        if self.rr_set.insert(stream_id) {
            self.rr_order.push_back(stream_id);
        }
    }

    fn mark_ack_dirty(&mut self, stream_id: u32) {
        if self.dirty_ack_set.insert(stream_id) {
            self.dirty_acks.push_back(stream_id);
        }
    }

    fn record_closed_rx(&mut self, stream_id: u32, final_cum_ack: u32) {
        if !self.closed_rx.contains_key(&stream_id) {
            while self.closed_rx_fifo.len() >= MAX_TOMBSTONES {
                if let Some(old) = self.closed_rx_fifo.pop_front() {
                    self.closed_rx.remove(&old);
                }
            }
            self.closed_rx_fifo.push_back(stream_id);
        }
        self.closed_rx.insert(stream_id, final_cum_ack);
    }

    fn record_closed_tx(&mut self, stream_id: u32) {
        if self.closed_tx.insert(stream_id) {
            while self.closed_tx_fifo.len() >= MAX_TOMBSTONES {
                if let Some(old) = self.closed_tx_fifo.pop_front() {
                    self.closed_tx.remove(&old);
                }
            }
            self.closed_tx_fifo.push_back(stream_id);
        }
    }

    fn update_rtt(&mut self, sample_us: u64) {
        let clamped = sample_us.clamp(50, 5_000_000);
        if self.srtt_us == 0 {
            self.srtt_us = clamped;
            self.rttvar_us = clamped / 2;
        } else {
            let diff = self.srtt_us.abs_diff(clamped);
            self.rttvar_us = (self.rttvar_us * 3 + diff) / 4;
            self.srtt_us = (self.srtt_us * 7 + clamped) / 8;
        }
    }

    fn effective_srtt_us(&self, hint_rtt_us: u32) -> u64 {
        if self.srtt_us > 0 {
            self.srtt_us
        } else if hint_rtt_us > 0 {
            hint_rtt_us as u64
        } else {
            25_000
        }
    }

    fn base_pto_us(&self, hint_rtt_us: u32) -> u64 {
        let srtt = self.effective_srtt_us(hint_rtt_us);
        let var = if self.srtt_us > 0 {
            self.rttvar_us
        } else {
            srtt / 2
        };
        srtt.saturating_add((var.saturating_mul(4)).max(5_000))
            .clamp(15_000, 500_000)
    }

    /// Opens a local outbound stream. Passing `0` allocates the next collision-free stream ID.
    pub fn open(&mut self, requested_stream_id: u32) -> Result<u32, StreamError> {
        let stream_id = if requested_stream_id == 0 {
            loop {
                let candidate = self.next_auto_id;
                self.next_auto_id = self.next_auto_id.wrapping_add(2);
                if self.next_auto_id == 0 {
                    self.next_auto_id = 2;
                }
                if candidate != 0
                    && !self.tx_streams.contains_key(&candidate)
                    && !self.closed_tx.contains(&candidate)
                {
                    break candidate;
                }
            }
        } else {
            if self.tx_streams.contains_key(&requested_stream_id)
                || self.closed_tx.contains(&requested_stream_id)
            {
                return Err(StreamError::AlreadyExists);
            }
            requested_stream_id
        };
        self.tx_streams.insert(stream_id, TxStream::new());
        Ok(stream_id)
    }

    /// Queues ordered bytes on `stream_id` (implicitly opening `stream_id` if not yet opened).
    pub fn write(&mut self, stream_id: u32, data: &[u8]) -> Result<(), StreamError> {
        if stream_id == 0 {
            return Err(StreamError::InvalidStreamId);
        }
        if self.closed_tx.contains(&stream_id) {
            return Err(StreamError::StreamClosed);
        }
        if !self.tx_streams.contains_key(&stream_id) {
            self.tx_streams.insert(stream_id, TxStream::new());
        }
        {
            let tx = self.tx_streams.get(&stream_id).unwrap();
            if tx.fin_queued {
                return Err(StreamError::StreamClosed);
            }
            if data.is_empty() {
                return Ok(());
            }
            if tx.buffered_bytes.saturating_add(data.len()) > self.cfg.max_stream_tx_bytes
                || self.total_tx_bytes.saturating_add(data.len()) > self.cfg.max_conn_tx_bytes
            {
                return Err(StreamError::BufferFull);
            }
        }

        let tx = self.tx_streams.get_mut(&stream_id).unwrap();
        for chunk in data.chunks(STREAM_MAX_SEG_PAYLOAD) {
            let seg_seq = tx.next_seq;
            tx.next_seq = tx
                .next_seq
                .checked_add(1)
                .ok_or(StreamError::BufferFull)?;
            let mut flags = STREAM_FLAG_DATA;
            if seg_seq == 0 {
                flags |= STREAM_FLAG_OPEN;
            }
            tx.queued.push_back(PendingSeg {
                seg_seq,
                flags,
                payload: chunk.to_vec(),
            });
        }
        tx.buffered_bytes += data.len();
        self.total_tx_bytes += data.len();
        if tx.buffered_bytes > self.cfg.stream_high_water_bytes {
            tx.backed_up = true;
        }
        if self.total_tx_bytes > self.cfg.conn_high_water_bytes {
            self.conn_backed_up = true;
        }
        self.schedule_rr(stream_id);
        Ok(())
    }

    /// Queues an ordered graceful EOF (`error == None`) or error close (`error == Some(msg)`).
    pub fn close(&mut self, stream_id: u32, error: Option<&str>) -> Result<(), StreamError> {
        if stream_id == 0 {
            return Err(StreamError::InvalidStreamId);
        }
        let err_bytes = match error {
            Some(s) if !s.is_empty() => {
                if s.len() > STREAM_MAX_ERROR_BYTES {
                    return Err(StreamError::ErrorTooLong);
                }
                Some(s.as_bytes().to_vec())
            }
            _ => None,
        };
        if self.closed_tx.contains(&stream_id) {
            return Ok(());
        }
        let tx = self
            .tx_streams
            .entry(stream_id)
            .or_insert_with(TxStream::new);
        if tx.fin_queued {
            return Ok(());
        }
        let seg_seq = tx
            .next_seq
            .checked_add(1)
            .map(|next| {
                let cur = tx.next_seq;
                tx.next_seq = next;
                cur
            })
            .ok_or(StreamError::BufferFull)?;
        let mut flags = STREAM_FLAG_FIN;
        if seg_seq == 0 {
            flags |= STREAM_FLAG_OPEN;
        }
        let payload = if let Some(eb) = err_bytes {
            flags |= STREAM_FLAG_ERR;
            eb
        } else {
            Vec::new()
        };
        tx.buffered_bytes += payload.len();
        self.total_tx_bytes += payload.len();
        tx.fin_queued = true;
        tx.queued.push_back(PendingSeg {
            seg_seq,
            flags,
            payload,
        });
        self.schedule_rr(stream_id);
        Ok(())
    }

    /// True while connection-wide outbound stream buffer is above high-water and not yet drained to low-water.
    pub fn is_backed_up(&self) -> bool {
        self.conn_backed_up
    }

    /// True while `stream_id` (or the connection overall) is backed up.
    pub fn is_stream_backed_up(&self, stream_id: u32) -> bool {
        self.conn_backed_up
            || self
                .tx_streams
                .get(&stream_id)
                .map(|tx| tx.backed_up)
                .unwrap_or(false)
    }

    pub fn total_buffered_tx_bytes(&self) -> usize {
        self.total_tx_bytes
    }

    /// Processes an incoming `PKT_STREAM_DATA` payload, returning ordered `Data` / `Closed` events.
    pub fn on_data_packet(
        &mut self,
        raw: &[u8],
        _now_us: u64,
    ) -> Result<Vec<StreamEvent>, StreamError> {
        let pkt = StreamDataPacket::decode(raw).ok_or(StreamError::MalformedPacket)?;
        let stream_id = pkt.stream_id;

        if let Some(tx) = self.tx_streams.get_mut(&stream_id) {
            tx.peer_rx_window = pkt.rx_window_segs.max(1);
        }

        // Already-closed RX stream: immediately re-ACK final cumulative sequence so sender stops
        // retransmitting `FIN` if our earlier final `PKT_STREAM_ACK` dropped on the network.
        if self.closed_rx.contains_key(&stream_id) {
            self.mark_ack_dirty(stream_id);
            return Ok(Vec::new());
        }

        if !self.rx_streams.contains_key(&stream_id) {
            if self.rx_streams.len() >= MAX_CONCURRENT_RX_STREAMS {
                return Ok(Vec::new());
            }
            self.rx_streams.insert(stream_id, RxStream::new());
        }
        self.mark_ack_dirty(stream_id);

        let rx = self.rx_streams.get_mut(&stream_id).unwrap();
        if pkt.seg_seq < rx.rcv_nxt || rx.ooo.contains_key(&pkt.seg_seq) {
            return Ok(Vec::new());
        }
        let dist = pkt.seg_seq - rx.rcv_nxt;
        if dist > STREAM_MAX_WINDOW_SEGS {
            return Ok(Vec::new());
        }

        if pkt.seg_seq > rx.rcv_nxt {
            if rx.ooo_bytes.saturating_add(pkt.payload.len()) <= self.cfg.max_stream_rx_bytes {
                rx.ooo_bytes += pkt.payload.len();
                rx.ooo.insert(pkt.seg_seq, (pkt.flags, pkt.payload));
            }
            return Ok(Vec::new());
        }

        // In-order arrival (`pkt.seg_seq == rx.rcv_nxt`): drain contiguous segments in exact order.
        let mut events = Vec::new();
        let mut coalesced_data = Vec::new();
        let mut cur_flags = pkt.flags;
        let mut cur_payload = pkt.payload;
        let mut closed_final_ack: Option<(u32, Option<String>)> = None;

        loop {
            rx.rcv_nxt = rx.rcv_nxt.saturating_add(1);
            let is_err = (cur_flags & STREAM_FLAG_ERR) != 0;
            let is_fin = (cur_flags & STREAM_FLAG_FIN) != 0;
            let is_data = (cur_flags & STREAM_FLAG_DATA) != 0;

            if is_data && !is_err && !cur_payload.is_empty() {
                coalesced_data.extend_from_slice(&cur_payload);
            }
            if is_fin {
                let err_str = if is_err {
                    Some(String::from_utf8_lossy(&cur_payload).into_owned())
                } else {
                    None
                };
                closed_final_ack = Some((rx.rcv_nxt, err_str));
                break;
            }
            let next_seq = rx.rcv_nxt;
            if let Some((nfl, npl)) = rx.ooo.remove(&next_seq) {
                rx.ooo_bytes = rx.ooo_bytes.saturating_sub(npl.len());
                cur_flags = nfl;
                cur_payload = npl;
            } else {
                break;
            }
        }

        if !coalesced_data.is_empty() {
            events.push(StreamEvent::Data {
                stream_id,
                data: coalesced_data,
            });
        }
        if let Some((final_ack, error)) = closed_final_ack {
            self.rx_streams.remove(&stream_id);
            self.record_closed_rx(stream_id, final_ack);
            events.push(StreamEvent::Closed { stream_id, error });
        }

        Ok(events)
    }

    /// Processes an incoming `PKT_STREAM_ACK` payload, updating SACK state, fast-retransmit
    /// candidates, RTT estimates, and emitting `StreamEvent::Writable` on low-water drain.
    pub fn on_ack_packet(
        &mut self,
        raw: &[u8],
        now_us: u64,
    ) -> Result<Vec<StreamEvent>, StreamError> {
        let pkt = StreamAckPacket::decode(raw).ok_or(StreamError::MalformedPacket)?;
        let mut events = Vec::new();
        let mut newly_writable_set = HashSet::new();
        let was_conn_backed_up = self.conn_backed_up;

        for entry in pkt.entries {
            let mut rtt_samples: Vec<u64> = Vec::new();
            let mut retire_stream = false;
            let mut need_schedule = false;
            let mut stream_drained = false;

            if let Some(tx) = self.tx_streams.get_mut(&entry.stream_id) {
                tx.peer_rx_window = entry.rx_window_segs.max(1);
                if entry.cum_ack <= tx.next_seq {
                    if entry.cum_ack > tx.send_una {
                        tx.send_una = entry.cum_ack;
                    }
                    let acked_keys: Vec<u32> = tx
                        .inflight
                        .keys()
                        .copied()
                        .take_while(|&seq| seq < entry.cum_ack)
                        .collect();
                    for seq in acked_keys {
                        if let Some(seg) = tx.inflight.remove(&seq) {
                            if !seg.sacked && seg.tx_count == 1 && seg.first_tx_us > 0 && now_us >= seg.first_tx_us {
                                rtt_samples.push(now_us - seg.first_tx_us);
                            }
                            tx.buffered_bytes = tx.buffered_bytes.saturating_sub(seg.payload.len());
                            self.total_tx_bytes =
                                self.total_tx_bytes.saturating_sub(seg.payload.len());
                        }
                    }

                    let mut highest_sacked: Option<u32> = None;
                    if entry.sack_mask != 0 {
                        for bit in 0..64u32 {
                            if (entry.sack_mask & (1u64 << bit)) != 0 {
                                let Some(sacked_seq) =
                                    entry.cum_ack.checked_add(1).and_then(|v| v.checked_add(bit))
                                else {
                                    break;
                                };
                                if sacked_seq >= tx.next_seq {
                                    break;
                                }
                                highest_sacked = Some(sacked_seq);
                                if let Some(seg) = tx.inflight.get_mut(&sacked_seq) {
                                    if !seg.sacked {
                                        if seg.tx_count == 1
                                            && seg.first_tx_us > 0
                                            && now_us >= seg.first_tx_us
                                        {
                                            rtt_samples.push(now_us - seg.first_tx_us);
                                        }
                                        seg.sacked = true;
                                        seg.retransmit_queued = false;
                                    }
                                }
                            }
                        }
                    }

                    // RACK / 3-packet-threshold SACK fast retransmit.
                    if let Some(hi) = highest_sacked {
                        let srtt_guess = self.srtt_us.max(12_000);
                        let cooldown_us = srtt_guess.clamp(8_000, 100_000);
                        let rack_delay_us = ((srtt_guess * 9) / 8).max(10_000);
                        for (&seq, seg) in tx.inflight.iter_mut() {
                            if seq >= hi {
                                break;
                            }
                            if !seg.sacked && !seg.retransmit_queued && seg.last_tx_us > 0 {
                                let pkt_threshold = hi - seq >= 3;
                                let time_threshold =
                                    now_us.saturating_sub(seg.last_tx_us) >= rack_delay_us;
                                if (pkt_threshold || time_threshold)
                                    && now_us.saturating_sub(seg.last_tx_us) >= cooldown_us
                                {
                                    seg.retransmit_queued = true;
                                    need_schedule = true;
                                }
                            }
                        }
                    }

                    if !tx.queued.is_empty() {
                        need_schedule = true;
                    }
                    if tx.backed_up && tx.buffered_bytes <= self.cfg.stream_low_water_bytes {
                        tx.backed_up = false;
                        stream_drained = true;
                    }
                    if tx.fin_queued && tx.queued.is_empty() && tx.inflight.is_empty() {
                        retire_stream = true;
                    }
                }
            }

            for sample in rtt_samples {
                self.update_rtt(sample);
            }
            if self.conn_backed_up && self.total_tx_bytes <= self.cfg.conn_low_water_bytes {
                self.conn_backed_up = false;
            }
            if stream_drained && !self.conn_backed_up && newly_writable_set.insert(entry.stream_id) {
                events.push(StreamEvent::Writable {
                    stream_id: entry.stream_id,
                });
            }
            if need_schedule && !retire_stream {
                self.schedule_rr(entry.stream_id);
            }
            if retire_stream {
                self.tx_streams.remove(&entry.stream_id);
                self.record_closed_tx(entry.stream_id);
            }
        }

        if was_conn_backed_up && !self.conn_backed_up {
            let mut active_ids: Vec<u32> = self
                .tx_streams
                .iter()
                .filter(|(_, tx)| !tx.backed_up && !tx.fin_queued)
                .map(|(&id, _)| id)
                .collect();
            active_ids.sort_unstable();
            for id in active_ids {
                if newly_writable_set.insert(id) {
                    events.push(StreamEvent::Writable { stream_id: id });
                }
            }
        }

        Ok(events)
    }

    /// Builds a coalesced `PKT_STREAM_ACK` datagram for up to 32 dirty streams.
    /// Returns the list of drained `stream_id`s so `restore_dirty_acks` can put them back on `WouldBlock`.
    pub fn take_ack_packet(&mut self, out: &mut Vec<u8>) -> Option<Vec<u32>> {
        let mut entries = Vec::new();
        let mut taken_ids = Vec::new();
        while entries.len() < MAX_ACK_ENTRIES_PER_PKT {
            let Some(stream_id) = self.dirty_acks.pop_front() else {
                break;
            };
            self.dirty_ack_set.remove(&stream_id);
            if let Some(rx) = self.rx_streams.get(&stream_id) {
                entries.push(StreamAckEntry {
                    stream_id,
                    cum_ack: rx.rcv_nxt,
                    sack_mask: rx.sack_mask(),
                    rx_window_segs: rx.advertised_window(self.cfg.max_stream_rx_bytes),
                });
                taken_ids.push(stream_id);
            } else if let Some(&final_ack) = self.closed_rx.get(&stream_id) {
                entries.push(StreamAckEntry {
                    stream_id,
                    cum_ack: final_ack,
                    sack_mask: 0,
                    rx_window_segs: STREAM_MAX_WINDOW_SEGS as u16,
                });
                taken_ids.push(stream_id);
            }
        }
        if entries.is_empty() {
            return None;
        }
        StreamAckPacket { entries }.encode(out);
        Some(taken_ids)
    }

    pub fn restore_dirty_acks(&mut self, ids: Vec<u32>) {
        for id in ids.into_iter().rev() {
            if self.dirty_ack_set.insert(id) {
                self.dirty_acks.push_front(id);
            }
        }
    }

    fn arm_pto_retransmits(&mut self, now_us: u64, hint_rtt_us: u32) {
        let base_pto = self.base_pto_us(hint_rtt_us);
        let mut to_schedule = Vec::new();
        for (&stream_id, tx) in &mut self.tx_streams {
            let mut armed = false;
            for seg in tx.inflight.values_mut() {
                if !seg.sacked && !seg.retransmit_queued && seg.last_tx_us > 0 {
                    let shift = seg.tx_count.saturating_sub(1).min(5) as u32;
                    let timeout_us = (base_pto << shift).min(2_000_000);
                    if now_us.saturating_sub(seg.last_tx_us) >= timeout_us {
                        seg.retransmit_queued = true;
                        armed = true;
                    }
                }
            }
            if armed {
                to_schedule.push(stream_id);
            }
        }
        for id in to_schedule {
            self.schedule_rr(id);
        }
    }

    /// Selects the next `PKT_STREAM_DATA` packet across active streams using fair round-robin
    /// scheduling, prioritizing SACK/PTO retransmissions ahead of new segments within each stream.
    pub fn next_data_packet(
        &mut self,
        now_us: u64,
        hint_rtt_us: u32,
        is_relayed: bool,
        out: &mut Vec<u8>,
    ) -> Option<StreamTxToken> {
        self.arm_pto_retransmits(now_us, hint_rtt_us);
        let cwnd = if is_relayed {
            self.cfg.cwnd_relayed_segs
        } else {
            self.cfg.cwnd_direct_segs
        };

        let attempts = self.rr_order.len();
        for _ in 0..attempts {
            let stream_id = self.rr_order.pop_front()?;
            self.rr_set.remove(&stream_id);

            let local_rx_win = self
                .rx_streams
                .get(&stream_id)
                .map(|rx| rx.advertised_window(self.cfg.max_stream_rx_bytes))
                .unwrap_or(STREAM_MAX_WINDOW_SEGS as u16);

            let Some(tx) = self.tx_streams.get_mut(&stream_id) else {
                continue;
            };

            // 1. Retransmit oldest SACK-lost / PTO-expired unacked segment first.
            let rtx_seq = tx
                .inflight
                .iter()
                .find(|(_, seg)| !seg.sacked && seg.retransmit_queued)
                .map(|(&seq, _)| seq);
            if let Some(seq) = rtx_seq {
                let seg = tx.inflight.get_mut(&seq).unwrap();
                let prev_last_tx_us = seg.last_tx_us;
                let prev_tx_count = seg.tx_count;
                seg.retransmit_queued = false;
                seg.last_tx_us = now_us.max(1);
                seg.tx_count = seg.tx_count.saturating_add(1);
                let pkt = StreamDataPacket {
                    stream_id,
                    seg_seq: seg.seg_seq,
                    flags: seg.flags,
                    rx_window_segs: local_rx_win,
                    payload: seg.payload.clone(),
                };
                let has_more_rtx = tx
                    .inflight
                    .values()
                    .any(|s| !s.sacked && s.retransmit_queued);
                let eff_win = cwnd.min(tx.peer_rx_window.max(1) as u32);
                let has_more_fresh = !tx.queued.is_empty()
                    && tx
                        .queued
                        .front()
                        .map(|f| f.seg_seq < tx.send_una.saturating_add(eff_win))
                        .unwrap_or(false);
                if has_more_rtx || has_more_fresh {
                    self.schedule_rr(stream_id);
                }
                pkt.encode(out);
                return Some(StreamTxToken {
                    stream_id,
                    seg_seq: seq,
                    was_fresh: false,
                    prev_last_tx_us,
                    prev_tx_count,
                });
            }

            // 2. Transmit next fresh segment within sliding window `[send_una, send_una + eff_win)`.
            let eff_win = cwnd.min(tx.peer_rx_window.max(1) as u32);
            let window_limit = tx.send_una.saturating_add(eff_win);
            let can_send_fresh = tx
                .queued
                .front()
                .map(|front| front.seg_seq < window_limit)
                .unwrap_or(false);
            if can_send_fresh {
                let pending = tx.queued.pop_front().unwrap();
                let seq = pending.seg_seq;
                let tx_now = now_us.max(1);
                let pkt = StreamDataPacket {
                    stream_id,
                    seg_seq: seq,
                    flags: pending.flags,
                    rx_window_segs: local_rx_win,
                    payload: pending.payload.clone(),
                };
                tx.inflight.insert(
                    seq,
                    InflightSeg {
                        seg_seq: seq,
                        flags: pending.flags,
                        payload: pending.payload,
                        first_tx_us: tx_now,
                        last_tx_us: tx_now,
                        tx_count: 1,
                        sacked: false,
                        retransmit_queued: false,
                    },
                );
                let still_can_send = tx
                    .queued
                    .front()
                    .map(|front| front.seg_seq < window_limit)
                    .unwrap_or(false);
                if still_can_send {
                    self.schedule_rr(stream_id);
                }
                pkt.encode(out);
                return Some(StreamTxToken {
                    stream_id,
                    seg_seq: seq,
                    was_fresh: true,
                    prev_last_tx_us: 0,
                    prev_tx_count: 0,
                });
            }
        }
        None
    }

    /// Rolls back a segment popped by `next_data_packet` when UDP `send_to` returns `WouldBlock`.
    pub fn rollback_data_packet(&mut self, token: StreamTxToken) {
        if let Some(tx) = self.tx_streams.get_mut(&token.stream_id) {
            if token.was_fresh {
                if let Some(seg) = tx.inflight.remove(&token.seg_seq) {
                    tx.queued.push_front(PendingSeg {
                        seg_seq: seg.seg_seq,
                        flags: seg.flags,
                        payload: seg.payload,
                    });
                }
            } else if let Some(seg) = tx.inflight.get_mut(&token.seg_seq) {
                seg.last_tx_us = token.prev_last_tx_us;
                seg.tx_count = token.prev_tx_count;
                seg.retransmit_queued = true;
            }
            if self.rr_set.insert(token.stream_id) {
                self.rr_order.push_front(token.stream_id);
            }
        }
    }

    /// Microseconds until the next immediate send or earliest PTO/RTO timer expiry.
    pub fn next_timeout_us(&self, now_us: u64, hint_rtt_us: u32, is_relayed: bool) -> Option<u64> {
        if !self.dirty_acks.is_empty() {
            return Some(0);
        }
        let cwnd = if is_relayed {
            self.cfg.cwnd_relayed_segs
        } else {
            self.cfg.cwnd_direct_segs
        };
        let base_pto = self.base_pto_us(hint_rtt_us);
        let mut earliest: Option<u64> = None;

        for tx in self.tx_streams.values() {
            let eff_win = cwnd.min(tx.peer_rx_window.max(1) as u32);
            let window_limit = tx.send_una.saturating_add(eff_win);
            if tx
                .queued
                .front()
                .map(|f| f.seg_seq < window_limit)
                .unwrap_or(false)
            {
                return Some(0);
            }
            for seg in tx.inflight.values() {
                if seg.sacked {
                    continue;
                }
                if seg.retransmit_queued {
                    return Some(0);
                }
                if seg.last_tx_us > 0 {
                    let shift = seg.tx_count.saturating_sub(1).min(5) as u32;
                    let timeout_us = (base_pto << shift).min(2_000_000);
                    let deadline = seg.last_tx_us.saturating_add(timeout_us);
                    let rem = deadline.saturating_sub(now_us);
                    earliest = Some(earliest.map_or(rem, |cur| cur.min(rem)));
                }
            }
        }
        earliest
    }

    /// Aborts all active streams when the underlying transport disconnects or fails.
    pub fn on_transport_closed(&mut self) -> Vec<StreamEvent> {
        let mut active_ids: Vec<u32> = self
            .tx_streams
            .keys()
            .chain(self.rx_streams.keys())
            .copied()
            .collect();
        active_ids.sort_unstable();
        active_ids.dedup();

        self.tx_streams.clear();
        self.rx_streams.clear();
        self.rr_order.clear();
        self.rr_set.clear();
        self.dirty_acks.clear();
        self.dirty_ack_set.clear();
        self.total_tx_bytes = 0;
        self.conn_backed_up = false;

        active_ids
            .into_iter()
            .map(|stream_id| StreamEvent::Closed {
                stream_id,
                error: Some("transport_closed".to_string()),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone)]
    struct WireFlight {
        deliver_at_us: u64,
        to_b: bool,
        is_ack: bool,
        raw: Vec<u8>,
    }

    /// Deterministic network simulator supporting bidirectional latency, jitter/out-of-order
    /// reordering, and configurable packet loss across both `PKT_STREAM_DATA` and `PKT_STREAM_ACK`.
    fn pump_sim(
        a: &mut StreamMux,
        b: &mut StreamMux,
        drop_pct: u32,
        reorder: bool,
        max_steps: usize,
    ) -> (Vec<StreamEvent>, Vec<StreamEvent>) {
        let mut rng: u64 = 0x517c_c1b7_2722_0a95;
        let mut next_rand = || -> u32 {
            rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (rng >> 32) as u32
        };

        let mut now_us = 1_000u64;
        let mut flights: Vec<WireFlight> = Vec::new();
        let mut events_a = Vec::new();
        let mut events_b = Vec::new();
        let mut scratch = Vec::new();

        for _ in 0..max_steps {
            // 1. Drain outbound ACKs & DATA from both peers.
            while a.take_ack_packet(&mut scratch).is_some() {
                if (next_rand() % 100) >= drop_pct {
                    let jitter = if reorder { (next_rand() % 9_000) as u64 } else { 0 };
                    flights.push(WireFlight {
                        deliver_at_us: now_us + 6_000 + jitter,
                        to_b: true,
                        is_ack: true,
                        raw: scratch.clone(),
                    });
                }
            }
            while b.take_ack_packet(&mut scratch).is_some() {
                if (next_rand() % 100) >= drop_pct {
                    let jitter = if reorder { (next_rand() % 9_000) as u64 } else { 0 };
                    flights.push(WireFlight {
                        deliver_at_us: now_us + 6_000 + jitter,
                        to_b: false,
                        is_ack: true,
                        raw: scratch.clone(),
                    });
                }
            }
            for _ in 0..16 {
                if a.next_data_packet(now_us, 12_000, false, &mut scratch).is_some() {
                    if (next_rand() % 100) >= drop_pct {
                        let jitter = if reorder { (next_rand() % 14_000) as u64 } else { 0 };
                        flights.push(WireFlight {
                            deliver_at_us: now_us + 6_000 + jitter,
                            to_b: true,
                            is_ack: false,
                            raw: scratch.clone(),
                        });
                    }
                } else {
                    break;
                }
            }
            for _ in 0..16 {
                if b.next_data_packet(now_us, 12_000, false, &mut scratch).is_some() {
                    if (next_rand() % 100) >= drop_pct {
                        let jitter = if reorder { (next_rand() % 14_000) as u64 } else { 0 };
                        flights.push(WireFlight {
                            deliver_at_us: now_us + 6_000 + jitter,
                            to_b: false,
                            is_ack: false,
                            raw: scratch.clone(),
                        });
                    }
                } else {
                    break;
                }
            }

            // 2. Deliver any in-flight packets whose arrival timestamp has been reached.
            flights.sort_by_key(|f| f.deliver_at_us);
            while !flights.is_empty() && flights[0].deliver_at_us <= now_us {
                let pkt = flights.remove(0);
                let target = if pkt.to_b { &mut *b } else { &mut *a };
                let sink = if pkt.to_b { &mut events_b } else { &mut events_a };
                let evs = if pkt.is_ack {
                    target.on_ack_packet(&pkt.raw, now_us).unwrap()
                } else {
                    target.on_data_packet(&pkt.raw, now_us).unwrap()
                };
                sink.extend(evs);
            }

            if flights.is_empty()
                && a.tx_streams.is_empty()
                && b.tx_streams.is_empty()
                && a.dirty_acks.is_empty()
                && b.dirty_acks.is_empty()
            {
                break;
            }

            let next_flight_us = flights.first().map(|f| f.deliver_at_us);
            let next_a = a
                .next_timeout_us(now_us, 12_000, false)
                .map(|d| now_us + d.max(500));
            let next_b = b
                .next_timeout_us(now_us, 12_000, false)
                .map(|d| now_us + d.max(500));
            let next_tick = [next_flight_us, next_a, next_b]
                .into_iter()
                .flatten()
                .min()
                .unwrap_or(now_us + 2_000);
            now_us = next_tick.max(now_us + 250);
        }

        (events_a, events_b)
    }

    #[test]
    fn wire_codec_roundtrip_and_bounds_validation() {
        let pkt = StreamDataPacket {
            stream_id: 7,
            seg_seq: 42,
            flags: STREAM_FLAG_DATA | STREAM_FLAG_OPEN,
            rx_window_segs: 128,
            payload: vec![0x5a; STREAM_MAX_SEG_PAYLOAD],
        };
        let mut buf = Vec::new();
        pkt.encode(&mut buf);
        assert_eq!(buf.len(), STREAM_DATA_HEADER_LEN + STREAM_MAX_SEG_PAYLOAD);
        assert_eq!(StreamDataPacket::decode(&buf).as_ref(), Some(&pkt));

        // Stream ID 0 and truncated lengths must be rejected.
        let mut bad = buf.clone();
        bad[0..4].copy_from_slice(&0u32.to_be_bytes());
        assert!(StreamDataPacket::decode(&bad).is_none());
        assert!(StreamDataPacket::decode(&buf[..buf.len() - 1]).is_none());

        let ack = StreamAckPacket {
            entries: vec![
                StreamAckEntry {
                    stream_id: 1,
                    cum_ack: 15,
                    sack_mask: 0xdead_beef_cafe_babe,
                    rx_window_segs: 64,
                },
                StreamAckEntry {
                    stream_id: 2,
                    cum_ack: 0,
                    sack_mask: 0b1011,
                    rx_window_segs: 256,
                },
            ],
        };
        ack.encode(&mut buf);
        assert_eq!(StreamAckPacket::decode(&buf).as_ref(), Some(&ack));
    }

    #[test]
    fn multi_stream_multiplexing_survives_15pct_packet_drop_and_out_of_order_delivery() {
        let mut sender = StreamMux::new(false);
        let mut receiver = StreamMux::new(true);

        // Auto-allocated IDs never collide: sender gets odd (1, 3, 5), receiver gets even (2, 4).
        let s1 = sender.open(0).unwrap();
        let s2 = sender.open(0).unwrap();
        let s3 = sender.open(0).unwrap();
        let r1 = receiver.open(0).unwrap();
        assert_eq!((s1, s2, s3, r1), (1, 3, 5, 2));

        let payload1: Vec<u8> = (0..95_000u32).map(|i| ((i * 31 + 7) & 0xff) as u8).collect();
        let payload2: Vec<u8> = (0..64_321u32).map(|i| ((i * 17 + 3) & 0xff) as u8).collect();
        let payload3: Vec<u8> = (0..12_345u32).map(|i| ((i * 73 + 11) & 0xff) as u8).collect();
        let uplink: Vec<u8> = (0..48_888u32).map(|i| ((i * 97 + 5) & 0xff) as u8).collect();

        sender.write(s1, &payload1).unwrap();
        sender.write(s2, &payload2).unwrap();
        sender.write(s3, &payload3).unwrap();
        sender.close(s1, None).unwrap();
        sender.close(s2, Some("upstream_reset")).unwrap();
        sender.close(s3, None).unwrap();

        receiver.write(r1, &uplink).unwrap();
        receiver.close(r1, None).unwrap();

        let (evs_on_sender, evs_on_receiver) =
            pump_sim(&mut sender, &mut receiver, 15, true, 50_000);

        // Verify all 3 downlink streams arrived 100% byte-identical and in exact order before close!
        let mut rx_bytes: HashMap<u32, Vec<u8>> = HashMap::new();
        let mut rx_closes: HashMap<u32, Option<String>> = HashMap::new();
        for ev in evs_on_receiver {
            match ev {
                StreamEvent::Data { stream_id, data } => {
                    assert!(
                        !rx_closes.contains_key(&stream_id),
                        "Data must never be delivered after Closed on stream {stream_id}"
                    );
                    rx_bytes.entry(stream_id).or_default().extend_from_slice(&data);
                }
                StreamEvent::Closed { stream_id, error } => {
                    assert!(
                        rx_closes.insert(stream_id, error).is_none(),
                        "Closed must fire exactly once for stream {stream_id}"
                    );
                }
                StreamEvent::Writable { .. } => {}
            }
        }

        assert_eq!(rx_bytes.get(&s1).map(Vec::as_slice), Some(payload1.as_slice()));
        assert_eq!(rx_bytes.get(&s2).map(Vec::as_slice), Some(payload2.as_slice()));
        assert_eq!(rx_bytes.get(&s3).map(Vec::as_slice), Some(payload3.as_slice()));
        assert_eq!(rx_closes.get(&s1), Some(&None));
        assert_eq!(rx_closes.get(&s2), Some(&Some("upstream_reset".to_string())));
        assert_eq!(rx_closes.get(&s3), Some(&None));

        // Verify uplink stream r1 also arrived byte-identical on sender!
        let mut up_bytes = Vec::new();
        let mut up_closed = None;
        for ev in evs_on_sender {
            match ev {
                StreamEvent::Data { stream_id, data } if stream_id == r1 => {
                    assert!(up_closed.is_none());
                    up_bytes.extend_from_slice(&data);
                }
                StreamEvent::Closed { stream_id, error } if stream_id == r1 => {
                    up_closed = Some(error);
                }
                _ => {}
            }
        }
        assert_eq!(up_bytes, uplink);
        assert_eq!(up_closed, Some(None));
        assert_eq!(sender.total_buffered_tx_bytes(), 0);
        assert_eq!(receiver.total_buffered_tx_bytes(), 0);
    }

    #[test]
    fn backpressure_watermarks_enforce_caps_hysteresis_and_writable_recovery() {
        let cfg = StreamMuxConfig {
            stream_high_water_bytes: 4_000,
            stream_low_water_bytes: 1_500,
            max_stream_tx_bytes: 8_000,
            conn_high_water_bytes: 6_000,
            conn_low_water_bytes: 2_000,
            max_conn_tx_bytes: 12_000,
            ..StreamMuxConfig::default()
        };
        let mut a = StreamMux::with_config(false, cfg);
        let mut b = StreamMux::with_config(true, cfg);

        let s1 = a.open(10).unwrap();
        assert!(!a.is_stream_backed_up(s1));

        // Exceed high water (4_000): marks stream backed up.
        a.write(s1, &vec![0x11; 5_000]).unwrap();
        assert!(a.is_stream_backed_up(s1));

        // Exceed max_stream_tx_bytes (8_000): rejects atomically with BufferFull!
        assert_eq!(a.write(s1, &vec![0x22; 4_000]), Err(StreamError::BufferFull));
        assert_eq!(a.total_buffered_tx_bytes(), 5_000);

        // Drain via simulated delivery -> emits StreamEvent::Writable once <= low_water (1_500)!
        let (evs_a, evs_b) = pump_sim(&mut a, &mut b, 0, false, 1_000);
        assert!(!a.is_stream_backed_up(s1));
        assert!(
            evs_a.contains(&StreamEvent::Writable { stream_id: s1 }),
            "expected Writable event after draining below low_water, got {evs_a:?}"
        );
        let total_rx: usize = evs_b
            .iter()
            .filter_map(|e| match e {
                StreamEvent::Data { data, .. } => Some(data.len()),
                _ => None,
            })
            .sum();
        assert_eq!(total_rx, 5_000);

        // WouldBlock rollback preserves exact byte delivery without losing segments.
        let mut pkt_buf = Vec::new();
        a.write(s1, b"rollback-check").unwrap();
        let tok = a.next_data_packet(100_000, 10_000, false, &mut pkt_buf).unwrap();
        a.rollback_data_packet(tok);
        a.close(s1, None).unwrap();
        let (_, evs_b2) = pump_sim(&mut a, &mut b, 0, false, 500);
        assert_eq!(
            evs_b2,
            vec![
                StreamEvent::Data {
                    stream_id: s1,
                    data: b"rollback-check".to_vec()
                },
                StreamEvent::Closed {
                    stream_id: s1,
                    error: None
                }
            ]
        );
    }

    #[test]
    fn late_duplicate_after_close_reacks_tombstone_without_zombie_reopen() {
        let mut a = StreamMux::new(false);
        let mut b = StreamMux::new(true);
        let sid = a.open(77).unwrap();
        a.write(sid, b"once").unwrap();
        a.close(sid, None).unwrap();

        let mut p0 = Vec::new();
        let mut p1 = Vec::new();
        assert!(a.next_data_packet(1_000, 10_000, false, &mut p0).is_some());
        assert!(a.next_data_packet(1_000, 10_000, false, &mut p1).is_some());

        let ev0 = b.on_data_packet(&p0, 2_000).unwrap();
        let ev1 = b.on_data_packet(&p1, 2_000).unwrap();
        assert_eq!(ev0.len(), 1);
        assert_eq!(ev1, vec![StreamEvent::Closed { stream_id: sid, error: None }]);
        let mut ack_buf = Vec::new();
        let _ = b.take_ack_packet(&mut ack_buf); // pretend this ACK was lost!

        // Sender retransmits p0 and p1 after close: receiver must NOT re-open or emit events,
        // and MUST emit a fresh ACK with cum_ack == 2!
        assert!(b.on_data_packet(&p0, 50_000).unwrap().is_empty());
        assert!(b.on_data_packet(&p1, 50_000).unwrap().is_empty());
        assert!(b.take_ack_packet(&mut ack_buf).is_some());
        let decoded_ack = StreamAckPacket::decode(&ack_buf).unwrap();
        assert_eq!(decoded_ack.entries[0].stream_id, sid);
        assert_eq!(decoded_ack.entries[0].cum_ack, 2);

        a.on_ack_packet(&ack_buf, 55_000).unwrap();
        assert_eq!(a.total_buffered_tx_bytes(), 0);
    }
}
