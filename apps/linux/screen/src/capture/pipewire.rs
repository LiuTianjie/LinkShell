//! Native PipeWire zero-copy screen capture via `dlopen("libpipewire-0.3.so.0")`.
//!
//! Negotiates DMA-BUF (`SPA_DATA_DmaBuf`) first with seamless fallback to `MemFd`/`MemPtr`,
//! reads real compositor damage rectangles (`SPA_META_VideoDamage`) for exact `dirty_pct`,
//! and extracts separate cursor position + RGBA bitmap (`SPA_META_Cursor`).

#![cfg(target_os = "linux")]

use std::ffi::{c_char, c_int, c_uint, c_void, CString};
use std::os::fd::{IntoRawFd, OwnedFd};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::capture::{
    CaptureSource, CapturedFrame, CursorShape, CursorUpdate, DisplayInfo, DmaBufFd, FramePixels,
    NativePortalInput,
};
use crate::core::{base64_encode, encode_rgba_png, PixelFormat};
use crate::dl::DynLib;

// Verified against Ubuntu 24.04 libpipewire-0.3-dev headers (`pw_stream_events` = 96B, v2).
const PW_DIRECTION_INPUT: u32 = 0;
const PW_STREAM_FLAG_AUTOCONNECT: u32 = 1;
const PW_STREAM_FLAG_MAP_BUFFERS: u32 = 4;
const PW_STREAM_FLAG_RT_PROCESS: u32 = 16;
const PW_VERSION_STREAM_EVENTS: u32 = 2;

const SPA_TYPE_ID: u32 = 3;
const SPA_TYPE_INT: u32 = 4;
const SPA_TYPE_RECTANGLE: u32 = 10;
const SPA_TYPE_FRACTION: u32 = 11;
const SPA_TYPE_OBJECT: u32 = 15;
const SPA_TYPE_CHOICE: u32 = 19;

const SPA_CHOICE_RANGE: u32 = 1;
const SPA_CHOICE_ENUM: u32 = 3;

const SPA_PARAM_ENUM_FORMAT: u32 = 3;
const SPA_PARAM_FORMAT: u32 = 4;
const SPA_PARAM_BUFFERS: u32 = 5;
const SPA_PARAM_META: u32 = 6;

const SPA_TYPE_OBJECT_FORMAT: u32 = 0x40003;
const SPA_TYPE_OBJECT_PARAM_BUFFERS: u32 = 0x40004;
const SPA_TYPE_OBJECT_PARAM_META: u32 = 0x40005;

const SPA_FORMAT_MEDIA_TYPE: u32 = 1;
const SPA_FORMAT_MEDIA_SUBTYPE: u32 = 2;
const SPA_FORMAT_VIDEO_FORMAT: u32 = 0x20001;
const SPA_FORMAT_VIDEO_MODIFIER: u32 = 0x20002;
const SPA_FORMAT_VIDEO_SIZE: u32 = 0x20003;
const SPA_FORMAT_VIDEO_FRAMERATE: u32 = 0x20004;
const SPA_FORMAT_VIDEO_MAX_FRAMERATE: u32 = 0x20005;

const SPA_MEDIA_TYPE_VIDEO: u32 = 2;
const SPA_MEDIA_SUBTYPE_RAW: u32 = 1;

const SPA_VIDEO_FORMAT_RGBX: u32 = 7;
const SPA_VIDEO_FORMAT_BGRX: u32 = 8;
const SPA_VIDEO_FORMAT_RGBA: u32 = 11;
const SPA_VIDEO_FORMAT_BGRA: u32 = 12;
const SPA_VIDEO_FORMAT_NV12: u32 = 23;

const SPA_PARAM_META_TYPE: u32 = 1;
const SPA_PARAM_META_SIZE: u32 = 2;
const SPA_META_VIDEO_DAMAGE: u32 = 3;
const SPA_META_CURSOR: u32 = 5;

const SPA_PARAM_BUFFERS_DATA_TYPE: u32 = 6;
const SPA_DATA_MEM_PTR: u32 = 1;
const SPA_DATA_MEM_FD: u32 = 2;
const SPA_DATA_DMA_BUF: u32 = 3;

// DRM fourcc codes (little-endian ASCII).
const DRM_FORMAT_XRGB8888: u32 = u32::from_le_bytes(*b"XR24");
const DRM_FORMAT_ARGB8888: u32 = u32::from_le_bytes(*b"AR24");
const DRM_FORMAT_XBGR8888: u32 = u32::from_le_bytes(*b"XB24");
const DRM_FORMAT_ABGR8888: u32 = u32::from_le_bytes(*b"AB24");
const DRM_FORMAT_NV12: u32 = u32::from_le_bytes(*b"NV12");

#[repr(C)]
pub(crate) struct SpaPod {
    pub(crate) size: u32,
    pub(crate) kind: u32,
}

