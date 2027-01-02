//! Direct Rust UDP screen session powered directly by `Arc<TransportEngine>`.
//!
//! Matches `apps/mac/Sources/LinkShell/NativeScreenSender.swift` and
//! `apps/windows/media/src/native_screen_sender.cpp`:
//! - Direct safe Rust `TransportEngine` (no outer mutex blocking RS-FEC or signaling)
//! - Dedicated off-I/O-thread input injector (`InputQueue` + `Condvar` + coalesced moves)
//! - Single-process zero-copy capture -> hardware/zero-delay encode -> `send_video_frame`
//! - On-demand IDR + 2-slot hardware LTR + live zero-restart bitrate + 4:4:4/120fps adaptation
//! - Separate cursor coordinates (`send_cursor`), cursor PNG shapes (`send_control`),
//!   and 48 kHz stereo desktop audio (`send_audio`).

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use linkshell_transport::cc::CcConfig;
use linkshell_transport::crypto::IdentityKeys;
use linkshell_transport::engine::{
    EncoderAdvice, EngineCallbacks, EngineConfig, Role, TransportEngine, TransportState,
};
#[cfg(target_os = "linux")]
use linkshell_transport::protocol::AUDIO_CH_DESKTOP;
use linkshell_transport::protocol::{
    CompactPointerState, ReliableInputEvent, VideoFrameMeta, FRAME_FLAG_KEY,
    FRAME_FLAG_LTR_MARK, FRAME_FLAG_LTR_REFRESH, FRAME_FLAG_YUV444,
};
use serde_json::{json, Value};

use crate::capture::{CaptureSource, CapturedFrame, DisplayInfo};
#[cfg(target_os = "linux")]
use crate::core::H264Profile;
use crate::core::{
    compute_bitrate_ceiling, compute_picture_size, inspect_ice_servers, local_candidate_ips,
    AnnexBCache, ChromaMode, ChromaPolicy, FpsPolicy, FrameRateCapper, LtrTracker,
    RecoveryAction, RecoveryGate, VideoCodec,
};
#[cfg(target_os = "linux")]
use crate::encode::EncodeParams;
use crate::encode::{probe_capabilities, EncodeRequest, VideoEncoder};
use crate::input::{decode_pointer, decode_reliable, InputQueue, NormalizedInput};

pub type EmitFn = Arc<dyn Fn(Value) + Send + Sync>;

/// Factory hooks so unit tests can inject synthetic capture/encoder backends on any OS.
#[cfg(not(target_os = "linux"))]
pub type SessionFactory = ();

#[derive(Clone)]
struct SessionConfig {
    screen: usize,
    display: DisplayInfo,
    max_width: u32,
    max_fps: u32,
    paused: bool,
    want_hevc: bool,
    chroma_pref: String,
    peer_hevc: bool,
    peer_444: bool,
    peer_ltr: bool,
    audio_enabled: bool,
    reinit_needed: bool,
    force_key: bool,
}

struct SharedState {
    viewer_id: Option<String>,
    emit: EmitFn,
    closed: AtomicBool,
    running: AtomicBool,
    connected: AtomicBool,
    paused: AtomicBool,
    last_rtt_us: AtomicU32,
    is_lan: AtomicBool,
    urgent_recovery: AtomicBool,
    path_check_needed: AtomicBool,
    next_frame_id: AtomicU32,
    cursor_seq: AtomicU32,
    cfg: Mutex<SessionConfig>,
    wake_mu: Mutex<u64>,
    wake_cv: Condvar,
    locals: Mutex<(bool, Vec<String>)>,
    relayed_published: Mutex<Option<bool>>,
    last_activity: Mutex<Instant>,
    input_mu: Mutex<(bool, InputQueue)>,
    input_cv: Condvar,
    #[cfg(target_os = "linux")]
    portal_slot: Mutex<Option<(Arc<dyn crate::capture::NativePortalInput>, u32)>>,
}

impl SharedState {
    fn emit_msg(&self, mut msg: Value) {
        if let Some(ref vid) = self.viewer_id {
            msg["v"] = json!(vid);
        }
        (self.emit)(msg);
    }

    fn wake_capture(&self) {
        let mut seq = self.wake_mu.lock().unwrap();
        *seq = seq.wrapping_add(1);
        drop(seq);
        self.wake_cv.notify_all();
    }

    fn record_activity(&self) {
        let mut last = self.last_activity.lock().unwrap();
        if last.elapsed() >= Duration::from_secs(2) {
            *last = Instant::now();
            drop(last);
            self.emit_msg(json!({ "t": "native.activity" }));
        }
    }
}

struct NativeCallbacks {
    shared: Arc<SharedState>,
}

impl EngineCallbacks for NativeCallbacks {
    fn on_state_changed(&self, state: TransportState, rtt_us: u32, is_lan: bool) {
        if self.shared.closed.load(Ordering::SeqCst) {
            return;
        }
        self.shared.last_rtt_us.store(rtt_us, Ordering::Relaxed);
        self.shared.is_lan.store(is_lan, Ordering::Relaxed);

        let name = match state {
            TransportState::Connecting => "connecting",
            TransportState::Connected => "connected",
            TransportState::Disconnected => "disconnected",
            TransportState::Failed => "failed",
            TransportState::Idle => "idle",
        };

        if state == TransportState::Connected {
            {
                let mut cfg = self.shared.cfg.lock().unwrap();
                cfg.force_key = true;
            }
            self.shared.connected.store(true, Ordering::SeqCst);
            self.shared.path_check_needed.store(true, Ordering::SeqCst);
            self.shared.wake_capture();
        } else if matches!(state, TransportState::Failed | TransportState::Disconnected) {
            self.shared.connected.store(false, Ordering::SeqCst);
            self.shared.wake_capture();
        }

        self.shared.emit_msg(json!({
            "t": "native.state",
            "state": name,
            "rttMs": f64::from(rtt_us) / 1000.0,
            "isLan": is_lan,
        }));
    }

