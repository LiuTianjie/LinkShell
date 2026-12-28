//! Unified Linux screen capture abstraction (Wayland Portal/Mutter + PipeWire DMA-BUF,
//! and X11 MIT-SHM + XDamage + XFixes + XRandR).

#[cfg(target_os = "linux")]
pub mod pipewire;
#[cfg(target_os = "linux")]
pub mod portal;
#[cfg(target_os = "linux")]
pub mod x11;

use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::core::PixelFormat;

#[derive(Debug, Clone, Serialize)]
pub struct DisplayInfo {
    pub screen: usize,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    pub w: u32,
    pub h: u32,
    #[serde(skip_serializing_if = "is_zero_i32")]
    pub x: i32,
    #[serde(skip_serializing_if = "is_zero_i32")]
    pub y: i32,
    pub hz: u32,
    pub main: bool,
}

fn is_zero_i32(v: &i32) -> bool {
    *v == 0
}

#[derive(Debug, Clone)]
pub struct CursorShape {
    pub id: String,
    pub png_base64: String,
    pub w: u32,
    pub h: u32,
    pub hot_x: i32,
    pub hot_y: i32,
    pub display_w: u32,
    pub display_h: u32,
}

#[derive(Debug, Clone)]
pub struct CursorUpdate {
    pub x: f64,
    pub y: f64,
    #[allow(dead_code)]
    pub visible: bool,
    pub shape: Option<CursorShape>,
}

/// Owned file descriptor for zero-copy GPU DMA-BUF transfer.
#[derive(Debug)]
pub struct DmaBufFd {
    fd: i32,
}

impl DmaBufFd {
    #[cfg(target_os = "linux")]
    pub fn from_dup(src_fd: i32) -> Option<Self> {
        if src_fd < 0 {
            return None;
        }
        let duped = unsafe { libc::fcntl(src_fd, libc::F_DUPFD_CLOEXEC, 0) };
        if duped >= 0 {
            Some(Self { fd: duped })
        } else {
            None
        }
    }

    pub fn raw(&self) -> i32 {
        self.fd
    }
}

impl Drop for DmaBufFd {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe {
                libc::close(self.fd);
            }
            self.fd = -1;
        }
    }
}

pub enum FramePixels {
    /// True zero-copy GPU DMA-BUF handle + DRM metadata.
    DmaBuf {
        fd: DmaBufFd,
        width: u32,
        height: u32,
        fourcc: u32,
        stride: u32,
        offset: u32,
        modifier: u64,
    },
    /// CPU-mapped pixels (X11 MIT-SHM or PipeWire MemFd/MemPtr).
    Cpu {
        data: Vec<u8>,
        width: u32,
        height: u32,
        stride: u32,
        format: PixelFormat,
    },
}

impl FramePixels {
    pub fn dimensions(&self) -> (u32, u32) {
        match self {
            Self::DmaBuf { width, height, .. } => (*width, *height),
            Self::Cpu { width, height, .. } => (*width, *height),
        }
    }
}

pub struct CapturedFrame {
    pub pixels: FramePixels,
    pub captured_us: u64,
    /// Real damaged area percentage (`0..=100`) from `SPA_META_VideoDamage` or `XDamage`.
    pub dirty_pct: u8,
}

/// Platform-agnostic handle for Portal `RemoteDesktop` input injection on Wayland.
pub trait NativePortalInput: Send + Sync {
    fn notify_pointer_motion_abs(&self, stream_node: u32, x: f64, y: f64) -> bool;
    fn notify_pointer_button(&self, button_code: i32, pressed: bool) -> bool;
    fn notify_pointer_axis(&self, dx: f64, dy: f64) -> bool;
    fn notify_keyboard_keycode(&self, keycode: i32, pressed: bool) -> bool;
    fn notify_keyboard_keysym(&self, keysym: i32, pressed: bool) -> bool;
}

