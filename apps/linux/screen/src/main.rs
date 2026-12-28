//! LinkShell's Linux screen sender for the direct UDP transport.
//!
//! The host starts one of these for one viewer and talks to it in JSON lines, the way it talks to
//! LinkShell.Media.exe on Windows (`native.open`, `native.answer`, `native.candidate`,
//! `native.configure`, `native.close`). The picture comes from a capture process the host names
//! (GStreamer or FFmpeg writing Annex-B H.264 to its stdout); input the viewer sends arrives here
//! and goes back to the host as `native.input`, since the host already knows how to post it.

mod h264;
mod input;

use std::collections::VecDeque;
use std::ffi::{c_char, c_void, CString};
use std::io::{BufRead, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use linkshell_transport::ffi::*;
use serde_json::{json, Value};

const STATE_CONNECTED: u32 = 2;
const CODEC_H264: u8 = 1;
const FRAME_FLAG_KEY: u8 = 1;
const POINTER_FLAG_HAS_SCROLL: u8 = 2;

struct Handle(*mut LsTransport);
// The transport takes its own lock inside every call.
unsafe impl Send for Handle {}

/// When the encoder's bit rate has been far from what the path carries, and when the host was last asked to change it.
struct Adapt {
    low_since: Option<Instant>,
    high_since: Option<Instant>,
    asked: Instant,
}

struct Shared {
    transport: Mutex<Handle>,
    out: Mutex<std::io::Stdout>,
    closed: AtomicBool,
    connected: AtomicBool,
    paused: AtomicBool,
    /// Whether the offer has gone out, and the local candidates that arrived before it.
    locals: Mutex<(bool, Vec<String>)>,
    capture: Mutex<Option<Child>>,
    capture_generation: AtomicU64,
    size: Mutex<(u16, u16)>,
    bitrate: AtomicU32,
    frames: AtomicU32,
    adapt: Mutex<Adapt>,
    activity: Mutex<Instant>,
    started: Instant,
}

static SHARED: OnceLock<Shared> = OnceLock::new();

fn shared() -> &'static Shared {
    SHARED.get_or_init(|| Shared {
        transport: Mutex::new(Handle(std::ptr::null_mut())),
        out: Mutex::new(std::io::stdout()),
        closed: AtomicBool::new(false),
        connected: AtomicBool::new(false),
        paused: AtomicBool::new(false),
        locals: Mutex::new((false, Vec::new())),
        capture: Mutex::new(None),
        capture_generation: AtomicU64::new(0),
        size: Mutex::new((0, 0)),
        bitrate: AtomicU32::new(0),
        frames: AtomicU32::new(0),
        adapt: Mutex::new(Adapt { low_since: None, high_since: None, asked: Instant::now() }),
        activity: Mutex::new(Instant::now()),
        started: Instant::now(),
    })
}

fn emit(message: Value) {
    let mut out = shared().out.lock().unwrap();
    // The host has gone when this fails; the read of stdin ends the process.
    let _ = writeln!(out, "{message}");
    let _ = out.flush();
}

fn with_transport<T>(call: impl FnOnce(*mut LsTransport) -> T) -> Option<T> {
    let handle = shared().transport.lock().unwrap();
    (!handle.0.is_null()).then(|| call(handle.0))
}

// ── What the transport tells us (on its I/O thread) ─────────────────

extern "C" fn on_state(state: u32, rtt_us: u32, is_lan: u8, _: *mut c_void) {
    let shared = shared();
    if shared.closed.load(Ordering::SeqCst) {
        return;
    }
    shared.connected.store(state == STATE_CONNECTED, Ordering::SeqCst);
    let name = match state {
        1 => "connecting",
        2 => "connected",
        3 => "disconnected",
        4 => "failed",
        _ => "idle",
    };
    emit(json!({ "t": "native.state", "state": name, "rttMs": f64::from(rtt_us) / 1000.0, "isLan": is_lan != 0 }));
}

