//! Native NVIDIA CUDA + EGL DMA-BUF zero-copy + NVENC v11.1 hardware encoder via `dlopen`.
//!
//! Zero compile-time SDK dependency; supports Maxwell (Quadro K620) through Blackwell:
//! - True zero-copy DMA-BUF -> `EGLImageKHR` -> `cuGraphicsEGLRegisterImage` -> NVENC `CUarray`
//! - Fast pitched CUDA DMA upload (`cuMemcpy2D_v2`) with hardware RGB->YUV CSC inside NVENC
//! - H.264 & HEVC, YUV 4:2:0 & YUV 4:4:4 crisp text, Hardware 2-slot LTR (`ltrTrustMode=1`),
//!   infinite GOP, instant `FORCEIDR | OUTPUT_SPSPPS`, and zero-restart `nvEncReconfigureEncoder`.

#![cfg(target_os = "linux")]

use std::ffi::{c_char, c_int, c_uint, c_void};
use std::ptr;

use crate::capture::FramePixels;
use crate::core::{low_latency_vbv_bytes, scale_rgbx, ChromaMode, H264Profile, PixelFormat, VideoCodec};
use crate::dl::DynLib;
use crate::encode::{EncodeParams, EncodeRequest, EncoderCapabilities, VideoEncoder};

// ── Verified NVENC SDK 11.1 Constants & Byte Offsets ────────────────────────

const NVENCAPI_VERSION: u32 = 0x0100_000b;
const NV_ENCODE_API_FUNCTION_LIST_VER: u32 = 0x7102_000b;
const NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER: u32 = 0x7101_000b;
const NV_ENC_INITIALIZE_PARAMS_VER: u32 = 0xf105_000b;
const NV_ENC_RECONFIGURE_PARAMS_VER: u32 = 0xf101_000b;
const NV_ENC_CONFIG_VER: u32 = 0xf107_000b;
const NV_ENC_PRESET_CONFIG_VER: u32 = 0xf104_000b;
const NV_ENC_CREATE_BITSTREAM_BUFFER_VER: u32 = 0x7101_000b;
const NV_ENC_LOCK_BITSTREAM_VER: u32 = 0x7101_000b;
const NV_ENC_PIC_PARAMS_VER: u32 = 0xf104_000b;
const NV_ENC_REGISTER_RESOURCE_VER: u32 = 0x7103_000b;
const NV_ENC_MAP_INPUT_RESOURCE_VER: u32 = 0x7104_000b;
const NV_ENC_CAPS_PARAM_VER: u32 = 0x7101_000b;

const NV_ENC_DEVICE_TYPE_CUDA: u32 = 1;
const NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY: u32 = 3;
const NV_ENC_PARAMS_RC_CBR: u32 = 2;
const NV_ENC_BUFFER_FORMAT_NV12: u32 = 0x0000_0001;
const NV_ENC_BUFFER_FORMAT_ARGB: u32 = 0x0100_0000;
const NV_ENC_BUFFER_FORMAT_ABGR: u32 = 0x1000_0000;
const NV_ENC_INPUT_RESOURCE_TYPE_CUDADEVICEPTR: u32 = 1;
const NV_ENC_INPUT_RESOURCE_TYPE_CUDAARRAY: u32 = 2;
const NV_ENC_INPUT_IMAGE: u32 = 0;

const NV_ENC_PIC_FLAG_FORCEINTRA: u32 = 1;
const NV_ENC_PIC_FLAG_FORCEIDR: u32 = 2;
const NV_ENC_PIC_FLAG_OUTPUT_SPSPPS: u32 = 4;
const NV_ENC_PIC_STRUCT_FRAME: u32 = 1;

const NV_ENC_CAPS_SUPPORT_DYN_BITRATE_CHANGE: u32 = 0x14;
const NV_ENC_CAPS_SUPPORT_YUV444_ENCODE: u32 = 0x21;
const NV_ENC_CAPS_NUM_MAX_LTR_FRAMES: u32 = 0x28;

#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

const GUID_H264: Guid = Guid { data1: 0x6bc82762, data2: 0x4e63, data3: 0x4ca4, data4: [0xaa, 0x85, 0x1e, 0x50, 0xf3, 0x21, 0xf6, 0xbf] };
const GUID_HEVC: Guid = Guid { data1: 0x790cdc88, data2: 0x4522, data3: 0x4d7b, data4: [0x94, 0x25, 0xbd, 0xa9, 0x97, 0x5f, 0x76, 0x03] };
const GUID_PRESET_P2: Guid = Guid { data1: 0xf581cfb8, data2: 0x88d6, data3: 0x4381, data4: [0x93, 0xf0, 0xdf, 0x13, 0xf9, 0xc2, 0x7d, 0xab] };
const GUID_H264_BASELINE: Guid = Guid { data1: 0x0727bcaa, data2: 0x78c4, data3: 0x4c83, data4: [0x8c, 0x2f, 0xef, 0x3d, 0xff, 0x26, 0x7c, 0x6a] };
const GUID_H264_MAIN: Guid = Guid { data1: 0x60b5c1d4, data2: 0x67fe, data3: 0x4790, data4: [0x94, 0xd5, 0xc4, 0x72, 0x6d, 0x7b, 0x6e, 0x6d] };
const GUID_H264_HIGH: Guid = Guid { data1: 0xe7cbc309, data2: 0x4f7a, data3: 0x4b89, data4: [0xaf, 0x2a, 0xd5, 0x37, 0xc9, 0x2b, 0xe3, 0x10] };
const GUID_H264_HIGH444: Guid = Guid { data1: 0x7ac663cb, data2: 0xa598, data3: 0x4960, data4: [0xb8, 0x44, 0x33, 0x9b, 0x26, 0x1a, 0x7d, 0x52] };
const GUID_HEVC_MAIN: Guid = Guid { data1: 0xb514c39a, data2: 0xb55b, data3: 0x40fa, data4: [0x87, 0x8f, 0xf1, 0x25, 0x3b, 0x4d, 0xfd, 0xec] };
const GUID_HEVC_FREXT: Guid = Guid { data1: 0x51ec32b5, data2: 0x1b4c, data3: 0x453c, data4: [0x9c, 0xbd, 0xb6, 0x16, 0xbd, 0x62, 0x13, 0x41] };

// ── CUDA Driver API & EGL Interop Types ─────────────────────────────────────

