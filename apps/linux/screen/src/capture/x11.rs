//! Native X11 screen capture via `dlopen` (`libX11`, `libXext` MIT-SHM, `libXdamage`,
//! `libXfixes`, `libXrandr`).
//!
//! - Zero-copy-into-SHM capture (`XShmGetImage`) on a single persistent SysV SHM segment
//!   immediately marked `IPC_RMID` so crashes never leak shared memory.
//! - Event-driven capture via `XDamage`: idle desktops consume ~0% CPU and report real
//!   `dirty_pct` computed from damaged rectangles intersected with the watched monitor.
//! - Separate cursor coordinates + RGBA PNG cursor shapes via `XFixesGetCursorImage`
//!   (`XShmGetImage` naturally excludes the hardware cursor!).

#![cfg(target_os = "linux")]

use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void, CStr};
use std::ptr;
use std::time::{Duration, Instant};

use crate::capture::{CaptureSource, CapturedFrame, CursorShape, CursorUpdate, DisplayInfo, FramePixels};
use crate::core::{base64_encode, encode_rgba_png, PixelFormat};
use crate::dl::DynLib;

const Z_PIXMAP: c_int = 2;
const ALL_PLANES: c_ulong = !0;
const X_DAMAGE_REPORT_NON_EMPTY: c_int = 3;

#[repr(C)]
struct XShmSegmentInfo {
    shmseg: c_ulong,
    shmid: c_int,
    shmaddr: *mut c_char,
    read_only: c_int,
}
const _: () = assert!(std::mem::size_of::<XShmSegmentInfo>() == 32);

#[repr(C)]
struct XImage {
    width: c_int,
    height: c_int,
    xoffset: c_int,
    format: c_int,
    data: *mut c_char,
    byte_order: c_int,
    bitmap_unit: c_int,
    bitmap_bit_order: c_int,
    bitmap_pad: c_int,
    depth: c_int,
    bytes_per_line: c_int,
    bits_per_pixel: c_int,
    red_mask: c_ulong,
    green_mask: c_ulong,
    blue_mask: c_ulong,
    obdata: *mut c_char,
    f: [usize; 6],
}
const _: () = assert!(std::mem::size_of::<XImage>() == 136);

#[repr(C)]
#[derive(Clone, Copy)]
struct XRectangle {
    x: i16,
    y: i16,
    width: u16,
    height: u16,
}

#[repr(C)]
struct XDamageNotifyEvent {
    kind: c_int,
    serial: c_ulong,
    send_event: c_int,
    display: *mut c_void,
    drawable: c_ulong,
    damage: c_ulong,
    level: c_int,
    more: c_int,
    timestamp: c_ulong,
    area: XRectangle,
    geometry: XRectangle,
}
const _: () = assert!(std::mem::size_of::<XDamageNotifyEvent>() == 80);

#[repr(C)]
struct XFixesCursorImage {
    x: i16,
    y: i16,
    width: u16,
    height: u16,
    xhot: u16,
    yhot: u16,
    cursor_serial: c_ulong,
    pixels: *const c_ulong,
    atom: c_ulong,
    name: *const c_char,
}
const _: () = assert!(std::mem::size_of::<XFixesCursorImage>() == 48);

#[repr(C)]
struct XRRMonitorInfo {
    name: c_ulong,
    primary: c_int,
    automatic: c_int,
    noutput: c_int,
    x: c_int,
    y: c_int,
    width: c_int,
    height: c_int,
    mwidth: c_int,
    mheight: c_int,
    outputs: *mut c_ulong,
}
const _: () = assert!(std::mem::size_of::<XRRMonitorInfo>() == 56);

#[repr(C)]
struct XRRScreenResources {
    timestamp: c_ulong,
    config_timestamp: c_ulong,
    ncrtc: c_int,
    crtcs: *mut c_ulong,
    noutput: c_int,
    outputs: *mut c_ulong,
    nmode: c_int,
    modes: *mut XRRModeInfo,
}
const _: () = assert!(std::mem::size_of::<XRRScreenResources>() == 64);

#[repr(C)]
struct XRRCrtcInfo {
    timestamp: c_ulong,
    x: c_int,
    y: c_int,
    width: c_uint,
    height: c_uint,
    mode: c_ulong,
    rotation: u16,
    noutput: c_int,
    outputs: *mut c_ulong,
    rotations: u16,
    npossible: c_int,
    possible: *mut c_ulong,
}
const _: () = assert!(std::mem::size_of::<XRRCrtcInfo>() == 64);