fn forward_input(event: Value) {
    let shared = shared();
    if shared.closed.load(Ordering::SeqCst) || shared.paused.load(Ordering::SeqCst) {
        return;
    }
    emit(json!({ "t": "native.input", "event": event }));
    let mut last = shared.activity.lock().unwrap();
    if last.elapsed() >= Duration::from_secs(1) {
        *last = Instant::now();
        drop(last);
        emit(json!({ "t": "native.activity" }));
    }
}

extern "C" fn on_pointer(_generation: u32, _seq: u32, x: u16, y: u16, _buttons: u8, mods: u8, dx: i16, dy: i16, flags: u8, _: *mut c_void) {
    forward_input(input::pointer(x, y, mods, dx, dy, flags & POINTER_FLAG_HAS_SCROLL != 0));
}

extern "C" fn on_input(_generation: u32, _seq: u32, kind: u8, payload: *const u8, len: usize, _: *mut c_void) {
    let bytes = if payload.is_null() || len == 0 { &[][..] } else { unsafe { std::slice::from_raw_parts(payload, len) } };
    if let Some(event) = input::reliable(kind, bytes) {
        forward_input(event);
    }
}

extern "C" fn on_local_candidate(json_utf8: *const c_char, len: usize, _: *mut c_void) {
    if json_utf8.is_null() || len == 0 {
        return;
    }
    let bytes = unsafe { std::slice::from_raw_parts(json_utf8.cast::<u8>(), len) };
    let Ok(candidate) = std::str::from_utf8(bytes).map(str::to_owned) else { return };
    let mut locals = shared().locals.lock().unwrap();
    if !locals.0 {
        locals.1.push(candidate);
        return;
    }
    drop(locals);
    emit(json!({ "t": "native.candidate", "candidate": candidate }));
}

// ── The capture process ─────────────────────────────────────────────

