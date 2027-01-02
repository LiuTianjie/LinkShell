//! LinkShell's native Linux single-process zero-copy media engine (`linkshell-screen`).
//!
//! Speaks the same persistent `--engine` newline-delimited JSON protocol as `LinkShell.Media.exe`
//! on Windows and `LinkShell.app` on macOS:
//! - Direct Rust UDP transport (`native.open` / `native.answer` / `native.candidate` /
//!   `native.configure` / `native.audio` / `native.close`) backed directly by `linkshell-transport`
//! - Zero-delay length-framed Unix socket stream (`stream.open` / `stream.set` / `stream.key` /
//!   `stream.pause` / `stream.audio` / `stream.input` / `stream.close`) for browser WebRTC and
//!   compatibility fallback
//! - Legacy single-session mode (when invoked without `--engine`) for standalone testing.

#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

#[cfg(target_os = "linux")]
mod audio;
mod capture;
mod core;
#[cfg(target_os = "linux")]
mod dl;
mod encode;
mod input;
#[cfg(target_os = "linux")]
mod input_linux;
mod native_session;
mod stream_session;

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};

use crate::capture::{detect_display_server, enumerate_displays, DisplayServer};
use crate::encode::probe_capabilities;
use crate::native_session::{EmitFn, NativeSession};
use crate::stream_session::StreamSession;

fn status_json() -> Value {
    let ds = detect_display_server();
    let caps = probe_capabilities();
    let recording = ds != DisplayServer::Headless && caps.available;
    #[cfg(target_os = "linux")]
    let input_backend = input_linux::probe_native_input_backend();
    #[cfg(not(target_os = "linux"))]
    let input_backend = "host";
    #[cfg(target_os = "linux")]
    let audio_supported = audio::PipeWireAudioCapturer::probe_available();
    #[cfg(not(target_os = "linux"))]
    let audio_supported = false;

    let capture_backend = match ds {
        DisplayServer::Wayland => "wayland-pipewire-dmabuf",
        DisplayServer::X11 => "x11-shm-damage",
        DisplayServer::Headless => "headless",
    };

    let mut st = json!({
        "t": "status",
        "recording": recording,
        "trusted": true,
        "app": "LinkShell",
        "video": recording,
        "videoReconfigure": recording,
        "nativeTransport": recording,
        "chroma444": caps.yuv444,
        "keys": input_backend != "host",
        "hevc": caps.hevc,
        "hwH264": caps.hw_h264,
        "ltr": caps.ltr,
        "audio": audio_supported,
        "captureBackend": capture_backend,
        "inputBackend": input_backend,
    });
    if let Some(backend) = caps.backend {
        st["encoder"] = json!(backend);
    }
    if let Some(ref adapter) = caps.adapter {
        st["adapter"] = json!(adapter);
    }
    st
}

fn spawn_parent_watchdog(parent_pid: i32) {
    if parent_pid <= 1 {
        return;
    }
    let _ = thread::Builder::new().name("ls-parent-watch".into()).spawn(move || loop {
        thread::sleep(Duration::from_secs(1));
        let alive = unsafe { libc::kill(parent_pid, 0) == 0 || *errno_ptr() == libc::EPERM };
        if !alive {
            std::process::exit(0);
        }
    });
}

#[cfg(target_os = "linux")]
unsafe fn errno_ptr() -> *mut libc::c_int {
    libc::__errno_location()
}

#[cfg(target_os = "macos")]
unsafe fn errno_ptr() -> *mut libc::c_int {
    libc::__error()
}

fn make_emitter() -> EmitFn {
    let stdout = Arc::new(Mutex::new(std::io::stdout()));
    Arc::new(move |msg: Value| {
        if let Ok(mut out) = stdout.lock() {
            let _ = writeln!(out, "{msg}");
            let _ = out.flush();
        }
    })
}