const CU_MEMORYTYPE_HOST: u32 = 1;
const CU_MEMORYTYPE_DEVICE: u32 = 2;
const CU_GRAPHICS_REGISTER_FLAGS_READ_ONLY: u32 = 1;

const EGL_DEFAULT_DISPLAY: *mut c_void = ptr::null_mut();
const EGL_NO_CONTEXT: *mut c_void = ptr::null_mut();
const EGL_LINUX_DMA_BUF_EXT: u32 = 0x3270;
const EGL_WIDTH: i32 = 0x3057;
const EGL_HEIGHT: i32 = 0x3056;
const EGL_LINUX_DRM_FOURCC_EXT: i32 = 0x3271;
const EGL_DMA_BUF_PLANE0_FD_EXT: i32 = 0x3272;
const EGL_DMA_BUF_PLANE0_OFFSET_EXT: i32 = 0x3273;
const EGL_DMA_BUF_PLANE0_PITCH_EXT: i32 = 0x3274;
const EGL_DMA_BUF_PLANE0_MODIFIER_LO_EXT: i32 = 0x3443;
const EGL_DMA_BUF_PLANE0_MODIFIER_HI_EXT: i32 = 0x3444;
const EGL_NONE: i32 = 0x3038;

#[repr(C)]
struct CudaMemcpy2D {
    src_x_in_bytes: usize,
    src_y: usize,
    src_memory_type: u32,
    _pad0: u32,
    src_host: *const c_void,
    src_device: u64,
    src_array: *mut c_void,
    src_pitch: usize,
    dst_x_in_bytes: usize,
    dst_y: usize,
    dst_memory_type: u32,
    _pad1: u32,
    dst_host: *mut c_void,
    dst_device: u64,
    dst_array: *mut c_void,
    dst_pitch: usize,
    width_in_bytes: usize,
    height: usize,
}

#[repr(C)]
struct CuEglFrame {
    frame: [*mut c_void; 3],
    width: u32,
    height: u32,
    depth: u32,
    pitch: u32,
    plane_count: u32,
    num_channels: u32,
    frame_type: u32, // 0 = CU_EGL_FRAME_TYPE_ARRAY, 1 = CU_EGL_FRAME_TYPE_PITCH
    egl_color_format: u32,
    cu_format: u32,
}

struct CudaApi {
    _lib: DynLib,
    cu_init: unsafe extern "C" fn(c_uint) -> c_int,
    cu_device_get: unsafe extern "C" fn(*mut c_int, c_int) -> c_int,
    cu_device_get_name: unsafe extern "C" fn(*mut c_char, c_int, c_int) -> c_int,
    cu_ctx_create: unsafe extern "C" fn(*mut *mut c_void, c_uint, c_int) -> c_int,
    cu_ctx_destroy: unsafe extern "C" fn(*mut c_void) -> c_int,
    cu_ctx_push: unsafe extern "C" fn(*mut c_void) -> c_int,
    cu_ctx_pop: unsafe extern "C" fn(*mut *mut c_void) -> c_int,
    cu_mem_alloc_pitch: unsafe extern "C" fn(*mut u64, *mut usize, usize, usize, c_uint) -> c_int,
    cu_mem_free: unsafe extern "C" fn(u64) -> c_int,
    cu_memcpy_2d: unsafe extern "C" fn(*const CudaMemcpy2D) -> c_int,
    cu_egl_register: Option<unsafe extern "C" fn(*mut *mut c_void, *mut c_void, c_uint) -> c_int>,
    cu_egl_get_frame: Option<unsafe extern "C" fn(*mut CuEglFrame, *mut c_void, c_uint) -> c_int>,
    cu_graphics_unregister: Option<unsafe extern "C" fn(*mut c_void) -> c_int>,
}

impl CudaApi {
    fn load() -> Result<Self, String> {
        let lib = DynLib::open_any(&["libcuda.so.1", "libcuda.so"])
            .ok_or_else(|| "libcuda.so.1 not found".to_owned())?;
        unsafe {
            Ok(Self {
                cu_init: lib.symbol("cuInit").ok_or("missing cuInit")?,
                cu_device_get: lib.symbol("cuDeviceGet").ok_or("missing cuDeviceGet")?,
                cu_device_get_name: lib.symbol("cuDeviceGetName").ok_or("missing cuDeviceGetName")?,
                cu_ctx_create: lib.symbol("cuCtxCreate_v2").ok_or("missing cuCtxCreate_v2")?,
                cu_ctx_destroy: lib.symbol("cuCtxDestroy_v2").ok_or("missing cuCtxDestroy_v2")?,
                cu_ctx_push: lib.symbol("cuCtxPushCurrent_v2").ok_or("missing cuCtxPushCurrent_v2")?,
                cu_ctx_pop: lib.symbol("cuCtxPopCurrent_v2").ok_or("missing cuCtxPopCurrent_v2")?,
                cu_mem_alloc_pitch: lib.symbol("cuMemAllocPitch_v2").ok_or("missing cuMemAllocPitch_v2")?,
                cu_mem_free: lib.symbol("cuMemFree_v2").ok_or("missing cuMemFree_v2")?,
                cu_memcpy_2d: lib.symbol("cuMemcpy2D_v2").ok_or("missing cuMemcpy2D_v2")?,
                cu_egl_register: lib.symbol("cuGraphicsEGLRegisterImage"),
                cu_egl_get_frame: lib.symbol("cuGraphicsResourceGetMappedEglFrame"),
                cu_graphics_unregister: lib.symbol("cuGraphicsUnregisterResource"),
                _lib: lib,
            })
        }
    }
}

struct EglApi {
    _lib: DynLib,
    display: *mut c_void,
    create_image: unsafe extern "C" fn(*mut c_void, *mut c_void, u32, *mut c_void, *const i32) -> *mut c_void,
    destroy_image: unsafe extern "C" fn(*mut c_void, *mut c_void) -> u32,
}

unsafe impl Send for EglApi {}