fn stop_capture() {
    let shared = shared();
    shared.capture_generation.fetch_add(1, Ordering::SeqCst);
    if let Some(mut child) = shared.capture.lock().unwrap().take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn start_capture(spec: &Value) {
    let shared = shared();
    stop_capture();
    let Some(command) = spec["command"].as_str() else { return };
    let args: Vec<&str> = spec["args"].as_array().map(|list| list.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let width = spec["width"].as_u64().unwrap_or(0).min(u64::from(u16::MAX)) as u16;
    let height = spec["height"].as_u64().unwrap_or(0).min(u64::from(u16::MAX)) as u16;
    let resized = std::mem::replace(&mut *shared.size.lock().unwrap(), (width, height)) != (width, height);
    shared.bitrate.store(spec["bitrate"].as_u64().unwrap_or(0).min(u64::from(u32::MAX)) as u32, Ordering::SeqCst);
    *shared.adapt.lock().unwrap() = Adapt { low_since: None, high_since: None, asked: Instant::now() };
    if resized {
        // The receiver's decoder starts again at the new size: the next picture has to be a key frame.
        with_transport(|transport| unsafe { ls_transport_reset_recovery(transport) });
    }
    let generation = shared.capture_generation.load(Ordering::SeqCst);
    let spawned = Command::new(command).args(&args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            emit(json!({ "t": "native.capture.exit", "message": error.to_string() }));
            return;
        }
    };
    let (Some(mut stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else { return };
    *shared.capture.lock().unwrap() = Some(child);
    let errors = thread::spawn(move || {
        let mut said = Vec::new();
        let _ = stderr.read_to_end(&mut said);
        String::from_utf8_lossy(&said[said.len().saturating_sub(1500)..]).trim().to_owned()
    });
    thread::spawn(move || {
        let mut splitter = h264::Splitter::default();
        let mut outbox = Outbox { queue: VecDeque::new(), needs_key: true };
        let mut chunk = vec![0u8; 256 * 1024];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => splitter.push(&chunk[..read], |unit| offer_frame(generation, unit, &mut outbox)),
            }
        }
        let message = errors.join().unwrap_or_default();
        let current = shared.capture_generation.load(Ordering::SeqCst) == generation;
        if current && !shared.closed.load(Ordering::SeqCst) {
            emit(json!({ "t": "native.capture.exit", "message": message }));
        }
    });
}

/// Pictures the capture has made and the transport has not taken yet, oldest first.
struct Outbox {
    queue: VecDeque<(Instant, h264::AccessUnit)>,
    needs_key: bool,
}

enum Taken {
    Sent,
    /// The transport has no room right now (a key frame is still on its way): try again shortly.
    Busy,
    /// Only a key frame is of use to the receiver now.
    KeyOnly,
}

/// The longest a picture waits for the transport before the pictures after it are given up too.
const LONGEST_WAIT: Duration = Duration::from_millis(300);
const MOST_WAITING: usize = 24;

fn offer_frame(generation: u64, unit: h264::AccessUnit, outbox: &mut Outbox) {
    let shared = shared();
    if shared.capture_generation.load(Ordering::SeqCst) != generation || shared.closed.load(Ordering::SeqCst) {
        return;
    }
    if !shared.connected.load(Ordering::SeqCst) || shared.paused.load(Ordering::SeqCst) {
        outbox.queue.clear();
        outbox.needs_key = true;
        return;
    }
    if unit.key {
        // Nothing before a key frame is needed once it is there.
        outbox.queue.clear();
        outbox.needs_key = false;
    } else if outbox.needs_key {
        return;
    }
    outbox.queue.push_back((Instant::now(), unit));
    while let Some((_, front)) = outbox.queue.front() {
        match send_frame(front) {
            Taken::Sent => {
                outbox.queue.pop_front();
            }
            Taken::Busy => break,
            Taken::KeyOnly => {
                outbox.queue.clear();
                outbox.needs_key = true;
            }
        }
    }
    // The encoder is another process and cannot be told to leave a picture out, so pictures wait
    // here instead. Waiting too long would only show the past: start again from the next key frame.
    let late = outbox.queue.front().is_some_and(|(since, _)| since.elapsed() > LONGEST_WAIT);
    if late || outbox.queue.len() > MOST_WAITING {
        outbox.queue.clear();
        outbox.needs_key = true;
    }
}

fn send_frame(unit: &h264::AccessUnit) -> Taken {
    let shared = shared();
    let (width, height) = *shared.size.lock().unwrap();
    // The capture does not say how much of the screen changed; a key frame carries all of it.
    let dirty = if unit.key { 100 } else { 50 };
    let taken = with_transport(|transport| unsafe {
        let mut advice: LsEncoderAdvice = std::mem::zeroed();
        if ls_transport_query_encoder_advice(transport, dirty, &mut advice) != 0 {
            return (Taken::KeyOnly, 0);
        }
        if advice.request_keyframe != 0 && !unit.key {
            return (Taken::KeyOnly, advice.target_bitrate_bps);
        }
        if advice.admit_frame == 0 {
            return (Taken::Busy, advice.target_bitrate_bps);
        }
        let meta = LsVideoFrameMeta {
            frame_id: shared.frames.fetch_add(1, Ordering::SeqCst).wrapping_add(1),
            ref_frame_id: 0,
            ltr_token: 0,
            captured_us: shared.started.elapsed().as_micros() as u64,
            width,
            height,
            codec: CODEC_H264,
            chroma: 0,
            flags: if unit.key { FRAME_FLAG_KEY } else { 0 },
            dirty_pct: dirty,
        };
        let sent = ls_transport_send_video_frame(transport, &meta, unit.data.as_ptr(), unit.data.len(), std::ptr::null_mut()) == 0;
        (if sent { Taken::Sent } else { Taken::KeyOnly }, advice.target_bitrate_bps)
    });
    match taken {
        Some((taken, target)) => {
            follow_path(target);
            taken
        }
        None => Taken::KeyOnly,
    }
}

/// Asks the host for another bit rate once the path has carried much less, or much more, for a while.
fn follow_path(target: u32) {
    let shared = shared();
    let current = f64::from(shared.bitrate.load(Ordering::SeqCst));
    if current <= 0.0 || target == 0 {
        return;
    }
    let wanted = f64::from(target) * 0.85;
    let now = Instant::now();
    let mut adapt = shared.adapt.lock().unwrap();
    let ask = if wanted < current * 0.7 {
        adapt.high_since = None;
        let since = *adapt.low_since.get_or_insert(now);
        (now - since >= Duration::from_millis(1500) && now - adapt.asked >= Duration::from_secs(4)).then_some(wanted)
    } else if wanted > current * 1.5 {
        adapt.low_since = None;
        let since = *adapt.high_since.get_or_insert(now);
        (now - since >= Duration::from_secs(8) && now - adapt.asked >= Duration::from_secs(15)).then_some(wanted.min(current * 2.0))
    } else {
        adapt.low_since = None;
        adapt.high_since = None;
        None
    };
    if let Some(bps) = ask {
        adapt.asked = now;
        adapt.low_since = None;
        adapt.high_since = None;
        drop(adapt);
        emit(json!({ "t": "native.bitrate", "bps": bps.round() as u64 }));
    }
}

// ── What the host asks ──────────────────────────────────────────────

fn open(message: &Value) -> bool {
    let shared = shared();
    let text = |key: &str| message[key].as_str().filter(|s| !s.is_empty()).and_then(|s| CString::new(s).ok());
    let ips = text("ips");
    let stun = text("stunServers");
    let turn = text("turnServers");
    let bind = CString::new("0.0.0.0:0").unwrap();
    let pointer = |value: &Option<CString>| value.as_ref().map_or(std::ptr::null(), |s| s.as_ptr());
    let mut config: LsTransportConfig = unsafe { std::mem::zeroed() };
    config.bind_addr = bind.as_ptr();
    config.advertised_ips = pointer(&ips);
    config.initial_bitrate_bps = message["capture"]["bitrate"].as_u64().unwrap_or(8_000_000).min(30_000_000) as u32;
    config.min_bitrate_bps = 350_000;
    config.max_bitrate_bps = 30_000_000;
    config.handshake_timeout_ms = if turn.is_some() { 6000 } else { 2000 };
    config.frame_deadline_ms = 400;
    config.stun_servers = pointer(&stun);
    config.turn_servers_json = pointer(&turn);
    config.turn_max_kbps = message["relayKbps"].as_u64().unwrap_or(0).min(100_000) as u32;
    let callbacks = LsTransportCallbacks {
        on_state_changed: Some(on_state),
        on_video_frame: None,
        on_encoder_advice: None,
        on_pointer_event: Some(on_pointer),
        on_input_event: Some(on_input),
        on_cursor_event: None,
        on_audio_packet: None,
        on_control_message: None,
        on_local_candidate: Some(on_local_candidate),
    };
    let transport = unsafe { ls_transport_create_sender(&config, &callbacks, std::ptr::null_mut()) };
    if transport.is_null() {
        emit(json!({ "t": "native.state", "state": "failed", "reason": "native_udp_init_failed" }));
        return false;
    }
    let mut offer = vec![0u8; 4096];
    let length = unsafe { ls_transport_sender_local_offer_json(transport, offer.as_mut_ptr().cast(), offer.len()) };
    if length <= 0 {
        unsafe { ls_transport_destroy(transport) };
        emit(json!({ "t": "native.state", "state": "failed", "reason": "native_offer_failed" }));
        return false;
    }
    shared.transport.lock().unwrap().0 = transport;
    let offer = String::from_utf8_lossy(&offer[..length as usize]).into_owned();
    emit(json!({ "t": "native.offer", "offer": offer, "codec": "h264", "chroma": "420", "ltr": false }));
    // Candidates the transport found before the offer went out follow it, never precede it.
    let early = {
        let mut locals = shared.locals.lock().unwrap();
        locals.0 = true;
        std::mem::take(&mut locals.1)
    };
    for candidate in early {
        emit(json!({ "t": "native.candidate", "candidate": candidate }));
    }
    start_capture(&message["capture"]);
    thread::spawn(report);
    true
}

fn report() {
    let shared = shared();
    let mut relayed: Option<bool> = None;
    while !shared.closed.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_secs(1));
        let snapshot = with_transport(|transport| unsafe {
            let mut stats: LsTransportStats = std::mem::zeroed();
            if ls_transport_get_stats(transport, &mut stats) != 0 {
                return None;
            }
            let mut peer = vec![0u8; 128];
            let length = ls_transport_active_peer_addr(transport, peer.as_mut_ptr().cast(), peer.len());
            let peer = (length > 0).then(|| String::from_utf8_lossy(&peer[..length as usize]).into_owned());
            Some((stats, peer))
        })
        .flatten();
        let Some((stats, peer)) = snapshot else { continue };
        if stats.state != STATE_CONNECTED {
            continue;
        }
        let through = stats.is_relayed != 0;
        if relayed != Some(through) {
            relayed = Some(through);
            emit(json!({ "t": "native.path", "relayed": through }));
        }
        emit(json!({
            "t": "native.stats",
            "rttMs": f64::from(stats.rtt_us) / 1000.0,
            "owdExcessMs": f64::from(stats.owd_excess_us) / 1000.0,
            "targetKbps": stats.target_bitrate_bps / 1000,
            "deliveredKbps": stats.delivered_bitrate_bps / 1000,
            "encoderKbps": shared.bitrate.load(Ordering::SeqCst) / 1000,
            "fecPct": stats.fec_overhead_pct,
            "keyframeRecoveries": stats.keyframe_recoveries,
            "nackRetransmits": stats.nack_retransmits,
            "fecRecovered": stats.fec_recovered_shards,
            "framesSent": stats.frames_sent,
            "isLan": stats.is_lan != 0,
            "relayed": through,
            "path": if through { "turn" } else if stats.is_lan != 0 { "lan" } else { "wan" },
            "peer": peer,
        }));
    }
}

