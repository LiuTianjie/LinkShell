//! Zero-delay length-framed Unix domain socket stream session (`stream.open`).
//!
//! Feeds Host's browser WebRTC (`werift`) video track and compatibility stream directly from the
//! same zero-copy Linux capture + in-process NVENC/VA-API/x264 encoder, eliminating:
//! - the 1-frame (16.7 ms) raw Annex-B AUD splitting lag
//! - external GStreamer/FFmpeg process restarts on bitrate change (`stream.set`)
//! - 1-second periodic IDR freezes on WebRTC PLI (`stream.key` emits an instant IDR)
//! - per-event input subprocess forks (`stream.input` routes straight to XTest/Portal/uinput).

use std::io::Write;
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::capture::{CaptureSource, CapturedFrame, DisplayInfo};
#[cfg(target_os = "linux")]
use crate::core::STREAM_RECORD_AUDIO;
use crate::core::{
    compute_picture_size, encode_stream_record, AnnexBCache, ChromaMode, FrameRateCapper,
    H264Profile, VideoCodec, STREAM_RECORD_CURSOR, STREAM_RECORD_SHAPE,
    STREAM_RECORD_VIDEO,
};
#[cfg(target_os = "linux")]
use crate::encode::EncodeParams;
use crate::encode::{EncodeRequest, VideoEncoder};
use crate::input::{InputQueue, NormalizedInput};
use crate::native_session::EmitFn;

#[derive(Clone)]
struct StreamConfig {
    screen: usize,
    display: DisplayInfo,
    width: u32,
    fps: u32,
    bitrate: u32,
    profile: H264Profile,
    paused: bool,
    audio_enabled: bool,
    reinit_needed: bool,
}

struct StreamShared {
    id: String,
    emit: EmitFn,
    running: AtomicBool,
    paused: AtomicBool,
    force_key: AtomicBool,
    generation: AtomicU8,
    cfg: Mutex<StreamConfig>,
    wake_mu: Mutex<u64>,
    wake_cv: Condvar,
    socket: Mutex<Option<UnixStream>>,
    input_mu: Mutex<(bool, InputQueue)>,
    input_cv: Condvar,
    #[cfg(target_os = "linux")]
    portal_slot: Mutex<Option<(Arc<dyn crate::capture::NativePortalInput>, u32)>>,
}

impl StreamShared {
    fn emit_msg(&self, mut msg: Value) {
        msg["v"] = json!(self.id);
        (self.emit)(msg);
    }

    fn wake(&self) {
        let mut seq = self.wake_mu.lock().unwrap();
        *seq = seq.wrapping_add(1);
        drop(seq);
        self.wake_cv.notify_all();
    }

    fn write_record(&self, kind: u8, flags: u8, generation: u8, payload: &[u8]) -> bool {
        let record = encode_stream_record(kind, flags, generation, payload);
        let mut guard = self.socket.lock().unwrap();
        let Some(ref mut sock) = *guard else {
            return false;
        };
        if sock.write_all(&record).is_err() {
            *guard = None;
            return false;
        }
        true
    }
}

pub struct StreamSession {
    shared: Arc<StreamShared>,
    #[cfg(target_os = "linux")]
    audio: Mutex<Option<crate::audio::PipeWireAudioCapturer>>,
    worker: Option<JoinHandle<()>>,
    input_worker: Option<JoinHandle<()>>,
}

