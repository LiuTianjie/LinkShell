//! In-process hardware and zero-delay software video encoders (NVENC -> VA-API -> libx264).
//!
//! All backends operate in-process with zero stdout pipes, zero 1-frame AUD lag, infinite GOP,
//! instantaneous on-demand IDR, and live zero-restart bitrate adaptation.

#[cfg(target_os = "linux")]
pub mod nvenc;
#[cfg(target_os = "linux")]
pub mod vaapi;
#[cfg(target_os = "linux")]
pub mod x264;

use std::sync::OnceLock;

use crate::capture::FramePixels;
use crate::core::{ChromaMode, H264Profile, VideoCodec};

#[derive(Debug, Clone)]
pub struct EncodeParams {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_bps: u32,
    pub codec: VideoCodec,
    pub chroma: ChromaMode,
    pub profile: H264Profile,
    pub want_ltr: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct EncodeRequest {
    pub force_key: bool,
    pub mark_ltr: bool,
    pub mark_ltr_slot: u32,
    pub use_ltr_refresh: bool,
    pub use_ltr_slot: u32,
    pub captured_us: u64,
}

#[derive(Debug, Clone, Default)]
pub struct EncoderCapabilities {
    pub available: bool,
    pub hw_h264: bool,
    pub hevc: bool,
    pub yuv444: bool,
    pub ltr: bool,
    pub backend: Option<&'static str>,
    pub adapter: Option<String>,
}

pub trait VideoEncoder: Send {
    fn name(&self) -> &'static str;
    fn codec(&self) -> VideoCodec;
    fn chroma(&self) -> ChromaMode;
    fn supports_ltr(&self) -> bool;
    #[allow(dead_code)]
    fn is_hardware(&self) -> bool;
    fn set_bitrate(&mut self, bitrate_bps: u32);
    fn encode(&mut self, frame: &FramePixels, req: &EncodeRequest) -> Result<Vec<u8>, String>;
}

static PROBED_CAPS: OnceLock<EncoderCapabilities> = OnceLock::new();

/// Probes available in-process Linux encoders ONCE per engine process (cached so CUDA/DRM
/// sessions are never repeatedly spun up on every status check or session start).
pub fn probe_capabilities() -> &'static EncoderCapabilities {
    PROBED_CAPS.get_or_init(|| {
        #[cfg(target_os = "linux")]
        {
            let forced = std::env::var("LINKSHELL_LINUX_ENCODER")
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            if (forced.is_empty() || forced == "nvenc") && nvenc::probe().available {
                return nvenc::probe();
            }
            if (forced.is_empty() || forced == "vaapi") && vaapi::probe().available {
                return vaapi::probe();
            }
            if (forced.is_empty() || forced == "x264") && x264::probe().available {
                return x264::probe();
            }
            EncoderCapabilities::default()
        }
        #[cfg(not(target_os = "linux"))]
        {
            EncoderCapabilities::default()
        }
    })
}

/// Instantiates the highest-performance available encoder matching `params` with graceful fallback:
/// NVENC (HEVC/H.264/4:4:4/LTR) -> VA-API (DMA-BUF VPP + H.264) -> libx264 (in-process I420/I444).
#[cfg(target_os = "linux")]
pub fn create_encoder(
    params: &EncodeParams,
    log: &impl Fn(&str),
) -> Result<Box<dyn VideoEncoder>, String> {
    let forced = std::env::var("LINKSHELL_LINUX_ENCODER")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let mut errors = Vec::new();

    if forced.is_empty() || forced == "nvenc" {
        match nvenc::NvencEncoder::new(params) {
            Ok(enc) => {
                log(&format!(
                    "encoder ready: {} ({}/{}, ltr={})",
                    enc.name(),
                    enc.codec().label(),
                    enc.chroma().label(),
                    enc.supports_ltr()
                ));
                return Ok(Box::new(enc));
            }
            Err(err) => {
                if forced == "nvenc" {
                    return Err(err);
                }
                errors.push(format!("nvenc: {err}"));
            }
        }
    }

    if forced.is_empty() || forced == "vaapi" {
        // VA-API backend currently targets H.264 4:2:0; degrade codec/chroma cleanly rather than failing.
        let mut va_params = params.clone();
        va_params.codec = VideoCodec::H264;
        va_params.chroma = ChromaMode::Yuv420;
        match vaapi::VaapiEncoder::new(&va_params) {
            Ok(enc) => {
                log(&format!("encoder ready: {} (h264/420, hw DMA-BUF VPP)", enc.name()));
                return Ok(Box::new(enc));
            }
            Err(err) => {
                if forced == "vaapi" {
                    return Err(err);
                }
                errors.push(format!("vaapi: {err}"));
            }
        }
    }

    if forced.is_empty() || forced == "x264" {
        let mut sw_params = params.clone();
        sw_params.codec = VideoCodec::H264;
        match x264::X264Encoder::new(&sw_params) {
            Ok(enc) => {
                log(&format!(
                    "encoder ready: {} (h264/{}, in-process zero-delay)",
                    enc.name(),
                    enc.chroma().label()
                ));
                return Ok(Box::new(enc));
            }
            Err(err) => {
                errors.push(format!("x264: {err}"));
            }
        }
    }

    Err(format!("no in-process Linux video encoder available ({})", errors.join("; ")))
}