#[repr(C)]
pub(crate) struct SpaHook {
    pub(crate) link: [*mut c_void; 2],
    pub(crate) funcs: *const c_void,
    pub(crate) data: *mut c_void,
    pub(crate) removed: Option<extern "C" fn(*mut SpaHook)>,
    pub(crate) priv_: *mut c_void,
}

impl Default for SpaHook {
    fn default() -> Self {
        Self {
            link: [ptr::null_mut(); 2],
            funcs: ptr::null(),
            data: ptr::null_mut(),
            removed: None,
            priv_: ptr::null_mut(),
        }
    }
}

#[repr(C)]
pub(crate) struct PwStreamEvents {
    pub(crate) version: u32,
    pub(crate) _pad: u32,
    pub(crate) destroy: Option<extern "C" fn(*mut c_void)>,
    pub(crate) state_changed: Option<extern "C" fn(*mut c_void, c_int, c_int, *const c_char)>,
    pub(crate) control_info: Option<extern "C" fn(*mut c_void, u32, *const c_void)>,
    pub(crate) io_changed: Option<extern "C" fn(*mut c_void, u32, *mut c_void, u32)>,
    pub(crate) param_changed: Option<extern "C" fn(*mut c_void, u32, *const SpaPod)>,
    pub(crate) add_buffer: Option<extern "C" fn(*mut c_void, *mut PwBuffer)>,
    pub(crate) remove_buffer: Option<extern "C" fn(*mut c_void, *mut PwBuffer)>,
    pub(crate) process: Option<extern "C" fn(*mut c_void)>,
    pub(crate) drained: Option<extern "C" fn(*mut c_void)>,
    pub(crate) command: Option<extern "C" fn(*mut c_void, *const c_void)>,
    pub(crate) trigger_done: Option<extern "C" fn(*mut c_void)>,
}

const _: () = assert!(std::mem::size_of::<PwStreamEvents>() == 96);

#[repr(C)]
pub(crate) struct PwBuffer {
    pub(crate) buffer: *mut SpaBuffer,
    pub(crate) user_data: *mut c_void,
    pub(crate) size: u64,
    pub(crate) requested: u64,
    pub(crate) time: u64,
}

#[repr(C)]
pub(crate) struct SpaBuffer {
    pub(crate) n_metas: u32,
    pub(crate) n_datas: u32,
    pub(crate) metas: *mut SpaMeta,
    pub(crate) datas: *mut SpaData,
}

#[repr(C)]
pub(crate) struct SpaMeta {
    pub(crate) kind: u32,
    pub(crate) size: u32,
    pub(crate) data: *mut c_void,
}

#[repr(C)]
pub(crate) struct SpaChunk {
    pub(crate) offset: u32,
    pub(crate) size: u32,
    pub(crate) stride: i32,
    pub(crate) flags: i32,
}

#[repr(C)]
pub(crate) struct SpaData {
    pub(crate) kind: u32,
    pub(crate) flags: u32,
    pub(crate) fd: i64,
    pub(crate) mapoffset: u32,
    pub(crate) maxsize: u32,
    pub(crate) data: *mut c_void,
    pub(crate) chunk: *mut SpaChunk,
}