impl StreamSession {
    pub fn open(
        id: String,
        msg: &Value,
        displays: &[DisplayInfo],
        emit: EmitFn,
        custom: Option<(Box<dyn CaptureSource>, Box<dyn VideoEncoder>)>,
    ) -> Result<Self, String> {
        let sock_path = msg["socket"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "stream.open missing socket path".to_owned())?;
        let stream = UnixStream::connect(sock_path)
            .map_err(|e| format!("failed to connect stream socket {sock_path}: {e}"))?;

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
        let width = msg["width"].as_u64().unwrap_or(1920).clamp(320, 3840) as u32;
        let fps = msg["fps"].as_u64().unwrap_or(60).clamp(1, 120) as u32;
        let bitrate = msg["bitrate"].as_u64().unwrap_or(8_000_000).clamp(350_000, 30_000_000) as u32;
        let profile = match msg["profile"].as_str().unwrap_or("main") {
            "baseline" => H264Profile::ConstrainedBaseline,
            "high" => H264Profile::High,
            _ => H264Profile::Main,
        };
        let audio_enabled = msg["audio"].as_bool().unwrap_or(false);

        let shared = Arc::new(StreamShared {
            id,
            emit,
            running: AtomicBool::new(true),
            paused: AtomicBool::new(false),
            force_key: AtomicBool::new(true),
            generation: AtomicU8::new(0),
            cfg: Mutex::new(StreamConfig {
                screen,
                display: display.clone(),
                width,
                fps,
                bitrate,
                profile,
                paused: false,
                audio_enabled,
                reinit_needed: true,
            }),
            wake_mu: Mutex::new(0),
            wake_cv: Condvar::new(),
            socket: Mutex::new(Some(stream)),
            input_mu: Mutex::new((true, InputQueue::new(256))),
            input_cv: Condvar::new(),
            #[cfg(target_os = "linux")]
            portal_slot: Mutex::new(None),
        });

        let in_shared = shared.clone();
        let in_disp = display.clone();
        let input_worker = thread::Builder::new()
            .name("ls-stream-input".into())
            .spawn(move || stream_input_loop(in_shared, in_disp))
            .map_err(|e| e.to_string())?;

        let w_shared = shared.clone();
        let worker = thread::Builder::new()
            .name("ls-stream-video".into())
            .spawn(move || stream_video_loop(w_shared, custom))
            .map_err(|e| e.to_string())?;

        let session = Self {
            shared,
            #[cfg(target_os = "linux")]
            audio: Mutex::new(None),
            worker: Some(worker),
            input_worker: Some(input_worker),
        };
        if audio_enabled {
            session.set_audio(true);
        }
        Ok(session)
    }

    /// Updates bitrate (zero-restart!) or dimensions/screen/fps/profile on the running stream.
    pub fn set(&self, msg: &Value, displays: &[DisplayInfo]) {
        let mut cfg = self.shared.cfg.lock().unwrap();
        let mut structural = false;
        if let Some(screen) = msg["screen"].as_u64().map(|v| v as usize) {
            if screen != cfg.screen {
                if let Some(d) = displays.iter().find(|d| d.screen == screen) {
                    cfg.screen = screen;
                    cfg.display = d.clone();
                    structural = true;
                }
            }
        }
        if let Some(w) = msg["width"].as_u64().map(|v| (v as u32).clamp(320, 3840)) {
            if w != cfg.width {
                cfg.width = w;
                structural = true;
            }
        }
        if let Some(fps) = msg["fps"].as_u64().map(|v| (v as u32).clamp(1, 120)) {
            if fps != cfg.fps {
                cfg.fps = fps;
                structural = true;
            }
        }
        if let Some(prof) = msg["profile"].as_str() {
            let next = match prof {
                "baseline" => H264Profile::ConstrainedBaseline,
                "high" => H264Profile::High,
                _ => H264Profile::Main,
            };
            if next != cfg.profile {
                cfg.profile = next;
                structural = true;
            }
        }
        if let Some(bps) = msg["bitrate"].as_u64() {
            cfg.bitrate = bps.clamp(350_000, 30_000_000) as u32;
        }
        if structural {
            cfg.reinit_needed = true;
            self.shared.generation.fetch_add(1, Ordering::SeqCst);
            self.shared.force_key.store(true, Ordering::SeqCst);
        }
        drop(cfg);
        self.shared.wake();
    }

    pub fn request_keyframe(&self) {
        self.shared.force_key.store(true, Ordering::SeqCst);
        self.shared.wake();
    }

    pub fn set_paused(&self, paused: bool) {
        {
            let mut cfg = self.shared.cfg.lock().unwrap();
            cfg.paused = paused;
        }
        self.shared.paused.store(paused, Ordering::SeqCst);
        if paused {
            let mut guard = self.shared.input_mu.lock().unwrap();
            guard.1.push(NormalizedInput::ReleaseAll, false);
            drop(guard);
            self.shared.input_cv.notify_one();
            self.set_audio_runtime(false);
        } else {
            self.shared.force_key.store(true, Ordering::SeqCst);
            let want_audio = self.shared.cfg.lock().unwrap().audio_enabled;
            if want_audio {
                self.set_audio_runtime(true);
            }
        }
        self.shared.wake();
    }

    pub fn set_audio(&self, enabled: bool) {
        {
            let mut cfg = self.shared.cfg.lock().unwrap();
            cfg.audio_enabled = enabled;
        }
        self.set_audio_runtime(enabled && !self.shared.paused.load(Ordering::SeqCst));
    }