#[repr(C)]
struct XRRModeInfo {
    id: c_ulong,
    width: c_uint,
    height: c_uint,
    dot_clock: c_ulong,
    h_sync_start: c_uint,
    h_sync_end: c_uint,
    h_total: c_uint,
    h_skew: c_uint,
    v_sync_start: c_uint,
    v_sync_end: c_uint,
    v_total: c_uint,
    name: *mut c_char,
    name_length: c_uint,
    mode_flags: c_ulong,
}
const _: () = assert!(std::mem::size_of::<XRRModeInfo>() == 80);

struct X11Lib {
    _x11: DynLib,
    open_display: unsafe extern "C" fn(*const c_char) -> *mut c_void,
    close_display: unsafe extern "C" fn(*mut c_void) -> c_int,
    default_screen: unsafe extern "C" fn(*mut c_void) -> c_int,
    root_window: unsafe extern "C" fn(*mut c_void, c_int) -> c_ulong,
    default_visual: unsafe extern "C" fn(*mut c_void, c_int) -> *mut c_void,
    default_depth: unsafe extern "C" fn(*mut c_void, c_int) -> c_uint,
    display_width: unsafe extern "C" fn(*mut c_void, c_int) -> c_int,
    display_height: unsafe extern "C" fn(*mut c_void, c_int) -> c_int,
    connection_number: unsafe extern "C" fn(*mut c_void) -> c_int,
    pending: unsafe extern "C" fn(*mut c_void) -> c_int,
    next_event: unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int,
    flush: unsafe extern "C" fn(*mut c_void) -> c_int,
    sync: unsafe extern "C" fn(*mut c_void, c_int) -> c_int,
    free: unsafe extern "C" fn(*mut c_void) -> c_int,
    get_atom_name: unsafe extern "C" fn(*mut c_void, c_ulong) -> *mut c_char,
    get_image: unsafe extern "C" fn(*mut c_void, c_ulong, c_int, c_int, c_uint, c_uint, c_ulong, c_int) -> *mut XImage,
    destroy_image: unsafe extern "C" fn(*mut XImage) -> c_int,
    query_pointer: unsafe extern "C" fn(
        *mut c_void, c_ulong, *mut c_ulong, *mut c_ulong,
        *mut c_int, *mut c_int, *mut c_int, *mut c_int, *mut c_uint,
    ) -> c_int,
}

impl X11Lib {
    fn load() -> Result<Self, String> {
        let x11 = DynLib::open_any(&["libX11.so.6", "libX11.so"])
            .ok_or_else(|| "libX11.so.6 not found".to_owned())?;
        unsafe {
            Ok(Self {
                open_display: x11.symbol("XOpenDisplay").ok_or("missing XOpenDisplay")?,
                close_display: x11.symbol("XCloseDisplay").ok_or("missing XCloseDisplay")?,
                default_screen: x11.symbol("XDefaultScreen").ok_or("missing XDefaultScreen")?,
                root_window: x11.symbol("XRootWindow").ok_or("missing XRootWindow")?,
                default_visual: x11.symbol("XDefaultVisual").ok_or("missing XDefaultVisual")?,
                default_depth: x11.symbol("XDefaultDepth").ok_or("missing XDefaultDepth")?,
                display_width: x11.symbol("XDisplayWidth").ok_or("missing XDisplayWidth")?,
                display_height: x11.symbol("XDisplayHeight").ok_or("missing XDisplayHeight")?,
                connection_number: x11.symbol("XConnectionNumber").ok_or("missing XConnectionNumber")?,
                pending: x11.symbol("XPending").ok_or("missing XPending")?,
                next_event: x11.symbol("XNextEvent").ok_or("missing XNextEvent")?,
                flush: x11.symbol("XFlush").ok_or("missing XFlush")?,
                sync: x11.symbol("XSync").ok_or("missing XSync")?,
                free: x11.symbol("XFree").ok_or("missing XFree")?,
                get_atom_name: x11.symbol("XGetAtomName").ok_or("missing XGetAtomName")?,
                get_image: x11.symbol("XGetImage").ok_or("missing XGetImage")?,
                destroy_image: x11.symbol("XDestroyImage").ok_or("missing XDestroyImage")?,
                query_pointer: x11.symbol("XQueryPointer").ok_or("missing XQueryPointer")?,
                _x11: x11,
            })
        }
    }
}