#[repr(C)]
struct SpaRegion {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[repr(C)]
struct SpaMetaCursor {
    id: u32,
    flags: u32,
    pos_x: i32,
    pos_y: i32,
    hot_x: i32,
    hot_y: i32,
    bitmap_offset: u32,
}

#[repr(C)]
struct SpaMetaBitmap {
    format: u32,
    width: u32,
    height: u32,
    stride: i32,
    offset: u32,
}

pub struct PwApi {
    _lib: DynLib,
    pub pw_init: unsafe extern "C" fn(*mut c_int, *mut *mut *mut c_char),
    pub pw_thread_loop_new: unsafe extern "C" fn(*const c_char, *const c_void) -> *mut c_void,
    pub pw_thread_loop_destroy: unsafe extern "C" fn(*mut c_void),
    pub pw_thread_loop_start: unsafe extern "C" fn(*mut c_void) -> c_int,
    pub pw_thread_loop_stop: unsafe extern "C" fn(*mut c_void),
    pub pw_thread_loop_lock: unsafe extern "C" fn(*mut c_void),
    pub pw_thread_loop_unlock: unsafe extern "C" fn(*mut c_void),
    pub pw_thread_loop_get_loop: unsafe extern "C" fn(*mut c_void) -> *mut c_void,
    pub pw_context_new: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void,
    pub pw_context_destroy: unsafe extern "C" fn(*mut c_void),
    pub pw_context_connect: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void,
    pub pw_context_connect_fd: unsafe extern "C" fn(*mut c_void, c_int, *mut c_void, usize) -> *mut c_void,
    pub pw_core_disconnect: unsafe extern "C" fn(*mut c_void) -> c_int,
    pub pw_properties_new_string: unsafe extern "C" fn(*const c_char) -> *mut c_void,
    pub pw_stream_new: unsafe extern "C" fn(*mut c_void, *const c_char, *mut c_void) -> *mut c_void,
    pub pw_stream_add_listener: unsafe extern "C" fn(*mut c_void, *mut SpaHook, *const PwStreamEvents, *mut c_void),
    pub pw_stream_connect: unsafe extern "C" fn(*mut c_void, c_uint, u32, c_uint, *mut *const SpaPod, u32) -> c_int,
    pub pw_stream_update_params: unsafe extern "C" fn(*mut c_void, *mut *const SpaPod, u32) -> c_int,
    pub pw_stream_dequeue_buffer: unsafe extern "C" fn(*mut c_void) -> *mut PwBuffer,
    pub pw_stream_queue_buffer: unsafe extern "C" fn(*mut c_void, *mut PwBuffer) -> c_int,
    pub pw_stream_destroy: unsafe extern "C" fn(*mut c_void),
}

unsafe impl Send for PwApi {}
unsafe impl Sync for PwApi {}

impl PwApi {
    pub fn load() -> Result<Arc<Self>, String> {
        let lib = DynLib::open_any(&["libpipewire-0.3.so.0", "libpipewire-0.3.so"])
            .ok_or_else(|| "libpipewire-0.3.so.0 not found".to_owned())?;
        unsafe {
            let api = Self {
                pw_init: lib.symbol("pw_init").ok_or("missing pw_init")?,
                pw_thread_loop_new: lib.symbol("pw_thread_loop_new").ok_or("missing pw_thread_loop_new")?,
                pw_thread_loop_destroy: lib.symbol("pw_thread_loop_destroy").ok_or("missing pw_thread_loop_destroy")?,
                pw_thread_loop_start: lib.symbol("pw_thread_loop_start").ok_or("missing pw_thread_loop_start")?,
                pw_thread_loop_stop: lib.symbol("pw_thread_loop_stop").ok_or("missing pw_thread_loop_stop")?,
                pw_thread_loop_lock: lib.symbol("pw_thread_loop_lock").ok_or("missing pw_thread_loop_lock")?,
                pw_thread_loop_unlock: lib.symbol("pw_thread_loop_unlock").ok_or("missing pw_thread_loop_unlock")?,
                pw_thread_loop_get_loop: lib.symbol("pw_thread_loop_get_loop").ok_or("missing pw_thread_loop_get_loop")?,
                pw_context_new: lib.symbol("pw_context_new").ok_or("missing pw_context_new")?,
                pw_context_destroy: lib.symbol("pw_context_destroy").ok_or("missing pw_context_destroy")?,
                pw_context_connect: lib.symbol("pw_context_connect").ok_or("missing pw_context_connect")?,
                pw_context_connect_fd: lib.symbol("pw_context_connect_fd").ok_or("missing pw_context_connect_fd")?,
                pw_core_disconnect: lib.symbol("pw_core_disconnect").ok_or("missing pw_core_disconnect")?,
                pw_properties_new_string: lib.symbol("pw_properties_new_string").ok_or("missing pw_properties_new_string")?,
                pw_stream_new: lib.symbol("pw_stream_new").ok_or("missing pw_stream_new")?,
                pw_stream_add_listener: lib.symbol("pw_stream_add_listener").ok_or("missing pw_stream_add_listener")?,
                pw_stream_connect: lib.symbol("pw_stream_connect").ok_or("missing pw_stream_connect")?,
                pw_stream_update_params: lib.symbol("pw_stream_update_params").ok_or("missing pw_stream_update_params")?,
                pw_stream_dequeue_buffer: lib.symbol("pw_stream_dequeue_buffer").ok_or("missing pw_stream_dequeue_buffer")?,
                pw_stream_queue_buffer: lib.symbol("pw_stream_queue_buffer").ok_or("missing pw_stream_queue_buffer")?,
                pw_stream_destroy: lib.symbol("pw_stream_destroy").ok_or("missing pw_stream_destroy")?,
                _lib: lib,
            };
            let mut argc: c_int = 0;
            (api.pw_init)(&mut argc, ptr::null_mut());
            Ok(Arc::new(api))
        }
    }
}

// ── Minimal Aligned SPA POD Builder ─────────────────────────────────────────

pub struct PodBuilder {
    buf: Vec<u8>,
}

impl PodBuilder {
    pub fn new() -> Self {
        Self { buf: Vec::with_capacity(512) }
    }

    fn pad8(&mut self) {
        while self.buf.len() % 8 != 0 {
            self.buf.push(0);
        }
    }