fn run_engine(emit: EmitFn) {
    // Advertise initial readiness immediately (parity with LinkShell.Media.exe --engine).
    emit(status_json());

    let mut native_sessions: HashMap<String, NativeSession> = HashMap::new();
    let mut stream_sessions: HashMap<String, StreamSession> = HashMap::new();
    let mut cached_displays = enumerate_displays();

    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let kind = msg["t"].as_str().unwrap_or_default();
        let viewer_id = msg["v"].as_str().map(str::to_owned);

        match kind {
            "status" => emit(status_json()),
            "displays" => {
                cached_displays = enumerate_displays();
                emit(json!({ "t": "displays", "list": cached_displays }));
            }
            "native.open" => {
                let vid = viewer_id.unwrap_or_else(|| "default".to_owned());
                if let Some(mut prev) = native_sessions.remove(&vid) {
                    prev.close();
                }
                cached_displays = enumerate_displays();
                match NativeSession::open(Some(vid.clone()), &msg, &cached_displays, emit.clone(), None) {
                    Ok(session) => {
                        native_sessions.insert(vid, session);
                    }
                    Err(err) => {
                        emit(json!({
                            "t": "log",
                            "message": format!("native.open({vid}) failed: {err}"),
                        }));
                        emit(json!({
                            "t": "native.state",
                            "v": vid,
                            "state": "failed",
                            "reason": "native_init_failed",
                        }));
                    }
                }
            }
            "native.answer" => {
                let vid = viewer_id.unwrap_or_else(|| "default".to_owned());
                if let Some(sess) = native_sessions.get(&vid) {
                    if let Some(ans) = msg["answer"].as_str() {
                        sess.handle_answer(ans);
                    }
                }
            }
            "native.candidate" => {
                let vid = viewer_id.unwrap_or_else(|| "default".to_owned());
                if let Some(sess) = native_sessions.get(&vid) {
                    if let Some(cand) = msg["candidate"].as_str() {
                        sess.handle_candidate(cand);
                    }
                }
            }
            "native.reprobe" => {
                let vid = viewer_id.unwrap_or_else(|| "default".to_owned());
                if let Some(sess) = native_sessions.get(&vid) {
                    sess.handle_reprobe();
                }
            }
            "native.configure" => {
                let vid = viewer_id.unwrap_or_else(|| "default".to_owned());
                if let Some(sess) = native_sessions.get(&vid) {
                    cached_displays = enumerate_displays();
                    sess.handle_configure(&msg, &cached_displays);
                }
            }
            "native.audio" => {
                let vid = viewer_id.unwrap_or_else(|| "default".to_owned());
                if let Some(sess) = native_sessions.get(&vid) {
                    sess.set_audio(msg["enabled"].as_bool().unwrap_or(false));
                }
            }
            "native.close" => {
                let vid = viewer_id.unwrap_or_else(|| "default".to_owned());
                if let Some(mut sess) = native_sessions.remove(&vid) {
                    sess.close();
                }
            }
            "stream.open" => {
                let sid = viewer_id.unwrap_or_else(|| "stream-0".to_owned());
                if let Some(mut prev) = stream_sessions.remove(&sid) {
                    prev.close();
                }
                cached_displays = enumerate_displays();
                match StreamSession::open(sid.clone(), &msg, &cached_displays, emit.clone(), None) {
                    Ok(session) => {
                        stream_sessions.insert(sid, session);
                    }
                    Err(err) => {
                        emit(json!({
                            "t": "stream.ended",
                            "v": sid,
                            "error": err,
                        }));
                    }
                }
            }
            "stream.set" => {
                if let Some(sid) = viewer_id {
                    if let Some(sess) = stream_sessions.get(&sid) {
                        sess.set(&msg, &cached_displays);
                    }
                }
            }
            "stream.key" => {
                if let Some(sid) = viewer_id {
                    if let Some(sess) = stream_sessions.get(&sid) {
                        sess.request_keyframe();
                    }
                }
            }
            "stream.pause" => {
                if let Some(sid) = viewer_id {
                    if let Some(sess) = stream_sessions.get(&sid) {
                        sess.set_paused(msg["paused"].as_bool().unwrap_or(false));
                    }
                }
            }
            "stream.audio" => {
                if let Some(sid) = viewer_id {
                    if let Some(sess) = stream_sessions.get(&sid) {
                        sess.set_audio(msg["enabled"].as_bool().unwrap_or(false));
                    }
                }
            }
            "stream.input" => {
                if let Some(sid) = viewer_id {
                    if let Some(sess) = stream_sessions.get(&sid) {
                        sess.push_input(&msg["event"]);
                    }
                }
            }
            "stream.close" => {
                if let Some(sid) = viewer_id {
                    if let Some(mut sess) = stream_sessions.remove(&sid) {
                        sess.close();
                    }
                }
            }
            "quit" => break,
            _ => {}
        }
    }

    for (_, mut s) in native_sessions {
        s.close();
    }
    for (_, mut s) in stream_sessions {
        s.close();
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut mode = "--standalone";
    let mut parent_pid: i32 = 0;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--engine" => mode = "--engine",
            "--displays" => mode = "--displays",
            "--probe" | "--status" => mode = "--probe",
            "--parent-pid" => {
                if let Some(val) = args.get(i + 1).and_then(|s| s.parse::<i32>().ok()) {
                    parent_pid = val;
                    i += 1;
                }
            }
            arg if arg.starts_with("--parent-pid=") => {
                if let Ok(val) = arg["--parent-pid=".len()..].parse::<i32>() {
                    parent_pid = val;
                }
            }
            _ => {}
        }
        i += 1;
    }

    if parent_pid > 1 {
        spawn_parent_watchdog(parent_pid);
    }

    match mode {
        "--displays" => {
            let list = enumerate_displays();
            println!("{}", serde_json::to_string(&list).unwrap_or_else(|_| "[]".to_owned()));
        }
        "--probe" => {
            println!("{}", status_json());
        }
        "--engine" => {
            run_engine(make_emitter());
        }
        _ => {
            // Standalone single-session mode (compatible with manual/example harnesses).
            let emit = make_emitter();
            let mut session: Option<NativeSession> = None;
            let displays = enumerate_displays();
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                match msg["t"].as_str().unwrap_or_default() {
                    "native.open" => {
                        if let Some(mut prev) = session.take() {
                            prev.close();
                        }
                        match NativeSession::open(None, &msg, &displays, emit.clone(), None) {
                            Ok(s) => session = Some(s),
                            Err(err) => {
                                emit(json!({ "t": "native.state", "state": "failed", "reason": err }));
                                break;
                            }
                        }
                    }
                    "native.answer" => {
                        if let (Some(ref s), Some(ans)) = (&session, msg["answer"].as_str()) {
                            s.handle_answer(ans);
                        }
                    }
                    "native.candidate" => {
                        if let (Some(ref s), Some(cand)) = (&session, msg["candidate"].as_str()) {
                            s.handle_candidate(cand);
                        }
                    }
                    "native.reprobe" => {
                        if let Some(ref s) = session {
                            s.handle_reprobe();
                        }
                    }
                    "native.configure" => {
                        if let Some(ref s) = session {
                            s.handle_configure(&msg, &displays);
                        }
                    }
                    "native.audio" => {
                        if let Some(ref s) = session {
                            s.set_audio(msg["enabled"].as_bool().unwrap_or(false));
                        }
                    }
                    "native.close" | "quit" => break,
                    _ => {}
                }
            }
            if let Some(mut s) = session {
                s.close();
            }
        }
    }
}
