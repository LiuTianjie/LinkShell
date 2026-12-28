//! A receiver for trying the sender without a phone: `{"offer":"…"}` and `{"candidate":"…"}` lines
//! in, `{"answer":"…"}`, candidates and a count of the pictures that arrived out. Once connected
//! it sends one pointer move and one click, so the input path can be watched too.

use std::ffi::{c_char, c_void};
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicPtr, AtomicU32, AtomicU64, Ordering};
use std::time::Duration;

use linkshell_transport::ffi::*;
use serde_json::{json, Value};

static TRANSPORT: AtomicPtr<LsTransport> = AtomicPtr::new(std::ptr::null_mut());
static FRAMES: AtomicU32 = AtomicU32::new(0);
static KEYS: AtomicU32 = AtomicU32::new(0);
static BYTES: AtomicU64 = AtomicU64::new(0);
static SIZE: AtomicU32 = AtomicU32::new(0);
/// The last picture decoded, or 0 while the decoder waits for a key frame: what LinkShell's own
/// receivers do, so the sender's recovery can be tried here.
static LAST: AtomicU32 = AtomicU32::new(0);
static REFUSED: AtomicU32 = AtomicU32::new(0);

fn say(message: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{message}");
    let _ = out.flush();
}

extern "C" fn on_state(state: u32, rtt_us: u32, is_lan: u8, _: *mut c_void) {
    say(json!({ "state": state, "rttMs": f64::from(rtt_us) / 1000.0, "isLan": is_lan != 0 }));
}

extern "C" fn on_frame(meta: *const LsVideoFrameMeta, _data: *const u8, len: usize, _: *mut c_void) {
    let meta = unsafe { *meta };
    FRAMES.fetch_add(1, Ordering::SeqCst);
    if meta.flags & 1 != 0 {
        KEYS.fetch_add(1, Ordering::SeqCst);
    }
    BYTES.fetch_add(len as u64, Ordering::SeqCst);
    SIZE.store(u32::from(meta.width) << 16 | u32::from(meta.height), Ordering::SeqCst);
    let key = meta.flags & 1 != 0;
    let last = LAST.load(Ordering::SeqCst);
    // 1: decoded. 0: a delta with no key frame before it. 2: a delta whose predecessor is missing.
    let verdict = if key || (last != 0 && meta.frame_id == last.wrapping_add(1)) { 1 } else if last == 0 { 0 } else { 2 };
    LAST.store(if verdict == 1 { meta.frame_id } else { 0 }, Ordering::SeqCst);
    if verdict != 1 {
        REFUSED.fetch_add(1, Ordering::SeqCst);
    }
    let transport = TRANSPORT.load(Ordering::SeqCst);
    if !transport.is_null() {
        unsafe { ls_transport_notify_frame_decoded(transport, meta.frame_id, if verdict == 1 { meta.ltr_token } else { 0 }, verdict) };
    }
}

extern "C" fn on_candidate(json_utf8: *const c_char, len: usize, _: *mut c_void) {
    let bytes = unsafe { std::slice::from_raw_parts(json_utf8.cast::<u8>(), len) };
    say(json!({ "candidate": String::from_utf8_lossy(bytes) }));
}

fn main() {
    let mut config: LsTransportConfig = unsafe { std::mem::zeroed() };
    let bind = std::ffi::CString::new("0.0.0.0:0").unwrap();
    let ips = std::env::args().nth(1).map(|ips| std::ffi::CString::new(ips).unwrap());
    config.bind_addr = bind.as_ptr();
    config.advertised_ips = ips.as_ref().map_or(std::ptr::null(), |ips| ips.as_ptr());
    let callbacks = LsTransportCallbacks {
        on_state_changed: Some(on_state),
        on_video_frame: Some(on_frame),
        on_encoder_advice: None,
        on_pointer_event: None,
        on_input_event: None,
        on_cursor_event: None,
        on_audio_packet: None,
        on_control_message: None,
        on_local_candidate: Some(on_candidate),
    };
    let transport = unsafe { ls_transport_create_receiver(&config, &callbacks, std::ptr::null_mut()) };
    assert!(!transport.is_null(), "the receiver could not be made");
    TRANSPORT.store(transport, Ordering::SeqCst);
    std::thread::spawn(move || {
        let mut sent_input = false;
        loop {
            std::thread::sleep(Duration::from_secs(1));
            let size = SIZE.load(Ordering::SeqCst);
            let transport = TRANSPORT.load(Ordering::SeqCst);
            let mut stats: LsTransportStats = unsafe { std::mem::zeroed() };
            unsafe { ls_transport_get_stats(transport, &mut stats) };
            say(json!({
                "frames": FRAMES.swap(0, Ordering::SeqCst), "keys": KEYS.swap(0, Ordering::SeqCst),
                "refused": REFUSED.swap(0, Ordering::SeqCst), "kbps": BYTES.swap(0, Ordering::SeqCst) * 8 / 1000, "width": size >> 16, "height": size & 0xffff,
                "rttMs": f64::from(stats.rtt_us) / 1000.0, "isLan": stats.is_lan != 0, "relayed": stats.is_relayed != 0,
            }));
            if stats.state == 2 && !sent_input && size != 0 {
                sent_input = true;
                unsafe {
                    ls_transport_send_pointer(transport, 0, 32768, 32768, 0, 0, 0, 0, 1);
                    let click = [1u8, 1, 0];
                    ls_transport_send_input_event(transport, 0, 1, click.as_ptr(), click.len());
                    ls_transport_send_input_event(transport, 0, 2, click.as_ptr(), click.len());
                }
            }
        }
    });
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
        if let Some(offer) = message["offer"].as_str() {
            let mut answer = vec![0u8; 8192];
            let length = unsafe { ls_transport_receiver_connect_offer_json(transport, offer.as_ptr().cast(), offer.len(), answer.as_mut_ptr().cast(), answer.len()) };
            if length > 0 {
                say(json!({ "answer": String::from_utf8_lossy(&answer[..length as usize]) }));
            } else {
                say(json!({ "error": "offer refused", "code": length }));
            }
        } else if message["reset"].as_bool() == Some(true) {
            // What a viewer does when it sends `screen.configure`.
            LAST.store(0, Ordering::SeqCst);
            unsafe { ls_transport_reset_recovery(transport) };
        } else if let Some(candidate) = message["candidate"].as_str() {
            unsafe { ls_transport_add_remote_candidate_json(transport, candidate.as_ptr().cast(), candidate.len()) };
        }
    }
}