impl EglApi {
    fn load() -> Option<Self> {
        let lib = DynLib::open_any(&["libEGL.so.1", "libEGL.so"])?;
        unsafe {
            let get_display: unsafe extern "C" fn(*mut c_void) -> *mut c_void = lib.symbol("eglGetDisplay")?;
            let init: unsafe extern "C" fn(*mut c_void, *mut i32, *mut i32) -> u32 = lib.symbol("eglInitialize")?;
            let get_proc: unsafe extern "C" fn(*const c_char) -> *mut c_void = lib.symbol("eglGetProcAddress")?;
            let display = get_display(EGL_DEFAULT_DISPLAY);
            if display.is_null() {
                return None;
            }
            let (mut maj, mut min) = (0, 0);
            if init(display, &mut maj, &mut min) == 0 {
                return None;
            }
            let p_create = get_proc(c"eglCreateImageKHR".as_ptr());
            let p_destroy = get_proc(c"eglDestroyImageKHR".as_ptr());
            if p_create.is_null() || p_destroy.is_null() {
                return None;
            }
            Some(Self {
                _lib: lib,
                display,
                create_image: std::mem::transmute(p_create),
                destroy_image: std::mem::transmute(p_destroy),
            })
        }
    }
}

// ── Byte-Exact NVENC Struct Buffer Helpers ──────────────────────────────────

#[inline]
fn put_u32(buf: &mut [u8], off: usize, v: u32) {
    buf[off..off + 4].copy_from_slice(&v.to_ne_bytes());
}

#[inline]
fn put_u64(buf: &mut [u8], off: usize, v: u64) {
    buf[off..off + 8].copy_from_slice(&v.to_ne_bytes());
}

#[inline]
fn put_ptr(buf: &mut [u8], off: usize, p: *mut c_void) {
    buf[off..off + 8].copy_from_slice(&(p as usize).to_ne_bytes());
}

#[inline]
fn put_guid(buf: &mut [u8], off: usize, g: Guid) {
    unsafe {
        ptr::copy_nonoverlapping(&g as *const Guid as *const u8, buf.as_mut_ptr().add(off), 16);
    }
}

#[inline]
fn get_u32(buf: &[u8], off: usize) -> u32 {
    u32::from_ne_bytes(buf[off..off + 4].try_into().unwrap())
}

#[inline]
fn get_ptr(buf: &[u8], off: usize) -> *mut c_void {
    usize::from_ne_bytes(buf[off..off + 8].try_into().unwrap()) as *mut c_void
}

struct NvencFns {
    _lib: DynLib,
    table: Box<[u8; 2552]>,
}

impl NvencFns {
    fn load() -> Result<Self, String> {
        let lib = DynLib::open_any(&["libnvidia-encode.so.1", "libnvidia-encode.so"])
            .ok_or_else(|| "libnvidia-encode.so.1 not found".to_owned())?;
        unsafe {
            let max_ver: Option<unsafe extern "C" fn(*mut u32) -> c_int> =
                lib.symbol("NvEncodeAPIGetMaxSupportedVersion");
            if let Some(f) = max_ver {
                let mut v = 0u32;
                if f(&mut v) == 0 {
                    let major = v >> 4;
                    if major < 11 {
                        return Err(format!("NVIDIA driver NVENC API {major} < 11"));
                    }
                }
            }
            let create_inst: unsafe extern "C" fn(*mut u8) -> c_int =
                lib.symbol("NvEncodeAPICreateInstance").ok_or("missing NvEncodeAPICreateInstance")?;
            let mut table = Box::new([0u8; 2552]);
            put_u32(&mut *table, 0, NV_ENCODE_API_FUNCTION_LIST_VER);
            let status = create_inst(table.as_mut_ptr());
            if status != 0 {
                return Err(format!("NvEncodeAPICreateInstance failed (status={status})"));
            }
            Ok(Self { _lib: lib, table })
        }
    }

    unsafe fn fn_at<T: Copy>(&self, offset: usize) -> Result<T, String> {
        let raw = get_ptr(&*self.table, offset);
        if raw.is_null() {
            Err(format!("NVENC function pointer at offset {offset} is null"))
        } else {
            Ok(std::mem::transmute_copy(&raw))
        }
    }
}

fn query_nvenc_cap(fns: &NvencFns, encoder: *mut c_void, codec: Guid, cap_id: u32) -> i32 {
    unsafe {
        let Ok(f) = fns.fn_at::<unsafe extern "C" fn(*mut c_void, Guid, *mut u8, *mut c_int) -> c_int>(64) else {
            return 0;
        };
        let mut param = [0u8; 256];
        put_u32(&mut param, 0, NV_ENC_CAPS_PARAM_VER);
        put_u32(&mut param, 4, cap_id);
        let mut val: c_int = 0;
        if f(encoder, codec, param.as_mut_ptr(), &mut val) == 0 {
            val
        } else {
            0
        }
    }
}

fn supported_guids(fns: &NvencFns, encoder: *mut c_void) -> Vec<Guid> {
    unsafe {
        let Ok(get_cnt) = fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut u32) -> c_int>(16) else {
            return Vec::new();
        };
        let Ok(get_list) = fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut Guid, u32, *mut u32) -> c_int>(40) else {
            return Vec::new();
        };
        let mut count = 0u32;
        if get_cnt(encoder, &mut count) != 0 || count == 0 || count > 64 {
            return Vec::new();
        }
        let mut guids = vec![Guid { data1: 0, data2: 0, data3: 0, data4: [0; 8] }; count as usize];
        let mut out_count = 0u32;
        if get_list(encoder, guids.as_mut_ptr(), count, &mut out_count) != 0 {
            return Vec::new();
        }
        guids.truncate(out_count as usize);
        guids
    }
}