    fn push_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_ne_bytes());
    }

    fn push_i32(&mut self, v: i32) {
        self.buf.extend_from_slice(&v.to_ne_bytes());
    }

    pub fn build_object(&mut self, obj_type: u32, obj_id: u32, body: impl FnOnce(&mut Self)) -> *const SpaPod {
        self.pad8();
        let start = self.buf.len();
        self.push_u32(0); // size placeholder
        self.push_u32(SPA_TYPE_OBJECT);
        self.push_u32(obj_type);
        self.push_u32(obj_id);
        body(self);
        self.pad8();
        let body_len = (self.buf.len() - start - 8) as u32;
        self.buf[start..start + 4].copy_from_slice(&body_len.to_ne_bytes());
        unsafe { self.buf.as_ptr().add(start) as *const SpaPod }
    }

    pub fn prop_id(&mut self, key: u32, val: u32) {
        self.push_u32(key);
        self.push_u32(0); // flags
        self.push_u32(4);
        self.push_u32(SPA_TYPE_ID);
        self.push_u32(val);
        self.pad8();
    }

    pub fn prop_int(&mut self, key: u32, val: i32) {
        self.push_u32(key);
        self.push_u32(0);
        self.push_u32(4);
        self.push_u32(SPA_TYPE_INT);
        self.push_i32(val);
        self.pad8();
    }

    pub fn prop_choice_enum_ids(&mut self, key: u32, vals: &[u32]) {
        self.push_u32(key);
        self.push_u32(0);
        let choice_size = (16 + vals.len() * 4) as u32;
        self.push_u32(choice_size);
        self.push_u32(SPA_TYPE_CHOICE);
        self.push_u32(SPA_CHOICE_ENUM);
        self.push_u32(0);
        self.push_u32(4);
        self.push_u32(SPA_TYPE_ID);
        for &v in vals {
            self.push_u32(v);
        }
        self.pad8();
    }

    pub fn prop_choice_range_rect(&mut self, key: u32, def: (u32, u32), min: (u32, u32), max: (u32, u32)) {
        self.push_u32(key);
        self.push_u32(0);
        self.push_u32(16 + 3 * 8);
        self.push_u32(SPA_TYPE_CHOICE);
        self.push_u32(SPA_CHOICE_RANGE);
        self.push_u32(0);
        self.push_u32(8);
        self.push_u32(SPA_TYPE_RECTANGLE);
        for (w, h) in [def, min, max] {
            self.push_u32(w);
            self.push_u32(h);
        }
        self.pad8();
    }

    pub fn prop_choice_range_fraction(&mut self, key: u32, def: (u32, u32), min: (u32, u32), max: (u32, u32)) {
        self.push_u32(key);
        self.push_u32(0);
        self.push_u32(16 + 3 * 8);
        self.push_u32(SPA_TYPE_CHOICE);
        self.push_u32(SPA_CHOICE_RANGE);
        self.push_u32(0);
        self.push_u32(8);
        self.push_u32(SPA_TYPE_FRACTION);
        for (n, d) in [def, min, max] {
            self.push_u32(n);
            self.push_u32(d);
        }
        self.pad8();
    }

    pub fn prop_choice_range_int(&mut self, key: u32, def: i32, min: i32, max: i32) {
        self.push_u32(key);
        self.push_u32(0);
        self.push_u32(16 + 3 * 4);
        self.push_u32(SPA_TYPE_CHOICE);
        self.push_u32(SPA_CHOICE_RANGE);
        self.push_u32(0);
        self.push_u32(4);
        self.push_u32(SPA_TYPE_INT);
        self.push_i32(def);
        self.push_i32(min);
        self.push_i32(max);
        self.pad8();
    }
}

/// Parses width, height, SPA video format, and optional DRM modifier out of an SPA `Format` object POD.
fn parse_video_format_pod(pod: *const SpaPod) -> Option<(u32, u32, u32, u64)> {
    if pod.is_null() {
        return None;
    }
    unsafe {
        if (*pod).kind != SPA_TYPE_OBJECT {
            return None;
        }
        let size = (*pod).size as usize;
        if size < 8 {
            return None;
        }
        let bytes = std::slice::from_raw_parts((pod as *const u8).add(8), size);
        let obj_type = u32::from_ne_bytes(bytes[0..4].try_into().ok()?);
        if obj_type != SPA_TYPE_OBJECT_FORMAT {
            return None;
        }
        let mut off = 8usize;
        let mut fmt = 0u32;
        let mut width = 0u32;
        let mut height = 0u32;
        let mut modifier = 0u64;
        while off + 16 <= bytes.len() {
            let key = u32::from_ne_bytes(bytes[off..off + 4].try_into().ok()?);
            let val_size = u32::from_ne_bytes(bytes[off + 8..off + 12].try_into().ok()?) as usize;
            let val_type = u32::from_ne_bytes(bytes[off + 12..off + 16].try_into().ok()?);
            let val_start = off + 16;
            if val_start + val_size > bytes.len() {
                break;
            }
            let val = &bytes[val_start..val_start + val_size];
            match (key, val_type) {
                (SPA_FORMAT_VIDEO_FORMAT, SPA_TYPE_ID) if val.len() >= 4 => {
                    fmt = u32::from_ne_bytes(val[0..4].try_into().ok()?);
                }
                (SPA_FORMAT_VIDEO_SIZE, SPA_TYPE_RECTANGLE) if val.len() >= 8 => {
                    width = u32::from_ne_bytes(val[0..4].try_into().ok()?);
                    height = u32::from_ne_bytes(val[4..8].try_into().ok()?);
                }
                (SPA_FORMAT_VIDEO_MODIFIER, 5) if val.len() >= 8 => {
                    // SPA_TYPE_Long = 5
                    modifier = u64::from_ne_bytes(val[0..8].try_into().ok()?);
                }
                _ => {}
            }
            let padded = (val_size + 7) & !7;
            off = val_start + padded;
        }
        if width >= 16 && height >= 16 && fmt != 0 {
            Some((width, height, fmt, modifier))
        } else {
            None
        }
    }
}