struct XShmLib {
    _lib: DynLib,
    query_extension: unsafe extern "C" fn(*mut c_void) -> c_int,
    create_image: unsafe extern "C" fn(
        *mut c_void, *mut c_void, c_uint, c_int, *mut c_char, *mut XShmSegmentInfo, c_uint, c_uint,
    ) -> *mut XImage,
    attach: unsafe extern "C" fn(*mut c_void, *mut XShmSegmentInfo) -> c_int,
    detach: unsafe extern "C" fn(*mut c_void, *mut XShmSegmentInfo) -> c_int,
    get_image: unsafe extern "C" fn(*mut c_void, c_ulong, *mut XImage, c_int, c_int, c_ulong) -> c_int,
}

impl XShmLib {
    fn load() -> Option<Self> {
        let lib = DynLib::open_any(&["libXext.so.6", "libXext.so"])?;
        unsafe {
            Some(Self {
                query_extension: lib.symbol("XShmQueryExtension")?,
                create_image: lib.symbol("XShmCreateImage")?,
                attach: lib.symbol("XShmAttach")?,
                detach: lib.symbol("XShmDetach")?,
                get_image: lib.symbol("XShmGetImage")?,
                _lib: lib,
            })
        }
    }
}

struct XDamageLib {
    _lib: DynLib,
    query_extension: unsafe extern "C" fn(*mut c_void, *mut c_int, *mut c_int) -> c_int,
    create: unsafe extern "C" fn(*mut c_void, c_ulong, c_int) -> c_ulong,
    destroy: unsafe extern "C" fn(*mut c_void, c_ulong),
    subtract: unsafe extern "C" fn(*mut c_void, c_ulong, c_ulong, c_ulong),
}

impl XDamageLib {
    fn load() -> Option<Self> {
        let lib = DynLib::open_any(&["libXdamage.so.1", "libXdamage.so"])?;
        unsafe {
            Some(Self {
                query_extension: lib.symbol("XDamageQueryExtension")?,
                create: lib.symbol("XDamageCreate")?,
                destroy: lib.symbol("XDamageDestroy")?,
                subtract: lib.symbol("XDamageSubtract")?,
                _lib: lib,
            })
        }
    }
}

struct XFixesLib {
    _lib: DynLib,
    get_cursor_image: unsafe extern "C" fn(*mut c_void) -> *mut XFixesCursorImage,
}

impl XFixesLib {
    fn load() -> Option<Self> {
        let lib = DynLib::open_any(&["libXfixes.so.3", "libXfixes.so"])?;
        unsafe {
            Some(Self {
                get_cursor_image: lib.symbol("XFixesGetCursorImage")?,
                _lib: lib,
            })
        }
    }
}

struct XRandrLib {
    _lib: DynLib,
    get_monitors: unsafe extern "C" fn(*mut c_void, c_ulong, c_int, *mut c_int) -> *mut XRRMonitorInfo,
    free_monitors: unsafe extern "C" fn(*mut XRRMonitorInfo),
    get_screen_resources_current: unsafe extern "C" fn(*mut c_void, c_ulong) -> *mut XRRScreenResources,
    free_screen_resources: unsafe extern "C" fn(*mut XRRScreenResources),
    get_crtc_info: unsafe extern "C" fn(*mut c_void, *mut XRRScreenResources, c_ulong) -> *mut XRRCrtcInfo,
    free_crtc_info: unsafe extern "C" fn(*mut XRRCrtcInfo),
}

impl XRandrLib {
    fn load() -> Option<Self> {
        let lib = DynLib::open_any(&["libXrandr.so.2", "libXrandr.so"])?;
        unsafe {
            Some(Self {
                get_monitors: lib.symbol("XRRGetMonitors")?,
                free_monitors: lib.symbol("XRRFreeMonitors")?,
                get_screen_resources_current: lib.symbol("XRRGetScreenResourcesCurrent")?,
                free_screen_resources: lib.symbol("XRRFreeScreenResources")?,
                get_crtc_info: lib.symbol("XRRGetCrtcInfo")?,
                free_crtc_info: lib.symbol("XRRFreeCrtcInfo")?,
                _lib: lib,
            })
        }
    }
}

