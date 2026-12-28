//! In-process `libx264` software H.264 encoder via `dlopen` (`libx264.so.164` / `.163` / `.160`).
//!
//! Configures everything through `x264_param_default_preset("ultrafast", "zerolatency")` and
//! `x264_param_parse`, avoiding struct-drift fragility while delivering:
//! - 0 ms extra AUD frame delay (encoded bytes returned immediately per frame!)
//! - Infinite GOP + instant on-demand IDR (`X264_TYPE_IDR`)
//! - Live zero-restart bitrate adaptation (`x264_encoder_reconfig`)
//! - Both I420 (4:2:0) and I444 (4:4:4 crisp text) support.

#![cfg(target_os = "linux")]

use std::ffi::{c_char, c_int, c_void, CString};
use std::ptr;

use crate::capture::FramePixels;
use crate::core::{low_latency_vbv_bytes, nv12_to_i420, rgbx_to_i420, rgbx_to_i444, ChromaMode, H264Profile, PixelFormat, VideoCodec};
use crate::dl::DynLib;
use crate::encode::{EncodeParams, EncodeRequest, EncoderCapabilities, VideoEncoder};

// Verified against Ubuntu 24.04 libx264-dev (X264_BUILD=164).
const X264_CSP_I420: c_int = 2;
const X264_CSP_I444: c_int = 12;
const X264_TYPE_AUTO: c_int = 0;
const X264_TYPE_IDR: c_int = 1;

#[repr(C)]
struct X264Image {
    i_csp: c_int,
    i_plane: c_int,
    i_stride: [c_int; 4],
    plane: [*mut u8; 4],
}
const _: () = assert!(std::mem::size_of::<X264Image>() == 56);

#[repr(C)]
struct X264Nal {
    i_ref_idc: c_int,
    i_type: c_int,
    b_long_startcode: c_int,
    i_first_mb: c_int,
    i_last_mb: c_int,
    i_payload: c_int,
    p_payload: *mut u8,
    i_padding: c_int,
}
const _: () = assert!(std::mem::size_of::<X264Nal>() == 40);

struct X264Api {
    _lib: DynLib,
    param_default_preset: unsafe extern "C" fn(*mut u8, *const c_char, *const c_char) -> c_int,
    param_parse: unsafe extern "C" fn(*mut u8, *const c_char, *const c_char) -> c_int,
    param_apply_profile: unsafe extern "C" fn(*mut u8, *const c_char) -> c_int,
    encoder_open: unsafe extern "C" fn(*mut u8) -> *mut c_void,
    encoder_reconfig: unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int,
    encoder_encode: unsafe extern "C" fn(*mut c_void, *mut *mut X264Nal, *mut c_int, *mut u8, *mut u8) -> c_int,
    encoder_close: unsafe extern "C" fn(*mut c_void),
    picture_init: unsafe extern "C" fn(*mut u8),
}

impl X264Api {
    fn load() -> Result<Self, String> {
        let lib = DynLib::open_any(&[
            "libx264.so.165",
            "libx264.so.164",
            "libx264.so.166",
            "libx264.so.163",
            "libx264.so.160",
            "libx264.so",
        ])
        .ok_or_else(|| "libx264 shared library not found".to_owned())?;
        unsafe {
            // Probe exact build-suffixed entry point so ABI always matches the loaded soname.
            let encoder_open = [
                "x264_encoder_open_165",
                "x264_encoder_open_164",
                "x264_encoder_open_166",
                "x264_encoder_open_163",
                "x264_encoder_open_160",
            ]
            .iter()
            .find_map(|sym| lib.symbol::<unsafe extern "C" fn(*mut u8) -> *mut c_void>(sym))
            .ok_or_else(|| "compatible x264_encoder_open_<build> symbol not found".to_owned())?;
            Ok(Self {
                param_default_preset: lib.symbol("x264_param_default_preset").ok_or("missing x264_param_default_preset")?,
                param_parse: lib.symbol("x264_param_parse").ok_or("missing x264_param_parse")?,
                param_apply_profile: lib.symbol("x264_param_apply_profile").ok_or("missing x264_param_apply_profile")?,
                encoder_open,
                encoder_reconfig: lib.symbol("x264_encoder_reconfig").ok_or("missing x264_encoder_reconfig")?,
                encoder_encode: lib.symbol("x264_encoder_encode").ok_or("missing x264_encoder_encode")?,
                encoder_close: lib.symbol("x264_encoder_close").ok_or("missing x264_encoder_close")?,
                picture_init: lib.symbol("x264_picture_init").ok_or("missing x264_picture_init")?,
                _lib: lib,
            })
        }
    }