fn spa_format_to_drm_fourcc(spa_fmt: u32) -> (u32, PixelFormat) {
    match spa_fmt {
        SPA_VIDEO_FORMAT_BGRA => (DRM_FORMAT_ARGB8888, PixelFormat::Bgrx),
        SPA_VIDEO_FORMAT_BGRX => (DRM_FORMAT_XRGB8888, PixelFormat::Bgrx),
        SPA_VIDEO_FORMAT_RGBA => (DRM_FORMAT_ABGR8888, PixelFormat::Rgbx),
        SPA_VIDEO_FORMAT_RGBX => (DRM_FORMAT_XBGR8888, PixelFormat::Rgbx),
        SPA_VIDEO_FORMAT_NV12 => (DRM_FORMAT_NV12, PixelFormat::Nv12),
        _ => (DRM_FORMAT_XRGB8888, PixelFormat::Bgrx),
    }
}

struct StreamState {
    api: Arc<PwApi>,
    stream: *mut c_void,
    started: Instant,
    width: AtomicU32,
    height: AtomicU32,
    spa_format: AtomicU32,
    modifier: Mutex<u64>,
    stream_error: AtomicBool,
    saw_cursor_meta: AtomicBool,
    latest_frame: Mutex<Option<CapturedFrame>>,
    frame_cv: Condvar,
    latest_cursor: Mutex<Option<CursorUpdate>>,
    last_cursor_id: AtomicU32,
}

unsafe impl Send for StreamState {}
unsafe impl Sync for StreamState {}

extern "C" fn on_state_changed(data: *mut c_void, _old: c_int, state: c_int, _err: *const c_char) {
    if data.is_null() {
        return;
    }
    let st = unsafe { &*(data as *const StreamState) };
    if state < 0 {
        st.stream_error.store(true, Ordering::SeqCst);
        st.frame_cv.notify_all();
    }
}

extern "C" fn on_param_changed(data: *mut c_void, id: u32, param: *const SpaPod) {
    if data.is_null() || id != SPA_PARAM_FORMAT || param.is_null() {
        return;
    }
    let st = unsafe { &*(data as *const StreamState) };
    let Some((w, h, fmt, modifier)) = parse_video_format_pod(param) else {
        return;
    };
    st.width.store(w, Ordering::SeqCst);
    st.height.store(h, Ordering::SeqCst);
    st.spa_format.store(fmt, Ordering::SeqCst);
    *st.modifier.lock().unwrap() = modifier;

    // Request DMA-BUF + MemFd + MemPtr buffers AND VideoDamage + Cursor metadata!
    let mut b1 = PodBuilder::new();
    let buf_pod = b1.build_object(SPA_TYPE_OBJECT_PARAM_BUFFERS, SPA_PARAM_BUFFERS, |b| {
        let mask = (1i32 << SPA_DATA_DMA_BUF) | (1i32 << SPA_DATA_MEM_FD) | (1i32 << SPA_DATA_MEM_PTR);
        b.prop_int(SPA_PARAM_BUFFERS_DATA_TYPE, mask);
    });
    let mut b2 = PodBuilder::new();
    let dmg_pod = b2.build_object(SPA_TYPE_OBJECT_PARAM_META, SPA_PARAM_META, |b| {
        b.prop_id(SPA_PARAM_META_TYPE, SPA_META_VIDEO_DAMAGE);
        b.prop_choice_range_int(SPA_PARAM_META_SIZE, 16 * 16, 16, 16 * 64);
    });
    let mut b3 = PodBuilder::new();
    let cur_pod = b3.build_object(SPA_TYPE_OBJECT_PARAM_META, SPA_PARAM_META, |b| {
        b.prop_id(SPA_PARAM_META_TYPE, SPA_META_CURSOR);
        b.prop_choice_range_int(SPA_PARAM_META_SIZE, 64 * 64 * 4 + 64, 64, 128 * 128 * 4 + 64);
    });
    let mut params = [buf_pod, dmg_pod, cur_pod];
    unsafe {
        (st.api.pw_stream_update_params)(st.stream, params.as_mut_ptr(), params.len() as u32);
    }
}