/// Probes NVIDIA CUDA + NVENC capabilities once cleanly (supports Maxwell through Blackwell).
pub fn probe() -> EncoderCapabilities {
    let Ok(cuda) = CudaApi::load() else {
        return EncoderCapabilities::default();
    };
    let Ok(fns) = NvencFns::load() else {
        return EncoderCapabilities::default();
    };
    unsafe {
        if (cuda.cu_init)(0) != 0 {
            return EncoderCapabilities::default();
        }
        let mut dev: c_int = 0;
        if (cuda.cu_device_get)(&mut dev, 0) != 0 {
            return EncoderCapabilities::default();
        }
        let mut name_buf = [0 as c_char; 128];
        let adapter = if (cuda.cu_device_get_name)(name_buf.as_mut_ptr(), 128, dev) == 0 {
            Some(std::ffi::CStr::from_ptr(name_buf.as_ptr()).to_string_lossy().into_owned())
        } else {
            None
        };
        let mut ctx: *mut c_void = ptr::null_mut();
        if (cuda.cu_ctx_create)(&mut ctx, 0, dev) != 0 || ctx.is_null() {
            return EncoderCapabilities::default();
        }
        let mut open_params = [0u8; 1552];
        put_u32(&mut open_params, 0, NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER);
        put_u32(&mut open_params, 4, NV_ENC_DEVICE_TYPE_CUDA);
        put_ptr(&mut open_params, 8, ctx);
        put_u32(&mut open_params, 24, NVENCAPI_VERSION);

        let mut encoder: *mut c_void = ptr::null_mut();
        let opened = fns
            .fn_at::<unsafe extern "C" fn(*mut u8, *mut *mut c_void) -> c_int>(240)
            .is_ok_and(|f| f(open_params.as_mut_ptr(), &mut encoder) == 0 && !encoder.is_null());

        let mut caps = EncoderCapabilities::default();
        if opened {
            let guids = supported_guids(&fns, encoder);
            let has_h264 = guids.contains(&GUID_H264);
            let has_hevc = guids.contains(&GUID_HEVC);
            let ref_guid = if has_hevc { GUID_HEVC } else { GUID_H264 };
            let yuv444 = query_nvenc_cap(&fns, encoder, ref_guid, NV_ENC_CAPS_SUPPORT_YUV444_ENCODE) != 0;
            let ltr = query_nvenc_cap(&fns, encoder, ref_guid, NV_ENC_CAPS_NUM_MAX_LTR_FRAMES) >= 2;
            if let Ok(destroy) = fns.fn_at::<unsafe extern "C" fn(*mut c_void) -> c_int>(224) {
                destroy(encoder);
            }
            caps = EncoderCapabilities {
                available: has_h264 || has_hevc,
                hw_h264: has_h264,
                hevc: has_hevc,
                yuv444,
                ltr,
                backend: (has_h264 || has_hevc).then_some("nvenc"),
                adapter,
            };
        }
        let mut popped: *mut c_void = ptr::null_mut();
        (cuda.cu_ctx_pop)(&mut popped);
        (cuda.cu_ctx_destroy)(ctx);
        caps
    }
}

pub struct NvencEncoder {
    cuda: CudaApi,
    egl: Option<EglApi>,
    fns: NvencFns,
    ctx: *mut c_void,
    encoder: *mut c_void,
    codec: VideoCodec,
    chroma: ChromaMode,
    ltr_enabled: bool,
    dyn_bitrate_supported: bool,
    width: u32,
    height: u32,
    #[allow(dead_code)]
    fps: u32,
    bitrate_bps: u32,
    frame_idx: u32,
    init_params: Box<[u8; 1808]>,
    enc_config: Box<[u8; 3584]>,
    bitstream_buf: *mut c_void,
    // Reusable pitched CUDA upload surface for CPU/scaled frames.
    upload_devptr: u64,
    upload_pitch: usize,
    upload_fmt: u32,
    upload_reg: *mut c_void,
    scale_scratch: Vec<u8>,
}

unsafe impl Send for NvencEncoder {}

