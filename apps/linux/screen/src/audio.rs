//! Native PipeWire desktop audio loopback capture (`stream.capture.sink=true`) via `dlopen`.
//!
//! Captures 48 kHz stereo F32LE audio from the default Linux desktop sink monitor, packetizes
//! exact 20 ms LinkShell PCM16 frames (`[ver=1, codec=2, seq, ts_ms, 3840B PCM16]`), and
//! delivers them directly to `TransportEngine::send_audio(0, ...)` or the framed Unix socket.

#![cfg(target_os = "linux")]

use std::ffi::{c_uint, c_void, CString};
use std::ptr;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use crate::capture::pipewire::{PodBuilder, PwApi, PwStreamEvents, SpaHook};
use crate::core::AudioPacketizer;

const PW_DIRECTION_INPUT: u32 = 0;
const PW_STREAM_FLAG_AUTOCONNECT: u32 = 1;
const PW_STREAM_FLAG_MAP_BUFFERS: u32 = 4;
const PW_STREAM_FLAG_RT_PROCESS: u32 = 16;
const PW_VERSION_STREAM_EVENTS: u32 = 2;

const SPA_PARAM_ENUM_FORMAT: u32 = 3;
const SPA_TYPE_OBJECT_FORMAT: u32 = 0x40003;
const SPA_FORMAT_MEDIA_TYPE: u32 = 1;
const SPA_FORMAT_MEDIA_SUBTYPE: u32 = 2;
const SPA_MEDIA_TYPE_AUDIO: u32 = 1;
const SPA_MEDIA_SUBTYPE_RAW: u32 = 1;
const SPA_FORMAT_AUDIO_FORMAT: u32 = 0x10001;
const SPA_FORMAT_AUDIO_RATE: u32 = 0x10003;
const SPA_FORMAT_AUDIO_CHANNELS: u32 = 0x10004;
const SPA_AUDIO_FORMAT_F32_LE: u32 = 0x11b;

struct AudioState {
    api: Arc<PwApi>,
    stream: *mut c_void,
    started: Instant,
    packetizer: Mutex<AudioPacketizer>,
    on_packet: Box<dyn Fn(Vec<u8>) + Send + Sync>,
}

unsafe impl Send for AudioState {}
unsafe impl Sync for AudioState {}

extern "C" fn on_audio_process(data: *mut c_void) {
    if data.is_null() {
        return;
    }
    let st = unsafe { &*(data as *const AudioState) };
    let pw_buf = unsafe { (st.api.pw_stream_dequeue_buffer)(st.stream) };
    if pw_buf.is_null() {
        return;
    }
    unsafe {
        let spa_buf = (*pw_buf).buffer;
        if !spa_buf.is_null() && (*spa_buf).n_datas > 0 && !(*spa_buf).datas.is_null() {
            let d0 = &*(*spa_buf).datas;
            if !d0.data.is_null() && !d0.chunk.is_null() {
                let c = &*d0.chunk;
                let n_bytes = c.size as usize;
                let off = c.offset as usize;
                if n_bytes >= 8 && off + n_bytes <= d0.maxsize as usize {
                    let raw = std::slice::from_raw_parts((d0.data as *const u8).add(off), n_bytes);
                    let mut samples = Vec::with_capacity(n_bytes / 4);
                    for chunk in raw.chunks_exact(4) {
                        samples.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
                    }
                    let now_ms = st.started.elapsed().as_millis() as u64;
                    if let Ok(mut pkt) = st.packetizer.lock() {
                        pkt.push_f32(&samples, 48_000, 2, now_ms, |packet| (st.on_packet)(packet));
                    }
                }
            }
        }
        (st.api.pw_stream_queue_buffer)(st.stream, pw_buf);
    }
}

pub struct PipeWireAudioCapturer {
    api: Arc<PwApi>,
    thread_loop: *mut c_void,
    context: *mut c_void,
    core: *mut c_void,
    stream: *mut c_void,
    _hook: Box<SpaHook>,
    _events: Box<PwStreamEvents>,
    _state: Box<AudioState>,
}

unsafe impl Send for PipeWireAudioCapturer {}

impl PipeWireAudioCapturer {
    pub fn probe_available() -> bool {
        PwApi::load().is_ok()
    }