/// Enumerates physical X11 monitors via XRandR (with exact geometry & refresh Hz).
pub fn enumerate_displays() -> Vec<DisplayInfo> {
    let Ok(x11) = X11Lib::load() else {
        return Vec::new();
    };
    unsafe {
        let dpy = (x11.open_display)(ptr::null());
        if dpy.is_null() {
            return Vec::new();
        }
        let screen = (x11.default_screen)(dpy);
        let root = (x11.root_window)(dpy, screen);
        let mut out = Vec::new();

        let rr = XRandrLib::load();
        if let Some(ref rr) = rr {
            // Collect CRTC refresh rates indexed by (x, y, width, height).
            let mut crtc_hz: Vec<(i32, i32, u32, u32, u32)> = Vec::new();
            let res = (rr.get_screen_resources_current)(dpy, root);
            if !res.is_null() {
                let modes = if (*res).nmode > 0 && !(*res).modes.is_null() {
                    std::slice::from_raw_parts((*res).modes, (*res).nmode as usize)
                } else {
                    &[]
                };
                if (*res).ncrtc > 0 && !(*res).crtcs.is_null() {
                    let crtcs = std::slice::from_raw_parts((*res).crtcs, (*res).ncrtc as usize);
                    for &crtc in crtcs {
                        let info = (rr.get_crtc_info)(dpy, res, crtc);
                        if info.is_null() {
                            continue;
                        }
                        let mode_id = (*info).mode;
                        let hz = modes
                            .iter()
                            .find(|m| m.id == mode_id)
                            .and_then(|m| {
                                let denom = u64::from(m.h_total) * u64::from(m.v_total);
                                (denom > 0 && m.dot_clock > 0).then(|| {
                                    ((m.dot_clock as f64 / denom as f64).round() as u32).clamp(24, 240)
                                })
                            })
                            .unwrap_or(60);
                        if (*info).width > 0 && (*info).height > 0 {
                            crtc_hz.push(((*info).x, (*info).y, (*info).width, (*info).height, hz));
                        }
                        (rr.free_crtc_info)(info);
                    }
                }
                (rr.free_screen_resources)(res);
            }

            let mut nmon: c_int = 0;
            let mons = (rr.get_monitors)(dpy, root, 1, &mut nmon);
            if !mons.is_null() && nmon > 0 {
                let slice = std::slice::from_raw_parts(mons, nmon as usize);
                for (i, m) in slice.iter().enumerate() {
                    if m.width <= 0 || m.height <= 0 {
                        continue;
                    }
                    let name_ptr = (x11.get_atom_name)(dpy, m.name);
                    let name = if !name_ptr.is_null() {
                        let s = CStr::from_ptr(name_ptr).to_string_lossy().into_owned();
                        (x11.free)(name_ptr as *mut c_void);
                        s
                    } else {
                        format!("Display {}", i + 1)
                    };
                    let hz = crtc_hz
                        .iter()
                        .find(|(cx, cy, cw, ch, _)| *cx == m.x && *cy == m.y && *cw == m.width as u32 && *ch == m.height as u32)
                        .map(|(_, _, _, _, hz)| *hz)
                        .unwrap_or(60);
                    out.push(DisplayInfo {
                        screen: out.len(),
                        name: name.clone(),
                        output: Some(name),
                        w: m.width as u32,
                        h: m.height as u32,
                        x: m.x,
                        y: m.y,
                        hz,
                        main: m.primary != 0,
                    });
                }
                (rr.free_monitors)(mons);
            }
        }

        if out.is_empty() {
            let w = (x11.display_width)(dpy, screen).max(64) as u32;
            let h = (x11.display_height)(dpy, screen).max(64) as u32;
            out.push(DisplayInfo {
                screen: 0,
                name: "X11 Display".to_owned(),
                output: None,
                w,
                h,
                x: 0,
                y: 0,
                hz: 60,
                main: true,
            });
        }
        (x11.close_display)(dpy);
        out
    }
}

struct ShmState {
    lib: XShmLib,
    image: *mut XImage,
    info: Box<XShmSegmentInfo>,
    attached: bool,
}

pub struct X11Capturer {
    x11: X11Lib,
    dpy: *mut c_void,
    root: c_ulong,
    fd: c_int,
    display: DisplayInfo,
    shm: Option<ShmState>,
    damage: Option<(XDamageLib, c_ulong, c_int)>,
    xfixes: Option<XFixesLib>,
    started: Instant,
    first_frame: bool,
    last_cursor_serial: c_ulong,
    last_cursor_pos: (i16, i16),
}