impl NvencEncoder {
    pub fn new(params: &EncodeParams) -> Result<Self, String> {
        let cuda = CudaApi::load()?;
        let fns = NvencFns::load()?;
        let egl = EglApi::load();
        let w = params.width & !1;
        let h = params.height & !1;
        let fps = params.fps.clamp(1, 120);
        let bps = params.bitrate_bps.clamp(350_000, 65_000_000);

        unsafe {
            if (cuda.cu_init)(0) != 0 {
                return Err("cuInit failed".to_owned());
            }
            let mut dev: c_int = 0;
            if (cuda.cu_device_get)(&mut dev, 0) != 0 {
                return Err("cuDeviceGet(0) failed".to_owned());
            }
            let mut ctx: *mut c_void = ptr::null_mut();
            if (cuda.cu_ctx_create)(&mut ctx, 0, dev) != 0 || ctx.is_null() {
                return Err("cuCtxCreate_v2 failed".to_owned());
            }

            let mut open_params = [0u8; 1552];
            put_u32(&mut open_params, 0, NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER);
            put_u32(&mut open_params, 4, NV_ENC_DEVICE_TYPE_CUDA);
            put_ptr(&mut open_params, 8, ctx);
            put_u32(&mut open_params, 24, NVENCAPI_VERSION);

            let open_ex = fns.fn_at::<unsafe extern "C" fn(*mut u8, *mut *mut c_void) -> c_int>(240)?;
            let mut encoder: *mut c_void = ptr::null_mut();
            let st = open_ex(open_params.as_mut_ptr(), &mut encoder);
            if st != 0 || encoder.is_null() {
                (cuda.cu_ctx_destroy)(ctx);
                return Err(format!("nvEncOpenEncodeSessionEx failed (status={st})"));
            }

            let guids = supported_guids(&fns, encoder);
            let codec = if params.codec == VideoCodec::Hevc && guids.contains(&GUID_HEVC) {
                VideoCodec::Hevc
            } else if guids.contains(&GUID_H264) {
                VideoCodec::H264
            } else {
                let destroy = fns.fn_at::<unsafe extern "C" fn(*mut c_void) -> c_int>(224)?;
                destroy(encoder);
                (cuda.cu_ctx_destroy)(ctx);
                return Err("GPU exposes neither H.264 nor HEVC NVENC GUID".to_owned());
            };
            let codec_guid = if codec == VideoCodec::Hevc { GUID_HEVC } else { GUID_H264 };

            let can_444 = query_nvenc_cap(&fns, encoder, codec_guid, NV_ENC_CAPS_SUPPORT_YUV444_ENCODE) != 0;
            let chroma = if params.chroma == ChromaMode::Yuv444 && can_444 {
                ChromaMode::Yuv444
            } else {
                ChromaMode::Yuv420
            };
            let ltr_enabled = params.want_ltr
                && query_nvenc_cap(&fns, encoder, codec_guid, NV_ENC_CAPS_NUM_MAX_LTR_FRAMES) >= 2;
            let dyn_bitrate_supported =
                query_nvenc_cap(&fns, encoder, codec_guid, NV_ENC_CAPS_SUPPORT_DYN_BITRATE_CHANGE) != 0;

            // Ask driver for ultra-low-latency preset P2 config, then tune for LinkShell desktop streaming.
            let mut preset_cfg = Box::new([0u8; 5128]);
            put_u32(&mut *preset_cfg, 0, NV_ENC_PRESET_CONFIG_VER);
            put_u32(&mut *preset_cfg, 8, NV_ENC_CONFIG_VER);
            let get_preset = fns.fn_at::<unsafe extern "C" fn(*mut c_void, Guid, Guid, u32, *mut u8) -> c_int>(320)?;
            let st = get_preset(
                encoder,
                codec_guid,
                GUID_PRESET_P2,
                NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                preset_cfg.as_mut_ptr(),
            );
            if st != 0 {
                let destroy = fns.fn_at::<unsafe extern "C" fn(*mut c_void) -> c_int>(224)?;
                destroy(encoder);
                (cuda.cu_ctx_destroy)(ctx);
                return Err(format!("nvEncGetEncodePresetConfigEx failed (status={st})"));
            }

            let mut enc_config = Box::new([0u8; 3584]);
            enc_config.copy_from_slice(&preset_cfg[8..8 + 3584]);
            put_u32(&mut *enc_config, 0, NV_ENC_CONFIG_VER);

            let profile_guid = match (codec, chroma, params.profile) {
                (VideoCodec::Hevc, ChromaMode::Yuv444, _) => GUID_HEVC_FREXT,
                (VideoCodec::Hevc, ChromaMode::Yuv420, _) => GUID_HEVC_MAIN,
                (VideoCodec::H264, ChromaMode::Yuv444, _) => GUID_H264_HIGH444,
                (VideoCodec::H264, ChromaMode::Yuv420, H264Profile::ConstrainedBaseline) => GUID_H264_BASELINE,
                (VideoCodec::H264, ChromaMode::Yuv420, H264Profile::Main) => GUID_H264_MAIN,
                (VideoCodec::H264, ChromaMode::Yuv420, H264Profile::High) => GUID_H264_HIGH,
            };
            put_guid(&mut *enc_config, 4, profile_guid);
            put_u32(&mut *enc_config, 20, u32::MAX); // gopLength = NVENC_INFINITE_GOPLENGTH
            put_u32(&mut *enc_config, 24, 1); // frameIntervalP = 1 (0 B-frames)

            // Rate control (NV_ENC_RC_PARAMS at offset 40)
            let vbv_bits = low_latency_vbv_bytes(bps).saturating_mul(8);
            put_u32(&mut *enc_config, 40 + 4, NV_ENC_PARAMS_RC_CBR);
            put_u32(&mut *enc_config, 40 + 20, bps);
            put_u32(&mut *enc_config, 40 + 24, bps.saturating_mul(5) / 4);
            put_u32(&mut *enc_config, 40 + 28, vbv_bits);
            put_u32(&mut *enc_config, 40 + 32, vbv_bits);
            enc_config[40 + 37] |= 0x02; // zeroReorderDelay = 1
            enc_config[40 + 92] = 1; // lowDelayKeyFrameScale = 1

            // Codec-specific config (encodeCodecConfig at offset 168)
            let cc = 168;
            match codec {
                VideoCodec::H264 => {
                    put_u32(&mut *enc_config, cc + 8, u32::MAX); // idrPeriod = infinite
                    put_u32(&mut *enc_config, cc + 60, if ltr_enabled { 4 } else { 2 }); // maxNumRefFrames
                    put_u32(&mut *enc_config, cc + 192, if chroma == ChromaMode::Yuv444 { 3 } else { 1 }); // chromaFormatIDC
                    enc_config[cc + 1] |= 0x10; // repeatSPSPPS = 1
                    enc_config[cc] &= !0x40; // outputAUD = 0
                    if ltr_enabled {
                        enc_config[cc + 1] |= 0x40; // enableLTR = 1
                        put_u32(&mut *enc_config, cc + 184, 2); // ltrNumFrames = 2
                        put_u32(&mut *enc_config, cc + 188, 1); // ltrTrustMode = 1
                    }
                }
                VideoCodec::Hevc => {
                    put_u32(&mut *enc_config, cc + 20, u32::MAX); // idrPeriod = infinite
                    put_u32(&mut *enc_config, cc + 32, if ltr_enabled { 4 } else { 2 }); // maxNumRefFramesInDPB
                    let chroma_bits = if chroma == ChromaMode::Yuv444 { 3u8 } else { 1u8 };
                    enc_config[cc + 17] = (enc_config[cc + 17] & !0x06) | ((chroma_bits & 3) << 1);
                    enc_config[cc + 16] |= 0x80; // repeatSPSPPS = 1
                    enc_config[cc + 16] &= !0x10; // outputAUD = 0
                    if ltr_enabled {
                        enc_config[cc + 16] |= 0x20; // enableLTR = 1
                        put_u32(&mut *enc_config, cc + 36, 2); // ltrNumFrames = 2
                        put_u32(&mut *enc_config, cc + 176, 1); // ltrTrustMode = 1
                    }
                }
            }

            let mut init_params = Box::new([0u8; 1808]);
            put_u32(&mut *init_params, 0, NV_ENC_INITIALIZE_PARAMS_VER);
            put_guid(&mut *init_params, 4, codec_guid);
            put_guid(&mut *init_params, 20, GUID_PRESET_P2);
            put_u32(&mut *init_params, 36, w);
            put_u32(&mut *init_params, 40, h);
            put_u32(&mut *init_params, 44, w);
            put_u32(&mut *init_params, 48, h);
            put_u32(&mut *init_params, 52, fps);
            put_u32(&mut *init_params, 56, 1);
            put_u32(&mut *init_params, 64, 1); // enablePTD = 1
            put_ptr(&mut *init_params, 88, enc_config.as_mut_ptr() as *mut c_void);
            put_u32(&mut *init_params, 96, w);
            put_u32(&mut *init_params, 100, h);
            put_u32(&mut *init_params, 136, NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY);

            let init_fn = fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int>(96)?;
            let st = init_fn(encoder, init_params.as_mut_ptr());
            if st != 0 {
                let destroy = fns.fn_at::<unsafe extern "C" fn(*mut c_void) -> c_int>(224)?;
                destroy(encoder);
                (cuda.cu_ctx_destroy)(ctx);
                return Err(format!("nvEncInitializeEncoder failed (status={st})"));
            }

            let create_bs = fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int>(120)?;
            let mut bs_params = [0u8; 776];
            put_u32(&mut bs_params, 0, NV_ENC_CREATE_BITSTREAM_BUFFER_VER);
            let st = create_bs(encoder, bs_params.as_mut_ptr());
            if st != 0 {
                let destroy = fns.fn_at::<unsafe extern "C" fn(*mut c_void) -> c_int>(224)?;
                destroy(encoder);
                (cuda.cu_ctx_destroy)(ctx);
                return Err(format!("nvEncCreateBitstreamBuffer failed (status={st})"));
            }
            let bitstream_buf = get_ptr(&bs_params, 16);

            let mut popped: *mut c_void = ptr::null_mut();
            (cuda.cu_ctx_pop)(&mut popped);

            Ok(Self {
                cuda,
                egl,
                fns,
                ctx,
                encoder,
                codec,
                chroma,
                ltr_enabled,
                dyn_bitrate_supported,
                width: w,
                height: h,
                fps,
                bitrate_bps: bps,
                frame_idx: 0,
                init_params,
                enc_config,
                bitstream_buf,
                upload_devptr: 0,
                upload_pitch: 0,
                upload_fmt: 0,
                upload_reg: ptr::null_mut(),
                scale_scratch: Vec::new(),
            })
        }
    }