    fn on_encoder_advice(&self, advice: EncoderAdvice) {
        if self.shared.closed.load(Ordering::SeqCst) {
            return;
        }
        if advice.request_keyframe || advice.request_ltr_refresh {
            self.shared.urgent_recovery.store(true, Ordering::SeqCst);
            self.shared.wake_capture();
        }
    }

    // Off-I/O-thread enqueue ONLY: never locks stdout or performs syscalls on the UDP thread!
    fn on_pointer_event(&self, p: CompactPointerState) {
        if self.shared.closed.load(Ordering::SeqCst) || self.shared.paused.load(Ordering::SeqCst) {
            return;
        }
        let ev = decode_pointer(p.x_u16, p.y_u16, p.mods_mask, p.scroll_dx, p.scroll_dy, p.flags);
        let mut guard = self.shared.input_mu.lock().unwrap();
        if guard.0 {
            guard.1.push(ev, true);
            drop(guard);
            self.shared.input_cv.notify_one();
        }
    }

    fn on_input_event(&self, ev: &ReliableInputEvent) {
        if self.shared.closed.load(Ordering::SeqCst) || self.shared.paused.load(Ordering::SeqCst) {
            return;
        }
        let Some(norm) = decode_reliable(ev.kind, &ev.payload) else {
            return;
        };
        let mut guard = self.shared.input_mu.lock().unwrap();
        if guard.0 {
            guard.1.push(norm, false);
            drop(guard);
            self.shared.input_cv.notify_one();
        }
    }

    fn on_local_candidate(&self, json_str: &str) {
        if self.shared.closed.load(Ordering::SeqCst) || json_str.is_empty() {
            return;
        }
        let mut locals = self.shared.locals.lock().unwrap();
        if !locals.0 {
            locals.1.push(json_str.to_owned());
            return;
        }
        drop(locals);
        self.shared.emit_msg(json!({ "t": "native.candidate", "candidate": json_str }));
    }
}

pub struct NativeSession {
    shared: Arc<SharedState>,
    transport: Arc<TransportEngine>,
    #[cfg(target_os = "linux")]
    audio: Mutex<Option<crate::audio::PipeWireAudioCapturer>>,
    capture_thread: Option<JoinHandle<()>>,
    input_thread: Option<JoinHandle<()>>,
    stats_thread: Option<JoinHandle<()>>,
}

