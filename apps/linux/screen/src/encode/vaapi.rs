//! Native AMD & Intel VA-API hardware encoder via `dlopen("libva.so.2" + "libva-drm.so.2")`.
//!
//! Features:
//! - True zero-copy PipeWire DMA-BUF import (`VA_SURFACE_ATTRIB_MEM_TYPE_DRM_PRIME_2`)
//! - Hardware GPU VPP (`VAEntrypointVideoProc`) scaling & BT.709 RGB->NV12 conversion
//! - Prefers Intel Low-Power fixed-function encoder (`VAEntrypointEncSliceLP`), falls back to `VAEntrypointEncSlice`
//! - Infinite GOP, 0 B-frames, instant on-demand IDR with packed Annex-B SPS/PPS, and live
//!   zero-restart `VAEncMiscParameterRateControl` + `VAEncMiscParameterHRD` bitrate updates.

#![cfg(target_os = "linux")]

use std::ffi::{c_char, c_int, c_void, CString};
use std::ptr;

use crate::capture::FramePixels;
use crate::core::{low_latency_vbv_bytes, rgbx_to_i420, ChromaMode, H264Profile, PixelFormat, VideoCodec};
use crate::dl::DynLib;
use crate::encode::{EncodeParams, EncodeRequest, EncoderCapabilities, VideoEncoder};

// Verified against Ubuntu 24.04 libva-dev headers.
const VA_RT_FORMAT_YUV420: u32 = 1;
const VA_RT_FORMAT_RGB32: u32 = 0x20000;
const VA_FOURCC_NV12: u32 = 0x3231_564e;
const VA_FOURCC_BGRX: u32 = 0x5852_4742;
const VA_FOURCC_RGBX: u32 = 0x5842_4752;

const VA_PROFILE_NONE: i32 = -1;
const VA_PROFILE_H264_MAIN: i32 = 6;
const VA_PROFILE_H264_HIGH: i32 = 7;
const VA_PROFILE_H264_CONSTRAINED_BASELINE: i32 = 13;

const VA_ENTRYPOINT_ENC_SLICE: i32 = 6;
const VA_ENTRYPOINT_ENC_SLICE_LP: i32 = 8;
const VA_ENTRYPOINT_VIDEO_PROC: i32 = 10;

const VA_CONFIG_ATTRIB_RT_FORMAT: i32 = 0;
const VA_CONFIG_ATTRIB_RATE_CONTROL: i32 = 5;
const VA_RC_CBR: u32 = 2;

const VA_ENC_CODED_BUFFER_TYPE: i32 = 21;
const VA_ENC_SEQUENCE_PARAMETER_BUFFER_TYPE: i32 = 22;
const VA_ENC_PICTURE_PARAMETER_BUFFER_TYPE: i32 = 23;
const VA_ENC_SLICE_PARAMETER_BUFFER_TYPE: i32 = 24;
const VA_ENC_PACKED_HEADER_PARAMETER_BUFFER_TYPE: i32 = 25;
const VA_ENC_PACKED_HEADER_DATA_BUFFER_TYPE: i32 = 26;
const VA_ENC_MISC_PARAMETER_BUFFER_TYPE: i32 = 27;
const VA_PROC_PIPELINE_PARAMETER_BUFFER_TYPE: i32 = 41;

const VA_ENC_PACKED_HEADER_SEQUENCE: u32 = 1;
const VA_ENC_PACKED_HEADER_PICTURE: u32 = 2;
const VA_ENC_MISC_PARAMETER_TYPE_FRAME_RATE: u32 = 0;
const VA_ENC_MISC_PARAMETER_TYPE_RATE_CONTROL: u32 = 1;
const VA_ENC_MISC_PARAMETER_TYPE_HRD: u32 = 5;

const VA_SURFACE_ATTRIB_PIXEL_FORMAT: i32 = 1;
const VA_SURFACE_ATTRIB_MEMORY_TYPE: i32 = 6;
const VA_SURFACE_ATTRIB_EXTERNAL_BUFFER_DESCRIPTOR: i32 = 7;
const VA_SURFACE_ATTRIB_MEM_TYPE_DRM_PRIME_2: i32 = 0x4000_0000;
const VA_SURFACE_ATTRIB_SETTABLE: u32 = 2;
const VA_GENERIC_VALUE_TYPE_INTEGER: i32 = 1;
const VA_GENERIC_VALUE_TYPE_POINTER: i32 = 3;

const VA_PICTURE_H264_INVALID: u32 = 1;
const VA_PICTURE_H264_SHORT_TERM_REFERENCE: u32 = 8;
const VA_INVALID_ID: u32 = 0xffff_ffff;
const VA_PROC_COLOR_STANDARD_BT709: u32 = 2;
const VA_FILTER_SCALING_FAST: u32 = 0x100;