unsafe impl Send for X11Capturer {}

impl X11Capturer {
    pub fn open(display: &DisplayInfo) -> Result<Self, String> {
        let x11 = X11Lib::load()?;
        unsafe {
            let dpy = (x11.open_display)(ptr::null());
            if dpy.is_null() {
                return Err("XOpenDisplay failed".to_owned());
            }
            let screen = (x11.default_screen)(dpy);
            let root = (x11.root_window)(dpy, screen);
            let fd = (x11.connection_number)(dpy);

            let mut disp = display.clone();
            let root_w = (x11.display_width)(dpy, screen).max(64) as u32;
            let root_h = (x11.display_height)(dpy, screen).max(64) as u32;
            if disp.w == 0 || disp.h == 0 || (disp.x as u32) + disp.w > root_w || (disp.y as u32) + disp.h > root_h {
                disp.x = 0;
                disp.y = 0;
                disp.w = root_w;
                disp.h = root_h;
            }

            // Try MIT-SHM for zero-socket-copy pixel transfer.
            let shm = XShmLib::load().and_then(|lib| {
                if (lib.query_extension)(dpy) == 0 {
                    return None;
                }
                let mut info = Box::new(XShmSegmentInfo {
                    shmseg: 0,
                    shmid: -1,
                    shmaddr: ptr::null_mut(),
                    read_only: 0,
                });
                let visual = (x11.default_visual)(dpy, screen);
                let depth = (x11.default_depth)(dpy, screen);
                let image = (lib.create_image)(dpy, visual, depth, Z_PIXMAP, ptr::null_mut(), &mut *info, disp.w, disp.h);
                if image.is_null() {
                    return None;
                }
                let bytes = ((*image).bytes_per_line.max(0) as usize).saturating_mul((*image).height.max(0) as usize);
                if bytes == 0 {
                    (x11.destroy_image)(image);
                    return None;
                }
                let shmid = libc::shmget(libc::IPC_PRIVATE, bytes, libc::IPC_CREAT | 0o600);
                if shmid < 0 {
                    (x11.destroy_image)(image);
                    return None;
                }
                let addr = libc::shmat(shmid, ptr::null(), 0);
                // Mark IPC_RMID immediately so the kernel frees the segment even on SIGKILL.
                libc::shmctl(shmid, libc::IPC_RMID, ptr::null_mut());
                if addr == ((-1isize) as *mut c_void) {
                    (x11.destroy_image)(image);
                    return None;
                }
                info.shmid = shmid;
                info.shmaddr = addr as *mut c_char;
                (*image).data = addr as *mut c_char;
                if (lib.attach)(dpy, &mut *info) == 0 {
                    libc::shmdt(addr);
                    (*image).data = ptr::null_mut();
                    (x11.destroy_image)(image);
                    return None;
                }
                (x11.sync)(dpy, 0);
                Some(ShmState { lib, image, info, attached: true })
            });

            // Subscribe to XDamage for event-driven capture & real dirty area tracking.
            let damage = XDamageLib::load().and_then(|lib| {
                let (mut ev_base, mut err_base) = (0, 0);
                if (lib.query_extension)(dpy, &mut ev_base, &mut err_base) == 0 {
                    return None;
                }
                let handle = (lib.create)(dpy, root, X_DAMAGE_REPORT_NON_EMPTY);
                if handle == 0 {
                    return None;
                }
                (x11.flush)(dpy);
                Some((lib, handle, ev_base))
            });

            let xfixes = XFixesLib::load();

            Ok(Self {
                x11,
                dpy,
                root,
                fd,
                display: disp,
                shm,
                damage,
                xfixes,
                started: Instant::now(),
                first_frame: true,
                last_cursor_serial: 0,
                last_cursor_pos: (i16::MIN, i16::MIN),
            })
        }
    }