    pub fn push_input(&self, event_json: &Value) {
        if self.shared.paused.load(Ordering::Relaxed) {
            return;
        }
        let Some(ev) = NormalizedInput::from_json(event_json) else {
            return;
        };
        let lossy = ev.is_pure_move();
        let mut guard = self.shared.input_mu.lock().unwrap();
        if guard.0 {
            guard.1.push(ev, lossy);
            drop(guard);
            self.shared.input_cv.notify_one();
        }
    }

    fn set_audio_runtime(&self, active: bool) {
        #[cfg(target_os = "linux")]
        {
            let mut guard = self.audio.lock().unwrap();
            if active && self.shared.running.load(Ordering::SeqCst) {
                if guard.is_none() {
                    let sh = self.shared.clone();
                    if let Ok(cap) = crate::audio::PipeWireAudioCapturer::start(move |pkt| {
                        if !sh.paused.load(Ordering::Relaxed) {
                            let _ = sh.write_record(STREAM_RECORD_AUDIO, 0, 0, &pkt);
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
        if !self.shared.running.swap(false, Ordering::SeqCst) {
            return;
        }
        self.set_audio_runtime(false);
        self.shared.wake();
        {
            let mut guard = self.shared.input_mu.lock().unwrap();
            guard.0 = false;
            guard.1.clear();
        }
        self.shared.input_cv.notify_all();
        *self.shared.socket.lock().unwrap() = None;
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
        if let Some(w) = self.input_worker.take() {
            let _ = w.join();
        }
    }
}

impl Drop for StreamSession {
    fn drop(&mut self) {
        self.close();
    }
}

fn stream_input_loop(shared: Arc<StreamShared>, initial_display: DisplayInfo) {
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
                injector.set_portal(Some(portal));
            }
            injector.set_display(shared.cfg.lock().unwrap().display.clone());
            if let Some(fallback) = injector.inject(&queued.event) {
                shared.emit_msg(json!({ "t": "stream.input", "event": fallback }));
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = queued;
        }
    }

    #[cfg(target_os = "linux")]
    injector.release_all();
}

#[allow(unused_variables, unused_mut, unused_assignments)]
fn stream_video_loop(
    shared: Arc<StreamShared>,
    mut custom: Option<(Box<dyn CaptureSource>, Box<dyn VideoEncoder>)>,
) {
    let mut capturer: Option<Box<dyn CaptureSource>> = None;
    let mut encoder: Option<Box<dyn VideoEncoder>> = None;
    let mut opened_screen: Option<usize> = None;
    let mut announced = false;
    let mut enc_dims = (0u32, 0u32);
    let mut capper = FrameRateCapper::new();
    let mut annex_b = AnnexBCache::default();
    let mut last_frame: Option<CapturedFrame> = None;
    let started = Instant::now();
    let mut last_cursor = Instant::now();
    let last_applied_bps = AtomicU32::new(0);

    let custom_mode = custom.is_some();
    if let Some((c, e)) = custom.take() {
        opened_screen = Some(c.display().screen);
        capturer = Some(c);
        encoder = Some(e);
    }

    let log_fn = |msg: &str| {
        shared.emit_msg(json!({ "t": "log", "message": msg }));
    };

    let mut exit_err: Option<String> = None;

    while shared.running.load(Ordering::SeqCst) {
        let wake_seq = *shared.wake_mu.lock().unwrap();
        if shared.paused.load(Ordering::SeqCst) {
            let guard = shared.wake_mu.lock().unwrap();
            let _ = shared.wake_cv.wait_timeout_while(guard, Duration::from_millis(20), |seq| {
                shared.running.load(Ordering::SeqCst) && *seq == wake_seq
            });
            continue;
        }
        let snap = {
            let mut cfg = shared.cfg.lock().unwrap();
            let s = cfg.clone();
            cfg.reinit_needed = false;
            s
        };
        if snap.paused {
            continue;
        }

        #[cfg(target_os = "linux")]
        if !custom_mode && (capturer.is_none() || opened_screen != Some(snap.screen)) {
            capturer = None;
            last_frame = None;
            match crate::capture::open_capture(&snap.display, snap.fps, &log_fn) {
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
                    exit_err = Some(err);
                    break;
                }
            }
        }

        let Some(ref mut cap) = capturer else {
            thread::sleep(Duration::from_millis(20));
            continue;
        };

        if !cap.cursor_embedded() && last_cursor.elapsed() >= Duration::from_millis(16) {
            last_cursor = Instant::now();
            if let Some(cur) = cap.poll_cursor() {
                let mut xy = [0u8; 4];
                let x16 = (cur.x.clamp(0.0, 1.0) * 65535.0).round() as u16;
                let y16 = (cur.y.clamp(0.0, 1.0) * 65535.0).round() as u16;
                xy[0..2].copy_from_slice(&x16.to_be_bytes());
                xy[2..4].copy_from_slice(&y16.to_be_bytes());
                let _ = shared.write_record(STREAM_RECORD_CURSOR, 0, 0, &xy);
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
                    let _ = shared.write_record(STREAM_RECORD_SHAPE, 0, 0, payload.as_bytes());
                }
            }
        }

        let disp = cap.display().clone();
        let (out_w, out_h) = compute_picture_size(disp.w, disp.h, snap.width);
        let target_fps = snap.fps.min(disp.hz.max(30)).clamp(1, 120);

        let want_key_now = shared.force_key.load(Ordering::SeqCst);
        let now_us = started.elapsed().as_micros() as u64;
        if !want_key_now {
            let rem_us = capper.remaining_wait_us(now_us, target_fps);
            if rem_us > 0 {
                let guard = shared.wake_mu.lock().unwrap();
                let _ = shared.wake_cv.wait_timeout_while(guard, Duration::from_micros(rem_us), |seq| {
                    shared.running.load(Ordering::SeqCst)
                        && !shared.force_key.load(Ordering::SeqCst)
                        && *seq == wake_seq
                });
                if !shared.running.load(Ordering::SeqCst) {
                    break;
                }
            }
        }

        let wait_ms = (1000 / target_fps.max(1)).clamp(4, 33);
        let fresh = match cap.next_frame(Duration::from_millis(u64::from(wait_ms))) {
            Ok(f) => f,
            Err(err) => {
                exit_err = Some(err);
                break;
            }
        };
        let force_key = shared.force_key.swap(false, Ordering::SeqCst);
        if fresh.is_none() && !force_key {
            continue;
        }
        if let Some(f) = fresh {
            last_frame = Some(f);
        }
        let Some(ref frame) = last_frame else {
            continue;
        };
        if !capper.try_consume(started.elapsed().as_micros() as u64, target_fps, force_key) {
            continue;
        }

        #[cfg(target_os = "linux")]
        if !custom_mode && (encoder.is_none() || snap.reinit_needed || enc_dims != (out_w, out_h)) {
            let params = EncodeParams {
                width: out_w,
                height: out_h,
                fps: target_fps,
                bitrate_bps: snap.bitrate,
                codec: VideoCodec::H264,
                chroma: ChromaMode::Yuv420,
                profile: snap.profile,
                want_ltr: false,
            };
            match crate::encode::create_encoder(&params, &log_fn) {
                Ok(enc) => {
                    enc_dims = (out_w, out_h);
                    encoder = Some(enc);
                    annex_b.reset();
                    last_applied_bps.store(snap.bitrate, Ordering::Relaxed);
                }
                Err(err) => {
                    exit_err = Some(err);
                    break;
                }
            }
        }

        let Some(ref mut enc) = encoder else {
            continue;
        };

        if !announced {
            announced = true;
            shared.emit_msg(json!({
                "t": "stream.started",
                "width": out_w,
                "height": out_h,
                "fps": target_fps,
                "encoder": enc.name(),
            }));
        }

        // Live zero-restart bitrate update from Host!
        if last_applied_bps.swap(snap.bitrate, Ordering::Relaxed) != snap.bitrate {
            enc.set_bitrate(snap.bitrate);
        }

        let req = EncodeRequest {
            force_key,
            captured_us: frame.captured_us,
            ..Default::default()
        };
        let raw = match enc.encode(&frame.pixels, &req) {
            Ok(b) if !b.is_empty() => b,
            Ok(_) => continue,
            Err(err) => {
                exit_err = Some(err);
                break;
            }
        };
        let (payload, is_key) = annex_b.process(VideoCodec::H264, raw);
        let gen = shared.generation.load(Ordering::Relaxed);
        if !shared.write_record(STREAM_RECORD_VIDEO, u8::from(is_key), gen, &payload) {
            break;
        }
    }

    let mut ended = json!({ "t": "stream.ended" });
    if let Some(err) = exit_err {
        ended["error"] = json!(err);
    }
    shared.emit_msg(ended);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::FramePixels;
    use crate::core::{PixelFormat, STREAM_RECORD_HEADER_LEN};
    use std::io::Read;
    use std::os::unix::net::UnixListener;

    struct DummyCap(DisplayInfo);
    impl CaptureSource for DummyCap {
        fn backend_name(&self) -> &'static str { "dummy" }
        fn display(&self) -> &DisplayInfo { &self.0 }
        fn cursor_embedded(&self) -> bool { true }
        fn next_frame(&mut self, _t: Duration) -> Result<Option<CapturedFrame>, String> {
            thread::sleep(Duration::from_millis(4));
            Ok(Some(CapturedFrame {
                pixels: FramePixels::Cpu {
                    data: vec![0; 64 * 64 * 4], width: 64, height: 64, stride: 256, format: PixelFormat::Bgrx,
                },
                captured_us: 1000,
                dirty_pct: 25,
            }))
        }
        fn poll_cursor(&mut self) -> Option<crate::capture::CursorUpdate> { None }
    }

    struct DummyEnc {
        keys: Arc<AtomicU32>,
        bps: Arc<AtomicU32>,
    }
    impl VideoEncoder for DummyEnc {
        fn name(&self) -> &'static str { "dummy-hw" }
        fn codec(&self) -> VideoCodec { VideoCodec::H264 }
        fn chroma(&self) -> ChromaMode { ChromaMode::Yuv420 }
        fn supports_ltr(&self) -> bool { false }
        fn is_hardware(&self) -> bool { true }
        fn set_bitrate(&mut self, bps: u32) { self.bps.store(bps, Ordering::SeqCst); }
        fn encode(&mut self, _f: &FramePixels, req: &EncodeRequest) -> Result<Vec<u8>, String> {
            if req.force_key {
                self.keys.fetch_add(1, Ordering::SeqCst);
                Ok(vec![0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68, 2, 0, 0, 0, 1, 0x65, 3])
            } else {
                Ok(vec![0, 0, 0, 1, 0x41, 4])
            }
        }
    }

    #[test]
    fn stream_session_emits_zero_delay_framed_records_and_on_demand_idr() {
        let sock_path = std::env::temp_dir().join(format!("ls-stream-test-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&sock_path);
        let listener = UnixListener::bind(&sock_path).unwrap();

        let disp = DisplayInfo {
            screen: 0, name: "Screen".into(), output: None, w: 640, h: 360, x: 0, y: 0, hz: 60, main: true,
        };
        let keys = Arc::new(AtomicU32::new(0));
        let bps = Arc::new(AtomicU32::new(0));
        let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let ev_c = events.clone();

        let mut sess = StreamSession::open(
            "s-1".into(),
            &json!({ "socket": sock_path.to_str().unwrap(), "screen": 0, "width": 640, "fps": 60, "bitrate": 4_000_000 }),
            &[disp.clone()],
            Arc::new(move |m| ev_c.lock().unwrap().push(m)),
            Some((
                Box::new(DummyCap(disp.clone())),
                Box::new(DummyEnc { keys: keys.clone(), bps: bps.clone() }),
            )),
        )
        .unwrap();

        let (mut peer, _) = listener.accept().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut hdr = [0u8; STREAM_RECORD_HEADER_LEN];
        peer.read_exact(&mut hdr).unwrap();
        let len = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as usize;
        assert_eq!(hdr[4], STREAM_RECORD_VIDEO);
        assert_eq!(hdr[5] & 1, 1, "first streamed record must be IDR");
        let mut body = vec![0u8; len];
        peer.read_exact(&mut body).unwrap();

        // Live bitrate update + on-demand PLI IDR without restarting the session.
        sess.set(&json!({ "bitrate": 2_000_000 }), &[disp]);
        sess.request_keyframe();
        let t0 = Instant::now();
        while keys.load(Ordering::SeqCst) < 2 || bps.load(Ordering::SeqCst) != 2_000_000 {
            assert!(t0.elapsed() < Duration::from_secs(2));
            let mut h2 = [0u8; STREAM_RECORD_HEADER_LEN];
            if peer.read_exact(&mut h2).is_ok() {
                let l2 = u32::from_be_bytes([h2[0], h2[1], h2[2], h2[3]]) as usize;
                let mut b2 = vec![0u8; l2];
                let _ = peer.read_exact(&mut b2);
            }
        }
        sess.close();
        let _ = std::fs::remove_file(&sock_path);
    }
}