    unsafe fn ensure_upload_surface(&mut self, nv_fmt: u32) -> Result<(*mut c_void, usize), String> {
        if !self.upload_reg.is_null() && self.upload_fmt == nv_fmt {
            return Ok((self.upload_reg, self.upload_pitch));
        }
        if !self.upload_reg.is_null() {
            if let Ok(unreg) = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int>(256) {
                unreg(self.encoder, self.upload_reg);
            }
            self.upload_reg = ptr::null_mut();
        }
        if self.upload_devptr != 0 {
            (self.cuda.cu_mem_free)(self.upload_devptr);
            self.upload_devptr = 0;
        }

        let (row_bytes, rows) = if nv_fmt == NV_ENC_BUFFER_FORMAT_NV12 {
            (self.width as usize, (self.height as usize * 3) / 2)
        } else {
            ((self.width as usize) * 4, self.height as usize)
        };
        let mut devptr = 0u64;
        let mut pitch = 0usize;
        if (self.cuda.cu_mem_alloc_pitch)(&mut devptr, &mut pitch, row_bytes, rows, 16) != 0 {
            return Err("cuMemAllocPitch_v2 failed".to_owned());
        }

        let mut reg = [0u8; 1536];
        put_u32(&mut reg, 0, NV_ENC_REGISTER_RESOURCE_VER);
        put_u32(&mut reg, 4, NV_ENC_INPUT_RESOURCE_TYPE_CUDADEVICEPTR);
        put_u32(&mut reg, 8, self.width);
        put_u32(&mut reg, 12, self.height);
        put_u32(&mut reg, 16, pitch as u32);
        put_u64(&mut reg, 24, devptr);
        put_u32(&mut reg, 40, nv_fmt);
        put_u32(&mut reg, 44, NV_ENC_INPUT_IMAGE);

        let reg_fn = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int>(248)?;
        let st = reg_fn(self.encoder, reg.as_mut_ptr());
        if st != 0 {
            (self.cuda.cu_mem_free)(devptr);
            return Err(format!("nvEncRegisterResource(CUDA) failed (status={st})"));
        }
        let handle = get_ptr(&reg, 32);
        self.upload_devptr = devptr;
        self.upload_pitch = pitch;
        self.upload_fmt = nv_fmt;
        self.upload_reg = handle;
        Ok((handle, pitch))
    }

    unsafe fn encode_registered_resource(
        &mut self,
        reg_handle: *mut c_void,
        pitch: u32,
        nv_fmt: u32,
        req: &EncodeRequest,
    ) -> Result<Vec<u8>, String> {
        let map_fn = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int>(208)?;
        let unmap_fn = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int>(216)?;
        let enc_fn = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int>(136)?;
        let lock_fn = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int>(144)?;
        let unlock_fn = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int>(152)?;

        let mut map = [0u8; 1544];
        put_u32(&mut map, 0, NV_ENC_MAP_INPUT_RESOURCE_VER);
        put_ptr(&mut map, 16, reg_handle);
        let st = map_fn(self.encoder, map.as_mut_ptr());
        if st != 0 {
            return Err(format!("nvEncMapInputResource failed (status={st})"));
        }
        let mapped = get_ptr(&map, 24);
        let mapped_fmt = get_u32(&map, 32);
        let effective_fmt = if mapped_fmt != 0 { mapped_fmt } else { nv_fmt };

        let mut pic = Box::new([0u8; 3344]);
        put_u32(&mut *pic, 0, NV_ENC_PIC_PARAMS_VER);
        put_u32(&mut *pic, 4, self.width);
        put_u32(&mut *pic, 8, self.height);
        put_u32(&mut *pic, 12, pitch);
        let mut flags = 0u32;
        if req.force_key {
            flags |= NV_ENC_PIC_FLAG_FORCEINTRA | NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
        }
        put_u32(&mut *pic, 16, flags);
        put_u32(&mut *pic, 20, self.frame_idx);
        self.frame_idx = self.frame_idx.wrapping_add(1);
        put_u64(&mut *pic, 24, req.captured_us);
        put_ptr(&mut *pic, 40, mapped);
        put_ptr(&mut *pic, 48, self.bitstream_buf);
        put_u32(&mut *pic, 64, effective_fmt);
        put_u32(&mut *pic, 68, NV_ENC_PIC_STRUCT_FRAME);

        // Hardware LTR marking & LTR-refresh referencing (offset 80 = codecPicParams).
        if self.ltr_enabled {
            match self.codec {
                VideoCodec::H264 => {
                    if req.mark_ltr {
                        pic[80 + 20] |= 0x04; // ltrMarkFrame
                        put_u32(&mut *pic, 80 + 56, req.mark_ltr_slot & 1);
                    }
                    if req.use_ltr_refresh && !req.force_key {
                        pic[80 + 20] |= 0x08; // ltrUseFrames
                        put_u32(&mut *pic, 80 + 60, 1u32 << (req.use_ltr_slot & 1));
                    }
                }
                VideoCodec::Hevc => {
                    if req.mark_ltr {
                        pic[80 + 16] |= 0x04; // ltrMarkFrame
                        put_u32(&mut *pic, 80 + 44, req.mark_ltr_slot & 1);
                    }
                    if req.use_ltr_refresh && !req.force_key {
                        pic[80 + 16] |= 0x08; // ltrUseFrames
                        put_u32(&mut *pic, 80 + 48, 1u32 << (req.use_ltr_slot & 1));
                    }
                }
            }
        }

        let enc_st = enc_fn(self.encoder, pic.as_mut_ptr());
        if enc_st != 0 {
            unmap_fn(self.encoder, mapped);
            return Err(format!("nvEncEncodePicture failed (status={enc_st})"));
        }

        let mut lock = [0u8; 1544];
        put_u32(&mut lock, 0, NV_ENC_LOCK_BITSTREAM_VER);
        put_ptr(&mut lock, 8, self.bitstream_buf);
        let lock_st = lock_fn(self.encoder, lock.as_mut_ptr());
        if lock_st != 0 {
            unmap_fn(self.encoder, mapped);
            return Err(format!("nvEncLockBitstream failed (status={lock_st})"));
        }

        let bs_size = get_u32(&lock, 36) as usize;
        let bs_ptr = get_ptr(&lock, 56) as *const u8;
        let out = if !bs_ptr.is_null() && bs_size > 0 {
            std::slice::from_raw_parts(bs_ptr, bs_size).to_vec()
        } else {
            Vec::new()
        };

        unlock_fn(self.encoder, self.bitstream_buf);
        unmap_fn(self.encoder, mapped);
        Ok(out)
    }