    fn drain_damage(&mut self) -> Option<u8> {
        let Some((ref dmg_lib, dmg_handle, ev_base)) = self.damage else {
            return Some(100);
        };
        let mut damaged_px = 0u64;
        let mut saw_any = false;
        let mut ev_buf = [0u8; 192];
        let mx0 = self.display.x;
        let my0 = self.display.y;
        let mx1 = mx0 + self.display.w as i32;
        let my1 = my0 + self.display.h as i32;

        unsafe {
            while (self.x11.pending)(self.dpy) > 0 {
                (self.x11.next_event)(self.dpy, ev_buf.as_mut_ptr());
                let ev_type = *(ev_buf.as_ptr() as *const c_int);
                if ev_type == ev_base {
                    let de = &*(ev_buf.as_ptr() as *const XDamageNotifyEvent);
                    let rx0 = i32::from(de.area.x).max(mx0);
                    let ry0 = i32::from(de.area.y).max(my0);
                    let rx1 = (i32::from(de.area.x) + i32::from(de.area.width)).min(mx1);
                    let ry1 = (i32::from(de.area.y) + i32::from(de.area.height)).min(my1);
                    if rx1 > rx0 && ry1 > ry0 {
                        saw_any = true;
                        damaged_px = damaged_px.saturating_add(((rx1 - rx0) as u64) * ((ry1 - ry0) as u64));
                    }
                }
            }
            if saw_any {
                (dmg_lib.subtract)(self.dpy, dmg_handle, 0, 0);
                (self.x11.flush)(self.dpy);
                let total = u64::from(self.display.w) * u64::from(self.display.h);
                return Some(((damaged_px.saturating_mul(100)) / total.max(1)).clamp(1, 100) as u8);
            }
        }
        None
    }

    fn grab_frame(&self, dirty_pct: u8) -> Result<CapturedFrame, String> {
        let captured_us = self.started.elapsed().as_micros() as u64;
        unsafe {
            if let Some(ref shm) = self.shm {
                if (shm.lib.get_image)(self.dpy, self.root, shm.image, self.display.x, self.display.y, ALL_PLANES) == 0 {
                    return Err("XShmGetImage failed".to_owned());
                }
                let img = &*shm.image;
                let stride = img.bytes_per_line.max(0) as u32;
                let h = img.height.max(0) as u32;
                let w = img.width.max(0) as u32;
                let len = (stride as usize).saturating_mul(h as usize);
                let slice = std::slice::from_raw_parts(img.data as *const u8, len);
                let format = if img.red_mask == 0xff { PixelFormat::Rgbx } else { PixelFormat::Bgrx };
                return Ok(CapturedFrame {
                    pixels: FramePixels::Cpu {
                        data: slice.to_vec(),
                        width: w,
                        height: h,
                        stride,
                        format,
                    },
                    captured_us,
                    dirty_pct,
                });
            }

            let image = (self.x11.get_image)(
                self.dpy,
                self.root,
                self.display.x,
                self.display.y,
                self.display.w,
                self.display.h,
                ALL_PLANES,
                Z_PIXMAP,
            );
            if image.is_null() {
                return Err("XGetImage failed".to_owned());
            }
            let img = &*image;
            let stride = img.bytes_per_line.max(0) as u32;
            let h = img.height.max(0) as u32;
            let w = img.width.max(0) as u32;
            let len = (stride as usize).saturating_mul(h as usize);
            let data = std::slice::from_raw_parts(img.data as *const u8, len).to_vec();
            let format = if img.red_mask == 0xff { PixelFormat::Rgbx } else { PixelFormat::Bgrx };
            (self.x11.destroy_image)(image);
            Ok(CapturedFrame {
                pixels: FramePixels::Cpu { data, width: w, height: h, stride, format },
                captured_us,
                dirty_pct,
            })
        }
    }
}