fn configure(message: &Value) {
    let shared = shared();
    let paused = message["paused"].as_bool().unwrap_or(false);
    shared.paused.store(paused, Ordering::SeqCst);
    with_transport(|transport| unsafe {
        ls_transport_reset_recovery(transport);
        if let Some(generation) = message["inputGeneration"].as_u64() {
            ls_transport_set_input_generation(transport, generation as u32, u8::from(!paused));
        }
    });
    if paused {
        stop_capture();
    } else if message["capture"].is_object() {
        start_capture(&message["capture"]);
    }
    emit(json!({ "t": "native.configured", "requestId": message["requestId"] }));
}

fn close() -> ! {
    let shared = shared();
    shared.closed.store(true, Ordering::SeqCst);
    stop_capture();
    let transport = std::mem::replace(&mut shared.transport.lock().unwrap().0, std::ptr::null_mut());
    if !transport.is_null() {
        unsafe { ls_transport_destroy(transport) };
    }
    std::process::exit(0);
}

fn main() {
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
        let signal = |key: &str, call: unsafe extern "C" fn(*mut LsTransport, *const c_char, usize) -> i32| {
            let text = message[key].as_str().unwrap_or_default();
            with_transport(|transport| unsafe { call(transport, text.as_ptr().cast(), text.len()) })
        };
        match message["t"].as_str().unwrap_or_default() {
            "native.open" => {
                if !open(&message) {
                    close();
                }
            }
            "native.answer" => {
                if signal("answer", ls_transport_sender_accept_answer_json) != Some(0) {
                    emit(json!({ "t": "native.state", "state": "failed", "reason": "invalid_native_answer" }));
                }
            }
            "native.candidate" => {
                signal("candidate", ls_transport_add_remote_candidate_json);
            }
            "native.capture" => {
                if !shared().paused.load(Ordering::SeqCst) {
                    start_capture(&message["capture"]);
                }
            }
            "native.configure" => configure(&message),
            "native.close" => break,
            _ => {}
        }
    }
    close();
}