    pub fn start(on_packet: impl Fn(Vec<u8>) + Send + Sync + 'static) -> Result<Self, String> {
        let api = PwApi::load()?;
        unsafe {
            let loop_name = CString::new("linkshell-pw-audio").unwrap();
            let thread_loop = (api.pw_thread_loop_new)(loop_name.as_ptr(), ptr::null());
            if thread_loop.is_null() {
                return Err("pw_thread_loop_new(audio) failed".to_owned());
            }
            if (api.pw_thread_loop_start)(thread_loop) != 0 {
                (api.pw_thread_loop_destroy)(thread_loop);
                return Err("pw_thread_loop_start(audio) failed".to_owned());
            }
            (api.pw_thread_loop_lock)(thread_loop);

            let pw_loop = (api.pw_thread_loop_get_loop)(thread_loop);
            let context = (api.pw_context_new)(pw_loop, ptr::null_mut(), 0);
            if context.is_null() {
                (api.pw_thread_loop_unlock)(thread_loop);
                (api.pw_thread_loop_stop)(thread_loop);
                (api.pw_thread_loop_destroy)(thread_loop);
                return Err("pw_context_new(audio) failed".to_owned());
            }
            let core = (api.pw_context_connect)(context, ptr::null_mut(), 0);
            if core.is_null() {
                (api.pw_context_destroy)(context);
                (api.pw_thread_loop_unlock)(thread_loop);
                (api.pw_thread_loop_stop)(thread_loop);
                (api.pw_thread_loop_destroy)(thread_loop);
                return Err("pw_context_connect(audio) failed".to_owned());
            }

            let props_str = CString::new(
                "media.type=Audio media.category=Capture media.role=Screen stream.capture.sink=true node.latency=960/48000",
            )
            .unwrap();
            let props = (api.pw_properties_new_string)(props_str.as_ptr());
            let stream_name = CString::new("linkshell-desktop-audio").unwrap();
            let stream = (api.pw_stream_new)(core, stream_name.as_ptr(), props);
            if stream.is_null() {
                (api.pw_core_disconnect)(core);
                (api.pw_context_destroy)(context);
                (api.pw_thread_loop_unlock)(thread_loop);
                (api.pw_thread_loop_stop)(thread_loop);
                (api.pw_thread_loop_destroy)(thread_loop);
                return Err("pw_stream_new(audio) failed".to_owned());
            }

            let state = Box::new(AudioState {
                api: api.clone(),
                stream,
                started: Instant::now(),
                packetizer: Mutex::new(AudioPacketizer::new()),
                on_packet: Box::new(on_packet),
            });
            let mut hook = Box::new(SpaHook::default());
            let events = Box::new(PwStreamEvents {
                version: PW_VERSION_STREAM_EVENTS,
                _pad: 0,
                destroy: None,
                state_changed: None,
                control_info: None,
                io_changed: None,
                param_changed: None,
                add_buffer: None,
                remove_buffer: None,
                process: Some(on_audio_process),
                drained: None,
                command: None,
                trigger_done: None,
            });
            let state_ptr = (&*state as *const AudioState) as *mut c_void;
            (api.pw_stream_add_listener)(
                stream,
                &mut *hook as *mut SpaHook,
                &*events as *const PwStreamEvents,
                state_ptr,
            );

            let mut pod_builder = PodBuilder::new();
            let fmt_pod = pod_builder.build_object(SPA_TYPE_OBJECT_FORMAT, SPA_PARAM_ENUM_FORMAT, |b| {
                b.prop_id(SPA_FORMAT_MEDIA_TYPE, SPA_MEDIA_TYPE_AUDIO);
                b.prop_id(SPA_FORMAT_MEDIA_SUBTYPE, SPA_MEDIA_SUBTYPE_RAW);
                b.prop_id(SPA_FORMAT_AUDIO_FORMAT, SPA_AUDIO_FORMAT_F32_LE);
                b.prop_int(SPA_FORMAT_AUDIO_RATE, 48_000);
                b.prop_int(SPA_FORMAT_AUDIO_CHANNELS, 2);
            });
            let mut params = [fmt_pod];
            let flags = PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS | PW_STREAM_FLAG_RT_PROCESS;
            let rc = (api.pw_stream_connect)(stream, PW_DIRECTION_INPUT as c_uint, u32::MAX, flags as c_uint, params.as_mut_ptr(), 1);
            (api.pw_thread_loop_unlock)(thread_loop);

            if rc < 0 {
                (api.pw_thread_loop_lock)(thread_loop);
                (api.pw_stream_destroy)(stream);
                (api.pw_core_disconnect)(core);
                (api.pw_context_destroy)(context);
                (api.pw_thread_loop_unlock)(thread_loop);
                (api.pw_thread_loop_stop)(thread_loop);
                (api.pw_thread_loop_destroy)(thread_loop);
                return Err(format!("pw_stream_connect(audio) failed: {rc}"));
            }

            Ok(Self {
                api,
                thread_loop,
                context,
                core,
                stream,
                _hook: hook,
                _events: events,
                _state: state,
            })
        }
    }
}

impl Drop for PipeWireAudioCapturer {
    fn drop(&mut self) {
        unsafe {
            (self.api.pw_thread_loop_lock)(self.thread_loop);
            (self.api.pw_stream_destroy)(self.stream);
            (self.api.pw_core_disconnect)(self.core);
            (self.api.pw_context_destroy)(self.context);
            (self.api.pw_thread_loop_unlock)(self.thread_loop);
            (self.api.pw_thread_loop_stop)(self.thread_loop);
            (self.api.pw_thread_loop_destroy)(self.thread_loop);
        }
    }
}
