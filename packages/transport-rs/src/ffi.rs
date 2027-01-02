use std::ffi::{c_char, c_void, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::slice;
use std::sync::{Arc, Mutex};

use crate::cc::CcConfig;
use crate::crypto::IdentityKeys;
use crate::engine::{
    EncoderAdvice, EngineCallbacks, EngineConfig, Role, TransportEngine, TransportState,
    TransportStats,
};
use crate::protocol::{CompactPointerState, ReliableInputEvent, VideoFrameMeta};
use crate::stream::StreamError;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct LsIdentity {
    pub sign_secret: [u8; 32],
    pub sign_public: [u8; 32],
    pub box_secret: [u8; 32],
    pub box_public: [u8; 32],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct LsTransportConfig {
    pub bind_addr: *const c_char,
    pub advertised_ips: *const c_char,
    pub identity: LsIdentity,
    pub has_identity: u8,
    pub expected_peer_sign_public: [u8; 32],
    pub has_expected_peer: u8,
    pub initial_bitrate_bps: u32,
    pub min_bitrate_bps: u32,
    pub max_bitrate_bps: u32,
    pub handshake_timeout_ms: u32,
    pub frame_deadline_ms: u32,
    pub supports_hevc: u8,
    pub supports_yuv444: u8,
    pub supports_ltr: u8,
    pub stun_servers: *const c_char,
    pub turn_servers_json: *const c_char,
    pub turn_max_kbps: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct LsVideoFrameMeta {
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

#[repr(C)]
#[derive(Clone, Copy)]
pub struct LsEncoderAdvice {
    pub target_bitrate_bps: u32,
    pub keyframe_budget_bytes: u32,
    pub acked_ltr_token: u32,
    pub request_keyframe: u8,
    pub request_ltr_refresh: u8,
    pub has_acked_ltr: u8,
    pub fec_overhead_pct: u8,
    pub admit_frame: u8,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct LsTransportStats {
    pub state: u32,
    pub is_lan: u8,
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
    pub is_relayed: u8,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct LsTransportCallbacks {
    pub on_state_changed: Option<extern "C" fn(u32, u32, u8, *mut c_void)>,
    pub on_video_frame: Option<extern "C" fn(*const LsVideoFrameMeta, *const u8, usize, *mut c_void)>,
    pub on_encoder_advice: Option<extern "C" fn(*const LsEncoderAdvice, *mut c_void)>,
    pub on_pointer_event: Option<
        extern "C" fn(u32, u32, u16, u16, u8, u8, i16, i16, u8, *mut c_void),
    >,
    pub on_input_event: Option<extern "C" fn(u32, u32, u8, *const u8, usize, *mut c_void)>,
    pub on_cursor_event: Option<extern "C" fn(u32, u16, u16, u8, *mut c_void)>,
    pub on_audio_packet: Option<extern "C" fn(u8, *const u8, usize, *mut c_void)>,
    pub on_control_message: Option<extern "C" fn(*const u8, usize, *mut c_void)>,
    pub on_local_candidate: Option<extern "C" fn(*const c_char, usize, *mut c_void)>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct LsStreamCallbacks {
    pub on_stream_data: Option<extern "C" fn(u32, *const u8, usize, *mut c_void)>,
    pub on_stream_closed: Option<extern "C" fn(u32, *const c_char, usize, *mut c_void)>,
    pub on_stream_writable: Option<extern "C" fn(u32, *mut c_void)>,
}

struct FfiCallbacks {
    raw: LsTransportCallbacks,
    user_data: usize,
    stream_cbs: Arc<Mutex<Option<(LsStreamCallbacks, usize)>>>,
}

unsafe impl Send for FfiCallbacks {}
unsafe impl Sync for FfiCallbacks {}

impl EngineCallbacks for FfiCallbacks {
    fn on_state_changed(&self, state: TransportState, rtt_us: u32, is_lan: bool) {
        if let Some(f) = self.raw.on_state_changed {
            f(state as u32, rtt_us, is_lan as u8, self.user_data as *mut c_void);
        }
    }

    fn on_video_frame(&self, meta: VideoFrameMeta, data: &[u8]) {
        if let Some(f) = self.raw.on_video_frame {
            let c_meta = LsVideoFrameMeta {
                frame_id: meta.frame_id,
                ref_frame_id: meta.ref_frame_id,
                ltr_token: meta.ltr_token,
                captured_us: meta.captured_us,
                width: meta.width,
                height: meta.height,
                codec: meta.codec,
                chroma: meta.chroma,
                flags: meta.flags,
                dirty_pct: meta.dirty_pct,
            };
            f(&c_meta, data.as_ptr(), data.len(), self.user_data as *mut c_void);
        }
    }

    fn on_encoder_advice(&self, advice: EncoderAdvice) {
        if let Some(f) = self.raw.on_encoder_advice {
            let c_adv = advice_to_c(advice);
            f(&c_adv, self.user_data as *mut c_void);
        }
    }

    fn on_pointer_event(&self, p: CompactPointerState) {
        if let Some(f) = self.raw.on_pointer_event {
            f(
                p.generation,
                p.seq,
                p.x_u16,
                p.y_u16,
                p.buttons_mask,
                p.mods_mask,
                p.scroll_dx,
                p.scroll_dy,
                p.flags,
                self.user_data as *mut c_void,
            );
        }
    }

    fn on_input_event(&self, ev: &ReliableInputEvent) {
        if let Some(f) = self.raw.on_input_event {
            f(
                ev.generation,
                ev.seq,
                ev.kind,
                ev.payload.as_ptr(),
                ev.payload.len(),
                self.user_data as *mut c_void,
            );
        }
    }

    fn on_cursor_event(&self, seq: u32, x_u16: u16, y_u16: u16, flags: u8) {
        if let Some(f) = self.raw.on_cursor_event {
            f(seq, x_u16, y_u16, flags, self.user_data as *mut c_void);
        }
    }

    fn on_audio_packet(&self, channel: u8, data: &[u8]) {
        if let Some(f) = self.raw.on_audio_packet {
            f(channel, data.as_ptr(), data.len(), self.user_data as *mut c_void);
        }
    }

    fn on_control_message(&self, data: &[u8]) {
        if let Some(f) = self.raw.on_control_message {
            f(data.as_ptr(), data.len(), self.user_data as *mut c_void);
        }
    }

    fn on_local_candidate(&self, json: &str) {
        if let Some(f) = self.raw.on_local_candidate {
            // Pass a NUL-terminated buffer as well as exact UTF-8 byte length so C/Swift/Kotlin
            // callers can safely use either `len` or `CStr`.
            if let Ok(cstr) = std::ffi::CString::new(json) {
                f(cstr.as_ptr(), json.len(), self.user_data as *mut c_void);
            }
        }
    }

    fn on_stream_data(&self, stream_id: u32, data: &[u8]) {
        let snap = self.stream_cbs.lock().ok().and_then(|g| *g);
        if let Some((cbs, udata)) = snap {
            if let Some(f) = cbs.on_stream_data {
                f(stream_id, data.as_ptr(), data.len(), udata as *mut c_void);
            }
        }
    }

    fn on_stream_closed(&self, stream_id: u32, error: Option<&str>) {
        let snap = self.stream_cbs.lock().ok().and_then(|g| *g);
        if let Some((cbs, udata)) = snap {
            if let Some(f) = cbs.on_stream_closed {
                match error {
                    Some(err) if !err.is_empty() => {
                        let cleaned = err.replace('\0', " ");
                        if let Ok(cstr) = std::ffi::CString::new(cleaned.as_str()) {
                            f(
                                stream_id,
                                cstr.as_ptr(),
                                cleaned.len(),
                                udata as *mut c_void,
                            );
                        }
                    }
                    _ => {
                        f(stream_id, std::ptr::null(), 0, udata as *mut c_void);
                    }
                }
            }
        }
    }

    fn on_stream_writable(&self, stream_id: u32) {
        let snap = self.stream_cbs.lock().ok().and_then(|g| *g);
        if let Some((cbs, udata)) = snap {
            if let Some(f) = cbs.on_stream_writable {
                f(stream_id, udata as *mut c_void);
            }
        }
    }
}

pub struct LsTransport {
    engine: TransportEngine,
    stream_cbs: Arc<Mutex<Option<(LsStreamCallbacks, usize)>>>,
}

fn advice_to_c(a: EncoderAdvice) -> LsEncoderAdvice {
    LsEncoderAdvice {
        target_bitrate_bps: a.target_bitrate_bps,
        keyframe_budget_bytes: a.keyframe_budget_bytes,
        acked_ltr_token: a.acked_ltr_token,
        request_keyframe: a.request_keyframe as u8,
        request_ltr_refresh: a.request_ltr_refresh as u8,
        has_acked_ltr: a.has_acked_ltr as u8,
        fec_overhead_pct: a.fec_overhead_pct,
        admit_frame: a.admit_frame as u8,
    }
}

fn stats_to_c(s: TransportStats) -> LsTransportStats {
    LsTransportStats {
        state: s.state,
        is_lan: s.is_lan as u8,
        rtt_us: s.rtt_us,
        min_rtt_us: s.min_rtt_us,
        owd_excess_us: s.owd_excess_us,
        target_bitrate_bps: s.target_bitrate_bps,
        pacing_bitrate_bps: s.pacing_bitrate_bps,
        delivered_bitrate_bps: s.delivered_bitrate_bps,
        fec_overhead_pct: s.fec_overhead_pct,
        random_loss_rate: s.random_loss_rate,
        congestion_loss_rate: s.congestion_loss_rate,
        packets_sent: s.packets_sent,
        packets_received: s.packets_received,
        bytes_sent: s.bytes_sent,
        bytes_received: s.bytes_received,
        frames_sent: s.frames_sent,
        frames_received: s.frames_received,
        fec_recovered_shards: s.fec_recovered_shards,
        nack_retransmits: s.nack_retransmits,
        ltr_recoveries: s.ltr_recoveries,
        keyframe_recoveries: s.keyframe_recoveries,
        replay_rejects: s.replay_rejects,
        auth_rejects: s.auth_rejects,
        is_relayed: s.is_relayed as u8,
    }
}

unsafe fn parse_config(role: Role, cfg_ptr: *const LsTransportConfig) -> EngineConfig {
    let default_cc = CcConfig::default();
    if cfg_ptr.is_null() {
        return EngineConfig {
            role,
            bind_addr: "0.0.0.0:0".to_string(),
            advertised_ips: Vec::new(),
            stun_servers: None,
            turn_servers_json: None,
            turn_max_kbps: 0,
            identity: IdentityKeys::generate(),
            expected_peer_sign_public: None,
            cc: default_cc,
            handshake_timeout_ms: 2500,
            frame_deadline_ms: 400,
            supports_hevc: true,
            supports_yuv444: false,
            supports_ltr: true,
        };
    }
    let cfg = &*cfg_ptr;
    let bind_addr = if cfg.bind_addr.is_null() {
        "0.0.0.0:0".to_string()
    } else {
        CStr::from_ptr(cfg.bind_addr)
            .to_str()
            .unwrap_or("0.0.0.0:0")
            .to_string()
    };
    let advertised_ips = if cfg.advertised_ips.is_null() {
        Vec::new()
    } else {
        CStr::from_ptr(cfg.advertised_ips)
            .to_str()
            .unwrap_or("")
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    };
    let identity = if cfg.has_identity != 0 {
        IdentityKeys::from_secrets(cfg.identity.sign_secret, cfg.identity.box_secret)
    } else {
        IdentityKeys::generate()
    };
    let expected_peer_sign_public = if cfg.has_expected_peer != 0 {
        Some(cfg.expected_peer_sign_public)
    } else {
        None
    };
    let cc = CcConfig {
        initial_bitrate_bps: if cfg.initial_bitrate_bps > 0 {
            cfg.initial_bitrate_bps
        } else {
            default_cc.initial_bitrate_bps
        },
        min_bitrate_bps: if cfg.min_bitrate_bps > 0 {
            cfg.min_bitrate_bps
        } else {
            default_cc.min_bitrate_bps
        },
        max_bitrate_bps: if cfg.max_bitrate_bps > 0 {
            cfg.max_bitrate_bps
        } else {
            default_cc.max_bitrate_bps
        },
        max_queue_ms: default_cc.max_queue_ms,
    };
    let stun_servers = if cfg.stun_servers.is_null() {
        None
    } else {
        Some(
            CStr::from_ptr(cfg.stun_servers)
                .to_str()
                .unwrap_or("")
                .to_string(),
        )
    };
    let turn_servers_json = if cfg.turn_servers_json.is_null() {
        None
    } else {
        let s = CStr::from_ptr(cfg.turn_servers_json)
            .to_str()
            .unwrap_or("")
            .trim()
            .to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    };
    EngineConfig {
        role,
        bind_addr,
        advertised_ips,
        stun_servers,
        turn_servers_json,
        turn_max_kbps: cfg.turn_max_kbps,
        identity,
        expected_peer_sign_public,
        cc,
        handshake_timeout_ms: cfg.handshake_timeout_ms,
        frame_deadline_ms: cfg.frame_deadline_ms,
        supports_hevc: cfg.supports_hevc != 0,
        supports_yuv444: cfg.supports_yuv444 != 0,
        supports_ltr: cfg.supports_ltr != 0,
    }
}

unsafe fn write_c_string(src: &str, out_buf: *mut c_char, out_cap: usize) -> i32 {
    if out_buf.is_null() || out_cap == 0 {
        return -1;
    }
    let bytes = src.as_bytes();
    if bytes.len() + 1 > out_cap {
        return -2;
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_buf.cast::<u8>(), bytes.len());
    *out_buf.add(bytes.len()) = 0;
    bytes.len() as i32
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_generate_identity(out_identity: *mut LsIdentity) -> i32 {
    if out_identity.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let id = IdentityKeys::generate();
        *out_identity = LsIdentity {
            sign_secret: id.sign_secret,
            sign_public: id.sign_public,
            box_secret: id.box_secret,
            box_public: id.box_public,
        };
        0
    }))
    .unwrap_or(-99)
}

unsafe fn create_with_role(
    role: Role,
    config: *const LsTransportConfig,
    callbacks: *const LsTransportCallbacks,
    user_data: *mut c_void,
) -> *mut LsTransport {
    catch_unwind(AssertUnwindSafe(|| {
        let cfg = parse_config(role, config);
        let cb_raw = if callbacks.is_null() {
            LsTransportCallbacks {
                on_state_changed: None,
                on_video_frame: None,
                on_encoder_advice: None,
                on_pointer_event: None,
                on_input_event: None,
                on_cursor_event: None,
                on_audio_packet: None,
                on_control_message: None,
                on_local_candidate: None,
            }
        } else {
            *callbacks
        };
        let stream_cbs = Arc::new(Mutex::new(None));
        let cbs = Arc::new(FfiCallbacks {
            raw: cb_raw,
            user_data: user_data as usize,
            stream_cbs: Arc::clone(&stream_cbs),
        });
        match TransportEngine::start(cfg, cbs) {
            Ok(engine) => Box::into_raw(Box::new(LsTransport { engine, stream_cbs })),
            Err(_) => std::ptr::null_mut(),
        }
    }))
    .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_create_sender(
    config: *const LsTransportConfig,
    callbacks: *const LsTransportCallbacks,
    user_data: *mut c_void,
) -> *mut LsTransport {
    create_with_role(Role::Sender, config, callbacks, user_data)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_create_receiver(
    config: *const LsTransportConfig,
    callbacks: *const LsTransportCallbacks,
    user_data: *mut c_void,
) -> *mut LsTransport {
    create_with_role(Role::Receiver, config, callbacks, user_data)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_local_port(handle: *const LsTransport) -> u16 {
    if handle.is_null() {
        return 0;
    }
    catch_unwind(AssertUnwindSafe(|| (*handle).engine.local_port())).unwrap_or(0)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_sender_local_offer_json(
    handle: *const LsTransport,
    out_buf: *mut c_char,
    out_cap: usize,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| match (*handle).engine.sender_local_offer_json() {
        Ok(json) => write_c_string(&json, out_buf, out_cap),
        Err(_) => -3,
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_sender_accept_answer_json(
    handle: *mut LsTransport,
    json_utf8: *const c_char,
    json_len: usize,
) -> i32 {
    if handle.is_null() || json_utf8.is_null() || json_len == 0 {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let bytes = slice::from_raw_parts(json_utf8.cast::<u8>(), json_len);
        let Ok(text) = std::str::from_utf8(bytes) else { return -2 };
        match (*handle).engine.sender_accept_answer_json(text) {
            Ok(()) => 0,
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_receiver_connect_offer_json(
    handle: *mut LsTransport,
    offer_json_utf8: *const c_char,
    offer_json_len: usize,
    out_answer_buf: *mut c_char,
    out_answer_cap: usize,
) -> i32 {
    if handle.is_null() || offer_json_utf8.is_null() || offer_json_len == 0 {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let bytes = slice::from_raw_parts(offer_json_utf8.cast::<u8>(), offer_json_len);
        let Ok(text) = std::str::from_utf8(bytes) else { return -2 };
        match (*handle).engine.receiver_connect_offer_json(text) {
            Ok(answer) => write_c_string(&answer, out_answer_buf, out_answer_cap),
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_query_encoder_advice(
    handle: *mut LsTransport,
    dirty_pct: u8,
    out_advice: *mut LsEncoderAdvice,
) -> i32 {
    if handle.is_null() || out_advice.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| match (*handle).engine.query_encoder_advice(dirty_pct) {
        Ok(adv) => {
            *out_advice = advice_to_c(adv);
            0
        }
        Err(_) => -3,
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_send_video_frame(
    handle: *mut LsTransport,
    meta: *const LsVideoFrameMeta,
    data: *const u8,
    len: usize,
    out_frame_id: *mut u32,
) -> i32 {
    if handle.is_null() || meta.is_null() || data.is_null() || len == 0 {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let m = &*meta;
        let bytes = slice::from_raw_parts(data, len);
        let rmeta = VideoFrameMeta {
            frame_id: m.frame_id,
            ref_frame_id: m.ref_frame_id,
            ltr_token: m.ltr_token,
            captured_us: m.captured_us,
            width: m.width,
            height: m.height,
            codec: m.codec,
            chroma: m.chroma,
            flags: m.flags,
            dirty_pct: m.dirty_pct,
        };
        match (*handle).engine.send_video_frame(rmeta, bytes) {
            Ok(fid) => {
                if !out_frame_id.is_null() {
                    *out_frame_id = fid;
                }
                0
            }
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_notify_frame_decoded(
    handle: *mut LsTransport,
    frame_id: u32,
    ltr_token: u32,
    decode_ok: u8,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        match (*handle)
            .engine
            .notify_frame_decoded_status(frame_id, ltr_token, decode_ok)
        {
            Ok(()) => 0,
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_send_pointer(
    handle: *mut LsTransport,
    generation: u32,
    x_u16: u16,
    y_u16: u16,
    buttons_mask: u8,
    mods_mask: u8,
    scroll_dx: i16,
    scroll_dy: i16,
    flags: u8,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        match (*handle).engine.send_pointer(
            generation,
            x_u16,
            y_u16,
            buttons_mask,
            mods_mask,
            scroll_dx,
            scroll_dy,
            flags,
        ) {
            Ok(()) => 0,
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_send_input_event(
    handle: *mut LsTransport,
    generation: u32,
    kind: u8,
    payload: *const u8,
    len: usize,
) -> i32 {
    if handle.is_null() || (len > 0 && payload.is_null()) {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let bytes = if len == 0 {
            Vec::new()
        } else {
            slice::from_raw_parts(payload, len).to_vec()
        };
        match (*handle).engine.send_input_event(generation, kind, bytes) {
            Ok(()) => 0,
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_send_cursor(
    handle: *mut LsTransport,
    seq: u32,
    x_u16: u16,
    y_u16: u16,
    flags: u8,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        match (*handle).engine.send_cursor(seq, x_u16, y_u16, flags) {
            Ok(()) => 0,
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

/// `is_mic` carries the 4-channel `stream_channel` (`0=desktop`, `1=virtual_mic`, `2=live_ai`, `3=live_mic`).
#[no_mangle]
pub unsafe extern "C" fn ls_transport_send_audio(
    handle: *mut LsTransport,
    is_mic: u8,
    data: *const u8,
    len: usize,
) -> i32 {
    if handle.is_null() || data.is_null() || len == 0 {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let bytes = slice::from_raw_parts(data, len).to_vec();
        match (*handle).engine.send_audio(is_mic, bytes) {
            Ok(()) => 0,
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_send_control(
    handle: *mut LsTransport,
    data: *const u8,
    len: usize,
) -> i32 {
    if handle.is_null() || data.is_null() || len == 0 {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let bytes = slice::from_raw_parts(data, len);
        match (*handle).engine.send_control(bytes) {
            Ok(()) => 0,
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_set_input_generation(
    handle: *mut LsTransport,
    generation: u32,
    enabled: u8,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        match (*handle)
            .engine
            .set_input_generation(generation, enabled != 0)
        {
            Ok(()) => 0,
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_reset_recovery(handle: *mut LsTransport) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| match (*handle).engine.reset_recovery() {
        Ok(()) => 0,
        Err(_) => -3,
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_get_stats(
    handle: *const LsTransport,
    out_stats: *mut LsTransportStats,
) -> i32 {
    if handle.is_null() || out_stats.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| match (*handle).engine.stats() {
        Ok(st) => {
            *out_stats = stats_to_c(st);
            0
        }
        Err(_) => -3,
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_active_peer_addr(
    handle: *const LsTransport,
    out_buf: *mut c_char,
    out_cap: usize,
) -> i32 {
    if handle.is_null() || out_buf.is_null() || out_cap == 0 {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| match (*handle).engine.active_peer_addr() {
        Some(addr) => write_c_string(&addr, out_buf, out_cap),
        None => {
            *out_buf = 0;
            0
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_enable_relay_fast_start(handle: *mut LsTransport) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        match (*handle).engine.enable_relay_fast_start() {
            Ok(()) => 0,
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_reprobe_direct(handle: *mut LsTransport) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| match (*handle).engine.reprobe_direct() {
        Ok(()) => 0,
        Err(_) => -3,
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_add_remote_candidate_json(
    handle: *mut LsTransport,
    json_utf8: *const c_char,
    json_len: usize,
) -> i32 {
    if handle.is_null() || json_utf8.is_null() || json_len == 0 {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let bytes = slice::from_raw_parts(json_utf8.cast::<u8>(), json_len);
        let Ok(text) = std::str::from_utf8(bytes) else { return -2 };
        match (*handle).engine.add_remote_candidate_json(text) {
            Ok(()) => 0,
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_set_stream_callbacks(
    handle: *mut LsTransport,
    callbacks: *const LsStreamCallbacks,
    user_data: *mut c_void,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let mut guard = match (*handle).stream_cbs.lock() {
            Ok(g) => g,
            Err(_) => return -3,
        };
        if callbacks.is_null() {
            *guard = None;
        } else {
            *guard = Some((*callbacks, user_data as usize));
        }
        0
    }))
    .unwrap_or(-99)
}

fn map_stream_err(err: StreamError) -> i32 {
    match err {
        StreamError::InvalidStreamId | StreamError::ErrorTooLong | StreamError::MalformedPacket => -1,
        StreamError::AlreadyExists => -2,
        StreamError::StreamClosed => -3,
        StreamError::BufferFull => -4,
    }
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_stream_open(
    handle: *mut LsTransport,
    requested_stream_id: u32,
    out_stream_id: *mut u32,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        match (*handle).engine.stream_open(requested_stream_id) {
            Ok(id) => {
                if !out_stream_id.is_null() {
                    *out_stream_id = id;
                }
                0
            }
            Err(e) => map_stream_err(e),
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_stream_write(
    handle: *mut LsTransport,
    stream_id: u32,
    data: *const u8,
    len: usize,
) -> i32 {
    if handle.is_null() || stream_id == 0 || (len > 0 && data.is_null()) {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let bytes = if len == 0 {
            &[][..]
        } else {
            slice::from_raw_parts(data, len)
        };
        match (*handle).engine.stream_write(stream_id, bytes) {
            Ok(()) => 0,
            Err(e) => map_stream_err(e),
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_stream_close(
    handle: *mut LsTransport,
    stream_id: u32,
    error_utf8: *const c_char,
    error_len: usize,
) -> i32 {
    if handle.is_null() || stream_id == 0 || (error_len > 0 && error_utf8.is_null()) {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let err_opt = if error_utf8.is_null() || error_len == 0 {
            None
        } else {
            let bytes = slice::from_raw_parts(error_utf8.cast::<u8>(), error_len);
            let Ok(s) = std::str::from_utf8(bytes) else {
                return -2;
            };
            Some(s)
        };
        match (*handle).engine.stream_close(stream_id, err_opt) {
            Ok(()) => 0,
            Err(e) => map_stream_err(e),
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_stream_is_backed_up(
    handle: *const LsTransport,
    stream_id: u32,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    catch_unwind(AssertUnwindSafe(|| {
        match (*handle).engine.stream_is_backed_up(stream_id) {
            Ok(backed_up) => i32::from(backed_up),
            Err(_) => -3,
        }
    }))
    .unwrap_or(-99)
}

#[no_mangle]
pub unsafe extern "C" fn ls_transport_destroy(handle: *mut LsTransport) {
    if handle.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| {
        drop(Box::from_raw(handle));
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::net::UdpSocket;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    struct FfiCtx {
        connected: AtomicBool,
        frames: AtomicUsize,
        pointers: AtomicUsize,
        audio_channels: std::sync::Mutex<Vec<u8>>,
    }

    extern "C" fn on_audio(channel: u8, _data: *const u8, len: usize, user: *mut c_void) {
        if len > 0 {
            let ctx = unsafe { &*(user as *const FfiCtx) };
            ctx.audio_channels.lock().unwrap().push(channel);
        }
    }

    extern "C" fn on_state(state: u32, _rtt: u32, _lan: u8, user: *mut c_void) {
        if state == TransportState::Connected as u32 {
            let ctx = unsafe { &*(user as *const FfiCtx) };
            ctx.connected.store(true, Ordering::SeqCst);
        }
    }

    extern "C" fn on_frame(_meta: *const LsVideoFrameMeta, _data: *const u8, len: usize, user: *mut c_void) {
        if len > 0 {
            let ctx = unsafe { &*(user as *const FfiCtx) };
            ctx.frames.fetch_add(1, Ordering::SeqCst);
        }
    }

    extern "C" fn on_ptr(
        _gen: u32,
        _seq: u32,
        _x: u16,
        _y: u16,
        _btn: u8,
        _mods: u8,
        _dx: i16,
        _dy: i16,
        _flags: u8,
        user: *mut c_void,
    ) {
        let ctx = unsafe { &*(user as *const FfiCtx) };
        ctx.pointers.fetch_add(1, Ordering::SeqCst);
    }

    #[test]
    fn c_abi_end_to_end_and_attacker_spoof_rejection() {
        unsafe {
            assert_eq!(ls_transport_generate_identity(std::ptr::null_mut()), -1);
            ls_transport_destroy(std::ptr::null_mut());

            let mut sender_id = LsIdentity {
                sign_secret: [0; 32],
                sign_public: [0; 32],
                box_secret: [0; 32],
                box_public: [0; 32],
            };
            let mut recv_id = sender_id;
            assert_eq!(ls_transport_generate_identity(&mut sender_id), 0);
            assert_eq!(ls_transport_generate_identity(&mut recv_id), 0);

            let bind = CString::new("127.0.0.1:0").unwrap();
            let ips = CString::new("127.0.0.1").unwrap();
            let s_cfg = LsTransportConfig {
                bind_addr: bind.as_ptr(),
                advertised_ips: ips.as_ptr(),
                identity: sender_id,
                has_identity: 1,
                expected_peer_sign_public: recv_id.sign_public,
                has_expected_peer: 1,
                initial_bitrate_bps: 16_000_000,
                min_bitrate_bps: 300_000,
                max_bitrate_bps: 50_000_000,
                handshake_timeout_ms: 2000,
                frame_deadline_ms: 150,
                supports_hevc: 1,
                supports_yuv444: 1,
                supports_ltr: 1,
                stun_servers: std::ptr::null(),
                turn_servers_json: std::ptr::null(),
                turn_max_kbps: 0,
            };
            let r_cfg = LsTransportConfig {
                identity: recv_id,
                expected_peer_sign_public: sender_id.sign_public,
                ..s_cfg
            };

            let s_ctx = Box::new(FfiCtx {
                connected: AtomicBool::new(false),
                frames: AtomicUsize::new(0),
                pointers: AtomicUsize::new(0),
                audio_channels: std::sync::Mutex::new(Vec::new()),
            });
            let r_ctx = Box::new(FfiCtx {
                connected: AtomicBool::new(false),
                frames: AtomicUsize::new(0),
                pointers: AtomicUsize::new(0),
                audio_channels: std::sync::Mutex::new(Vec::new()),
            });
            let cbs = LsTransportCallbacks {
                on_state_changed: Some(on_state),
                on_video_frame: Some(on_frame),
                on_encoder_advice: None,
                on_pointer_event: Some(on_ptr),
                on_input_event: None,
                on_cursor_event: None,
                on_audio_packet: Some(on_audio),
                on_control_message: None,
                on_local_candidate: None,
            };

            let sender = ls_transport_create_sender(
                &s_cfg,
                &cbs,
                (&*s_ctx as *const FfiCtx) as *mut c_void,
            );
            let receiver = ls_transport_create_receiver(
                &r_cfg,
                &cbs,
                (&*r_ctx as *const FfiCtx) as *mut c_void,
            );
            assert!(!sender.is_null() && !receiver.is_null());
            let sender_port = ls_transport_local_port(sender);
            assert!(sender_port > 0);

            let mut offer_buf = [0 as c_char; 2048];
            let offer_len =
                ls_transport_sender_local_offer_json(sender, offer_buf.as_mut_ptr(), offer_buf.len());
            assert!(offer_len > 20);

            let mut ans_buf = [0 as c_char; 2048];
            let ans_len = ls_transport_receiver_connect_offer_json(
                receiver,
                offer_buf.as_ptr(),
                offer_len as usize,
                ans_buf.as_mut_ptr(),
                ans_buf.len(),
            );
            assert!(ans_len > 20);
            assert_eq!(
                ls_transport_sender_accept_answer_json(sender, ans_buf.as_ptr(), ans_len as usize),
                0
            );

            let t0 = Instant::now();
            while !(s_ctx.connected.load(Ordering::SeqCst)
                && r_ctx.connected.load(Ordering::SeqCst))
            {
                assert!(t0.elapsed() < Duration::from_secs(2));
                std::thread::sleep(Duration::from_millis(2));
            }

            // Attacker sends spoofed datagram from rogue UDP socket: must increment auth_rejects and NOT hijack peer!
            let rogue = UdpSocket::bind("127.0.0.1:0").unwrap();
            let mut bogus = [0u8; 64];
            bogus[0..4].copy_from_slice(b"LSU2");
            bogus[4] = 1;
            bogus[5] = 0x05;
            let _ = rogue.send_to(&bogus, format!("127.0.0.1:{sender_port}"));

            let meta = LsVideoFrameMeta {
                frame_id: 0,
                ref_frame_id: 0,
                ltr_token: 1,
                captured_us: 100,
                width: 1920,
                height: 1080,
                codec: 2,
                chroma: 1,
                flags: 1,
                dirty_pct: 100,
            };
            let frame_bytes = vec![0xab; 4096];
            let mut assigned_id = 0u32;
            assert_eq!(
                ls_transport_send_video_frame(
                    sender,
                    &meta,
                    frame_bytes.as_ptr(),
                    frame_bytes.len(),
                    &mut assigned_id
                ),
                0
            );
            assert_eq!(assigned_id, 1);
            assert_eq!(
                ls_transport_send_pointer(receiver, 1, 1000, 2000, 0, 0, 0, 0, 1),
                0
            );
            // Verify 4-channel audio preserves exact u8 channel (0, 2 downlink; 1, 3 uplink) across C ABI.
            let audio_pkt = [0x42u8; 64];
            assert_eq!(ls_transport_send_audio(sender, 0, audio_pkt.as_ptr(), audio_pkt.len()), 0);
            assert_eq!(ls_transport_send_audio(sender, 2, audio_pkt.as_ptr(), audio_pkt.len()), 0);
            assert_eq!(ls_transport_send_audio(receiver, 1, audio_pkt.as_ptr(), audio_pkt.len()), 0);
            assert_eq!(ls_transport_send_audio(receiver, 3, audio_pkt.as_ptr(), audio_pkt.len()), 0);

            let wait = Instant::now();
            while r_ctx.frames.load(Ordering::SeqCst) == 0
                || s_ctx.pointers.load(Ordering::SeqCst) == 0
                || r_ctx.audio_channels.lock().unwrap().len() < 2
                || s_ctx.audio_channels.lock().unwrap().len() < 2
            {
                assert!(wait.elapsed() < Duration::from_secs(2));
                std::thread::sleep(Duration::from_millis(3));
            }
            let r_chs = r_ctx.audio_channels.lock().unwrap().clone();
            let s_chs = s_ctx.audio_channels.lock().unwrap().clone();
            assert!(r_chs.contains(&0) && r_chs.contains(&2), "expected channels 0 & 2, got {r_chs:?}");
            assert!(s_chs.contains(&1) && s_chs.contains(&3), "expected channels 1 & 3, got {s_chs:?}");

            let mut stats = std::mem::zeroed::<LsTransportStats>();
            assert_eq!(ls_transport_get_stats(sender, &mut stats), 0);
            assert!(stats.auth_rejects >= 1, "rogue spoofed packet must be rejected");
            assert_eq!(stats.frames_sent, 1);
            assert_eq!(stats.is_relayed, 0);

            // Verify Phase 6A trickle candidate C ABI accepts valid JSON and rejects malformed JSON.
            let cand_ok = b"{\"ip\":\"203.0.113.50\",\"port\":49160,\"relayed\":true}";
            assert_eq!(
                ls_transport_add_remote_candidate_json(
                    sender,
                    cand_ok.as_ptr() as *const c_char,
                    cand_ok.len()
                ),
                0
            );
            let cand_bad = b"not-json";
            assert_ne!(
                ls_transport_add_remote_candidate_json(
                    sender,
                    cand_bad.as_ptr() as *const c_char,
                    cand_bad.len()
                ),
                0
            );

            let mut peer_buf = [0 as c_char; 128];
            let peer_len = ls_transport_active_peer_addr(sender, peer_buf.as_mut_ptr(), peer_buf.len());
            assert!(peer_len > 0);
            let peer_str = CStr::from_ptr(peer_buf.as_ptr()).to_str().unwrap();
            assert!(peer_str.starts_with("127.0.0.1:"), "unexpected peer addr: {peer_str}");

            // Verify full-duplex multiplexed reliable byte streams over real encrypted LSU2 UDP via C ABI.
            #[derive(Default)]
            struct StreamFfiBox {
                data: std::sync::Mutex< std::collections::HashMap<u32, Vec<u8>> >,
                closed: std::sync::Mutex< std::collections::HashMap<u32, Option<String>> >,
            }
            extern "C" fn on_s_data(sid: u32, ptr: *const u8, len: usize, user: *mut c_void) {
                let b = unsafe { &*(user as *const StreamFfiBox) };
                let slice = unsafe { slice::from_raw_parts(ptr, len) };
                b.data.lock().unwrap().entry(sid).or_default().extend_from_slice(slice);
            }
            extern "C" fn on_s_closed(sid: u32, err_ptr: *const c_char, err_len: usize, user: *mut c_void) {
                let b = unsafe { &*(user as *const StreamFfiBox) };
                let err = if err_ptr.is_null() || err_len == 0 {
                    None
                } else {
                    let bytes = unsafe { slice::from_raw_parts(err_ptr.cast::<u8>(), err_len) };
                    Some(std::str::from_utf8(bytes).unwrap().to_string())
                };
                b.closed.lock().unwrap().insert(sid, err);
            }
            let s_stream_box = Box::new(StreamFfiBox::default());
            let r_stream_box = Box::new(StreamFfiBox::default());
            let scbs = LsStreamCallbacks {
                on_stream_data: Some(on_s_data),
                on_stream_closed: Some(on_s_closed),
                on_stream_writable: None,
            };
            assert_eq!(
                ls_transport_set_stream_callbacks(
                    sender,
                    &scbs,
                    (&*s_stream_box as *const StreamFfiBox) as *mut c_void
                ),
                0
            );
            assert_eq!(
                ls_transport_set_stream_callbacks(
                    receiver,
                    &scbs,
                    (&*r_stream_box as *const StreamFfiBox) as *mut c_void
                ),
                0
            );

            let mut down_id = 0u32;
            let mut up_id = 0u32;
            assert_eq!(ls_transport_stream_open(sender, 0, &mut down_id), 0);
            assert_eq!(ls_transport_stream_open(receiver, 0, &mut up_id), 0);
            assert_eq!((down_id, up_id), (1, 2));

            let big_down: Vec<u8> = (0..65_536u32).map(|i| ((i * 29 + 3) & 0xff) as u8).collect();
            let big_up: Vec<u8> = (0..24_576u32).map(|i| ((i * 41 + 9) & 0xff) as u8).collect();
            assert_eq!(
                ls_transport_stream_write(sender, down_id, big_down.as_ptr(), big_down.len()),
                0
            );
            assert_eq!(
                ls_transport_stream_close(sender, down_id, std::ptr::null(), 0),
                0
            );
            let err_msg = b"preview_aborted";
            assert_eq!(
                ls_transport_stream_write(receiver, up_id, big_up.as_ptr(), big_up.len()),
                0
            );
            assert_eq!(
                ls_transport_stream_close(
                    receiver,
                    up_id,
                    err_msg.as_ptr() as *const c_char,
                    err_msg.len()
                ),
                0
            );

            let swait = Instant::now();
            while !r_stream_box.closed.lock().unwrap().contains_key(&down_id)
                || !s_stream_box.closed.lock().unwrap().contains_key(&up_id)
            {
                assert!(swait.elapsed() < Duration::from_secs(3));
                std::thread::sleep(Duration::from_millis(3));
            }
            assert_eq!(
                r_stream_box.data.lock().unwrap().get(&down_id).map(Vec::as_slice),
                Some(big_down.as_slice())
            );
            assert_eq!(r_stream_box.closed.lock().unwrap().get(&down_id), Some(&None));
            assert_eq!(
                s_stream_box.data.lock().unwrap().get(&up_id).map(Vec::as_slice),
                Some(big_up.as_slice())
            );
            assert_eq!(
                s_stream_box.closed.lock().unwrap().get(&up_id),
                Some(&Some("preview_aborted".to_string()))
            );
            assert_eq!(ls_transport_stream_is_backed_up(sender, down_id), 0);

            ls_transport_destroy(sender);
            ls_transport_destroy(receiver);
        }
    }
}