pub trait CaptureSource: Send {
    #[allow(dead_code)]
    fn backend_name(&self) -> &'static str;
    fn display(&self) -> &DisplayInfo;
    fn cursor_embedded(&self) -> bool;
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<CapturedFrame>, String>;
    fn poll_cursor(&mut self) -> Option<CursorUpdate>;
    fn portal_input(&self) -> Option<(Arc<dyn NativePortalInput>, u32)> {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisplayServer {
    Wayland,
    X11,
    Headless,
}

pub fn detect_display_server() -> DisplayServer {
    let session = std::env::var("XDG_SESSION_TYPE")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if session == "wayland" || std::env::var("WAYLAND_DISPLAY").is_ok_and(|v| !v.trim().is_empty()) {
        return DisplayServer::Wayland;
    }
    if session == "x11" || std::env::var("DISPLAY").is_ok_and(|v| !v.trim().is_empty()) {
        return DisplayServer::X11;
    }
    DisplayServer::Headless
}

pub fn enumerate_displays() -> Vec<DisplayInfo> {
    #[cfg(target_os = "linux")]
    {
        match detect_display_server() {
            DisplayServer::Headless => Vec::new(),
            DisplayServer::X11 => x11::enumerate_displays(),
            DisplayServer::Wayland => {
                // Try wlr-randr or XWayland XRandR for display geometry metadata, always falling
                // back to a primary display entry so Wayland Portal/Mutter can negotiate exact size.
                let x_list = x11::enumerate_displays();
                if !x_list.is_empty() {
                    return x_list;
                }
                vec![DisplayInfo {
                    screen: 0,
                    name: "Wayland Display".to_owned(),
                    output: None,
                    w: 1920,
                    h: 1080,
                    x: 0,
                    y: 0,
                    hz: 60,
                    main: true,
                }]
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        Vec::new()
    }
}

#[cfg(target_os = "linux")]
pub fn open_capture(
    display: &DisplayInfo,
    max_fps: u32,
    log: &impl Fn(&str),
) -> Result<Box<dyn CaptureSource>, String> {
    match detect_display_server() {
        DisplayServer::Headless => Err("headless Linux session (no DISPLAY or WAYLAND_DISPLAY)".to_owned()),
        DisplayServer::X11 => {
            let cap = x11::X11Capturer::open(display)?;
            Ok(Box::new(cap))
        }
        DisplayServer::Wayland => {
            // 1. Explicit PipeWire node override via environment variable.
            if let Ok(node_str) = std::env::var("LINKSHELL_PIPEWIRE_NODE") {
                if let Ok(node_id) = node_str.trim().parse::<u32>() {
                    log(&format!("opening PipeWire capture on explicit node {node_id}"));
                    let cap = pipewire::PipeWireCapturer::open(
                        None,
                        node_id,
                        display.clone(),
                        max_fps,
                        None,
                        None,
                    )?;
                    return Ok(Box::new(cap));
                }
            }
            // 2. Standard XDG Desktop Portal (ScreenCast + RemoteDesktop) with restore_token.
            let skip_portal = std::env::var("LINKSHELL_WAYLAND_PORTAL")
                .is_ok_and(|v| v.trim().eq_ignore_ascii_case("off"));
            if !skip_portal {
                match portal::open_portal_screencast(display.output.as_deref(), log) {
                    Ok(session) => {
                        let node_id = session.node_id;
                        let pw_fd = session.pw_fd;
                        let mut disp = display.clone();
                        if let Some((w, h)) = session.size {
                            if w >= 64 && h >= 64 {
                                disp.w = w;
                                disp.h = h;
                            }
                        }
                        let input_handle = session.remote_desktop.clone();
                        let guard = session.keepalive;
                        let cap = pipewire::PipeWireCapturer::open(
                            pw_fd,
                            node_id,
                            disp,
                            max_fps,
                            input_handle,
                            Some(guard),
                        )?;
                        return Ok(Box::new(cap));
                    }
                    Err(err) => {
                        log(&format!("XDG Portal ScreenCast unavailable ({err}); trying GNOME Mutter D-Bus"));
                    }
                }
            }
            // 3. Pure-Rust GNOME Mutter ScreenCast D-Bus fallback (no Python required).
            match portal::open_mutter_screencast(display.output.as_deref(), log) {
                Ok(mutter) => {
                    let cap = pipewire::PipeWireCapturer::open(
                        None,
                        mutter.node_id,
                        display.clone(),
                        max_fps,
                        None,
                        Some(mutter.keepalive),
                    )?;
                    Ok(Box::new(cap))
                }
                Err(mutter_err) => {
                    // 4. Last resort on XWayland desktops where DISPLAY is set.
                    if std::env::var("DISPLAY").is_ok_and(|v| !v.trim().is_empty()) {
                        log(&format!("Mutter ScreenCast unavailable ({mutter_err}); falling back to X11 capture"));
                        let cap = x11::X11Capturer::open(display)?;
                        Ok(Box::new(cap))
                    } else {
                        Err(format!("Wayland screen capture unavailable: {mutter_err}"))
                    }
                }
            }
        }
    }
}