extern "C" fn on_process(data: *mut c_void) {
    if data.is_null() {
        return;
    }
    let st = unsafe { &*(data as *const StreamState) };
    let pw_buf = unsafe { (st.api.pw_stream_dequeue_buffer)(st.stream) };
    if pw_buf.is_null() {
        return;
    }

    let w = st.width.load(Ordering::SeqCst);
    let h = st.height.load(Ordering::SeqCst);
    let spa_fmt = st.spa_format.load(Ordering::SeqCst);

    unsafe {
        let spa_buf = (*pw_buf).buffer;
        if !spa_buf.is_null() && w >= 16 && h >= 16 {
            let captured_us = st.started.elapsed().as_micros() as u64;
            let mut dirty_pct = 100u8;

            // Parse SPA metadata: real damage rectangles + separate cursor position & bitmap!
            if (*spa_buf).n_metas > 0 && !(*spa_buf).metas.is_null() {
                let metas = std::slice::from_raw_parts((*spa_buf).metas, (*spa_buf).n_metas as usize);
                for meta in metas {
                    if meta.data.is_null() {
                        continue;
                    }
                    if meta.kind == SPA_META_VIDEO_DAMAGE && meta.size >= 16 {
                        let count = (meta.size as usize) / std::mem::size_of::<SpaRegion>();
                        let regions = std::slice::from_raw_parts(meta.data as *const SpaRegion, count);
                        let mut damaged_px = 0u64;
                        let mut any_valid = false;
                        for r in regions {
                            if r.width == 0 || r.height == 0 {
                                break;
                            }
                            any_valid = true;
                            damaged_px = damaged_px.saturating_add(u64::from(r.width) * u64::from(r.height));
                        }
                        if any_valid {
                            let total = u64::from(w) * u64::from(h);
                            dirty_pct = ((damaged_px.saturating_mul(100)) / total.max(1)).clamp(1, 100) as u8;
                        }
                    } else if meta.kind == SPA_META_CURSOR && (meta.size as usize) >= std::mem::size_of::<SpaMetaCursor>() {
                        let cur = &*(meta.data as *const SpaMetaCursor);
                        if cur.id != 0 {
                            st.saw_cursor_meta.store(true, Ordering::Relaxed);
                            let nx = (f64::from(cur.pos_x) / f64::from(w.max(1))).clamp(0.0, 1.0);
                            let ny = (f64::from(cur.pos_y) / f64::from(h.max(1))).clamp(0.0, 1.0);
                            let mut shape = None;
                            if cur.bitmap_offset != 0 {
                                let prev_id = st.last_cursor_id.swap(cur.id, Ordering::Relaxed);
                                if prev_id != cur.id {
                                    let bm_off = cur.bitmap_offset as usize;
                                    if bm_off + std::mem::size_of::<SpaMetaBitmap>() <= meta.size as usize {
                                        let bm = &*((meta.data as *const u8).add(bm_off) as *const SpaMetaBitmap);
                                        let px_off = bm_off + bm.offset as usize;
                                        let row_bytes = (bm.width as usize).saturating_mul(4);
                                        let stride = bm.stride.max(0) as usize;
                                        let needed = px_off.saturating_add(stride.saturating_mul(bm.height as usize));
                                        if bm.width > 0 && bm.width <= 256 && bm.height > 0 && bm.height <= 256 && stride >= row_bytes && needed <= meta.size as usize {
                                            let src = std::slice::from_raw_parts((meta.data as *const u8).add(px_off), stride * bm.height as usize);
                                            let mut rgba = Vec::with_capacity(row_bytes * bm.height as usize);
                                            let is_bgra = bm.format == SPA_VIDEO_FORMAT_BGRA || bm.format == SPA_VIDEO_FORMAT_BGRX;
                                            for row in 0..bm.height as usize {
                                                let srow = &src[row * stride..row * stride + row_bytes];
                                                for px in srow.chunks_exact(4) {
                                                    if is_bgra {
                                                        rgba.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
                                                    } else {
                                                        rgba.extend_from_slice(px);
                                                    }
                                                }
                                            }
                                            if let Some(png) = encode_rgba_png(bm.width, bm.height, &rgba) {
                                                shape = Some(CursorShape {
                                                    id: format!("pw-{}", cur.id),
                                                    png_base64: base64_encode(&png),
                                                    w: bm.width,
                                                    h: bm.height,
                                                    hot_x: cur.hot_x,
                                                    hot_y: cur.hot_y,
                                                    display_w: w,
                                                    display_h: h,
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                            *st.latest_cursor.lock().unwrap() = Some(CursorUpdate {
                                x: nx,
                                y: ny,
                                visible: true,
                                shape,
                            });
                        }
                    }
                }
            }

            // Extract video plane: prefer zero-copy DMA-BUF fd, fallback to MemPtr / MemFd.
            if (*spa_buf).n_datas > 0 && !(*spa_buf).datas.is_null() {
                let d0 = &*(*spa_buf).datas;
                let (fourcc, pix_fmt) = spa_format_to_drm_fourcc(spa_fmt);
                let (offset, size, stride) = if !d0.chunk.is_null() {
                    let c = &*d0.chunk;
                    (c.offset, c.size, c.stride.max(0) as u32)
                } else {
                    (0, d0.maxsize, w * 4)
                };
                let effective_stride = if stride > 0 { stride } else if pix_fmt == PixelFormat::Nv12 { w } else { w * 4 };

                let pixels = if d0.kind == SPA_DATA_DMA_BUF && d0.fd >= 0 {
                    DmaBufFd::from_dup(d0.fd as i32).map(|fd| FramePixels::DmaBuf {
                        fd,
                        width: w,
                        height: h,
                        fourcc,
                        stride: effective_stride,
                        offset,
                        modifier: *st.modifier.lock().unwrap(),
                    })
                } else if !d0.data.is_null() && size > 0 {
                    let avail = d0.maxsize.saturating_sub(offset) as usize;
                    let copy_len = (size as usize).min(avail);
                    if copy_len > 0 {
                        let slice = std::slice::from_raw_parts((d0.data as *const u8).add(offset as usize), copy_len);
                        Some(FramePixels::Cpu {
                            data: slice.to_vec(),
                            width: w,
                            height: h,
                            stride: effective_stride,
                            format: pix_fmt,
                        })
                    } else {
                        None
                    }
                } else {
                    None
                };

                if let Some(pixels) = pixels {
                    let mut slot = st.latest_frame.lock().unwrap();
                    *slot = Some(CapturedFrame {
                        pixels,
                        captured_us,
                        dirty_pct,
                    });
                    st.frame_cv.notify_one();
                }
            }
        }
        (st.api.pw_stream_queue_buffer)(st.stream, pw_buf);
    }
}

pub struct PipeWireCapturer {
    api: Arc<PwApi>,
    thread_loop: *mut c_void,
    context: *mut c_void,
    core: *mut c_void,
    stream: *mut c_void,
    _hook: Box<SpaHook>,
    _events: Box<PwStreamEvents>,
    state: Box<StreamState>,
    display: DisplayInfo,
    node_id: u32,
    portal_input: Option<Arc<dyn NativePortalInput>>,
    _keepalive: Option<Box<dyn Send>>,
}

unsafe impl Send for PipeWireCapturer {}

impl PipeWireCapturer {
    pub fn open(
        pw_fd: Option<OwnedFd>,
        node_id: u32,
        display: DisplayInfo,
        max_fps: u32,
        portal_input: Option<Arc<dyn NativePortalInput>>,
        keepalive: Option<Box<dyn Send>>,
    ) -> Result<Self, String> {
        let api = PwApi::load()?;
        unsafe {
            let loop_name = CString::new("linkshell-pw-video").unwrap();
            let thread_loop = (api.pw_thread_loop_new)(loop_name.as_ptr(), ptr::null());
            if thread_loop.is_null() {
                return Err("pw_thread_loop_new failed".to_owned());
            }
            if (api.pw_thread_loop_start)(thread_loop) != 0 {
                (api.pw_thread_loop_destroy)(thread_loop);
                return Err("pw_thread_loop_start failed".to_owned());
            }
            (api.pw_thread_loop_lock)(thread_loop);

            let pw_loop = (api.pw_thread_loop_get_loop)(thread_loop);
            let context = (api.pw_context_new)(pw_loop, ptr::null_mut(), 0);
            if context.is_null() {
                (api.pw_thread_loop_unlock)(thread_loop);
                (api.pw_thread_loop_stop)(thread_loop);
                (api.pw_thread_loop_destroy)(thread_loop);
                return Err("pw_context_new failed".to_owned());
            }

            let core = if let Some(fd) = pw_fd {
                (api.pw_context_connect_fd)(context, fd.into_raw_fd(), ptr::null_mut(), 0)
            } else {
                (api.pw_context_connect)(context, ptr::null_mut(), 0)
            };
            if core.is_null() {
                (api.pw_context_destroy)(context);
                (api.pw_thread_loop_unlock)(thread_loop);
                (api.pw_thread_loop_stop)(thread_loop);
                (api.pw_thread_loop_destroy)(thread_loop);
                return Err("pw_context_connect failed".to_owned());
            }

            let props_str = CString::new("media.type=Video media.category=Capture media.role=Screen").unwrap();
            let props = (api.pw_properties_new_string)(props_str.as_ptr());
            let stream_name = CString::new("linkshell-screen").unwrap();
            let stream = (api.pw_stream_new)(core, stream_name.as_ptr(), props);
            if stream.is_null() {
                (api.pw_core_disconnect)(core);
                (api.pw_context_destroy)(context);
                (api.pw_thread_loop_unlock)(thread_loop);
                (api.pw_thread_loop_stop)(thread_loop);
                (api.pw_thread_loop_destroy)(thread_loop);
                return Err("pw_stream_new failed".to_owned());
            }

            let state = Box::new(StreamState {
                api: api.clone(),
                stream,
                started: Instant::now(),
                width: AtomicU32::new(display.w),
                height: AtomicU32::new(display.h),
                spa_format: AtomicU32::new(0),
                modifier: Mutex::new(0),
                stream_error: AtomicBool::new(false),
                saw_cursor_meta: AtomicBool::new(false),
                latest_frame: Mutex::new(None),
                frame_cv: Condvar::new(),
                latest_cursor: Mutex::new(None),
                last_cursor_id: AtomicU32::new(0),
            });

            let mut hook = Box::new(SpaHook::default());
            let events = Box::new(PwStreamEvents {
                version: PW_VERSION_STREAM_EVENTS,
                _pad: 0,
                destroy: None,
                state_changed: Some(on_state_changed),
                control_info: None,
                io_changed: None,
                param_changed: Some(on_param_changed),
                add_buffer: None,
                remove_buffer: None,
                process: Some(on_process),
                drained: None,
                command: None,
                trigger_done: None,
            });

            let state_ptr = (&*state as *const StreamState) as *mut c_void;
            (api.pw_stream_add_listener)(stream, &mut *hook, &*events, state_ptr);

            let mut pod_builder = PodBuilder::new();
            let fps_cap = max_fps.clamp(1, 120);
            let format_pod = pod_builder.build_object(SPA_TYPE_OBJECT_FORMAT, SPA_PARAM_ENUM_FORMAT, |b| {
                b.prop_id(SPA_FORMAT_MEDIA_TYPE, SPA_MEDIA_TYPE_VIDEO);
                b.prop_id(SPA_FORMAT_MEDIA_SUBTYPE, SPA_MEDIA_SUBTYPE_RAW);
                b.prop_choice_enum_ids(
                    SPA_FORMAT_VIDEO_FORMAT,
                    &[
                        SPA_VIDEO_FORMAT_BGRX,
                        SPA_VIDEO_FORMAT_BGRX,
                        SPA_VIDEO_FORMAT_BGRA,
                        SPA_VIDEO_FORMAT_RGBX,
                        SPA_VIDEO_FORMAT_RGBA,
                        SPA_VIDEO_FORMAT_NV12,
                    ],
                );
                b.prop_choice_range_rect(SPA_FORMAT_VIDEO_SIZE, (1920, 1080), (64, 64), (7680, 4320));
                b.prop_choice_range_fraction(SPA_FORMAT_VIDEO_FRAMERATE, (0, 1), (0, 1), (fps_cap, 1));
                b.prop_choice_range_fraction(SPA_FORMAT_VIDEO_MAX_FRAMERATE, (fps_cap, 1), (1, 1), (120, 1));
            });
            let mut params = [format_pod];
            let flags = PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS | PW_STREAM_FLAG_RT_PROCESS;
            let rc = (api.pw_stream_connect)(stream, PW_DIRECTION_INPUT, node_id, flags, params.as_mut_ptr(), 1);
            (api.pw_thread_loop_unlock)(thread_loop);

            if rc < 0 {
                (api.pw_thread_loop_lock)(thread_loop);
                (api.pw_stream_destroy)(stream);
                (api.pw_core_disconnect)(core);
                (api.pw_context_destroy)(context);
                (api.pw_thread_loop_unlock)(thread_loop);
                (api.pw_thread_loop_stop)(thread_loop);
                (api.pw_thread_loop_destroy)(thread_loop);
                return Err(format!("pw_stream_connect(node={node_id}) failed: {rc}"));
            }

            Ok(Self {
                api,
                thread_loop,
                context,
                core,
                stream,
                _hook: hook,
                _events: events,
                state,
                display,
                node_id,
                portal_input,
                _keepalive: keepalive,
            })
        }
    }
}

impl CaptureSource for PipeWireCapturer {
    fn backend_name(&self) -> &'static str {
        "wayland-pipewire-dmabuf"
    }

    fn display(&self) -> &DisplayInfo {
        &self.display
    }

    fn cursor_embedded(&self) -> bool {
        !self.state.saw_cursor_meta.load(Ordering::Relaxed)
    }

    fn next_frame(&mut self, timeout: Duration) -> Result<Option<CapturedFrame>, String> {
        if self.state.stream_error.load(Ordering::SeqCst) {
            return Err("PipeWire video stream entered error state".to_owned());
        }
        let mut guard = self.state.latest_frame.lock().unwrap();
        if let Some(frame) = guard.take() {
            let (fw, fh) = frame.pixels.dimensions();
            if fw >= 64 && fh >= 64 {
                self.display.w = fw;
                self.display.h = fh;
            }
            return Ok(Some(frame));
        }
        let (mut guard, _) = self.state.frame_cv.wait_timeout(guard, timeout).unwrap();
        if self.state.stream_error.load(Ordering::SeqCst) {
            return Err("PipeWire video stream entered error state".to_owned());
        }
        let frame = guard.take();
        if let Some(ref f) = frame {
            let (fw, fh) = f.pixels.dimensions();
            if fw >= 64 && fh >= 64 {
                self.display.w = fw;
                self.display.h = fh;
            }
        }
        Ok(frame)
    }

    fn poll_cursor(&mut self) -> Option<CursorUpdate> {
        self.state.latest_cursor.lock().unwrap().take()
    }

    fn portal_input(&self) -> Option<(Arc<dyn NativePortalInput>, u32)> {
        self.portal_input.clone().map(|p| (p, self.node_id))
    }
}

impl Drop for PipeWireCapturer {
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