impl NativeSession {
    pub fn open(
        viewer_id: Option<String>,
        msg: &Value,
        displays: &[DisplayInfo],
        emit: EmitFn,
        custom_pipeline: Option<(Box<dyn CaptureSource>, Box<dyn VideoEncoder>)>,
    ) -> Result<Self, String> {
        let screen = msg["screen"].as_u64().unwrap_or(0) as usize;
        let display = displays
            .iter()
            .find(|d| d.screen == screen)
            .or_else(|| displays.first())
            .cloned()
            .unwrap_or(DisplayInfo {
                screen: 0,
                name: "Linux Display".to_owned(),
                output: None,
                w: 1920,
                h: 1080,
                x: 0,
                y: 0,
                hz: 60,
                main: true,
            });
        let max_width = msg["maxWidth"].as_u64().unwrap_or(1920).clamp(320, 3840) as u32;
        let req_fps = msg["maxFps"].as_u64().unwrap_or(60) as u32;
        let max_fps = match req_fps {
            30 | 60 | 90 | 120 => req_fps,
            _ => 60,
        };
        let want_hevc = msg["codec"].as_str().unwrap_or("hevc") != "h264";
        let chroma_pref = msg["chroma"].as_str().unwrap_or("auto").to_owned();
        let audio_enabled = msg["audio"].as_bool().unwrap_or(false);

        let caps = probe_capabilities();
        let offer_hevc = want_hevc && (caps.hevc || custom_pipeline.as_ref().is_some_and(|(_, e)| e.codec() == VideoCodec::Hevc));
        let offer_444 = caps.yuv444 || custom_pipeline.as_ref().is_some_and(|(_, e)| e.chroma() == ChromaMode::Yuv444);
        let offer_ltr = caps.ltr || custom_pipeline.as_ref().is_some_and(|(_, e)| e.supports_ltr());

        let parsed_ice = inspect_ice_servers(&msg["turnServers"]);
        let turn_max_kbps = msg["relayKbps"].as_u64().unwrap_or(0).min(100_000) as u32;
        let ips = if let Some(explicit) = msg["ips"].as_str().filter(|s| !s.trim().is_empty()) {
            explicit.split(',').map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect()
        } else {
            local_candidate_ips()
        };

        let shared = Arc::new(SharedState {
            viewer_id,
            emit,
            closed: AtomicBool::new(false),
            running: AtomicBool::new(true),
            connected: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            last_rtt_us: AtomicU32::new(20_000),
            is_lan: AtomicBool::new(true),
            urgent_recovery: AtomicBool::new(false),
            path_check_needed: AtomicBool::new(false),
            next_frame_id: AtomicU32::new(1),
            cursor_seq: AtomicU32::new(0),
            cfg: Mutex::new(SessionConfig {
                screen,
                display: display.clone(),
                max_width,
                max_fps,
                paused: false,
                want_hevc: offer_hevc,
                chroma_pref,
                peer_hevc: false,
                peer_444: false,
                peer_ltr: false,
                audio_enabled,
                reinit_needed: true,
                force_key: true,
            }),
            wake_mu: Mutex::new(0),
            wake_cv: Condvar::new(),
            locals: Mutex::new((false, Vec::new())),
            relayed_published: Mutex::new(None),
            last_activity: Mutex::new(Instant::now() - Duration::from_secs(10)),
            input_mu: Mutex::new((true, InputQueue::new(256))),
            input_cv: Condvar::new(),
            #[cfg(target_os = "linux")]
            portal_slot: Mutex::new(None),
        });

        let eng_cfg = EngineConfig {
            role: Role::Sender,
            bind_addr: "0.0.0.0:0".to_owned(),
            advertised_ips: ips,
            stun_servers: parsed_ice.stun_servers,
            turn_servers_json: parsed_ice.turn_servers_json,
            turn_max_kbps,
            identity: IdentityKeys::generate(),
            expected_peer_sign_public: None,
            cc: CcConfig {
                initial_bitrate_bps: 16_000_000,
                min_bitrate_bps: 350_000,
                max_bitrate_bps: 65_000_000,
                max_queue_ms: CcConfig::default().max_queue_ms,
            },
            handshake_timeout_ms: if parsed_ice.has_turn_relay { 6000 } else { 2500 },
            frame_deadline_ms: 400,
            supports_hevc: offer_hevc,
            supports_yuv444: offer_444,
            supports_ltr: offer_ltr,
        };

        let cbs = Arc::new(NativeCallbacks { shared: shared.clone() });
        let transport = Arc::new(
            TransportEngine::start(eng_cfg, cbs)
                .map_err(|e| format!("native UDP transport init failed: {e}"))?,
        );
        if msg["fastRelay"].as_bool().unwrap_or(false) {
            let _ = transport.enable_relay_fast_start();
        }
        let offer_json = transport
            .sender_local_offer_json()
            .map_err(|e| format!("native offer creation failed: {e}"))?;

        shared.emit_msg(json!({
            "t": "native.offer",
            "offer": offer_json,
            "codec": if offer_hevc { "hevc" } else { "h264" },
            "chroma": if offer_444 { "444" } else { "420" },
            "ltr": offer_ltr,
        }));

        // Preserve strict offer-before-candidate ordering.
        let early = {
            let mut locals = shared.locals.lock().unwrap();
            locals.0 = true;
            std::mem::take(&mut locals.1)
        };
        for cand in early {
            shared.emit_msg(json!({ "t": "native.candidate", "candidate": cand }));
        }

        // Start dedicated off-I/O-thread input injector thread.
        let input_shared = shared.clone();
        let initial_display = display.clone();
        let input_thread = thread::Builder::new()
            .name("ls-linux-input".into())
            .spawn(move || input_thread_main(input_shared, initial_display))
            .map_err(|e| e.to_string())?;

        // Start zero-copy capture & in-process encode loop.
        let cap_shared = shared.clone();
        let cap_transport = transport.clone();
        let capture_thread = thread::Builder::new()
            .name("ls-linux-capture".into())
            .spawn(move || capture_thread_main(cap_shared, cap_transport, custom_pipeline))
            .map_err(|e| e.to_string())?;

        // Start stats & path-change monitor thread.
        let stats_shared = shared.clone();
        let stats_transport = transport.clone();
        let stats_thread = thread::Builder::new()
            .name("ls-linux-stats".into())
            .spawn(move || stats_thread_main(stats_shared, stats_transport))
            .map_err(|e| e.to_string())?;

        let session = Self {
            shared,
            transport,
            #[cfg(target_os = "linux")]
            audio: Mutex::new(None),
            capture_thread: Some(capture_thread),
            input_thread: Some(input_thread),
            stats_thread: Some(stats_thread),
        };
        if audio_enabled {
            session.set_audio(true);
        }
        Ok(session)
    }

