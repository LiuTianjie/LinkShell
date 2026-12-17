use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rand_core::{OsRng, RngCore};

use crate::cc::{CcConfig, DesktopCongestionController, NetworkFeedback};
use crate::crypto::{
    answer_sign_message, derive_session_keys, hello_sign_message, offer_sign_message,
    verify_ed25519, CryptoError, EphemeralX25519, IdentityKeys, PacketCipher, PacketHeader,
    MAX_DATAGRAM_BYTES, MAX_PLAINTEXT_BYTES, PACKET_HEADER_LEN,
};
use crate::fec::AdaptiveFecPolicy;
use crate::protocol::{
    decode_input_bundle, fragment_video_frame, CompactPointerState, FeedbackWire, FrameReassembler,
    InputReceiverGate, InputSenderQueue, LtrRecoveryTracker, NackEntry, NativeAnswerTicket,
    NativeOfferTicket, ReliableInputEvent, VideoFrameMeta, VideoShard, FRAME_FLAG_KEY,
    FRAME_FLAG_LTR_REFRESH, PKT_AUDIO, PKT_CONTROL, PKT_FEEDBACK, PKT_HELLO, PKT_HELLO_ACK,
    PKT_INPUT_ACK, PKT_INPUT_BUNDLE, PKT_KEEPALIVE, PKT_RECOVERY_REQ, PKT_VIDEO_SHARD,
    RECOVERY_DECODE_ERR, RECOVERY_EXPIRED, RECOVERY_KEY_NEEDED,
};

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
    pub identity: IdentityKeys,
    pub expected_peer_sign_public: Option<[u8; 32]>,
    pub cc: CcConfig,
    pub handshake_timeout_ms: u32,
    pub frame_deadline_ms: u32,
    pub supports_hevc: bool,
    pub supports_yuv444: bool,
    pub supports_ltr: bool,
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
}

pub trait EngineCallbacks: Send + Sync + 'static {
    fn on_state_changed(&self, _state: TransportState, _rtt_us: u32, _is_lan: bool) {}
    fn on_video_frame(&self, _meta: VideoFrameMeta, _data: &[u8]) {}
    fn on_encoder_advice(&self, _advice: EncoderAdvice) {}
    fn on_pointer_event(&self, _pointer: CompactPointerState) {}
    fn on_input_event(&self, _event: &ReliableInputEvent) {}
    fn on_cursor_event(&self, _seq: u32, _x_u16: u16, _y_u16: u16, _flags: u8) {}
    fn on_audio_packet(&self, _is_mic: bool, _data: &[u8]) {}
    fn on_control_message(&self, _data: &[u8]) {}
}

struct CachedShard {
    shard: VideoShard,
    /// Monotonic timestamp when this shard was first transmitted on the wire (`0` while still queued in pacer).
    first_tx_us: u64,
    /// Monotonic timestamp of the most recent NACK retransmission (`0` if never retransmitted).
    last_retransmit_us: u64,
}

struct CachedFrameShards {
    // Keyed by (stripe_id, shard_in_stripe)
    shards: HashMap<(u8, u8), CachedShard>,
}

const MAX_URGENT_NACK_SHARDS: usize = 48;