    /// True zero-copy GPU DMA-BUF -> EGLImageKHR -> CUDA Array -> NVENC encode path.
    #[allow(clippy::too_many_arguments)]
    unsafe fn try_encode_dmabuf_zerocopy(
        &mut self,
        fd: i32,
        w: u32,
        h: u32,
        fourcc: u32,
        stride: u32,
        offset: u32,
        modifier: u64,
        req: &EncodeRequest,
    ) -> Option<Result<Vec<u8>, String>> {
        if w != self.width || h != self.height {
            return None;
        }
        let (egl_display, egl_create_image, egl_destroy_image) = {
            let egl = self.egl.as_ref()?;
            (egl.display, egl.create_image, egl.destroy_image)
        };
        let cu_reg = self.cuda.cu_egl_register?;
        let cu_frame = self.cuda.cu_egl_get_frame?;
        let cu_unreg = self.cuda.cu_graphics_unregister?;

        let nv_fmt = match fourcc.to_le_bytes() {
            [b'X', b'R', b'2', b'4'] | [b'A', b'R', b'2', b'4'] => NV_ENC_BUFFER_FORMAT_ARGB,
            [b'X', b'B', b'2', b'4'] | [b'A', b'B', b'2', b'4'] => NV_ENC_BUFFER_FORMAT_ABGR,
            [b'N', b'V', b'1', b'2'] => NV_ENC_BUFFER_FORMAT_NV12,
            _ => return None,
        };

        let mut attrs = vec![
            EGL_WIDTH, w as i32,
            EGL_HEIGHT, h as i32,
            EGL_LINUX_DRM_FOURCC_EXT, fourcc as i32,
            EGL_DMA_BUF_PLANE0_FD_EXT, fd,
            EGL_DMA_BUF_PLANE0_OFFSET_EXT, offset as i32,
            EGL_DMA_BUF_PLANE0_PITCH_EXT, stride as i32,
        ];
        if modifier != 0 && modifier != 0x00ff_ffff_ffff_ffff {
            attrs.extend_from_slice(&[
                EGL_DMA_BUF_PLANE0_MODIFIER_LO_EXT, (modifier & 0xffff_ffff) as i32,
                EGL_DMA_BUF_PLANE0_MODIFIER_HI_EXT, (modifier >> 32) as i32,
            ]);
        }
        attrs.push(EGL_NONE);

        let img = egl_create_image(egl_display, EGL_NO_CONTEXT, EGL_LINUX_DMA_BUF_EXT, ptr::null_mut(), attrs.as_ptr());
        if img.is_null() {
            return None;
        }

        let mut res: *mut c_void = ptr::null_mut();
        if cu_reg(&mut res, img, CU_GRAPHICS_REGISTER_FLAGS_READ_ONLY) != 0 || res.is_null() {
            egl_destroy_image(egl_display, img);
            return None;
        }

        let mut frame: CuEglFrame = std::mem::zeroed();
        if cu_frame(&mut frame, res, 0) != 0 || frame.frame[0].is_null() {
            cu_unreg(res);
            egl_destroy_image(egl_display, img);
            return None;
        }

        let (res_type, pitch) = if frame.frame_type == 0 {
            (NV_ENC_INPUT_RESOURCE_TYPE_CUDAARRAY, 0)
        } else {
            (NV_ENC_INPUT_RESOURCE_TYPE_CUDADEVICEPTR, frame.pitch)
        };
        let mut reg = [0u8; 1536];
        put_u32(&mut reg, 0, NV_ENC_REGISTER_RESOURCE_VER);
        put_u32(&mut reg, 4, res_type);
        put_u32(&mut reg, 8, w);
        put_u32(&mut reg, 12, h);
        put_u32(&mut reg, 16, pitch);
        put_ptr(&mut reg, 24, frame.frame[0]);
        put_u32(&mut reg, 40, nv_fmt);
        put_u32(&mut reg, 44, NV_ENC_INPUT_IMAGE);

        let reg_fn = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int>(248).ok()?;
        if reg_fn(self.encoder, reg.as_mut_ptr()) != 0 {
            cu_unreg(res);
            egl_destroy_image(egl_display, img);
            return None;
        }
        let reg_handle = get_ptr(&reg, 32);
        let result = self.encode_registered_resource(reg_handle, pitch, nv_fmt, req);

        if let Ok(unreg_fn) = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int>(256) {
            unreg_fn(self.encoder, reg_handle);
        }
        cu_unreg(res);
        egl_destroy_image(egl_display, img);
        Some(result)
    }
}