    pub fn handle_answer(&self, answer_json: &str) {
        if self.shared.closed.load(Ordering::SeqCst) {
            return;
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(answer_json) {
            let mut cfg = self.shared.cfg.lock().unwrap();
            cfg.peer_hevc = parsed["hevc"].as_bool().unwrap_or(false);
            cfg.peer_444 = parsed["yuv444"].as_bool().unwrap_or(false);
            cfg.peer_ltr = parsed["ltr"].as_bool().unwrap_or(false);
            cfg.reinit_needed = true;
            cfg.force_key = true;
        }
        self.shared.wake_capture();
        if self.transport.sender_accept_answer_json(answer_json).is_err() {
            self.shared.emit_msg(json!({
                "t": "native.state",
                "state": "failed",
                "reason": "invalid_native_answer",
            }));
        }
    }

    pub fn handle_candidate(&self, candidate_json: &str) {
        if !self.shared.closed.load(Ordering::SeqCst) && !candidate_json.is_empty() {
            let _ = self.transport.add_remote_candidate_json(candidate_json);
        }
    }

    pub fn handle_reprobe(&self) {
        if !self.shared.closed.load(Ordering::SeqCst) {
            let _ = self.transport.reprobe_direct();
        }
    }

    pub fn handle_configure(&self, msg: &Value, displays: &[DisplayInfo]) {
        if self.shared.closed.load(Ordering::SeqCst) {
            return;
        }
        let req_id = msg["requestId"].as_i64().unwrap_or(-1);
        let req_screen = msg["screen"].as_u64().map(|v| v as usize);
        let req_paused = msg["paused"].as_bool().unwrap_or(false);
        let req_gen = msg["inputGeneration"].as_u64();

        let (applied_screen, out_w, out_h, applied_fps, want_audio) = {
            let mut cfg = self.shared.cfg.lock().unwrap();
            let target_screen = req_screen.unwrap_or(cfg.screen);
            let found = displays
                .iter()
                .find(|d| d.screen == target_screen)
                .cloned()
                .or_else(|| (target_screen == cfg.screen).then(|| cfg.display.clone()));
            let Some(disp) = found else {
                drop(cfg);
                self.shared.emit_msg(json!({
                    "t": "native.configure.error",
                    "requestId": req_id,
                    "message": "所选屏幕不可用",
                }));
                return;
            };
            let req_w = msg["maxWidth"].as_u64().map(|v| (v as u32).clamp(320, 3840)).unwrap_or(cfg.max_width);
            let req_fps = msg["maxFps"].as_u64().map(|v| v as u32).unwrap_or(cfg.max_fps);
            cfg.screen = disp.screen;
            cfg.display = disp.clone();
            cfg.max_width = req_w;
            cfg.max_fps = match req_fps {
                30 | 60 | 90 | 120 => req_fps,
                _ => cfg.max_fps,
            };
            cfg.paused = req_paused;
            cfg.reinit_needed = true;
            cfg.force_key = true;
            let (ow, oh) = compute_picture_size(disp.w, disp.h, cfg.max_width);
            (cfg.screen, ow, oh, cfg.max_fps, cfg.audio_enabled)
        };

        self.shared.paused.store(req_paused, Ordering::SeqCst);
        let _ = self.transport.reset_recovery();
        if let Some(gen) = req_gen {
            let _ = self.transport.set_input_generation(gen as u32, !req_paused);
        }
        if req_paused {
            let mut guard = self.shared.input_mu.lock().unwrap();
            guard.1.push(NormalizedInput::ReleaseAll, false);
            drop(guard);
            self.shared.input_cv.notify_one();
            self.set_audio_runtime(false);
        } else if want_audio {
            self.set_audio_runtime(true);
        }
        self.shared.wake_capture();

        let mut reply = json!({
            "t": "native.configured",
            "requestId": req_id,
            "screen": applied_screen,
            "width": out_w,
            "height": out_h,
            "maxFps": applied_fps,
            "paused": req_paused,
        });
        if let Some(gen) = req_gen {
            reply["generation"] = json!(gen);
        }
        self.shared.emit_msg(reply);
    }

    pub fn set_audio(&self, enabled: bool) {
        {
            let mut cfg = self.shared.cfg.lock().unwrap();
            cfg.audio_enabled = enabled;
        }
        let active = enabled && !self.shared.paused.load(Ordering::SeqCst);
        self.set_audio_runtime(active);
    }

    fn set_audio_runtime(&self, active: bool) {
        #[cfg(target_os = "linux")]
        {
            let mut guard = self.audio.lock().unwrap();
            if active && !self.shared.closed.load(Ordering::SeqCst) {
                if guard.is_none() {
                    let tr = self.transport.clone();
                    let sh = self.shared.clone();
                    if let Ok(cap) = crate::audio::PipeWireAudioCapturer::start(move |pkt| {
                        if sh.connected.load(Ordering::Relaxed) && !sh.paused.load(Ordering::Relaxed) {
                            let _ = tr.send_audio(AUDIO_CH_DESKTOP, pkt);
                        }
                    }) {
                        *guard = Some(cap);
                    }
                }
            } else {
                *guard = None;
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = active;
        }
    }

    pub fn close(&mut self) {
        if self.shared.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.shared.running.store(false, Ordering::SeqCst);
        self.shared.connected.store(false, Ordering::SeqCst);
        self.shared.wake_capture();
        self.set_audio_runtime(false);
        {
            let mut guard = self.shared.input_mu.lock().unwrap();
            guard.0 = false;
            guard.1.clear();
        }
        self.shared.input_cv.notify_all();
        if let Some(t) = self.capture_thread.take() {
            let _ = t.join();
        }
        if let Some(t) = self.stats_thread.take() {
            let _ = t.join();
        }
        if let Some(t) = self.input_thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for NativeSession {
    fn drop(&mut self) {
        self.close();
    }
}

fn input_thread_main(shared: Arc<SharedState>, initial_display: DisplayInfo) {
    #[cfg(target_os = "linux")]
    let mut injector = crate::input_linux::LinuxInputInjector::new(initial_display, None);
    #[cfg(not(target_os = "linux"))]
    let _ = initial_display;

    loop {
        let item = {
            let mut guard = shared.input_mu.lock().unwrap();
            while guard.0 && guard.1.is_empty() {
                guard = shared.input_cv.wait(guard).unwrap();
            }
            if !guard.0 && guard.1.is_empty() {
                break;
            }
            guard.1.pop()
        };
        let Some(queued) = item else { continue };

        #[cfg(target_os = "linux")]
        {
            if let Some(portal) = shared.portal_slot.lock().unwrap().take() {
                let node_id = portal.1;
                injector.set_portal(Some(portal));
                shared.emit_msg(json!({
                    "t": "log",
                    "message": format!("input backend active: portal-remote-desktop (node={node_id})"),
                }));
            }
            let cur_disp = shared.cfg.lock().unwrap().display.clone();
            injector.set_display(cur_disp);
            if let Some(fallback_json) = injector.inject(&queued.event) {
                shared.emit_msg(json!({ "t": "native.input", "event": fallback_json }));
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            shared.emit_msg(json!({ "t": "native.input", "event": queued.event.to_host_json() }));
        }
        shared.record_activity();
    }

    #[cfg(target_os = "linux")]
    injector.release_all();
}

#[allow(unused_variables, unused_mut, unused_assignments)]
fn capture_thread_main(
    shared: Arc<SharedState>,
    transport: Arc<TransportEngine>,
    mut custom: Option<(Box<dyn CaptureSource>, Box<dyn VideoEncoder>)>,
) {
    let mut capturer: Option<Box<dyn CaptureSource>> = None;
    let mut encoder: Option<Box<dyn VideoEncoder>> = None;
    let mut opened_screen: Option<usize> = None;
    let mut enc_dims: (u32, u32) = (0, 0);
    let mut enc_fps: u32 = 0;
    let mut enc_codec = VideoCodec::H264;
    let mut enc_chroma = ChromaMode::Yuv420;

    let custom_mode = custom.is_some();
    if let Some((c, e)) = custom.take() {
        opened_screen = Some(c.display().screen);
        enc_codec = e.codec();
        enc_chroma = e.chroma();
        capturer = Some(c);
        encoder = Some(e);
    }

    let mut recovery = RecoveryGate::new();
    let mut ltr = LtrTracker::new();
    let mut capper = FrameRateCapper::new();
    let mut chroma_policy = ChromaPolicy::new();
    let mut fps_policy = FpsPolicy::new(60);
    let mut annex_b = AnnexBCache::default();
    let mut last_frame: Option<CapturedFrame> = None;
    let started = Instant::now();
    let mut last_cursor_poll = Instant::now();

    let log_fn = |msg: &str| {
        shared.emit_msg(json!({ "t": "log", "message": msg }));
    };

    while shared.running.load(Ordering::SeqCst) {
        let wake_seq = *shared.wake_mu.lock().unwrap();
        let is_paused_or_disconnected =
            shared.paused.load(Ordering::SeqCst) || !shared.connected.load(Ordering::SeqCst);
        if is_paused_or_disconnected {
            let guard = shared.wake_mu.lock().unwrap();
            let _ = shared
                .wake_cv
                .wait_timeout_while(guard, Duration::from_millis(15), |seq| {
                    shared.running.load(Ordering::SeqCst) && *seq == wake_seq
                });
            continue;
        }
        let snap = {
            let mut cfg = shared.cfg.lock().unwrap();
            let s = cfg.clone();
            cfg.reinit_needed = false;
            cfg.force_key = false;
            s
        };
        if snap.paused {
            continue;
        }

        // Open / reopen capturer on display change.
        #[cfg(target_os = "linux")]
        if !custom_mode && (capturer.is_none() || opened_screen != Some(snap.screen)) {
            capturer = None;
            last_frame = None;
            match crate::capture::open_capture(&snap.display, snap.max_fps, &log_fn) {
                Ok(cap) => {
                    shared.cfg.lock().unwrap().display = cap.display().clone();
                    if let Some(p) = cap.portal_input() {
                        *shared.portal_slot.lock().unwrap() = Some(p);
                    }
                    opened_screen = Some(snap.screen);
                    capturer = Some(cap);
                    capper.reset();
                }
                Err(err) => {
                    log_fn(&format!("Linux capture open failed: {err}"));
                    shared.emit_msg(json!({
                        "t": "native.state",
                        "state": "failed",
                        "reason": "capture_failed",
                    }));
                    break;
                }
            }
        }

        let Some(ref mut cap) = capturer else {
            thread::sleep(Duration::from_millis(20));
            continue;
        };

        // Poll separate cursor position & PNG shape at ~60 Hz when not embedded in video.
        if !cap.cursor_embedded() && last_cursor_poll.elapsed() >= Duration::from_millis(16) {
            last_cursor_poll = Instant::now();
            if let Some(cur) = cap.poll_cursor() {
                let x16 = (cur.x.clamp(0.0, 1.0) * 65535.0).round() as u16;
                let y16 = (cur.y.clamp(0.0, 1.0) * 65535.0).round() as u16;
                let seq = shared.cursor_seq.fetch_add(1, Ordering::Relaxed);
                let _ = transport.send_cursor(seq, x16, y16, 0);
                if let Some(shape) = cur.shape {
                    let payload = json!({
                        "t": "shape",
                        "id": shape.id,
                        "png": shape.png_base64,
                        "w": shape.w,
                        "h": shape.h,
                        "hotX": shape.hot_x,
                        "hotY": shape.hot_y,
                        "scale": 1,
                        "displayW": shape.display_w,
                        "displayH": shape.display_h,
                    })
                    .to_string();
                    let _ = transport.send_control(payload.as_bytes());
                }
            }
        }

        let disp = cap.display().clone();
        if disp.w != snap.display.w || disp.h != snap.display.h {
            shared.cfg.lock().unwrap().display = disp.clone();
        }
        let ceiling_fps = snap.max_fps.min(disp.hz.max(30)).clamp(1, 120);
        if enc_fps == 0 || snap.reinit_needed {
            fps_policy.configure(ceiling_fps);
        }
        let target_fps = fps_policy.current_fps().min(ceiling_fps);
        let (out_w, out_h) = compute_picture_size(disp.w, disp.h, snap.max_width);

        let now_us = started.elapsed().as_micros() as u64;
        let urgent_now = snap.force_key || shared.urgent_recovery.load(Ordering::SeqCst);
        if !urgent_now {
            let rem_us = capper.remaining_wait_us(now_us, target_fps);
            if rem_us > 0 {
                let guard = shared.wake_mu.lock().unwrap();
                let _ = shared.wake_cv.wait_timeout_while(
                    guard,
                    Duration::from_micros(rem_us),
                    |seq| {
                        shared.running.load(Ordering::SeqCst)
                            && !shared.urgent_recovery.load(Ordering::SeqCst)
                            && *seq == wake_seq
                    },
                );
                if !shared.running.load(Ordering::SeqCst) {
                    break;
                }
            }
        }

        let wait_ms = (1000 / target_fps.max(1)).clamp(4, 33);
        let fresh_frame = match cap.next_frame(Duration::from_millis(u64::from(wait_ms))) {
            Ok(f) => f,
            Err(err) => {
                log_fn(&format!("Linux capture error: {err}"));
                shared.emit_msg(json!({
                    "t": "native.state",
                    "state": "disconnected",
                    "reason": "capture_failed",
                }));
                break;
            }
        };

        let dirty_pct = fresh_frame.as_ref().map_or(0, |f| f.dirty_pct);
        shared.urgent_recovery.store(false, Ordering::SeqCst);
        let Ok(advice) = transport.query_encoder_advice(dirty_pct) else {
            continue;
        };

        ltr.observe_ack(advice.has_acked_ltr, advice.acked_ltr_token);
        if snap.force_key {
            recovery.request_keyframe();
        }
        let now = Instant::now();
        let rtt_us = shared.last_rtt_us.load(Ordering::Relaxed);
        let can_ltr = encoder.as_ref().is_some_and(|e| e.supports_ltr()) && ltr.can_refresh();
        let mut action = recovery.decide(
            advice.request_keyframe,
            advice.request_ltr_refresh,
            can_ltr,
            now,
            rtt_us,
        );

        let timed_out = fresh_frame.is_none();
        if timed_out && action == RecoveryAction::None {
            continue;
        }
        if !capper.try_consume(started.elapsed().as_micros() as u64, target_fps, action != RecoveryAction::None) {
            if let Some(f) = fresh_frame {
                last_frame = Some(f);
            }
            continue;
        }

        if let Some(f) = fresh_frame {
            last_frame = Some(f);
        }
        if !advice.admit_frame && action == RecoveryAction::None {
            continue;
        }
        let Some(ref active_frame) = last_frame else {
            continue;
        };

        // Determine desired codec & dynamic 4:4:4 <-> 4:2:0 chroma mode.
        let want_codec = if snap.want_hevc && snap.peer_hevc {
            VideoCodec::Hevc
        } else {
            VideoCodec::H264
        };
        let local_444 = probe_capabilities().yuv444;
        let is_lan = shared.is_lan.load(Ordering::Relaxed);
        let desired_chroma = if encoder.is_none() {
            ChromaPolicy::initial_chroma(
                &snap.chroma_pref,
                local_444,
                snap.peer_444,
                out_w,
                out_h,
                target_fps,
                is_lan,
                advice.target_bitrate_bps,
            )
        } else {
            let st = transport.stats().unwrap_or_default();
            chroma_policy.evaluate(
                &snap.chroma_pref,
                local_444,
                snap.peer_444,
                enc_chroma,
                out_w,
                out_h,
                target_fps,
                is_lan,
                advice.target_bitrate_bps,
                st.delivered_bitrate_bps,
                f64::from(st.rtt_us) / 1000.0,
                st.random_loss_rate + st.congestion_loss_rate,
                now,
            )
        };

        #[cfg(target_os = "linux")]
        let need_encoder_reinit = !custom_mode
            && (encoder.is_none()
                || snap.reinit_needed
                || enc_dims != (out_w, out_h)
                || enc_codec != want_codec
                || enc_chroma != desired_chroma);
        #[cfg(not(target_os = "linux"))]
        let need_encoder_reinit = false;

        #[cfg(target_os = "linux")]
        if need_encoder_reinit {
            let ceiling = compute_bitrate_ceiling(out_w, out_h, target_fps, desired_chroma == ChromaMode::Yuv444);
            let init_bps = advice.target_bitrate_bps.clamp(350_000, ceiling);
            let params = EncodeParams {
                width: out_w,
                height: out_h,
                fps: target_fps,
                bitrate_bps: init_bps,
                codec: want_codec,
                chroma: desired_chroma,
                profile: H264Profile::High,
                want_ltr: snap.peer_ltr,
            };
            match crate::encode::create_encoder(&params, &log_fn) {
                Ok(enc) => {
                    enc_dims = (out_w, out_h);
                    enc_fps = target_fps;
                    enc_codec = enc.codec();
                    enc_chroma = enc.chroma();
                    encoder = Some(enc);
                    ltr.reset();
                    annex_b.reset();
                    recovery.reset();
                    action = RecoveryAction::Keyframe;
                }
                Err(err) => {
                    log_fn(&format!("encoder init failed: {err}"));
                    shared.emit_msg(json!({
                        "t": "native.state",
                        "state": "failed",
                        "reason": "encoder_failed",
                    }));
                    break;
                }
            }
        }
        let _ = need_encoder_reinit;

        let Some(ref mut enc) = encoder else {
            continue;
        };

        // Live zero-restart bitrate adaptation straight from transport-rs BBRv2!
        let ceiling = compute_bitrate_ceiling(out_w, out_h, target_fps, enc.chroma() == ChromaMode::Yuv444);
        enc.set_bitrate(advice.target_bitrate_bps.min(ceiling));

        let is_key_req = action == RecoveryAction::Keyframe;
        let is_ltr_refresh = action == RecoveryAction::LtrRefresh && enc.supports_ltr() && ltr.can_refresh();
        let (mark_ltr, mark_slot, ltr_token) = ltr.plan_mark(enc.supports_ltr(), is_key_req);

        let req = EncodeRequest {
            force_key: is_key_req,
            mark_ltr,
            mark_ltr_slot: mark_slot,
            use_ltr_refresh: is_ltr_refresh,
            use_ltr_slot: ltr.confirmed_slot(),
            captured_us: active_frame.captured_us,
        };

        let enc_t0 = Instant::now();
        let raw_bytes = match enc.encode(&active_frame.pixels, &req) {
            Ok(bytes) if !bytes.is_empty() => bytes,
            Ok(_) => continue,
            Err(err) => {
                log_fn(&format!("encode frame failed: {err}"));
                encoder = None;
                continue;
            }
        };
        let enc_ms = enc_t0.elapsed().as_secs_f64() * 1000.0;
        chroma_policy.record_encode_ms(enc_ms);
        fps_policy.observe(enc_ms, advice.target_bitrate_bps, out_w * out_h, Instant::now());

        let (payload, actual_key) = annex_b.process(enc.codec(), raw_bytes);
        if mark_ltr && ltr_token != 0 {
            ltr.record_marked(mark_slot, ltr_token);
        }
        if actual_key || is_ltr_refresh {
            recovery.record_emitted(
                if actual_key { RecoveryAction::Keyframe } else { RecoveryAction::LtrRefresh },
                Instant::now(),
            );
            let mut cfg = shared.cfg.lock().unwrap();
            cfg.force_key = false;
        }

        let mut flags = 0u8;
        if actual_key {
            flags |= FRAME_FLAG_KEY;
        }
        if is_ltr_refresh && !actual_key {
            flags |= FRAME_FLAG_LTR_REFRESH;
        }
        if mark_ltr {
            flags |= FRAME_FLAG_LTR_MARK;
        }
        if enc.chroma() == ChromaMode::Yuv444 {
            flags |= FRAME_FLAG_YUV444;
        }

        let meta = VideoFrameMeta {
            frame_id: shared.next_frame_id.fetch_add(1, Ordering::Relaxed),
            ref_frame_id: 0,
            ltr_token,
            captured_us: active_frame.captured_us,
            width: out_w as u16,
            height: out_h as u16,
            codec: enc.codec().wire_id(),
            chroma: enc.chroma().wire_id(),
            flags,
            dirty_pct: active_frame.dirty_pct,
        };
        let _ = transport.send_video_frame(meta, &payload);
    }
}

fn stats_thread_main(shared: Arc<SharedState>, transport: Arc<TransportEngine>) {
    let mut last_stats = Instant::now() - Duration::from_secs(1);
    while shared.running.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(100));
        if !shared.connected.load(Ordering::Relaxed) {
            continue;
        }
        let check_path = shared.path_check_needed.swap(false, Ordering::SeqCst);
        let emit_stats = last_stats.elapsed() >= Duration::from_secs(1);
        if !check_path && !emit_stats {
            continue;
        }
        let Ok(st) = transport.stats() else {
            continue;
        };
        if st.state != TransportState::Connected as u32 {
            continue;
        }
        let mut pub_rel = shared.relayed_published.lock().unwrap();
        if *pub_rel != Some(st.is_relayed) {
            *pub_rel = Some(st.is_relayed);
            drop(pub_rel);
            shared.emit_msg(json!({ "t": "native.path", "relayed": st.is_relayed }));
        } else {
            drop(pub_rel);
        }
        if emit_stats {
            last_stats = Instant::now();
            let path = if st.is_relayed {
                "turn"
            } else if st.is_lan {
                "lan"
            } else {
                "wan"
            };
            let mut msg = json!({
                "t": "native.stats",
                "rttMs": f64::from(st.rtt_us) / 1000.0,
                "owdExcessMs": f64::from(st.owd_excess_us) / 1000.0,
                "targetKbps": st.target_bitrate_bps / 1000,
                "deliveredKbps": st.delivered_bitrate_bps / 1000,
                "fecPct": st.fec_overhead_pct,
                "ltrRecoveries": st.ltr_recoveries,
                "keyframeRecoveries": st.keyframe_recoveries,
                "nackRetransmits": st.nack_retransmits,
                "fecRecovered": st.fec_recovered_shards,
                "framesSent": st.frames_sent,
                "isLan": st.is_lan,
                "relayed": st.is_relayed,
                "path": path,
            });
            if let Some(peer) = transport.active_peer_addr() {
                msg["peer"] = json!(peer);
            }
            shared.emit_msg(msg);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::FramePixels;
    use crate::core::PixelFormat;
    use linkshell_transport::engine::EngineCallbacks;
    use std::sync::atomic::AtomicUsize;

    struct SyntheticCapture {
        display: DisplayInfo,
        count: u32,
    }
    impl CaptureSource for SyntheticCapture {
        fn backend_name(&self) -> &'static str { "synthetic" }
        fn display(&self) -> &DisplayInfo { &self.display }
        fn cursor_embedded(&self) -> bool { true }
        fn next_frame(&mut self, _timeout: Duration) -> Result<Option<CapturedFrame>, String> {
            self.count += 1;
            thread::sleep(Duration::from_millis(5));
            Ok(Some(CapturedFrame {
                pixels: FramePixels::Cpu {
                    data: vec![0x40; 64 * 64 * 4],
                    width: 64,
                    height: 64,
                    stride: 64 * 4,
                    format: PixelFormat::Bgrx,
                },
                captured_us: u64::from(self.count) * 16_666,
                dirty_pct: 50,
            }))
        }
        fn poll_cursor(&mut self) -> Option<crate::capture::CursorUpdate> { None }
    }

    struct SyntheticEncoder {
        bitrates: Arc<Mutex<Vec<u32>>>,
    }
    impl VideoEncoder for SyntheticEncoder {
        fn name(&self) -> &'static str { "synthetic" }
        fn codec(&self) -> VideoCodec { VideoCodec::H264 }
        fn chroma(&self) -> ChromaMode { ChromaMode::Yuv420 }
        fn supports_ltr(&self) -> bool { true }
        fn is_hardware(&self) -> bool { true }
        fn set_bitrate(&mut self, bps: u32) {
            self.bitrates.lock().unwrap().push(bps);
        }
        fn encode(&mut self, _frame: &FramePixels, req: &EncodeRequest) -> Result<Vec<u8>, String> {
            if req.force_key {
                Ok(vec![0, 0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 0, 1, 0x65, 0x88, 0x84])
            } else {
                Ok(vec![0, 0, 0, 1, 0x41, 0x9a, 0x22, 0x11])
            }
        }
    }

    struct TestRecvCallbacks {
        frames: Arc<AtomicUsize>,
        keys: Arc<AtomicUsize>,
    }
    impl EngineCallbacks for TestRecvCallbacks {
        fn on_video_frame(&self, meta: VideoFrameMeta, data: &[u8]) {
            if !data.is_empty() {
                self.frames.fetch_add(1, Ordering::SeqCst);
                if meta.is_key() {
                    self.keys.fetch_add(1, Ordering::SeqCst);
                }
            }
        }
    }

    #[test]
    fn native_session_streams_end_to_end_over_loopback_udp() {
        let disp = DisplayInfo {
            screen: 0, name: "Test".into(), output: None, w: 640, h: 360, x: 0, y: 0, hz: 60, main: true,
        };
        let emitted: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let emitted_clone = emitted.clone();
        let bitrates = Arc::new(Mutex::new(Vec::new()));
        let open_msg = json!({ "screen": 0, "maxWidth": 640, "maxFps": 60, "ips": "127.0.0.1" });
        let mut session = NativeSession::open(
            Some("v-1".into()),
            &open_msg,
            &[disp.clone()],
            Arc::new(move |m| emitted_clone.lock().unwrap().push(m)),
            Some((
                Box::new(SyntheticCapture { display: disp.clone(), count: 0 }),
                Box::new(SyntheticEncoder { bitrates: bitrates.clone() }),
            )),
        )
        .unwrap();

        let offer = {
            let list = emitted.lock().unwrap();
            list.iter()
                .find(|m| m["t"] == "native.offer")
                .expect("native.offer emitted")
                ["offer"]
                .as_str()
                .unwrap()
                .to_owned()
        };

        let rx_frames = Arc::new(AtomicUsize::new(0));
        let rx_keys = Arc::new(AtomicUsize::new(0));
        let recv_cfg = EngineConfig {
            role: Role::Receiver,
            bind_addr: "127.0.0.1:0".into(),
            advertised_ips: vec!["127.0.0.1".into()],
            stun_servers: Some(String::new()),
            turn_servers_json: None,
            turn_max_kbps: 0,
            identity: IdentityKeys::generate(),
            expected_peer_sign_public: None,
            cc: CcConfig::default(),
            handshake_timeout_ms: 2000,
            frame_deadline_ms: 400,
            supports_hevc: false,
            supports_yuv444: false,
            supports_ltr: true,
        };
        let receiver = TransportEngine::start(
            recv_cfg,
            Arc::new(TestRecvCallbacks { frames: rx_frames.clone(), keys: rx_keys.clone() }),
        )
        .unwrap();
        let answer = receiver.receiver_connect_offer_json(&offer).unwrap();
        session.handle_answer(&answer);

        let t0 = Instant::now();
        while rx_frames.load(Ordering::SeqCst) < 3 {
            assert!(t0.elapsed() < Duration::from_secs(3), "timed out waiting for video frames");
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(rx_keys.load(Ordering::SeqCst), 1, "first frame must be IDR and subsequent frames delta (infinite GOP)");
        assert!(!bitrates.lock().unwrap().is_empty(), "live bitrate must be applied per frame");

        session.handle_configure(&json!({ "requestId": 7, "screen": 0, "maxWidth": 640, "paused": true, "inputGeneration": 2 }), &[disp]);
        let configured = emitted.lock().unwrap().iter().any(|m| m["t"] == "native.configured" && m["requestId"] == 7);
        assert!(configured);
        session.close();
    }
}