    unsafe fn parse(&self, param: &mut [u8], key: &str, val: &str) {
        if let (Ok(k), Ok(v)) = (CString::new(key), CString::new(val)) {
            let _ = (self.param_parse)(param.as_mut_ptr(), k.as_ptr(), v.as_ptr());
        }
    }
}

pub fn probe() -> EncoderCapabilities {
    if X264Api::load().is_ok() {
        EncoderCapabilities {
            available: true,
            hw_h264: false,
            hevc: false,
            yuv444: true,
            ltr: false,
            backend: Some("x264"),
            adapter: Some("libx264 (CPU zero-latency)".to_owned()),
        }
    } else {
        EncoderCapabilities::default()
    }
}

pub struct X264Encoder {
    api: X264Api,
    handle: *mut c_void,
    param_buf: Box<[u8; 4096]>,
    width: u32,
    height: u32,
    chroma: ChromaMode,
    bitrate_bps: u32,
    pts: i64,
    y_plane: Vec<u8>,
    u_plane: Vec<u8>,
    v_plane: Vec<u8>,
}

unsafe impl Send for X264Encoder {}

impl X264Encoder {
    pub fn new(params: &EncodeParams) -> Result<Self, String> {
        let api = X264Api::load()?;
        let w = params.width & !1;
        let h = params.height & !1;
        let fps = params.fps.clamp(1, 120);
        let bps = params.bitrate_bps.clamp(350_000, 65_000_000);
        let kbps = (bps / 1000).max(200);
        let vbv_kbits = (low_latency_vbv_bytes(bps) * 8 / 1000).max(200);
        let csp = if params.chroma == ChromaMode::Yuv444 { X264_CSP_I444 } else { X264_CSP_I420 };

        let mut param_buf = Box::new([0u8; 4096]);
        unsafe {
            if (api.param_default_preset)(param_buf.as_mut_ptr(), c"ultrafast".as_ptr(), c"zerolatency".as_ptr()) != 0 {
                return Err("x264_param_default_preset failed".to_owned());
            }
            // Verified stable leading offsets across libx264 builds 160..165:
            // i_width=28, i_height=32, i_csp=36
            param_buf[28..32].copy_from_slice(&(w as i32).to_ne_bytes());
            param_buf[32..36].copy_from_slice(&(h as i32).to_ne_bytes());
            param_buf[36..40].copy_from_slice(&csp.to_ne_bytes());

            api.parse(&mut *param_buf, "fps", &format!("{fps}/1"));
            api.parse(&mut *param_buf, "bitrate", &kbps.to_string());
            api.parse(&mut *param_buf, "vbv-maxrate", &(kbps * 5 / 4).to_string());
            api.parse(&mut *param_buf, "vbv-bufsize", &vbv_kbits.to_string());
            api.parse(&mut *param_buf, "keyint", "infinite");
            api.parse(&mut *param_buf, "bframes", "0");
            api.parse(&mut *param_buf, "ref", "2");
            api.parse(&mut *param_buf, "repeat-headers", "1");
            api.parse(&mut *param_buf, "aud", "0");
            api.parse(&mut *param_buf, "annexb", "1");
            // Keep sliced-threads=1 from tune=zerolatency so frame 0 emits immediately
            // with 0-frame pipeline delay (frame threading stalls static screens!).
            api.parse(&mut *param_buf, "sliced-threads", "1");
            api.parse(&mut *param_buf, "colorprim", "bt709");
            api.parse(&mut *param_buf, "transfer", "bt709");
            api.parse(&mut *param_buf, "colormatrix", "bt709");
            api.parse(&mut *param_buf, "log-level", "none");

            let prof = match (params.chroma, params.profile) {
                (ChromaMode::Yuv444, _) => c"high444".as_ptr(),
                (ChromaMode::Yuv420, H264Profile::ConstrainedBaseline) => c"baseline".as_ptr(),
                (ChromaMode::Yuv420, H264Profile::Main) => c"main".as_ptr(),
                (ChromaMode::Yuv420, H264Profile::High) => c"high".as_ptr(),
            };
            let _ = (api.param_apply_profile)(param_buf.as_mut_ptr(), prof);

            let handle = (api.encoder_open)(param_buf.as_mut_ptr());
            if handle.is_null() {
                return Err("x264_encoder_open failed".to_owned());
            }

            Ok(Self {
                api,
                handle,
                param_buf,
                width: w,
                height: h,
                chroma: params.chroma,
                bitrate_bps: bps,
                pts: 0,
                y_plane: Vec::new(),
                u_plane: Vec::new(),
                v_plane: Vec::new(),
            })
        }
    }
}