impl CaptureSource for X11Capturer {
    fn backend_name(&self) -> &'static str {
        if self.shm.is_some() {
            "x11-shm-damage"
        } else {
            "x11-ximage"
        }
    }

    fn display(&self) -> &DisplayInfo {
        &self.display
    }

    fn cursor_embedded(&self) -> bool {
        // XShmGetImage / XGetImage never include the hardware cursor.
        false
    }

    fn next_frame(&mut self, timeout: Duration) -> Result<Option<CapturedFrame>, String> {
        if self.first_frame {
            self.first_frame = false;
            let _ = self.drain_damage();
            return self.grab_frame(100).map(Some);
        }

        if self.damage.is_none() {
            return self.grab_frame(100).map(Some);
        }

        if let Some(dirty) = self.drain_damage() {
            return self.grab_frame(dirty).map(Some);
        }

        let ms = timeout.as_millis().min(i32::MAX as u128) as c_int;
        let mut pfd = libc::pollfd {
            fd: self.fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, ms) };
        if rc > 0 {
            if let Some(dirty) = self.drain_damage() {
                return self.grab_frame(dirty).map(Some);
            }
        }
        Ok(None)
    }

    fn poll_cursor(&mut self) -> Option<CursorUpdate> {
        unsafe {
            if let Some(ref xf) = self.xfixes {
                let ci = (xf.get_cursor_image)(self.dpy);
                if ci.is_null() {
                    return None;
                }
                let c = &*ci;
                let moved = (c.x, c.y) != self.last_cursor_pos;
                let shape_changed = c.cursor_serial != self.last_cursor_serial;
                if !moved && !shape_changed {
                    (self.x11.free)(ci as *mut c_void);
                    return None;
                }
                self.last_cursor_pos = (c.x, c.y);
                let shape = if shape_changed && !c.pixels.is_null() && c.width > 0 && c.height > 0 && c.width <= 256 && c.height <= 256 {
                    self.last_cursor_serial = c.cursor_serial;
                    let count = usize::from(c.width) * usize::from(c.height);
                    let src = std::slice::from_raw_parts(c.pixels, count);
                    let mut rgba = Vec::with_capacity(count * 4);
                    // XFixes stores premultiplied ARGB in the low 32 bits of each `unsigned long`.
                    for &px in src {
                        let v = px as u32;
                        let a = ((v >> 24) & 0xff) as u8;
                        let r = ((v >> 16) & 0xff) as u8;
                        let g = ((v >> 8) & 0xff) as u8;
                        let b = (v & 0xff) as u8;
                        if a > 0 && a < 255 {
                            let un = |ch: u8| ((u32::from(ch) * 255) / u32::from(a)).min(255) as u8;
                            rgba.extend_from_slice(&[un(r), un(g), un(b), a]);
                        } else {
                            rgba.extend_from_slice(&[r, g, b, a]);
                        }
                    }
                    encode_rgba_png(u32::from(c.width), u32::from(c.height), &rgba).map(|png| CursorShape {
                        id: format!("x11-{}", c.cursor_serial),
                        png_base64: base64_encode(&png),
                        w: u32::from(c.width),
                        h: u32::from(c.height),
                        hot_x: i32::from(c.xhot),
                        hot_y: i32::from(c.yhot),
                        display_w: self.display.w,
                        display_h: self.display.h,
                    })
                } else {
                    None
                };
                let nx = (f64::from(i32::from(c.x) - self.display.x) / f64::from(self.display.w.max(1))).clamp(0.0, 1.0);
                let ny = (f64::from(i32::from(c.y) - self.display.y) / f64::from(self.display.h.max(1))).clamp(0.0, 1.0);
                (self.x11.free)(ci as *mut c_void);
                return Some(CursorUpdate { x: nx, y: ny, visible: true, shape });
            }

            // Fallback pointer query without XFixes.
            let (mut rw, mut cw) = (0, 0);
            let (mut rx, mut ry, mut wx, mut wy) = (0, 0, 0, 0);
            let mut mask = 0;
            if (self.x11.query_pointer)(self.dpy, self.root, &mut rw, &mut cw, &mut rx, &mut ry, &mut wx, &mut wy, &mut mask) != 0 {
                let pos = (rx as i16, ry as i16);
                if pos != self.last_cursor_pos {
                    self.last_cursor_pos = pos;
                    let nx = (f64::from(rx - self.display.x) / f64::from(self.display.w.max(1))).clamp(0.0, 1.0);
                    let ny = (f64::from(ry - self.display.y) / f64::from(self.display.h.max(1))).clamp(0.0, 1.0);
                    return Some(CursorUpdate { x: nx, y: ny, visible: true, shape: None });
                }
            }
            None
        }
    }
}

impl Drop for X11Capturer {
    fn drop(&mut self) {
        unsafe {
            if let Some((ref dmg_lib, handle, _)) = self.damage {
                (dmg_lib.destroy)(self.dpy, handle);
            }
            if let Some(mut shm) = self.shm.take() {
                if shm.attached {
                    (shm.lib.detach)(self.dpy, &mut *shm.info);
                    (self.x11.sync)(self.dpy, 0);
                }
                if !shm.info.shmaddr.is_null() {
                    libc::shmdt(shm.info.shmaddr as *const c_void);
                }
                if !shm.image.is_null() {
                    (*shm.image).data = ptr::null_mut();
                    (self.x11.destroy_image)(shm.image);
                }
            }
            (self.x11.close_display)(self.dpy);
        }
    }
}