impl VideoEncoder for NvencEncoder {
    fn name(&self) -> &'static str {
        "nvenc"
    }

    fn codec(&self) -> VideoCodec {
        self.codec
    }

    fn chroma(&self) -> ChromaMode {
        self.chroma
    }

    fn supports_ltr(&self) -> bool {
        self.ltr_enabled
    }

    fn is_hardware(&self) -> bool {
        true
    }

    fn set_bitrate(&mut self, bitrate_bps: u32) {
        let bps = bitrate_bps.clamp(350_000, 65_000_000);
        if !self.dyn_bitrate_supported || bps.abs_diff(self.bitrate_bps) * 10 < self.bitrate_bps.max(1) {
            return;
        }
        self.bitrate_bps = bps;
        let vbv_bits = low_latency_vbv_bytes(bps).saturating_mul(8);
        put_u32(&mut *self.enc_config, 40 + 20, bps);
        put_u32(&mut *self.enc_config, 40 + 24, bps.saturating_mul(5) / 4);
        put_u32(&mut *self.enc_config, 40 + 28, vbv_bits);
        put_u32(&mut *self.enc_config, 40 + 32, vbv_bits);

        let mut reconf = Box::new([0u8; 1824]);
        put_u32(&mut *reconf, 0, NV_ENC_RECONFIGURE_PARAMS_VER);
        reconf[8..8 + 1808].copy_from_slice(&*self.init_params);
        put_ptr(&mut *reconf, 8 + 88, self.enc_config.as_mut_ptr() as *mut c_void);

        unsafe {
            (self.cuda.cu_ctx_push)(self.ctx);
            if let Ok(f) = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int>(264) {
                let _ = f(self.encoder, reconf.as_mut_ptr());
            }
            let mut popped: *mut c_void = ptr::null_mut();
            (self.cuda.cu_ctx_pop)(&mut popped);
        }
    }

    fn encode(&mut self, frame: &FramePixels, req: &EncodeRequest) -> Result<Vec<u8>, String> {
        unsafe {
            (self.cuda.cu_ctx_push)(self.ctx);
            let res = self.encode_in_ctx(frame, req);
            let mut popped: *mut c_void = ptr::null_mut();
            (self.cuda.cu_ctx_pop)(&mut popped);
            res
        }
    }
}

impl NvencEncoder {
    unsafe fn encode_in_ctx(&mut self, frame: &FramePixels, req: &EncodeRequest) -> Result<Vec<u8>, String> {
        match frame {
            FramePixels::DmaBuf { fd, width, height, fourcc, stride, offset, modifier } => {
                if let Some(res) = self.try_encode_dmabuf_zerocopy(
                    fd.raw(), *width, *height, *fourcc, *stride, *offset, *modifier, req,
                ) {
                    return res;
                }
                // Fallback: mmap linear DMA-BUF and upload to CUDA pitched surface.
                let map_len = (*offset as usize).saturating_add((*stride as usize).saturating_mul(*height as usize));
                let ptr = libc::mmap(ptr::null_mut(), map_len, libc::PROT_READ, libc::MAP_SHARED, fd.raw(), 0);
                if ptr == libc::MAP_FAILED {
                    return Err("DMA-BUF EGL-CUDA interop and mmap fallback both failed".to_owned());
                }
                let slice = std::slice::from_raw_parts((ptr as *const u8).add(*offset as usize), map_len - *offset as usize);
                let fmt = match fourcc.to_le_bytes() {
                    [b'X', b'B', b'2', b'4'] | [b'A', b'B', b'2', b'4'] => PixelFormat::Rgbx,
                    [b'N', b'V', b'1', b'2'] => PixelFormat::Nv12,
                    _ => PixelFormat::Bgrx,
                };
                let res = self.upload_and_encode_cpu(slice, *width, *height, *stride, fmt, req);
                libc::munmap(ptr, map_len);
                res
            }
            FramePixels::Cpu { data, width, height, stride, format } => {
                self.upload_and_encode_cpu(data, *width, *height, *stride, *format, req)
            }
        }
    }

    unsafe fn upload_and_encode_cpu(
        &mut self,
        data: &[u8],
        src_w: u32,
        src_h: u32,
        src_stride: u32,
        format: PixelFormat,
        req: &EncodeRequest,
    ) -> Result<Vec<u8>, String> {
        let nv_fmt = match format {
            PixelFormat::Bgrx => NV_ENC_BUFFER_FORMAT_ARGB,
            PixelFormat::Rgbx => NV_ENC_BUFFER_FORMAT_ABGR,
            PixelFormat::Nv12 => NV_ENC_BUFFER_FORMAT_NV12,
        };
        let (reg_handle, pitch) = self.ensure_upload_surface(nv_fmt)?;

        let (src_ptr, copy_src_pitch, copy_w_bytes, copy_h) = if format == PixelFormat::Nv12 {
            (data.as_ptr(), src_stride as usize, self.width as usize, ((self.height as usize) * 3) / 2)
        } else if src_w == self.width && src_h == self.height {
            (data.as_ptr(), src_stride as usize, (self.width as usize) * 4, self.height as usize)
        } else {
            scale_rgbx(data, src_w, src_h, src_stride, false, self.width, self.height, &mut self.scale_scratch);
            (
                self.scale_scratch.as_ptr(),
                (self.width as usize) * 4,
                (self.width as usize) * 4,
                self.height as usize,
            )
        };

        let copy = CudaMemcpy2D {
            src_x_in_bytes: 0,
            src_y: 0,
            src_memory_type: CU_MEMORYTYPE_HOST,
            _pad0: 0,
            src_host: src_ptr as *const c_void,
            src_device: 0,
            src_array: ptr::null_mut(),
            src_pitch: copy_src_pitch,
            dst_x_in_bytes: 0,
            dst_y: 0,
            dst_memory_type: CU_MEMORYTYPE_DEVICE,
            _pad1: 0,
            dst_host: ptr::null_mut(),
            dst_device: self.upload_devptr,
            dst_array: ptr::null_mut(),
            dst_pitch: pitch,
            width_in_bytes: copy_w_bytes,
            height: copy_h,
        };
        if (self.cuda.cu_memcpy_2d)(&copy) != 0 {
            return Err("cuMemcpy2D_v2 upload failed".to_owned());
        }
        self.encode_registered_resource(reg_handle, pitch as u32, nv_fmt, req)
    }
}

impl Drop for NvencEncoder {
    fn drop(&mut self) {
        unsafe {
            (self.cuda.cu_ctx_push)(self.ctx);
            if !self.upload_reg.is_null() {
                if let Ok(unreg) = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int>(256) {
                    unreg(self.encoder, self.upload_reg);
                }
            }
            if self.upload_devptr != 0 {
                (self.cuda.cu_mem_free)(self.upload_devptr);
            }
            if !self.bitstream_buf.is_null() {
                if let Ok(destroy_bs) = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int>(128) {
                    destroy_bs(self.encoder, self.bitstream_buf);
                }
            }
            if !self.encoder.is_null() {
                if let Ok(destroy) = self.fns.fn_at::<unsafe extern "C" fn(*mut c_void) -> c_int>(224) {
                    destroy(self.encoder);
                }
            }
            let mut popped: *mut c_void = ptr::null_mut();
            (self.cuda.cu_ctx_pop)(&mut popped);
            (self.cuda.cu_ctx_destroy)(self.ctx);
        }
    }
}