impl VideoEncoder for X264Encoder {
    fn name(&self) -> &'static str {
        "x264"
    }

    fn codec(&self) -> VideoCodec {
        VideoCodec::H264
    }

    fn chroma(&self) -> ChromaMode {
        self.chroma
    }

    fn supports_ltr(&self) -> bool {
        false
    }

    fn is_hardware(&self) -> bool {
        false
    }

    fn set_bitrate(&mut self, bitrate_bps: u32) {
        let bps = bitrate_bps.clamp(350_000, 65_000_000);
        if bps.abs_diff(self.bitrate_bps) * 10 < self.bitrate_bps.max(1) {
            return;
        }
        self.bitrate_bps = bps;
        let kbps = (bps / 1000).max(200);
        let vbv_kbits = (low_latency_vbv_bytes(bps) * 8 / 1000).max(200);
        unsafe {
            self.api.parse(&mut *self.param_buf, "bitrate", &kbps.to_string());
            self.api.parse(&mut *self.param_buf, "vbv-maxrate", &(kbps * 5 / 4).to_string());
            self.api.parse(&mut *self.param_buf, "vbv-bufsize", &vbv_kbits.to_string());
            let _ = (self.api.encoder_reconfig)(self.handle, self.param_buf.as_mut_ptr());
        }
    }

    fn encode(&mut self, frame: &FramePixels, req: &EncodeRequest) -> Result<Vec<u8>, String> {
        let (src_data, owned_map, src_w, src_h, src_stride, src_fmt) = match frame {
            FramePixels::Cpu { data, width, height, stride, format } => {
                (data.as_slice(), None, *width, *height, *stride, *format)
            }
            FramePixels::DmaBuf { fd, width, height, fourcc, stride, offset, .. } => {
                let map_len = (*offset as usize).saturating_add((*stride as usize).saturating_mul(*height as usize));
                let ptr = unsafe { libc::mmap(ptr::null_mut(), map_len, libc::PROT_READ, libc::MAP_SHARED, fd.raw(), 0) };
                if ptr == libc::MAP_FAILED {
                    return Err("x264 fallback failed to mmap DMA-BUF".to_owned());
                }
                let slice = unsafe {
                    std::slice::from_raw_parts((ptr as *const u8).add(*offset as usize), map_len - *offset as usize).to_vec()
                };
                unsafe { libc::munmap(ptr, map_len); }
                let fmt = match fourcc.to_le_bytes() {
                    [b'X', b'B', b'2', b'4'] | [b'A', b'B', b'2', b'4'] => PixelFormat::Rgbx,
                    [b'N', b'V', b'1', b'2'] => PixelFormat::Nv12,
                    _ => PixelFormat::Bgrx,
                };
                (&[][..], Some(slice), *width, *height, *stride, fmt)
            }
        };
        let bytes = owned_map.as_deref().unwrap_or(src_data);

        match (self.chroma, src_fmt) {
            (ChromaMode::Yuv444, PixelFormat::Bgrx | PixelFormat::Rgbx) => {
                rgbx_to_i444(
                    bytes, src_w, src_h, src_stride, src_fmt == PixelFormat::Rgbx,
                    self.width, self.height, &mut self.y_plane, &mut self.u_plane, &mut self.v_plane,
                );
            }
            (_, PixelFormat::Nv12) => {
                nv12_to_i420(
                    bytes, src_w, src_h, src_stride,
                    self.width, self.height, &mut self.y_plane, &mut self.u_plane, &mut self.v_plane,
                );
            }
            _ => {
                rgbx_to_i420(
                    bytes, src_w, src_h, src_stride, src_fmt == PixelFormat::Rgbx,
                    self.width, self.height, &mut self.y_plane, &mut self.u_plane, &mut self.v_plane,
                );
            }
        }

        let mut pic_in = [0u8; 512];
        let mut pic_out = [0u8; 512];
        let csp = if self.chroma == ChromaMode::Yuv444 { X264_CSP_I444 } else { X264_CSP_I420 };
        let uv_stride = if self.chroma == ChromaMode::Yuv444 { self.width as c_int } else { (self.width / 2) as c_int };

        unsafe {
            (self.api.picture_init)(pic_in.as_mut_ptr());
            let i_type = if req.force_key { X264_TYPE_IDR } else { X264_TYPE_AUTO };
            pic_in[0..4].copy_from_slice(&i_type.to_ne_bytes());
            pic_in[16..24].copy_from_slice(&self.pts.to_ne_bytes());
            self.pts += 1;

            // x264_image_t at verified offset 40 inside x264_picture_t.
            let img = X264Image {
                i_csp: csp,
                i_plane: 3,
                i_stride: [self.width as c_int, uv_stride, uv_stride, 0],
                plane: [
                    self.y_plane.as_mut_ptr(),
                    self.u_plane.as_mut_ptr(),
                    self.v_plane.as_mut_ptr(),
                    ptr::null_mut(),
                ],
            };
            ptr::copy_nonoverlapping(&img as *const X264Image as *const u8, pic_in.as_mut_ptr().add(40), std::mem::size_of::<X264Image>());

            let mut nals_ptr: *mut X264Nal = ptr::null_mut();
            let mut num_nals: c_int = 0;
            let frame_size = (self.api.encoder_encode)(
                self.handle,
                &mut nals_ptr,
                &mut num_nals,
                pic_in.as_mut_ptr(),
                pic_out.as_mut_ptr(),
            );
            if frame_size < 0 {
                return Err(format!("x264_encoder_encode failed ({frame_size})"));
            }
            if frame_size == 0 || nals_ptr.is_null() || num_nals <= 0 {
                return Ok(Vec::new());
            }
            let nals = std::slice::from_raw_parts(nals_ptr, num_nals as usize);
            let mut out = Vec::with_capacity(frame_size as usize);
            for nal in nals {
                if !nal.p_payload.is_null() && nal.i_payload > 0 {
                    out.extend_from_slice(std::slice::from_raw_parts(nal.p_payload, nal.i_payload as usize));
                }
            }
            Ok(out)
        }
    }
}

impl Drop for X264Encoder {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                (self.api.encoder_close)(self.handle);
            }
            self.handle = ptr::null_mut();
        }
    }
}