fn is_private_lan_peer(addr: SocketAddr) -> bool {
    match addr.ip() {
        std::net::IpAddr::V4(v4) => v4.is_private() || v4.is_loopback() || v4.is_link_local(),
        std::net::IpAddr::V6(v6) => {
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

struct QueuedShard {
    shard: VideoShard,
    deadline_us: u64,
    is_parity: bool,
}

struct ReliableControlChunk {
    msg_id: u32,
    chunk_idx: u16,
    total_chunks: u16,
    payload: Vec<u8>,
    last_tx_us: u64,
}

const AUDIO_FLAG_FRAGMENTED: u16 = 1;
const AUDIO_FRAG_HEADER_LEN: usize = 7;
const AUDIO_FRAG_CHUNK: usize = MAX_PLAINTEXT_BYTES - AUDIO_FRAG_HEADER_LEN; // 1189 bytes
const MAX_AUDIO_PAYLOAD_BYTES: usize = 16_384;
const MAX_AUDIO_FRAGMENTS: usize = 16;
const AUDIO_REASSEMBLY_TIMEOUT_US: u64 = 120_000;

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
    local_endpoints: Vec<String>,
    offer_ticket: Option<NativeOfferTicket>,
    remote_sign_pub: Option<[u8; 32]>,
    remote_box_pub: Option<[u8; 32]>,
    remote_eph_pub: Option<[u8; 32]>,
    candidate_addrs: Vec<SocketAddr>,
    peer_addr: Option<SocketAddr>,
    cipher: Option<PacketCipher>,
    handshake_started_us: u64,
    handshake_timeout_us: u64,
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
    next_frame_id: u32,
    last_encoded_frame_id: u32,
    urgent_shards: VecDeque<VideoShard>,
    paced_shards: VecDeque<QueuedShard>,
    paced_bytes: usize,
    retransmit_cache: VecDeque<(u32, CachedFrameShards)>,
    frame_deadline_us: u64,
    last_fec_overhead_pct: u8,
    pending_cursor: Option<(u32, u16, u16, u8)>,

    // Video receiver state
    reassembler: FrameReassembler,
    last_decoded_frame: u32,
    last_acked_ltr_token: u32,
    last_fb_decoded_frame: u32,
    last_fb_ltr_token: u32,
    pending_recovery_req: Option<(u32, u32, u8)>,
    last_shard_send_us: u64,
    last_shard_recv_us: u64,
    has_fresh_shard_sample: bool,
    last_feedback_tx_us: u64,
    recv_acked_bytes: u64,
    rx_window_initialized: bool,
    rx_window_base_seq: u64,
    rx_window_max_seq: u64,
    rx_window_unique: u32,

    // Compact binary input state
    input_tx: InputSenderQueue,
    input_rx: InputReceiverGate,
    pending_input_ack: Option<(u32, u32)>,

    // Audio & reliable control state
    audio_tx: VecDeque<(u8, Vec<u8>)>,
    next_audio_seq: u32,
    audio_rx_highest_seq: [u32; 2],
    audio_rx_pending: HashMap<(bool, u32), AudioReassembly>,
    next_ctrl_msg_id: u32,
    ctrl_tx: VecDeque<ReliableControlChunk>,
    ctrl_acked_id: u32,
    ctrl_rx_highest_delivered: u32,
    ctrl_rx_pending: HashMap<u32, ControlReassembly>,
    ctrl_rx_ready: BTreeMap<u32, Vec<u8>>,
    pending_ctrl_ack: Option<u32>,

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

    /// Records a state transition and returns the callback payload so callers ALWAYS
    /// invoke `callbacks.on_state_changed(...)` outside `Mutex<SharedState>` (preventing re-entrancy deadlocks).
    fn transition_state(&mut self, next: TransportState) -> Option<(TransportState, u32, bool)> {
        if self.state == next {
            return None;
        }
        self.state = next;
        Some((next, self.cc.rtt_us(), self.cc.is_lan()))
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

    fn record_authenticated_rx_seq(&mut self, packet_seq: u64) {
        if !self.rx_window_initialized {
            self.rx_window_initialized = true;
            self.rx_window_base_seq = packet_seq;
            self.rx_window_max_seq = packet_seq;
            self.rx_window_unique = 0;
            return;
        }
        if packet_seq > self.rx_window_base_seq {
            self.rx_window_unique = self.rx_window_unique.saturating_add(1);
            if packet_seq > self.rx_window_max_seq {
                self.rx_window_max_seq = packet_seq;
            }
        }
    }

    fn take_rx_loss_window(&mut self) -> (u32, u32) {
        if !self.rx_window_initialized || self.rx_window_max_seq <= self.rx_window_base_seq {
            return (0, 0);
        }
        let expected = (self.rx_window_max_seq - self.rx_window_base_seq).min(100_000) as u32;
        let received = self.rx_window_unique.min(expected);
        let lost = expected.saturating_sub(received);
        self.rx_window_base_seq = self.rx_window_max_seq;
        self.rx_window_unique = 0;
        (lost, received)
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
        }
    }

    fn encoder_advice(&mut self, dirty_pct: u8) -> EncoderAdvice {
        self.cc.set_queued_bytes(self.paced_bytes);
        let (req_key, req_ltr, acked_ltr) = self.ltr.advice();
        let admit = self.cc.admit_frame(dirty_pct, req_key || req_ltr);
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
    shared: Arc<Mutex<SharedState>>,
    callbacks: Arc<dyn EngineCallbacks>,
    running: Arc<AtomicBool>,
    wake_socket: Option<UdpSocket>,
    wake_target: SocketAddr,
    io_thread: Option<JoinHandle<()>>,
}

#[cfg(unix)]
fn wait_socket_readable(socket: &UdpSocket, timeout_us: u64) {
    use std::os::unix::io::AsRawFd;
    if timeout_us < 1_000 {
        thread::sleep(Duration::from_micros(timeout_us));
        return;
    }
    #[repr(C)]
    struct PollFd {
        fd: i32,
        events: i16,
        revents: i16,
    }
    #[cfg(target_os = "macos")]
    type Nfds = u32;
    #[cfg(not(target_os = "macos"))]
    type Nfds = usize;
    const POLLIN: i16 = 0x0001;
    extern "C" {
        fn poll(fds: *mut PollFd, nfds: Nfds, timeout: i32) -> i32;
    }
    let mut pfd = PollFd {
        fd: socket.as_raw_fd(),
        events: POLLIN,
        revents: 0,
    };
    let timeout_ms = (timeout_us / 1_000).clamp(1, 10) as i32;
    unsafe {
        let _ = poll(&mut pfd, 1 as Nfds, timeout_ms);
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
        tv_usec: timeout_us.clamp(50, 10_000) as i32,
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

#[cfg(unix)]
fn tune_udp_socket(socket: &UdpSocket) {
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
    #[cfg(target_os = "macos")]
    const SOL_SOCKET: i32 = 0xffff;
    #[cfg(not(target_os = "macos"))]
    const SOL_SOCKET: i32 = 1;
    #[cfg(target_os = "macos")]
    const SO_SNDBUF: i32 = 0x1001;
    #[cfg(not(target_os = "macos"))]
    const SO_SNDBUF: i32 = 7;
    #[cfg(target_os = "macos")]
    const SO_RCVBUF: i32 = 0x1002;
    #[cfg(not(target_os = "macos"))]
    const SO_RCVBUF: i32 = 8;
    const IPPROTO_IP: i32 = 0;
    #[cfg(target_os = "macos")]
    const IP_TOS: i32 = 3;
    #[cfg(not(target_os = "macos"))]
    const IP_TOS: i32 = 1;

    let fd = socket.as_raw_fd();
    let buf_size: i32 = 4 * 1024 * 1024;
    let dscp_af41: i32 = 0x88; // DSCP AF41 interactive video
    unsafe {
        let _ = setsockopt(
            fd,
            SOL_SOCKET,
            SO_SNDBUF,
            (&buf_size as *const i32).cast(),
            std::mem::size_of::<i32>() as u32,
        );
        let _ = setsockopt(
            fd,
            SOL_SOCKET,
            SO_RCVBUF,
            (&buf_size as *const i32).cast(),
            std::mem::size_of::<i32>() as u32,
        );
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
fn tune_udp_socket(socket: &UdpSocket) {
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
    }
    const SOL_SOCKET: i32 = 0xffff;
    const SO_SNDBUF: i32 = 0x1001;
    const SO_RCVBUF: i32 = 0x1002;
    let raw = socket.as_raw_socket() as usize;
    let buf_size: i32 = 4 * 1024 * 1024;
    unsafe {
        let _ = setsockopt(
            raw,
            SOL_SOCKET,
            SO_SNDBUF,
            (&buf_size as *const i32).cast(),
            std::mem::size_of::<i32>() as i32,
        );
        let _ = setsockopt(
            raw,
            SOL_SOCKET,
            SO_RCVBUF,
            (&buf_size as *const i32).cast(),
            std::mem::size_of::<i32>() as i32,
        );
    }
}

#[cfg(not(any(unix, windows)))]
fn tune_udp_socket(_socket: &UdpSocket) {}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn format_endpoint(ip: &str, port: u16) -> Option<String> {
    let parsed: IpAddr = ip.trim().parse().ok()?;
    Some(match parsed {
        IpAddr::V4(v4) => format!("{v4}:{port}"),
        IpAddr::V6(v6) => format!("[{v6}]:{port}"),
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
        | ((supports_ltr as u16) << 2);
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
        let socket = UdpSocket::bind(bind_addr).map_err(|e| format!("udp bind failed: {e}"))?;
        tune_udp_socket(&socket);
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
        let mut endpoints: Vec<String> = cfg
            .advertised_ips
            .iter()
            .filter_map(|ip| format_endpoint(ip, local_port))
            .collect();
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

        let local_endpoints = endpoints.clone();
        let offer_ticket = if cfg.role == Role::Sender {
            let ts = unix_ms();
            let msg = offer_sign_message(
                session_id,
                &cfg.identity.box_public,
                &local_eph.public,
                ts,
            );
            let signature = cfg.identity.sign(&msg);
            Some(NativeOfferTicket {
                version: 1,
                session_id,
                endpoints,
                sign_key: cfg.identity.sign_public,
                box_key: cfg.identity.box_public,
                ephemeral_key: local_eph.public,
                timestamp_ms: ts,
                signature,
                supports_hevc: cfg.supports_hevc,
                supports_yuv444: cfg.supports_yuv444,
                supports_ltr: cfg.supports_ltr,
            })
        } else {
            None
        };

        let deadline_ms = if cfg.frame_deadline_ms == 0 {
            150
        } else {
            cfg.frame_deadline_ms
        };
        let handshake_timeout_ms = if cfg.handshake_timeout_ms == 0 {
            2500
        } else {
            cfg.handshake_timeout_ms
        };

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
            local_endpoints,
            offer_ticket,
            remote_sign_pub: None,
            remote_box_pub: None,
            remote_eph_pub: None,
            candidate_addrs: Vec::new(),
            peer_addr: None,
            cipher: None,
            handshake_started_us: 0,
            handshake_timeout_us: (handshake_timeout_ms as u64) * 1000,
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
            next_frame_id: 0,
            last_encoded_frame_id: 0,
            urgent_shards: VecDeque::with_capacity(64),
            paced_shards: VecDeque::with_capacity(256),
            paced_bytes: 0,
            retransmit_cache: VecDeque::with_capacity(24),
            frame_deadline_us: (deadline_ms as u64) * 1000,
            last_fec_overhead_pct: 0,
            pending_cursor: None,

            reassembler: FrameReassembler::new(deadline_ms),
            last_decoded_frame: 0,
            last_acked_ltr_token: 0,
            last_fb_decoded_frame: 0,
            last_fb_ltr_token: 0,
            pending_recovery_req: None,
            last_shard_send_us: 0,
            last_shard_recv_us: 0,
            has_fresh_shard_sample: false,
            last_feedback_tx_us: 0,
            recv_acked_bytes: 0,
            rx_window_initialized: false,
            rx_window_base_seq: 0,
            rx_window_max_seq: 0,
            rx_window_unique: 0,

            input_tx: InputSenderQueue::default(),
            input_rx: InputReceiverGate::default(),
            pending_input_ack: None,

            audio_tx: VecDeque::with_capacity(32),
            next_audio_seq: 0,
            audio_rx_highest_seq: [0, 0],
            audio_rx_pending: HashMap::new(),
            next_ctrl_msg_id: 0,
            ctrl_tx: VecDeque::with_capacity(32),
            ctrl_acked_id: 0,
            ctrl_rx_highest_delivered: 0,
            ctrl_rx_pending: HashMap::new(),
            ctrl_rx_ready: BTreeMap::new(),
            pending_ctrl_ack: None,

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
        let wake_socket = socket.try_clone().ok();

        let running = Arc::new(AtomicBool::new(true));
        let t_shared = Arc::clone(&shared);
        let t_cbs = Arc::clone(&callbacks);
        let t_run = Arc::clone(&running);

        let io_thread = thread::Builder::new()
            .name("linkshell-udp-io".to_string())
            .spawn(move || io_loop(socket, t_shared, t_cbs, t_run))
            .map_err(|e| format!("failed to spawn udp io thread: {e}"))?;

        Ok(Self {
            local_port,
            shared,
            callbacks,
            running,
            wake_socket,
            wake_target,
            io_thread: Some(io_thread),
        })
    }

    fn wake_io(&self) {
        if let Some(ref sock) = self.wake_socket {
            let _ = sock.send_to(&[0u8], self.wake_target);
        }
    }

    pub fn local_port(&self) -> u16 {
        self.local_port
    }

    pub fn sender_local_offer_json(&self) -> Result<String, String> {
        let guard = self.shared.lock().map_err(|_| "lock poisoned")?;
        let ticket = guard
            .offer_ticket
            .as_ref()
            .ok_or_else(|| "not a sender".to_string())?;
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
                if let Ok(addr) = ep.parse::<SocketAddr>() {
                    if !s.candidate_addrs.contains(&addr) {
                        s.candidate_addrs.push(addr);
                    }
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
            s.candidate_addrs = offer
                .endpoints
                .iter()
                .filter_map(|e| e.parse::<SocketAddr>().ok())
                .collect();
            if s.candidate_addrs.is_empty() {
                return Err("no parseable sender endpoints".to_string());
            }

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
        Ok(s.encoder_advice(dirty_pct))
    }

    pub fn send_video_frame(
        &self,
        mut meta: VideoFrameMeta,
        data: &[u8],
    ) -> Result<u32, String> {
        let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
        if s.role != Role::Sender {
            return Err("not a sender".to_string());
        }
        if s.state != TransportState::Connected {
            return Err("transport not connected".to_string());
        }
        let now_us = s.now_us();
        s.next_frame_id = s.next_frame_id.wrapping_add(1).max(1);
        let frame_id = s.next_frame_id;
        meta.frame_id = frame_id;
        if meta.is_independent() {
            meta.ref_frame_id = 0;
            // Independent frame supersedes any queued stale delta shards.
            s.paced_shards.clear();
            s.paced_bytes = 0;
        } else {
            meta.ref_frame_id = s.last_encoded_frame_id;
        }
        s.last_encoded_frame_id = frame_id;
        s.ltr.on_frame_encoded(frame_id, &meta);

        let random_loss = s.cc.random_loss_rate();
        let is_lan = s.cc.is_lan();
        let is_recovery = (meta.flags & (FRAME_FLAG_KEY | FRAME_FLAG_LTR_REFRESH)) != 0;
        let fec_policy = s.fec.clone();

        let shards = fragment_video_frame(meta, data, now_us, |k| {
            fec_policy.parity_shards_for(k, random_loss, is_recovery, is_lan)
        })
        .ok_or_else(|| "frame fragmentation failed".to_string())?;

        let mut data_count = 0usize;
        let mut parity_count = 0usize;
        let mut cache_map = HashMap::with_capacity(shards.len());
        let deadline_us = now_us.saturating_add(if is_recovery {
            (s.frame_deadline_us * 3).max(400_000)
        } else {
            s.frame_deadline_us
        });

        for shard in shards {
            let is_parity = shard.shard_in_stripe >= shard.stripe_data_shards;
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
            s.paced_bytes += shard.payload.len() + 64;
            s.paced_shards.push_back(QueuedShard {
                shard,
                deadline_us,
                is_parity,
            });
        }

        s.last_fec_overhead_pct = if data_count > 0 {
            ((parity_count * 100) / data_count).min(100) as u8
        } else {
            0
        };
        s.retransmit_cache
            .push_back((frame_id, CachedFrameShards { shards: cache_map }));
        while s.retransmit_cache.len() > 24 {
            s.retransmit_cache.pop_front();
        }
        s.frames_sent += 1;
        drop(s);
        self.wake_io();
        Ok(frame_id)
    }

    pub fn notify_frame_decoded(
        &self,
        frame_id: u32,
        ltr_token: u32,
        decode_ok: bool,
    ) -> Result<(), String> {
        let mut wake = false;
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            if decode_ok {
                if frame_id > s.last_decoded_frame {
                    s.last_decoded_frame = frame_id;
                }
                if ltr_token > 0 && ltr_token != s.last_acked_ltr_token {
                    s.last_acked_ltr_token = ltr_token;
                    wake = true;
                }
            } else {
                s.reassembler.mark_decode_error();
                let last_good = s.last_decoded_frame;
                s.last_acked_ltr_token = 0;
                s.pending_recovery_req = Some((last_good, 0, RECOVERY_DECODE_ERR));
                wake = true;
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

    pub fn send_audio(&self, is_mic: u8, data: Vec<u8>) -> Result<(), String> {
        if data.is_empty() || data.len() > MAX_AUDIO_PAYLOAD_BYTES {
            return Err("audio packet out of range".to_string());
        }
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            while s.audio_tx.len() >= 16 {
                s.audio_tx.pop_front();
            }
            s.audio_tx.push_back((is_mic, data));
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
            let chunk_cap = MAX_PLAINTEXT_BYTES - 12;
            let total = data.len().div_ceil(chunk_cap);
            for (idx, slice) in data.chunks(chunk_cap).enumerate() {
                s.ctrl_tx.push_back(ReliableControlChunk {
                    msg_id,
                    chunk_idx: idx as u16,
                    total_chunks: total as u16,
                    payload: slice.to_vec(),
                    last_tx_us: 0,
                });
            }
        }
        self.wake_io();
        Ok(())
    }

    pub fn set_input_generation(&self, generation: u32, enabled: bool) -> Result<(), String> {
        let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
        s.input_rx.set_generation(generation, enabled);
        Ok(())
    }

    pub fn reset_recovery(&self) -> Result<(), String> {
        {
            let mut s = self.shared.lock().map_err(|_| "lock poisoned")?;
            s.ltr.reset_require_keyframe();
            s.paced_shards.clear();
            s.paced_bytes = 0;
            s.urgent_shards.clear();
            s.reassembler.reset();
            s.audio_rx_pending.clear();
            s.last_acked_ltr_token = 0;
            s.last_fb_ltr_token = 0;
            s.has_fresh_shard_sample = false;
            if s.role == Role::Receiver {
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

fn send_sealed_to(
    socket: &UdpSocket,
    s: &mut SharedState,
    peer: SocketAddr,
    pkt_type: u8,
    flags: u16,
    plaintext: &[u8],
    is_priority: bool,
    now_us: u64,
    scratch: &mut Vec<u8>,
) -> bool {
    let Some(cipher) = s.cipher.as_mut() else { return false };
    if cipher.seal_into(pkt_type, flags, plaintext, scratch).is_err() {
        return false;
    }
    match socket.send_to(scratch, peer) {
        Ok(written) => {
            s.packets_sent += 1;
            s.bytes_sent += written as u64;
            s.cc.on_packet_sent(written + 28, now_us, is_priority);
            true
        }
        Err(_) => false,
    }
}

fn send_sealed(
    socket: &UdpSocket,
    s: &mut SharedState,
    pkt_type: u8,
    flags: u16,
    plaintext: &[u8],
    is_priority: bool,
    now_us: u64,
    scratch: &mut Vec<u8>,
) -> bool {
    let Some(peer) = s.peer_addr else { return false };
    send_sealed_to(socket, s, peer, pkt_type, flags, plaintext, is_priority, now_us, scratch)
}

fn handle_incoming_hello(
    socket: &UdpSocket,
    s: &mut SharedState,
    raw: &[u8],
    from: SocketAddr,
    now_us: u64,
    scratch: &mut Vec<u8>,
) -> Option<(TransportState, u32, bool)> {
    // Expected layout: 20B header + 32B sign_pub + 32B box_pub + 32B eph_pub + 8B client_us + 64B sig = 188B.
    if s.role != Role::Sender || raw.len() != PACKET_HEADER_LEN + 168 {
        return None;
    }
    // Once connected and authenticated AEAD traffic has flowed, ignore plaintext HELLO packets
    // completely so an off-path attacker replaying a captured HELLO can never hijack `peer_addr`.
    if s.state == TransportState::Connected && s.has_seen_aead {
        s.replay_rejects += 1;
        return None;
    }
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

    // Reject older replayed HELLO timestamps; only allow address update if strictly newer or unset.
    if s.last_hello_client_us > 0 && client_us < s.last_hello_client_us {
        s.replay_rejects += 1;
        return None;
    }
    if s.peer_addr.is_some() && s.peer_addr != Some(from) && client_us <= s.last_hello_client_us {
        s.replay_rejects += 1;
        return None;
    }
    s.last_hello_client_us = client_us;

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
    s.peer_addr = Some(from);
    s.cc.set_peer_private_lan(is_private_lan_peer(from));
    s.last_rx_us = now_us;

    // Reply immediately with encrypted HELLO_ACK echoing client_us + sender now_us.
    let mut ack_plain = [0u8; 16];
    ack_plain[0..8].copy_from_slice(&client_us.to_be_bytes());
    ack_plain[8..16].copy_from_slice(&now_us.to_be_bytes());
    let _ = send_sealed(socket, s, PKT_HELLO_ACK, 0, &ack_plain, true, now_us, scratch);
    s.transition_state(TransportState::Connected)
}

fn io_loop(
    socket: UdpSocket,
    shared: Arc<Mutex<SharedState>>,
    callbacks: Arc<dyn EngineCallbacks>,
    running: Arc<AtomicBool>,
) {
    #[cfg(windows)]
    let _timer_period = WinTimerPeriodGuard::acquire();

    let mut recv_buf = [0u8; MAX_DATAGRAM_BYTES + 64];
    let mut plain_buf = Vec::with_capacity(MAX_PLAINTEXT_BYTES);
    let mut wire_buf = Vec::with_capacity(MAX_DATAGRAM_BYTES);
    let mut body_buf = Vec::with_capacity(MAX_PLAINTEXT_BYTES);

    while running.load(Ordering::Relaxed) {
        let mut did_work = false;

        // 1. Drain all ready incoming UDP datagrams (up to 64 per cycle for low latency).
        for _ in 0..64 {
            match socket.recv_from(&mut recv_buf) {
                Ok((len, from)) => {
                    // Self-wakeup 1-byte sentinel used to break `poll`/`select` immediately.
                    if len == 1 && recv_buf[0] == 0 {
                        did_work = true;
                        continue;
                    }
                    did_work = true;
                    let raw = &recv_buf[..len];
                    let mut state_event = None;
                    let mut assembled_videos = Vec::new();
                    let mut delivered_pointer = None;
                    let mut delivered_inputs: Vec<ReliableInputEvent> = Vec::new();
                    let mut delivered_cursor = None;
                    let mut delivered_audio = None;
                    let mut delivered_controls: Vec<Vec<u8>> = Vec::new();
                    let mut emit_advice = None;

                    {
                        let Ok(mut s) = shared.lock() else { break };
                        let now_us = s.now_us();
                        s.packets_received += 1;
                        s.bytes_received += len as u64;

                        if raw.len() >= PACKET_HEADER_LEN && raw[5] == PKT_HELLO {
                            state_event = handle_incoming_hello(
                                &socket, &mut s, raw, from, now_us, &mut wire_buf,
                            );
                        } else if let Some(cipher) = s.cipher.as_mut() {
                            match cipher.open_into(raw, &mut plain_buf) {
                                Ok(hdr) => {
                                    // Authenticated peer roaming: update peer address ONLY after Poly1305 succeeds.
                                    s.peer_addr = Some(from);
                                    s.cc.set_peer_private_lan(is_private_lan_peer(from));
                                    if s.state == TransportState::Connected {
                                        s.has_seen_aead = true;
                                    }
                                    s.last_rx_us = now_us;
                                    if s.state == TransportState::Connected {
                                        s.record_authenticated_rx_seq(hdr.packet_seq);
                                    }

                                    match hdr.pkt_type {
                                        PKT_HELLO_ACK if plain_buf.len() >= 16 => {
                                            let echoed_us = u64::from_be_bytes(
                                                plain_buf[0..8].try_into().unwrap(),
                                            );
                                            let rtt_us = now_us.saturating_sub(echoed_us);
                                            s.cc.on_handshake_rtt(rtt_us, now_us);
                                            s.hello_packet_bytes = None;
                                            // Reset loss baseline at Connected so handshake hole-punch probes never look like loss.
                                            s.rx_window_initialized = true;
                                            s.rx_window_base_seq = hdr.packet_seq;
                                            s.rx_window_max_seq = hdr.packet_seq;
                                            s.rx_window_unique = 0;
                                            state_event = s.transition_state(TransportState::Connected);
                                        }
                                        PKT_VIDEO_SHARD => {
                                            if let Some(shard) = VideoShard::decode(&plain_buf) {
                                                s.last_shard_send_us = shard.send_us;
                                                s.last_shard_recv_us = now_us;
                                                s.has_fresh_shard_sample = true;
                                                s.recv_acked_bytes += len as u64;
                                                if let Some(frame) =
                                                    s.reassembler.on_shard(shard, now_us)
                                                {
                                                    s.frames_received += 1;
                                                    assembled_videos.push(frame);
                                                    // Drain all chained frames unblocked by repairing a predecessor!
                                                    while let Some(next) = s.reassembler.take_ready()
                                                    {
                                                        s.frames_received += 1;
                                                        assembled_videos.push(next);
                                                    }
                                                }
                                            }
                                        }
                                        PKT_FEEDBACK => {
                                            if let Some(fb) = FeedbackWire::decode(&plain_buf) {
                                                if fb.echoed_send_us > 0 {
                                                    s.cc.on_feedback(NetworkFeedback {
                                                        now_us,
                                                        echoed_send_us: fb.echoed_send_us,
                                                        recv_now_us: fb.recv_now_us,
                                                        acked_bytes_total: fb.acked_bytes_total,
                                                        lost_packets: fb.lost_packets,
                                                        received_packets: fb.received_packets,
                                                    });
                                                } else if fb.received_packets > 0
                                                    || fb.lost_packets > 0
                                                {
                                                    s.cc.on_loss_only(
                                                        fb.lost_packets,
                                                        fb.received_packets,
                                                    );
                                                }
                                                if fb.last_decoded_frame > 0 {
                                                    s.ltr.on_frame_decoded_ack(
                                                        fb.last_decoded_frame,
                                                        fb.last_acked_ltr_token,
                                                    );
                                                }
                                                s.queue_nack_retransmits(&fb.nacks, now_us);
                                                emit_advice = Some(s.encoder_advice(50));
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
                                            s.ltr.on_recovery_request(last_good, last_ltr, reason);
                                            emit_advice = Some(s.encoder_advice(100));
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
                                                let is_mic = plain_buf[0];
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
                                                    let stream_is_mic = is_mic != 0;
                                                    let dir_idx = usize::from(stream_is_mic);
                                                    let prev_highest = s.audio_rx_highest_seq[dir_idx];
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
                                                            s.audio_rx_highest_seq[dir_idx] = audio_seq;
                                                        }
                                                        let highest_seq =
                                                            s.audio_rx_highest_seq[dir_idx];
                                                        s.audio_rx_pending.retain(|&(m, seq), entry| {
                                                            if now_us.saturating_sub(entry.first_arrived_us)
                                                                > AUDIO_REASSEMBLY_TIMEOUT_US
                                                            {
                                                                return false;
                                                            }
                                                            if m == stream_is_mic {
                                                                let diff =
                                                                    highest_seq.wrapping_sub(seq);
                                                                if diff > 4 && diff < 0x8000_0000 {
                                                                    return false;
                                                                }
                                                            }
                                                            true
                                                        });
                                                        let key = (stream_is_mic, audio_seq);
                                                        if !s.audio_rx_pending.contains_key(&key)
                                                            && s.audio_rx_pending.len() >= 8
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
                                                                delivered_audio = Some((is_mic, full));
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
                                                && !s.candidate_addrs.contains(&from)
                                            {
                                                // Sender hole-punch reached us through NAT: include its reflexive address.
                                                s.candidate_addrs.push(from);
                                                s.last_hello_tx_us = 0;
                                            }
                                            if is_reply {
                                                let rtt_us = now_us.saturating_sub(ts);
                                                s.cc.on_keepalive_rtt(rtt_us);
                                            } else {
                                                let mut pong = [0u8; 9];
                                                pong[0] = 1;
                                                pong[1..9].copy_from_slice(&ts.to_be_bytes());
                                                let _ = send_sealed(
                                                    &socket, &mut s, PKT_KEEPALIVE, 0, &pong, true,
                                                    now_us, &mut wire_buf,
                                                );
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
                    if let Some((is_mic, audio)) = delivered_audio {
                        callbacks.on_audio_packet(is_mic != 0, &audio);
                    }
                    for ctrl in delivered_controls {
                        callbacks.on_control_message(&ctrl);
                    }
                    if let Some(advice) = emit_advice {
                        callbacks.on_encoder_advice(advice);
                    }
                }
                Err(ref e) if e.kind() == ErrorKind::WouldBlock => break,
                Err(_) => break,
            }
        }

        // 2. Outgoing scheduling: handshake, Priority 0 input/acks/feedback, Priority 1 NACKs, Priority 2-3 paced video.
        let mut sleep_us = 4_000u64;
        let mut loop_state_event = None;
        let mut loop_advice = None;
        {
            let Ok(mut s) = shared.lock() else { break };
            let now_us = s.now_us();

            // 2a. Handshake fanout (Receiver 0-RTT HELLO + Sender NAT hole-punch) & timeout.
            if s.state == TransportState::Connecting {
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
                            for addr in s.candidate_addrs.clone() {
                                if let Ok(n) = socket.send_to(&hello, addr) {
                                    s.packets_sent += 1;
                                    s.bytes_sent += n as u64;
                                }
                            }
                            s.last_hello_tx_us = now_us;
                            did_work = true;
                        }
                    }
                } else if s.role == Role::Sender
                    && s.peer_addr.is_none()
                    && !s.candidate_addrs.is_empty()
                    && (s.last_punch_tx_us == 0
                        || now_us.saturating_sub(s.last_punch_tx_us) >= 40_000)
                {
                    // Authenticated NAT hole-punch toward receiver endpoints advertised in NativeAnswerTicket.
                    let mut ping = [0u8; 9];
                    ping[0] = 0;
                    ping[1..9].copy_from_slice(&now_us.to_be_bytes());
                    for addr in s.candidate_addrs.clone() {
                        let _ = send_sealed_to(
                            &socket, &mut s, addr, PKT_KEEPALIVE, 0, &ping, true, now_us,
                            &mut wire_buf,
                        );
                    }
                    s.last_punch_tx_us = now_us;
                    did_work = true;
                }
                if s.handshake_started_us > 0
                    && now_us.saturating_sub(s.handshake_started_us) > s.handshake_timeout_us
                {
                    loop_state_event = s.transition_state(TransportState::Failed);
                }
            }

            if s.state == TransportState::Connected {
                // Disconnect check after 6 seconds of complete silence.
                if s.last_rx_us > 0 && now_us.saturating_sub(s.last_rx_us) > 6_000_000 {
                    loop_state_event = s.transition_state(TransportState::Disconnected);
                } else {
                    // Keepalive ping every 500 ms.
                    if now_us.saturating_sub(s.last_keepalive_tx_us) >= 500_000 {
                        let mut ping = [0u8; 9];
                        ping[0] = 0;
                        ping[1..9].copy_from_slice(&now_us.to_be_bytes());
                        let _ = send_sealed(
                            &socket, &mut s, PKT_KEEPALIVE, 0, &ping, true, now_us, &mut wire_buf,
                        );
                        s.audio_rx_pending.retain(|_, entry| {
                            now_us.saturating_sub(entry.first_arrived_us)
                                <= AUDIO_REASSEMBLY_TIMEOUT_US
                        });
                        s.last_keepalive_tx_us = now_us;
                    }

                    // Priority 0: Compact binary input bundle (Receiver -> Sender).
                    if s.role == Role::Receiver && s.input_tx.should_transmit(now_us) {
                        if s.input_tx.build_bundle(now_us, &mut body_buf) {
                            let _ = send_sealed(
                                &socket,
                                &mut s,
                                PKT_INPUT_BUNDLE,
                                0,
                                &body_buf,
                                true,
                                now_us,
                                &mut wire_buf,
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
                            &mut s,
                            PKT_INPUT_ACK,
                            0,
                            &body_buf,
                            true,
                            now_us,
                            &mut wire_buf,
                        );
                        did_work = true;
                    }

                    // Priority 0: Receiver feedback + NACKs + LTR recovery request.
                    if s.role == Role::Receiver {
                        let rtt_us = s.cc.rtt_us();
                        let (nacks, expired) = s.reassembler.collect_nacks_and_expire(now_us, rtt_us);
                        if expired {
                            let last_good = s.last_decoded_frame;
                            let last_ltr = s.last_acked_ltr_token;
                            s.pending_recovery_req = Some((last_good, last_ltr, RECOVERY_EXPIRED));
                        }
                        if let Some((last_good, last_ltr, reason)) = s.pending_recovery_req.take() {
                            let mut rec = [0u8; 9];
                            rec[0..4].copy_from_slice(&last_good.to_be_bytes());
                            rec[4..8].copy_from_slice(&last_ltr.to_be_bytes());
                            rec[8] = reason;
                            let _ = send_sealed(
                                &socket,
                                &mut s,
                                PKT_RECOVERY_REQ,
                                0,
                                &rec,
                                true,
                                now_us,
                                &mut wire_buf,
                            );
                            did_work = true;
                        }
                        let decode_ack_dirty = s.last_decoded_frame != s.last_fb_decoded_frame
                            || s.last_acked_ltr_token != s.last_fb_ltr_token;
                        let fb_due = !nacks.is_empty()
                            || (decode_ack_dirty && s.last_acked_ltr_token != s.last_fb_ltr_token)
                            || ((s.has_fresh_shard_sample
                                || decode_ack_dirty
                                || s.rx_window_unique > 0)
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
                            let (lost_packets, received_packets) = s.take_rx_loss_window();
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
                                &mut s,
                                PKT_FEEDBACK,
                                0,
                                &body_buf,
                                true,
                                now_us,
                                &mut wire_buf,
                            );
                            did_work = true;
                        }
                    }

                    // Priority 0: Reliable control ACK & chunks (e.g. cursor shape PNGs).
                    if let Some(ack_id) = s.pending_ctrl_ack.take() {
                        let mut ack = [0u8; 9];
                        ack[0] = 1;
                        ack[1..5].copy_from_slice(&ack_id.to_be_bytes());
                        let _ = send_sealed(
                            &socket, &mut s, PKT_CONTROL, 0, &ack, true, now_us, &mut wire_buf,
                        );
                        did_work = true;
                    }
                    let mut ctrl_sends: Vec<(u32, u16, u16, Vec<u8>)> = Vec::new();
                    for chunk in s.ctrl_tx.iter_mut().take(4) {
                        if chunk.last_tx_us == 0 || now_us.saturating_sub(chunk.last_tx_us) >= 25_000
                        {
                            chunk.last_tx_us = now_us;
                            ctrl_sends.push((
                                chunk.msg_id,
                                chunk.chunk_idx,
                                chunk.total_chunks,
                                chunk.payload.clone(),
                            ));
                        }
                    }
                    for (msg_id, idx, total, payload) in ctrl_sends {
                        body_buf.clear();
                        body_buf.push(0);
                        body_buf.extend_from_slice(&msg_id.to_be_bytes());
                        body_buf.extend_from_slice(&idx.to_be_bytes());
                        body_buf.extend_from_slice(&total.to_be_bytes());
                        body_buf.extend_from_slice(&payload);
                        let _ = send_sealed(
                            &socket,
                            &mut s,
                            PKT_CONTROL,
                            0,
                            &body_buf,
                            true,
                            now_us,
                            &mut wire_buf,
                        );
                        did_work = true;
                    }

                    // Priority 1: Paced NACK retransmitted shards (Sender).
                    // Runs ahead of fresh video shards while still respecting the microsecond pacer
                    // so burst retransmissions can never saturate Wi-Fi queues into bufferbloat.
                    if s.role == Role::Sender {
                        for _ in 0..8 {
                            if !s.cc.pacer_ready(now_us) {
                                break;
                            }
                            let Some(mut shard) = s.urgent_shards.pop_front() else { break };
                            shard.send_us = now_us;
                            shard.encode(&mut body_buf);
                            let _ = send_sealed(
                                &socket,
                                &mut s,
                                PKT_VIDEO_SHARD,
                                1,
                                &body_buf,
                                false,
                                now_us,
                                &mut wire_buf,
                            );
                            did_work = true;
                        }

                        // Expire any overdue frames in pacing queue before sending.
                        let mut expired_frame = false;
                        while let Some(front) = s.paced_shards.front() {
                            if now_us > front.deadline_us {
                                if let Some(drop_item) = s.paced_shards.pop_front() {
                                    s.paced_bytes = s
                                        .paced_bytes
                                        .saturating_sub(drop_item.shard.payload.len() + 64);
                                    expired_frame = true;
                                }
                            } else {
                                break;
                            }
                        }
                        if expired_frame {
                            let last_f = s.last_encoded_frame_id;
                            s.ltr.on_recovery_request(last_f, 0, RECOVERY_EXPIRED);
                            loop_advice = Some(s.encoder_advice(100));
                        }

                        // Priority 2-3: Microsecond-paced video data & FEC parity shards.
                        for _ in 0..16 {
                            if !s.cc.pacer_ready(now_us) {
                                break;
                            }
                            let Some(mut item) = s.paced_shards.pop_front() else { break };
                            s.paced_bytes =
                                s.paced_bytes.saturating_sub(item.shard.payload.len() + 64);
                            item.shard.send_us = now_us;
                            if !item.is_parity {
                                if let Some((_, cached)) = s
                                    .retransmit_cache
                                    .iter_mut()
                                    .rev()
                                    .find(|(fid, _)| *fid == item.shard.meta.frame_id)
                                {
                                    if let Some(entry) = cached
                                        .shards
                                        .get_mut(&(item.shard.stripe_id, item.shard.shard_in_stripe))
                                    {
                                        if entry.first_tx_us == 0 {
                                            entry.first_tx_us = now_us.max(1);
                                        }
                                    }
                                }
                            }
                            item.shard.encode(&mut body_buf);
                            let flags = if item.is_parity { 2 } else { 0 };
                            let _ = send_sealed(
                                &socket,
                                &mut s,
                                PKT_VIDEO_SHARD,
                                flags,
                                &body_buf,
                                false,
                                now_us,
                                &mut wire_buf,
                            );
                            did_work = true;
                        }
                        let has_inflight = !s.paced_shards.is_empty() || !s.urgent_shards.is_empty();
                        s.cc.on_feedback_timeout(now_us, has_inflight);

                        if has_inflight {
                            let wait = s.cc.next_pace_us().saturating_sub(now_us);
                            sleep_us = wait.clamp(50, 1_000);
                        }
                    }

                    // Priority 4: Audio packets (single datagram for Opus <=1195B, or MTU-safe
                    // multi-fragment datagrams for 3848B PCM16 up to 16 KiB).
                    for _ in 0..4 {
                        let Some((is_mic, audio)) = s.audio_tx.pop_front() else { break };
                        if audio.len() + 1 <= MAX_PLAINTEXT_BYTES {
                            body_buf.clear();
                            body_buf.push(is_mic);
                            body_buf.extend_from_slice(&audio);
                            let _ = send_sealed(
                                &socket,
                                &mut s,
                                PKT_AUDIO,
                                0,
                                &body_buf,
                                true,
                                now_us,
                                &mut wire_buf,
                            );
                        } else {
                            let frag_count = audio.len().div_ceil(AUDIO_FRAG_CHUNK);
                            if frag_count > 0 && frag_count <= MAX_AUDIO_FRAGMENTS {
                                s.next_audio_seq = s.next_audio_seq.wrapping_add(1).max(1);
                                let audio_seq = s.next_audio_seq;
                                for (frag_idx, chunk) in audio.chunks(AUDIO_FRAG_CHUNK).enumerate() {
                                    body_buf.clear();
                                    body_buf.push(is_mic);
                                    body_buf.extend_from_slice(&audio_seq.to_be_bytes());
                                    body_buf.push(frag_idx as u8);
                                    body_buf.push(frag_count as u8);
                                    body_buf.extend_from_slice(chunk);
                                    let _ = send_sealed(
                                        &socket,
                                        &mut s,
                                        PKT_AUDIO,
                                        AUDIO_FLAG_FRAGMENTED,
                                        &body_buf,
                                        true,
                                        now_us,
                                        &mut wire_buf,
                                    );
                                }
                            }
                        }
                        did_work = true;
                    }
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
            wait_socket_readable(&socket, sleep_us);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, AtomicUsize};

    struct TestCallbacks {
        connected: AtomicBool,
        frames: Mutex<Vec<(VideoFrameMeta, Vec<u8>)>>,
        pointers: Mutex<Vec<CompactPointerState>>,
        inputs: Mutex<Vec<ReliableInputEvent>>,
        cursors: Mutex<Vec<(u32, u16, u16)>>,
        controls: Mutex<Vec<Vec<u8>>>,
        audio: Mutex<Vec<(bool, Vec<u8>)>>,
        advice_ltr: AtomicU32,
        advice_calls: AtomicUsize,
    }

    impl Default for TestCallbacks {
        fn default() -> Self {
            Self {
                connected: AtomicBool::new(false),
                frames: Mutex::new(Vec::new()),
                pointers: Mutex::new(Vec::new()),
                inputs: Mutex::new(Vec::new()),
                cursors: Mutex::new(Vec::new()),
                controls: Mutex::new(Vec::new()),
                audio: Mutex::new(Vec::new()),
                advice_ltr: AtomicU32::new(0),
                advice_calls: AtomicUsize::new(0),
            }
        }
    }

    impl EngineCallbacks for TestCallbacks {
        fn on_state_changed(&self, state: TransportState, _rtt_us: u32, _is_lan: bool) {
            if state == TransportState::Connected {
                self.connected.store(true, Ordering::SeqCst);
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
        fn on_audio_packet(&self, is_mic: bool, data: &[u8]) {
            self.audio.lock().unwrap().push((is_mic, data.to_vec()));
        }
        fn on_control_message(&self, data: &[u8]) {
            self.controls.lock().unwrap().push(data.to_vec());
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
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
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
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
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
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 350,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 350,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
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
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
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
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                    identity: sender_id.clone(),
                    expected_peer_sign_public: Some(recv_id.sign_public),
                    cc: CcConfig::default(),
                    handshake_timeout_ms: 2000,
                    frame_deadline_ms: 200,
                    supports_hevc: true,
                    supports_yuv444: false,
                    supports_ltr: true,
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
                    identity: recv_id.clone(),
                    expected_peer_sign_public: Some(sender_id.sign_public),
                    cc: CcConfig::default(),
                    handshake_timeout_ms: 2000,
                    frame_deadline_ms: 200,
                    supports_hevc: true,
                    supports_yuv444: false,
                    supports_ltr: true,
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
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 350,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 350,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 60,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 60,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
        assert_eq!(got_recv[0], (false, pcm16_3848));
        assert_eq!(got_recv[1], (false, large_8192));
        assert_eq!(got_recv[2], (false, opus_160));
        let got_sender = sender_cb.audio.lock().unwrap();
        assert_eq!(got_sender[0], (true, mic_1928));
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
                identity: sender_id.clone(),
                expected_peer_sign_public: Some(recv_id.sign_public),
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: false,
                supports_ltr: true,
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
                identity: sender_id,
                expected_peer_sign_public: None,
                cc: CcConfig::default(),
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 200,
                supports_hevc: true,
                supports_yuv444: true,
                supports_ltr: true,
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
            s.retransmit_cache.push_back((1, CachedFrameShards { shards }));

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
}