#[repr(C)]
#[derive(Clone, Copy)]
struct VaConfigAttrib {
    kind: i32,
    value: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
union VaGenericValueUnion {
    i: i32,
    f: f32,
    p: *mut c_void,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct VaGenericValue {
    kind: i32,
    _pad: u32,
    value: VaGenericValueUnion,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct VaSurfaceAttrib {
    kind: i32,
    flags: u32,
    value: VaGenericValue,
}
const _: () = assert!(std::mem::size_of::<VaSurfaceAttrib>() == 24);

#[repr(C)]
#[derive(Clone, Copy)]
struct VaDrmPrimeObject {
    fd: c_int,
    size: u32,
    drm_format_modifier: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct VaDrmPrimeLayer {
    drm_format: u32,
    num_planes: u32,
    object_index: [u32; 4],
    offset: [u32; 4],
    pitch: [u32; 4],
}

#[repr(C)]
struct VaDrmPrimeSurfaceDescriptor {
    fourcc: u32,
    width: u32,
    height: u32,
    num_objects: u32,
    objects: [VaDrmPrimeObject; 4],
    num_layers: u32,
    layers: [VaDrmPrimeLayer; 4],
    _pad: u32,
}
const _: () = assert!(std::mem::size_of::<VaDrmPrimeSurfaceDescriptor>() == 312);

#[repr(C)]
struct VaImage {
    image_id: u32,
    format: [u32; 12],
    buf: u32,
    width: u16,
    height: u16,
    data_size: u32,
    num_planes: u32,
    pitches: [u32; 3],
    offsets: [u32; 3],
    num_palette_entries: i32,
    entry_bytes: i32,
    component_order: [i8; 4],
}

#[repr(C)]
struct VaCodedBufferSegment {
    size: u32,
    bit_offset: u32,
    status: u32,
    reserved: u32,
    buf: *mut c_void,
    next: *mut VaCodedBufferSegment,
    va_reserved: [u32; 4],
}
const _: () = assert!(std::mem::size_of::<VaCodedBufferSegment>() == 48);

#[repr(C)]
#[derive(Clone, Copy)]
struct VaRectangle {
    x: i16,
    y: i16,
    width: u16,
    height: u16,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct VaPictureH264 {
    picture_id: u32,
    frame_idx: u32,
    flags: u32,
    top_field_order_cnt: i32,
    bottom_field_order_cnt: i32,
    va_reserved: [u32; 4],
}
const _: () = assert!(std::mem::size_of::<VaPictureH264>() == 36);

impl VaPictureH264 {
    fn invalid() -> Self {
        Self {
            picture_id: VA_INVALID_ID,
            frame_idx: 0,
            flags: VA_PICTURE_H264_INVALID,
            top_field_order_cnt: 0,
            bottom_field_order_cnt: 0,
            va_reserved: [0; 4],
        }
    }
}

struct VaApi {
    _va: DynLib,
    _va_drm: DynLib,
    get_display_drm: unsafe extern "C" fn(c_int) -> *mut c_void,
    initialize: unsafe extern "C" fn(*mut c_void, *mut c_int, *mut c_int) -> c_int,
    terminate: unsafe extern "C" fn(*mut c_void) -> c_int,
    query_vendor_string: unsafe extern "C" fn(*mut c_void) -> *const c_char,
    query_config_entrypoints: unsafe extern "C" fn(*mut c_void, i32, *mut i32, *mut c_int) -> c_int,
    create_config: unsafe extern "C" fn(*mut c_void, i32, i32, *mut VaConfigAttrib, c_int, *mut u32) -> c_int,
    destroy_config: unsafe extern "C" fn(*mut c_void, u32) -> c_int,
    create_surfaces: unsafe extern "C" fn(*mut c_void, u32, u32, u32, *mut u32, u32, *mut VaSurfaceAttrib, u32) -> c_int,
    destroy_surfaces: unsafe extern "C" fn(*mut c_void, *mut u32, c_int) -> c_int,
    create_context: unsafe extern "C" fn(*mut c_void, u32, c_int, c_int, c_int, *mut u32, c_int, *mut u32) -> c_int,
    destroy_context: unsafe extern "C" fn(*mut c_void, u32) -> c_int,
    create_buffer: unsafe extern "C" fn(*mut c_void, u32, i32, u32, u32, *mut c_void, *mut u32) -> c_int,
    map_buffer: unsafe extern "C" fn(*mut c_void, u32, *mut *mut c_void) -> c_int,
    unmap_buffer: unsafe extern "C" fn(*mut c_void, u32) -> c_int,
    destroy_buffer: unsafe extern "C" fn(*mut c_void, u32) -> c_int,
    begin_picture: unsafe extern "C" fn(*mut c_void, u32, u32) -> c_int,
    render_picture: unsafe extern "C" fn(*mut c_void, u32, *mut u32, c_int) -> c_int,
    end_picture: unsafe extern "C" fn(*mut c_void, u32) -> c_int,
    sync_surface: unsafe extern "C" fn(*mut c_void, u32) -> c_int,
    derive_image: unsafe extern "C" fn(*mut c_void, u32, *mut VaImage) -> c_int,
    destroy_image: unsafe extern "C" fn(*mut c_void, u32) -> c_int,
}

impl VaApi {
    fn load() -> Result<Self, String> {
        let va = DynLib::open_any(&["libva.so.2", "libva.so"])
            .ok_or_else(|| "libva.so.2 not found".to_owned())?;
        let va_drm = DynLib::open_any(&["libva-drm.so.2", "libva-drm.so"])
            .ok_or_else(|| "libva-drm.so.2 not found".to_owned())?;
        unsafe {
            Ok(Self {
                get_display_drm: va_drm.symbol("vaGetDisplayDRM").ok_or("missing vaGetDisplayDRM")?,
                initialize: va.symbol("vaInitialize").ok_or("missing vaInitialize")?,
                terminate: va.symbol("vaTerminate").ok_or("missing vaTerminate")?,
                query_vendor_string: va.symbol("vaQueryVendorString").ok_or("missing vaQueryVendorString")?,
                query_config_entrypoints: va.symbol("vaQueryConfigEntrypoints").ok_or("missing vaQueryConfigEntrypoints")?,
                create_config: va.symbol("vaCreateConfig").ok_or("missing vaCreateConfig")?,
                destroy_config: va.symbol("vaDestroyConfig").ok_or("missing vaDestroyConfig")?,
                create_surfaces: va.symbol("vaCreateSurfaces").ok_or("missing vaCreateSurfaces")?,
                destroy_surfaces: va.symbol("vaDestroySurfaces").ok_or("missing vaDestroySurfaces")?,
                create_context: va.symbol("vaCreateContext").ok_or("missing vaCreateContext")?,
                destroy_context: va.symbol("vaDestroyContext").ok_or("missing vaDestroyContext")?,
                create_buffer: va.symbol("vaCreateBuffer").ok_or("missing vaCreateBuffer")?,
                map_buffer: va.symbol("vaMapBuffer").ok_or("missing vaMapBuffer")?,
                unmap_buffer: va.symbol("vaUnmapBuffer").ok_or("missing vaUnmapBuffer")?,
                destroy_buffer: va.symbol("vaDestroyBuffer").ok_or("missing vaDestroyBuffer")?,
                begin_picture: va.symbol("vaBeginPicture").ok_or("missing vaBeginPicture")?,
                render_picture: va.symbol("vaRenderPicture").ok_or("missing vaRenderPicture")?,
                end_picture: va.symbol("vaEndPicture").ok_or("missing vaEndPicture")?,
                sync_surface: va.symbol("vaSyncSurface").ok_or("missing vaSyncSurface")?,
                derive_image: va.symbol("vaDeriveImage").ok_or("missing vaDeriveImage")?,
                destroy_image: va.symbol("vaDestroyImage").ok_or("missing vaDestroyImage")?,
                _va: va,
                _va_drm: va_drm,
            })
        }
    }
}

fn open_drm_render_node() -> Result<c_int, String> {
    let mut candidates = Vec::new();
    if let Ok(explicit) = std::env::var("LINKSHELL_DRM_DEVICE") {
        if !explicit.trim().is_empty() {
            candidates.push(explicit.trim().to_owned());
        }
    }
    for idx in 128..136 {
        candidates.push(format!("/dev/dri/renderD{idx}"));
    }
    for path in candidates {
        let Ok(cpath) = CString::new(path.as_str()) else { continue };
        let fd = unsafe { libc::open(cpath.as_ptr(), libc::O_RDWR | libc::O_CLOEXEC) };
        if fd >= 0 {
            return Ok(fd);
        }
    }
    Err("no accessible /dev/dri/renderD* node".to_owned())
}

fn find_h264_entrypoint(va: &VaApi, dpy: *mut c_void, profile: i32) -> Option<i32> {
    let mut eps = [0i32; 16];
    let mut num = 0i32;
    unsafe {
        if (va.query_config_entrypoints)(dpy, profile, eps.as_mut_ptr(), &mut num) != 0 || num <= 0 {
            return None;
        }
    }
    let slice = &eps[..(num as usize).min(16)];
    if slice.contains(&VA_ENTRYPOINT_ENC_SLICE_LP) {
        Some(VA_ENTRYPOINT_ENC_SLICE_LP)
    } else if slice.contains(&VA_ENTRYPOINT_ENC_SLICE) {
        Some(VA_ENTRYPOINT_ENC_SLICE)
    } else {
        None
    }
}

pub fn probe() -> EncoderCapabilities {
    let Ok(va) = VaApi::load() else {
        return EncoderCapabilities::default();
    };
    let Ok(fd) = open_drm_render_node() else {
        return EncoderCapabilities::default();
    };
    unsafe {
        let dpy = (va.get_display_drm)(fd);
        if dpy.is_null() {
            libc::close(fd);
            return EncoderCapabilities::default();
        }
        let (mut maj, mut min) = (0, 0);
        if (va.initialize)(dpy, &mut maj, &mut min) != 0 {
            libc::close(fd);
            return EncoderCapabilities::default();
        }
        let has_h264 = find_h264_entrypoint(&va, dpy, VA_PROFILE_H264_HIGH).is_some()
            || find_h264_entrypoint(&va, dpy, VA_PROFILE_H264_MAIN).is_some()
            || find_h264_entrypoint(&va, dpy, VA_PROFILE_H264_CONSTRAINED_BASELINE).is_some();
        let vendor_ptr = (va.query_vendor_string)(dpy);
        let adapter = (!vendor_ptr.is_null())
            .then(|| std::ffi::CStr::from_ptr(vendor_ptr).to_string_lossy().into_owned());
        (va.terminate)(dpy);
        libc::close(fd);
        EncoderCapabilities {
            available: has_h264,
            hw_h264: has_h264,
            hevc: false,
            yuv444: false,
            ltr: false,
            backend: has_h264.then_some("vaapi"),
            adapter,
        }
    }
}

// ── Minimal Annex-B Exp-Golomb Bitstream Writer for Packed H.264 SPS / PPS ──

struct BitWriter {
    bytes: Vec<u8>,
    cur: u8,
    bits: u8,
}

impl BitWriter {
    fn new() -> Self {
        Self { bytes: Vec::with_capacity(64), cur: 0, bits: 0 }
    }

    fn write_bits(&mut self, val: u32, count: u8) {
        for i in (0..count).rev() {
            let bit = ((val >> i) & 1) as u8;
            self.cur = (self.cur << 1) | bit;
            self.bits += 1;
            if self.bits == 8 {
                self.bytes.push(self.cur);
                self.cur = 0;
                self.bits = 0;
            }
        }
    }

    fn write_ue(&mut self, v: u32) {
        let code = v + 1;
        let bits = 32 - code.leading_zeros() as u8;
        for _ in 0..(bits - 1) {
            self.write_bits(0, 1);
        }
        self.write_bits(code, bits);
    }

    fn write_se(&mut self, v: i32) {
        let mapped = if v <= 0 { (-2 * v) as u32 } else { (2 * v - 1) as u32 };
        self.write_ue(mapped);
    }

    fn finish_rbsp(mut self) -> Vec<u8> {
        self.write_bits(1, 1);
        if self.bits > 0 {
            self.cur <<= 8 - self.bits;
            self.bytes.push(self.cur);
        }
        // Emulation prevention (00 00 00/01/02/03 -> 00 00 03 xx)
        let mut out = Vec::with_capacity(self.bytes.len() + 8);
        out.extend_from_slice(&[0, 0, 0, 1]);
        let mut zeros = 0u8;
        for b in self.bytes {
            if zeros >= 2 && b <= 3 {
                out.push(0x03);
                zeros = 0;
            }
            out.push(b);
            zeros = if b == 0 { zeros.saturating_add(1) } else { 0 };
        }
        out
    }
}

fn build_h264_sps(profile_idc: u8, constraint: u8, level_idc: u8, width: u32, height: u32, fps: u32) -> Vec<u8> {
    let mb_w = width.div_ceil(16);
    let mb_h = height.div_ceil(16);
    let crop_r = (mb_w * 16 - width) / 2;
    let crop_b = (mb_h * 16 - height) / 2;
    let mut bw = BitWriter::new();
    bw.write_bits(0x67, 8); // NAL header: ref=3, type=7 (SPS)
    bw.write_bits(u32::from(profile_idc), 8);
    bw.write_bits(u32::from(constraint), 8);
    bw.write_bits(u32::from(level_idc), 8);
    bw.write_ue(0); // seq_parameter_set_id
    if profile_idc == 100 {
        bw.write_ue(1); // chroma_format_idc = 4:2:0
        bw.write_ue(0); // bit_depth_luma_minus8
        bw.write_ue(0); // bit_depth_chroma_minus8
        bw.write_bits(0, 1); // qpprime_y_zero_transform_bypass_flag
        bw.write_bits(0, 1); // seq_scaling_matrix_present_flag
    }
    bw.write_ue(4); // log2_max_frame_num_minus4 (max_frame_num = 256)
    bw.write_ue(2); // pic_order_cnt_type = 2 (no B-frames, minimal latency)
    bw.write_ue(1); // max_num_ref_frames = 1
    bw.write_bits(0, 1); // gaps_in_frame_num_value_allowed_flag
    bw.write_ue(mb_w - 1);
    bw.write_ue(mb_h - 1);
    bw.write_bits(1, 1); // frame_mbs_only_flag
    bw.write_bits(1, 1); // direct_8x8_inference_flag
    if crop_r > 0 || crop_b > 0 {
        bw.write_bits(1, 1);
        bw.write_ue(0);
        bw.write_ue(crop_r);
        bw.write_ue(0);
        bw.write_ue(crop_b);
    } else {
        bw.write_bits(0, 1);
    }
    // VUI: BT.709 color + low-latency max_num_reorder_frames=0 + timing
    bw.write_bits(1, 1); // vui_parameters_present_flag
    bw.write_bits(0, 1); // aspect_ratio_info_present_flag
    bw.write_bits(0, 1); // overscan_info_present_flag
    bw.write_bits(1, 1); // video_signal_type_present_flag
    bw.write_bits(5, 3); // video_format = unspecified
    bw.write_bits(0, 1); // video_full_range_flag = 0 (video range)
    bw.write_bits(1, 1); // colour_description_present_flag
    bw.write_bits(1, 8); // BT.709 primaries
    bw.write_bits(1, 8); // BT.709 transfer
    bw.write_bits(1, 8); // BT.709 matrix
    bw.write_bits(0, 1); // chroma_loc_info_present_flag
    bw.write_bits(1, 1); // timing_info_present_flag
    bw.write_bits(1, 32); // num_units_in_tick
    bw.write_bits(fps.max(1) * 2, 32); // time_scale
    bw.write_bits(0, 1); // fixed_frame_rate_flag
    bw.write_bits(0, 1); // nal_hrd
    bw.write_bits(0, 1); // vcl_hrd
    bw.write_bits(0, 1); // pic_struct_present_flag
    bw.write_bits(1, 1); // bitstream_restriction_flag
    bw.write_bits(1, 1); // motion_vectors_over_pic_boundaries
    bw.write_ue(0); // max_bytes_per_pic_denom
    bw.write_ue(0); // max_bits_per_mb_denom
    bw.write_ue(10); // log2_max_mv_length_horizontal
    bw.write_ue(10); // log2_max_mv_length_vertical
    bw.write_ue(0); // max_num_reorder_frames = 0 (zero decode delay!)
    bw.write_ue(1); // max_dec_frame_buffering = 1
    bw.finish_rbsp()
}

fn build_h264_pps(cabac: bool, init_qp: i32) -> Vec<u8> {
    let mut bw = BitWriter::new();
    bw.write_bits(0x68, 8); // NAL header: ref=3, type=8 (PPS)
    bw.write_ue(0); // pic_parameter_set_id
    bw.write_ue(0); // seq_parameter_set_id
    bw.write_bits(u32::from(cabac), 1); // entropy_coding_mode_flag
    bw.write_bits(0, 1); // bottom_field_pic_order_in_frame_present_flag
    bw.write_ue(0); // num_slice_groups_minus1
    bw.write_ue(0); // num_ref_idx_l0_default_active_minus1
    bw.write_ue(0); // num_ref_idx_l1_default_active_minus1
    bw.write_bits(0, 1); // weighted_pred_flag
    bw.write_bits(0, 2); // weighted_bipred_idc
    bw.write_se(init_qp - 26);
    bw.write_se(init_qp - 26);
    bw.write_se(0); // chroma_qp_index_offset
    bw.write_bits(1, 1); // deblocking_filter_control_present_flag
    bw.write_bits(0, 1); // constrained_intra_pred_flag
    bw.write_bits(0, 1); // redundant_pic_cnt_present_flag
    bw.finish_rbsp()
}

pub struct VaapiEncoder {
    va: VaApi,
    drm_fd: c_int,
    dpy: *mut c_void,
    enc_config: u32,
    enc_ctx: u32,
    vpp_config: u32,
    vpp_ctx: u32,
    input_nv12: u32,
    recon_surfaces: [u32; 2],
    coded_buf: u32,
    width: u32,
    height: u32,
    fps: u32,
    bitrate_bps: u32,
    bitrate_dirty: bool,
    cabac: bool,
    sps_nal: Vec<u8>,
    pps_nal: Vec<u8>,
    frame_num: u16,
    idr_pic_id: u16,
    recon_idx: usize,
    has_ref: bool,
    y_tmp: Vec<u8>,
    u_tmp: Vec<u8>,
    v_tmp: Vec<u8>,
}

unsafe impl Send for VaapiEncoder {}

impl VaapiEncoder {
    pub fn new(params: &EncodeParams) -> Result<Self, String> {
        let va = VaApi::load()?;
        let drm_fd = open_drm_render_node()?;
        let w = params.width & !1;
        let h = params.height & !1;
        let fps = params.fps.clamp(1, 120);
        let bps = params.bitrate_bps.clamp(350_000, 65_000_000);

        unsafe {
            let dpy = (va.get_display_drm)(drm_fd);
            if dpy.is_null() {
                libc::close(drm_fd);
                return Err("vaGetDisplayDRM failed".to_owned());
            }
            let (mut maj, mut min) = (0, 0);
            if (va.initialize)(dpy, &mut maj, &mut min) != 0 {
                libc::close(drm_fd);
                return Err("vaInitialize failed".to_owned());
            }

            let (profile, profile_idc, constraint, cabac) = match params.profile {
                H264Profile::ConstrainedBaseline => (VA_PROFILE_H264_CONSTRAINED_BASELINE, 66u8, 0xe0u8, false),
                H264Profile::Main => (VA_PROFILE_H264_MAIN, 77u8, 0x40u8, true),
                H264Profile::High => (VA_PROFILE_H264_HIGH, 100u8, 0x00u8, true),
            };
            let Some(ep) = find_h264_entrypoint(&va, dpy, profile)
                .or_else(|| find_h264_entrypoint(&va, dpy, VA_PROFILE_H264_MAIN))
            else {
                (va.terminate)(dpy);
                libc::close(drm_fd);
                return Err("VA-API H.264 encode entrypoint unavailable".to_owned());
            };

            let mut attribs = [
                VaConfigAttrib { kind: VA_CONFIG_ATTRIB_RT_FORMAT, value: VA_RT_FORMAT_YUV420 },
                VaConfigAttrib { kind: VA_CONFIG_ATTRIB_RATE_CONTROL, value: VA_RC_CBR },
            ];
            let mut enc_config = VA_INVALID_ID;
            if (va.create_config)(dpy, profile, ep, attribs.as_mut_ptr(), 2, &mut enc_config) != 0 {
                (va.terminate)(dpy);
                libc::close(drm_fd);
                return Err("vaCreateConfig(H264) failed".to_owned());
            }

            let mut surfaces = [VA_INVALID_ID; 3];
            let mut surf_attrib = VaSurfaceAttrib {
                kind: VA_SURFACE_ATTRIB_PIXEL_FORMAT,
                flags: VA_SURFACE_ATTRIB_SETTABLE,
                value: VaGenericValue {
                    kind: VA_GENERIC_VALUE_TYPE_INTEGER,
                    _pad: 0,
                    value: VaGenericValueUnion { i: VA_FOURCC_NV12 as i32 },
                },
            };
            if (va.create_surfaces)(dpy, VA_RT_FORMAT_YUV420, w, h, surfaces.as_mut_ptr(), 3, &mut surf_attrib, 1) != 0 {
                (va.destroy_config)(dpy, enc_config);
                (va.terminate)(dpy);
                libc::close(drm_fd);
                return Err("vaCreateSurfaces(NV12) failed".to_owned());
            }

            let mut enc_ctx = VA_INVALID_ID;
            if (va.create_context)(dpy, enc_config, w as c_int, h as c_int, 1, surfaces.as_mut_ptr(), 3, &mut enc_ctx) != 0 {
                (va.destroy_surfaces)(dpy, surfaces.as_mut_ptr(), 3);
                (va.destroy_config)(dpy, enc_config);
                (va.terminate)(dpy);
                libc::close(drm_fd);
                return Err("vaCreateContext(H264) failed".to_owned());
            }

            let mut coded_buf = VA_INVALID_ID;
            let coded_size = (w * h).clamp(512 * 1024, 4 * 1024 * 1024);
            if (va.create_buffer)(dpy, enc_ctx, VA_ENC_CODED_BUFFER_TYPE, coded_size, 1, ptr::null_mut(), &mut coded_buf) != 0 {
                (va.destroy_context)(dpy, enc_ctx);
                (va.destroy_surfaces)(dpy, surfaces.as_mut_ptr(), 3);
                (va.destroy_config)(dpy, enc_config);
                (va.terminate)(dpy);
                libc::close(drm_fd);
                return Err("vaCreateBuffer(coded) failed".to_owned());
            }

            // Optional GPU VPP context for zero-copy DMA-BUF -> NV12 GPU scaling + CSC.
            let mut vpp_config = VA_INVALID_ID;
            let mut vpp_ctx = VA_INVALID_ID;
            if (va.create_config)(dpy, VA_PROFILE_NONE, VA_ENTRYPOINT_VIDEO_PROC, ptr::null_mut(), 0, &mut vpp_config) == 0 {
                if (va.create_context)(dpy, vpp_config, w as c_int, h as c_int, 0, &mut surfaces[0], 1, &mut vpp_ctx) != 0 {
                    (va.destroy_config)(dpy, vpp_config);
                    vpp_config = VA_INVALID_ID;
                }
            }

            let level_idc = if w * h > 2560 * 1440 || fps > 60 { 52u8 } else { 42u8 };
            let sps_nal = build_h264_sps(profile_idc, constraint, level_idc, w, h, fps);
            let pps_nal = build_h264_pps(cabac, 26);

            Ok(Self {
                va,
                drm_fd,
                dpy,
                enc_config,
                enc_ctx,
                vpp_config,
                vpp_ctx,
                input_nv12: surfaces[0],
                recon_surfaces: [surfaces[1], surfaces[2]],
                coded_buf,
                width: w,
                height: h,
                fps,
                bitrate_bps: bps,
                bitrate_dirty: true,
                cabac,
                sps_nal,
                pps_nal,
                frame_num: 0,
                idr_pic_id: 0,
                recon_idx: 0,
                has_ref: false,
                y_tmp: Vec::new(),
                u_tmp: Vec::new(),
                v_tmp: Vec::new(),
            })
        }
    }

    unsafe fn import_dmabuf_and_vpp(
        &self,
        fd: i32,
        src_w: u32,
        src_h: u32,
        fourcc: u32,
        stride: u32,
        offset: u32,
        modifier: u64,
    ) -> Result<(), String> {
        if self.vpp_ctx == VA_INVALID_ID {
            return Err("VA-API VPP context unavailable".to_owned());
        }
        let va_fourcc = match fourcc.to_le_bytes() {
            [b'X', b'B', b'2', b'4'] | [b'A', b'B', b'2', b'4'] => VA_FOURCC_RGBX,
            [b'N', b'V', b'1', b'2'] => VA_FOURCC_NV12,
            _ => VA_FOURCC_BGRX,
        };
        let rt_fmt = if va_fourcc == VA_FOURCC_NV12 { VA_RT_FORMAT_YUV420 } else { VA_RT_FORMAT_RGB32 };
        let mut desc = VaDrmPrimeSurfaceDescriptor {
            fourcc: va_fourcc,
            width: src_w,
            height: src_h,
            num_objects: 1,
            objects: [VaDrmPrimeObject { fd: -1, size: 0, drm_format_modifier: 0 }; 4],
            num_layers: 1,
            layers: [VaDrmPrimeLayer { drm_format: 0, num_planes: 0, object_index: [0; 4], offset: [0; 4], pitch: [0; 4] }; 4],
            _pad: 0,
        };
        desc.objects[0] = VaDrmPrimeObject {
            fd,
            size: offset.saturating_add(stride.saturating_mul(src_h)),
            drm_format_modifier: modifier,
        };
        desc.layers[0].drm_format = fourcc;
        desc.layers[0].num_planes = 1;
        desc.layers[0].object_index[0] = 0;
        desc.layers[0].offset[0] = offset;
        desc.layers[0].pitch[0] = stride;

        let mut attribs = [
            VaSurfaceAttrib {
                kind: VA_SURFACE_ATTRIB_MEMORY_TYPE,
                flags: VA_SURFACE_ATTRIB_SETTABLE,
                value: VaGenericValue {
                    kind: VA_GENERIC_VALUE_TYPE_INTEGER,
                    _pad: 0,
                    value: VaGenericValueUnion { i: VA_SURFACE_ATTRIB_MEM_TYPE_DRM_PRIME_2 },
                },
            },
            VaSurfaceAttrib {
                kind: VA_SURFACE_ATTRIB_EXTERNAL_BUFFER_DESCRIPTOR,
                flags: VA_SURFACE_ATTRIB_SETTABLE,
                value: VaGenericValue {
                    kind: VA_GENERIC_VALUE_TYPE_POINTER,
                    _pad: 0,
                    value: VaGenericValueUnion { p: (&mut desc as *mut VaDrmPrimeSurfaceDescriptor) as *mut c_void },
                },
            },
        ];

        let mut src_surf = VA_INVALID_ID;
        if (self.va.create_surfaces)(self.dpy, rt_fmt, src_w, src_h, &mut src_surf, 1, attribs.as_mut_ptr(), 2) != 0 {
            return Err("vaCreateSurfaces(DRM_PRIME_2) failed".to_owned());
        }

        // Run GPU VPP scaling + BT.709 color conversion into self.input_nv12.
        let mut src_rect = VaRectangle { x: 0, y: 0, width: src_w as u16, height: src_h as u16 };
        let mut dst_rect = VaRectangle { x: 0, y: 0, width: self.width as u16, height: self.height as u16 };
        let mut vpp_buf_data = [0u8; 224];
        vpp_buf_data[0..4].copy_from_slice(&src_surf.to_ne_bytes());
        vpp_buf_data[8..16].copy_from_slice(&((&mut src_rect as *mut VaRectangle) as usize).to_ne_bytes());
        vpp_buf_data[24..32].copy_from_slice(&((&mut dst_rect as *mut VaRectangle) as usize).to_ne_bytes());
        vpp_buf_data[36..40].copy_from_slice(&VA_PROC_COLOR_STANDARD_BT709.to_ne_bytes());
        vpp_buf_data[40..44].copy_from_slice(&VA_FILTER_SCALING_FAST.to_ne_bytes());

        let mut vpp_param = VA_INVALID_ID;
        let ok = (self.va.create_buffer)(
            self.dpy, self.vpp_ctx, VA_PROC_PIPELINE_PARAMETER_BUFFER_TYPE,
            224, 1, vpp_buf_data.as_mut_ptr() as *mut c_void, &mut vpp_param,
        ) == 0
            && (self.va.begin_picture)(self.dpy, self.vpp_ctx, self.input_nv12) == 0
            && (self.va.render_picture)(self.dpy, self.vpp_ctx, &mut vpp_param, 1) == 0
            && (self.va.end_picture)(self.dpy, self.vpp_ctx) == 0
            && (self.va.sync_surface)(self.dpy, self.input_nv12) == 0;

        if vpp_param != VA_INVALID_ID {
            (self.va.destroy_buffer)(self.dpy, vpp_param);
        }
        (self.va.destroy_surfaces)(self.dpy, &mut src_surf, 1);
        if ok { Ok(()) } else { Err("VA-API VPP DMA-BUF conversion failed".to_owned()) }
    }

    unsafe fn upload_cpu_to_nv12(&mut self, data: &[u8], src_w: u32, src_h: u32, src_stride: u32, format: PixelFormat) -> Result<(), String> {
        let mut img: VaImage = std::mem::zeroed();
        if (self.va.derive_image)(self.dpy, self.input_nv12, &mut img) != 0 {
            return Err("vaDeriveImage(NV12) failed".to_owned());
        }
        let mut mapped: *mut c_void = ptr::null_mut();
        if (self.va.map_buffer)(self.dpy, img.buf, &mut mapped) != 0 || mapped.is_null() {
            (self.va.destroy_image)(self.dpy, img.image_id);
            return Err("vaMapBuffer(NV12) failed".to_owned());
        }
        let w = self.width as usize;
        let h = self.height as usize;
        let dst = mapped as *mut u8;
        let y_pitch = img.pitches[0] as usize;
        let uv_pitch = img.pitches[1] as usize;
        let y_off = img.offsets[0] as usize;
        let uv_off = img.offsets[1] as usize;

        if format == PixelFormat::Nv12 && src_w == self.width && src_h == self.height {
            let ss = src_stride as usize;
            for row in 0..h {
                ptr::copy_nonoverlapping(data.as_ptr().add(row * ss), dst.add(y_off + row * y_pitch), w);
            }
            let uv_base = ss * h;
            for row in 0..(h / 2) {
                ptr::copy_nonoverlapping(data.as_ptr().add(uv_base + row * ss), dst.add(uv_off + row * uv_pitch), w);
            }
        } else {
            rgbx_to_i420(
                data, src_w, src_h, src_stride, format == PixelFormat::Rgbx,
                self.width, self.height, &mut self.y_tmp, &mut self.u_tmp, &mut self.v_tmp,
            );
            for row in 0..h {
                ptr::copy_nonoverlapping(self.y_tmp.as_ptr().add(row * w), dst.add(y_off + row * y_pitch), w);
            }
            let half_w = w / 2;
            for row in 0..(h / 2) {
                let drow = std::slice::from_raw_parts_mut(dst.add(uv_off + row * uv_pitch), w);
                let urow = &self.u_tmp[row * half_w..(row + 1) * half_w];
                let vrow = &self.v_tmp[row * half_w..(row + 1) * half_w];
                for col in 0..half_w {
                    drow[col * 2] = urow[col];
                    drow[col * 2 + 1] = vrow[col];
                }
            }
        }

        (self.va.unmap_buffer)(self.dpy, img.buf);
        (self.va.destroy_image)(self.dpy, img.image_id);
        Ok(())
    }

    unsafe fn push_packed_header(&self, bufs: &mut Vec<u32>, hdr_type: u32, data: &[u8]) {
        let mut p = [0u8; 28];
        p[0..4].copy_from_slice(&hdr_type.to_ne_bytes());
        p[4..8].copy_from_slice(&((data.len() * 8) as u32).to_ne_bytes());
        let mut pid = VA_INVALID_ID;
        let mut did = VA_INVALID_ID;
        if (self.va.create_buffer)(
            self.dpy, self.enc_ctx, VA_ENC_PACKED_HEADER_PARAMETER_BUFFER_TYPE,
            28, 1, p.as_mut_ptr() as *mut c_void, &mut pid,
        ) == 0
            && (self.va.create_buffer)(
                self.dpy, self.enc_ctx, VA_ENC_PACKED_HEADER_DATA_BUFFER_TYPE,
                data.len() as u32, 1, data.as_ptr() as *mut c_void, &mut did,
            ) == 0
        {
            bufs.push(pid);
            bufs.push(did);
        } else {
            if pid != VA_INVALID_ID { (self.va.destroy_buffer)(self.dpy, pid); }
            if did != VA_INVALID_ID { (self.va.destroy_buffer)(self.dpy, did); }
        }
    }

    unsafe fn push_misc_rate_control(&self, bufs: &mut Vec<u32>) {
        // RateControl misc buffer (4 + 60 = 64 bytes)
        let mut rc = [0u8; 64];
        rc[0..4].copy_from_slice(&VA_ENC_MISC_PARAMETER_TYPE_RATE_CONTROL.to_ne_bytes());
        rc[4..8].copy_from_slice(&self.bitrate_bps.to_ne_bytes());
        rc[8..12].copy_from_slice(&100u32.to_ne_bytes()); // target_percentage
        rc[12..16].copy_from_slice(&250u32.to_ne_bytes()); // window_size ms
        rc[16..20].copy_from_slice(&26u32.to_ne_bytes()); // initial_qp
        rc[20..24].copy_from_slice(&12u32.to_ne_bytes()); // min_qp
        rc[36..40].copy_from_slice(&44u32.to_ne_bytes()); // max_qp
        let mut id = VA_INVALID_ID;
        if (self.va.create_buffer)(self.dpy, self.enc_ctx, VA_ENC_MISC_PARAMETER_BUFFER_TYPE, 64, 1, rc.as_mut_ptr() as *mut c_void, &mut id) == 0 {
            bufs.push(id);
        }
        // HRD misc buffer (4 + 24 = 28 bytes)
        let vbv_bits = low_latency_vbv_bytes(self.bitrate_bps).saturating_mul(8);
        let mut hrd = [0u8; 28];
        hrd[0..4].copy_from_slice(&VA_ENC_MISC_PARAMETER_TYPE_HRD.to_ne_bytes());
        hrd[4..8].copy_from_slice(&(vbv_bits / 2).to_ne_bytes());
        hrd[8..12].copy_from_slice(&vbv_bits.to_ne_bytes());
        let mut hid = VA_INVALID_ID;
        if (self.va.create_buffer)(self.dpy, self.enc_ctx, VA_ENC_MISC_PARAMETER_BUFFER_TYPE, 28, 1, hrd.as_mut_ptr() as *mut c_void, &mut hid) == 0 {
            bufs.push(hid);
        }
        // FrameRate misc buffer (4 + 24 = 28 bytes)
        let mut fr = [0u8; 28];
        fr[0..4].copy_from_slice(&VA_ENC_MISC_PARAMETER_TYPE_FRAME_RATE.to_ne_bytes());
        fr[4..8].copy_from_slice(&self.fps.to_ne_bytes());
        let mut fid = VA_INVALID_ID;
        if (self.va.create_buffer)(self.dpy, self.enc_ctx, VA_ENC_MISC_PARAMETER_BUFFER_TYPE, 28, 1, fr.as_mut_ptr() as *mut c_void, &mut fid) == 0 {
            bufs.push(fid);
        }
    }
}

impl VideoEncoder for VaapiEncoder {
    fn name(&self) -> &'static str {
        "vaapi"
    }

    fn codec(&self) -> VideoCodec {
        VideoCodec::H264
    }

    fn chroma(&self) -> ChromaMode {
        ChromaMode::Yuv420
    }

    fn supports_ltr(&self) -> bool {
        false
    }

    fn is_hardware(&self) -> bool {
        true
    }

    fn set_bitrate(&mut self, bitrate_bps: u32) {
        let bps = bitrate_bps.clamp(350_000, 65_000_000);
        if bps.abs_diff(self.bitrate_bps) * 10 >= self.bitrate_bps.max(1) {
            self.bitrate_bps = bps;
            self.bitrate_dirty = true;
        }
    }

    fn encode(&mut self, frame: &FramePixels, req: &EncodeRequest) -> Result<Vec<u8>, String> {
        unsafe {
            match frame {
                FramePixels::DmaBuf { fd, width, height, fourcc, stride, offset, modifier } => {
                    self.import_dmabuf_and_vpp(fd.raw(), *width, *height, *fourcc, *stride, *offset, *modifier)?;
                }
                FramePixels::Cpu { data, width, height, stride, format } => {
                    self.upload_cpu_to_nv12(data, *width, *height, *stride, *format)?;
                }
            }

            let is_idr = req.force_key || !self.has_ref;
            if is_idr {
                self.frame_num = 0;
                self.idr_pic_id = self.idr_pic_id.wrapping_add(1);
            }
            let curr_recon = self.recon_surfaces[self.recon_idx];
            let prev_recon = self.recon_surfaces[self.recon_idx ^ 1];
            let mut bufs: Vec<u32> = Vec::with_capacity(10);

            if is_idr {
                // VAEncSequenceParameterBufferH264 (1132 bytes, verified offsets)
                let mut seq = [0u8; 1132];
                let mb_w = self.width.div_ceil(16) as u16;
                let mb_h = self.height.div_ceil(16) as u16;
                seq[1] = if self.width * self.height > 2560 * 1440 || self.fps > 60 { 52 } else { 42 };
                seq[4..8].copy_from_slice(&0u32.to_ne_bytes()); // intra_period = 0 (infinite)
                seq[8..12].copy_from_slice(&0u32.to_ne_bytes()); // intra_idr_period = 0 (infinite)
                seq[12..16].copy_from_slice(&1u32.to_ne_bytes()); // ip_period = 1 (0 B-frames)
                seq[16..20].copy_from_slice(&self.bitrate_bps.to_ne_bytes());
                seq[20..24].copy_from_slice(&1u32.to_ne_bytes()); // max_num_ref_frames = 1
                seq[24..26].copy_from_slice(&mb_w.to_ne_bytes());
                seq[26..28].copy_from_slice(&mb_h.to_ne_bytes());
                // seq_fields: chroma_format_idc=1 | frame_mbs_only_flag=1<<2 | direct_8x8_inference_flag=1<<4 | log2_max_frame_num_minus4=4<<13 | pic_order_cnt_type=2<<17
                let seq_fields: u32 = 1 | (1 << 2) | (1 << 4) | (4 << 13) | (2 << 17);
                seq[28..32].copy_from_slice(&seq_fields.to_ne_bytes());
                let crop_r = (u32::from(mb_w) * 16 - self.width) / 2;
                let crop_b = (u32::from(mb_h) * 16 - self.height) / 2;
                if crop_r > 0 || crop_b > 0 {
                    seq[1068] = 1;
                    seq[1076..1080].copy_from_slice(&crop_r.to_ne_bytes());
                    seq[1084..1088].copy_from_slice(&crop_b.to_ne_bytes());
                }
                seq[1088] = 1; // vui_parameters_present_flag
                seq[1092..1096].copy_from_slice(&(1u32 << 1).to_ne_bytes()); // timing_info_present_flag
                seq[1108..1112].copy_from_slice(&1u32.to_ne_bytes());
                seq[1112..1116].copy_from_slice(&(self.fps * 2).to_ne_bytes());
                let mut sid = VA_INVALID_ID;
                if (self.va.create_buffer)(self.dpy, self.enc_ctx, VA_ENC_SEQUENCE_PARAMETER_BUFFER_TYPE, 1132, 1, seq.as_mut_ptr() as *mut c_void, &mut sid) == 0 {
                    bufs.push(sid);
                }
                self.push_packed_header(&mut bufs, VA_ENC_PACKED_HEADER_SEQUENCE, &self.sps_nal);
                self.push_packed_header(&mut bufs, VA_ENC_PACKED_HEADER_PICTURE, &self.pps_nal);
            }

            if is_idr || self.bitrate_dirty {
                self.push_misc_rate_control(&mut bufs);
                self.bitrate_dirty = false;
            }

            // VAEncPictureParameterBufferH264 (648 bytes, verified offsets)
            let mut pic = [0u8; 648];
            let curr_pic = VaPictureH264 {
                picture_id: curr_recon,
                frame_idx: u32::from(self.frame_num),
                flags: 0,
                top_field_order_cnt: (i32::from(self.frame_num)) * 2,
                bottom_field_order_cnt: (i32::from(self.frame_num)) * 2,
                va_reserved: [0; 4],
            };
            ptr::copy_nonoverlapping(&curr_pic as *const VaPictureH264 as *const u8, pic.as_mut_ptr(), 36);
            let mut refs = [VaPictureH264::invalid(); 16];
            if !is_idr {
                refs[0] = VaPictureH264 {
                    picture_id: prev_recon,
                    frame_idx: u32::from(self.frame_num.wrapping_sub(1) & 0xff),
                    flags: VA_PICTURE_H264_SHORT_TERM_REFERENCE,
                    top_field_order_cnt: i32::from(self.frame_num.wrapping_sub(1) & 0xff) * 2,
                    bottom_field_order_cnt: i32::from(self.frame_num.wrapping_sub(1) & 0xff) * 2,
                    va_reserved: [0; 4],
                };
            }
            ptr::copy_nonoverlapping(refs.as_ptr() as *const u8, pic.as_mut_ptr().add(36), 576);
            pic[612..616].copy_from_slice(&self.coded_buf.to_ne_bytes());
            pic[620..622].copy_from_slice(&self.frame_num.to_ne_bytes());
            pic[622] = 26; // pic_init_qp
            // pic_fields: idr_pic_flag(bit0) | reference_pic_flag(bit1) | entropy_coding_mode_flag(bit2) | deblocking_filter_control_present_flag(bit7)
            let pic_fields: u32 = u32::from(is_idr) | (1 << 1) | (u32::from(self.cabac) << 2) | (1 << 7);
            pic[628..632].copy_from_slice(&pic_fields.to_ne_bytes());
            let mut pic_id = VA_INVALID_ID;
            if (self.va.create_buffer)(self.dpy, self.enc_ctx, VA_ENC_PICTURE_PARAMETER_BUFFER_TYPE, 648, 1, pic.as_mut_ptr() as *mut c_void, &mut pic_id) == 0 {
                bufs.push(pic_id);
            }

            // VAEncSliceParameterBufferH264 (3140 bytes, verified offsets)
            let mut slice = vec![0u8; 3140];
            let num_mbs = self.width.div_ceil(16) * self.height.div_ceil(16);
            slice[4..8].copy_from_slice(&num_mbs.to_ne_bytes());
            slice[12] = if is_idr { 2 } else { 0 }; // slice_type: 2=I, 0=P
            slice[14..16].copy_from_slice(&self.idr_pic_id.to_ne_bytes());
            slice[32] = 1; // direct_spatial_mv_pred_flag
            let mut ref_l0 = [VaPictureH264::invalid(); 32];
            if !is_idr {
                ref_l0[0] = refs[0];
            }
            ptr::copy_nonoverlapping(ref_l0.as_ptr() as *const u8, slice.as_mut_ptr().add(36), 1152);
            let mut slice_id = VA_INVALID_ID;
            if (self.va.create_buffer)(self.dpy, self.enc_ctx, VA_ENC_SLICE_PARAMETER_BUFFER_TYPE, 3140, 1, slice.as_mut_ptr() as *mut c_void, &mut slice_id) == 0 {
                bufs.push(slice_id);
            }

            let ok = (self.va.begin_picture)(self.dpy, self.enc_ctx, self.input_nv12) == 0
                && (self.va.render_picture)(self.dpy, self.enc_ctx, bufs.as_mut_ptr(), bufs.len() as c_int) == 0
                && (self.va.end_picture)(self.dpy, self.enc_ctx) == 0
                && (self.va.sync_surface)(self.dpy, self.input_nv12) == 0;

            for id in bufs {
                (self.va.destroy_buffer)(self.dpy, id);
            }
            if !ok {
                return Err("VA-API H.264 encode submission failed".to_owned());
            }

            let mut seg_ptr: *mut c_void = ptr::null_mut();
            if (self.va.map_buffer)(self.dpy, self.coded_buf, &mut seg_ptr) != 0 || seg_ptr.is_null() {
                return Err("vaMapBuffer(coded) failed".to_owned());
            }
            let mut out = Vec::new();
            let mut seg = seg_ptr as *const VaCodedBufferSegment;
            while !seg.is_null() {
                let s = &*seg;
                if !s.buf.is_null() && s.size > 0 {
                    let slice = std::slice::from_raw_parts(s.buf as *const u8, s.size as usize);
                    out.extend_from_slice(slice);
                }
                seg = s.next;
            }
            (self.va.unmap_buffer)(self.dpy, self.coded_buf);

            self.recon_idx ^= 1;
            self.frame_num = (self.frame_num + 1) & 0xff;
            self.has_ref = true;
            Ok(out)
        }
    }
}

impl Drop for VaapiEncoder {
    fn drop(&mut self) {
        unsafe {
            if self.coded_buf != VA_INVALID_ID { (self.va.destroy_buffer)(self.dpy, self.coded_buf); }
            if self.vpp_ctx != VA_INVALID_ID { (self.va.destroy_context)(self.dpy, self.vpp_ctx); }
            if self.vpp_config != VA_INVALID_ID { (self.va.destroy_config)(self.dpy, self.vpp_config); }
            if self.enc_ctx != VA_INVALID_ID { (self.va.destroy_context)(self.dpy, self.enc_ctx); }
            let mut surfs = [self.input_nv12, self.recon_surfaces[0], self.recon_surfaces[1]];
            (self.va.destroy_surfaces)(self.dpy, surfs.as_mut_ptr(), 3);
            if self.enc_config != VA_INVALID_ID { (self.va.destroy_config)(self.dpy, self.enc_config); }
            (self.va.terminate)(self.dpy);
            libc::close(self.drm_fd);
        }
    }
}
