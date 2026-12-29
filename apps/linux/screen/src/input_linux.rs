//! Native Linux input injection running on a dedicated off-I/O thread:
//! 1. Wayland Portal `RemoteDesktop` (same session as ScreenCast — zero root/uinput needed)
//! 2. X11 native `XTest` (`dlopen("libX11.so.6" + "libXtst.so.6")` — sub-ms, 0 forks)
//! 3. Direct kernel `/dev/uinput` (`ioctl` virtual mouse + keyboard — ~0.1ms, 0 forks)
//! 4. Graceful Host JSON fallback (`native.input`) when none of the above is permitted.

#![cfg(target_os = "linux")]

use std::collections::HashSet;
use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};
use std::fs::OpenOptions;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::ptr;
use std::sync::Arc;

use serde_json::Value;

use crate::capture::{DisplayInfo, NativePortalInput};
use crate::dl::DynLib;
use crate::input::{
    char_to_keysym, char_to_us_evdev, key_name_to_evdev, modifier_evdev_codes, w3c_code_to_evdev,
    w3c_code_to_keysym, NormalizedInput,
};

// Verified against Ubuntu 24.04 linux/uinput.h
const UI_DEV_CREATE: libc::c_ulong = 0x5501;
const UI_DEV_DESTROY: libc::c_ulong = 0x5502;
const UI_DEV_SETUP: libc::c_ulong = 0x405c_5503;
const UI_ABS_SETUP: libc::c_ulong = 0x401c_5504;
const UI_SET_EVBIT: libc::c_ulong = 0x4004_5564;
const UI_SET_KEYBIT: libc::c_ulong = 0x4004_5565;
const UI_SET_RELBIT: libc::c_ulong = 0x4004_5566;
const UI_SET_ABSBIT: libc::c_ulong = 0x4004_5567;

const EV_SYN: u16 = 0x00;
const EV_KEY: u16 = 0x01;
const EV_REL: u16 = 0x02;
const EV_ABS: u16 = 0x03;
const SYN_REPORT: u16 = 0;
const REL_HWHEEL: u16 = 6;
const REL_WHEEL: u16 = 8;
const ABS_X: u16 = 0x00;
const ABS_Y: u16 = 0x01;
const BUS_VIRTUAL: u16 = 0x06;

#[repr(C)]
struct InputId {
    bustype: u16,
    vendor: u16,
    product: u16,
    version: u16,
}

#[repr(C)]
struct UinputSetup {
    id: InputId,
    name: [c_char; 80],
    ff_effects_max: u32,
}
const _: () = assert!(std::mem::size_of::<UinputSetup>() == 92);

#[repr(C)]
struct InputAbsinfo {
    value: i32,
    minimum: i32,
    maximum: i32,
    fuzz: i32,
    flat: i32,
    resolution: i32,
}

#[repr(C)]
struct UinputAbsSetup {
    code: u16,
    _pad: u16,
    absinfo: InputAbsinfo,
}
const _: () = assert!(std::mem::size_of::<UinputAbsSetup>() == 28);

#[repr(C)]
struct InputEvent {
    tv_sec: i64,
    tv_usec: i64,
    kind: u16,
    code: u16,
    value: i32,
}
const _: () = assert!(std::mem::size_of::<InputEvent>() == 24);

// ── Backend 1: X11 XTest ────────────────────────────────────────────────────

struct XTestInjector {
    _x11: DynLib,
    _xtst: DynLib,
    dpy: *mut c_void,
    screen: c_int,
    close_display: unsafe extern "C" fn(*mut c_void) -> c_int,
    flush: unsafe extern "C" fn(*mut c_void) -> c_int,
    keysym_to_keycode: unsafe extern "C" fn(*mut c_void, c_ulong) -> u8,
    fake_motion: unsafe extern "C" fn(*mut c_void, c_int, c_int, c_int, c_ulong) -> c_int,
    fake_button: unsafe extern "C" fn(*mut c_void, c_uint, c_int, c_ulong) -> c_int,
    fake_key: unsafe extern "C" fn(*mut c_void, c_uint, c_int, c_ulong) -> c_int,
    held_keys: HashSet<u8>,
    held_buttons: HashSet<u32>,
}

unsafe impl Send for XTestInjector {}

impl XTestInjector {
    fn open() -> Option<Self> {
        if std::env::var("DISPLAY").map_or(true, |d| d.trim().is_empty()) {
            return None;
        }
        let x11 = DynLib::open_any(&["libX11.so.6", "libX11.so"])?;
        let xtst = DynLib::open_any(&["libXtst.so.6", "libXtst.so"])?;
        unsafe {
            let open_display: unsafe extern "C" fn(*const c_char) -> *mut c_void = x11.symbol("XOpenDisplay")?;
            let close_display: unsafe extern "C" fn(*mut c_void) -> c_int = x11.symbol("XCloseDisplay")?;
            let default_screen: unsafe extern "C" fn(*mut c_void) -> c_int = x11.symbol("XDefaultScreen")?;
            let flush: unsafe extern "C" fn(*mut c_void) -> c_int = x11.symbol("XFlush")?;
            let keysym_to_keycode: unsafe extern "C" fn(*mut c_void, c_ulong) -> u8 = x11.symbol("XKeysymToKeycode")?;
            let query_ext: unsafe extern "C" fn(*mut c_void, *mut c_int, *mut c_int, *mut c_int, *mut c_int) -> c_int =
                xtst.symbol("XTestQueryExtension")?;
            let fake_motion = xtst.symbol("XTestFakeMotionEvent")?;
            let fake_button = xtst.symbol("XTestFakeButtonEvent")?;
            let fake_key = xtst.symbol("XTestFakeKeyEvent")?;

            let dpy = open_display(ptr::null());
            if dpy.is_null() {
                return None;
            }
            let (mut a, mut b, mut c, mut d) = (0, 0, 0, 0);
            if query_ext(dpy, &mut a, &mut b, &mut c, &mut d) == 0 {
                close_display(dpy);
                return None;
            }
            let screen = default_screen(dpy);
            Some(Self {
                _x11: x11,
                _xtst: xtst,
                dpy,
                screen,
                close_display,
                flush,
                keysym_to_keycode,
                fake_motion,
                fake_button,
                fake_key,
                held_keys: HashSet::new(),
                held_buttons: HashSet::new(),
            })
        }
    }

    fn keycode_for_keysym(&self, ks: u32) -> Option<u8> {
        let kc = unsafe { (self.keysym_to_keycode)(self.dpy, c_ulong::from(ks)) };
        (kc != 0).then_some(kc)
    }

    fn move_abs(&self, display: &DisplayInfo, nx: f64, ny: f64) {
        let px = display.x + (nx.clamp(0.0, 1.0) * f64::from(display.w.saturating_sub(1).max(1))).round() as i32;
        let py = display.y + (ny.clamp(0.0, 1.0) * f64::from(display.h.saturating_sub(1).max(1))).round() as i32;
        unsafe {
            (self.fake_motion)(self.dpy, self.screen, px, py, 0);
        }
    }

    fn mod_keycodes(&self, mask: u8) -> Vec<u8> {
        let mut out = Vec::new();
        for (bit, ks) in [(1u8, 0xffeb), (2, 0xffe1), (4, 0xffe9), (8, 0xffe3)] {
            if mask & bit != 0 {
                if let Some(kc) = self.keycode_for_keysym(ks) {
                    out.push(kc);
                }
            }
        }
        out
    }

    fn handle(&mut self, display: &DisplayInfo, event: &NormalizedInput) {
        unsafe {
            match event {
                NormalizedInput::Move { x, y } => {
                    self.move_abs(display, *x, *y);
                }
                NormalizedInput::Button { down, button, clicks, mods, pos } => {
                    if let Some((x, y)) = pos {
                        self.move_abs(display, *x, *y);
                    }
                    let btn = button.x11_button();
                    let mod_kcs = self.mod_keycodes(*mods);
                    if *down {
                        for &kc in &mod_kcs {
                            (self.fake_key)(self.dpy, u32::from(kc), 1, 0);
                        }
                        if *clicks > 1 {
                            for _ in 0..(*clicks - 1) {
                                (self.fake_button)(self.dpy, btn, 1, 0);
                                (self.fake_button)(self.dpy, btn, 0, 0);
                            }
                        }
                        (self.fake_button)(self.dpy, btn, 1, 0);
                        self.held_buttons.insert(btn);
                        for &kc in mod_kcs.iter().rev() {
                            (self.fake_key)(self.dpy, u32::from(kc), 0, 0);
                        }
                    } else {
                        (self.fake_button)(self.dpy, btn, 0, 0);
                        self.held_buttons.remove(&btn);
                    }
                }
                NormalizedInput::Scroll { pos, dx, dy, mods } => {
                    if let Some((x, y)) = pos {
                        self.move_abs(display, *x, *y);
                    }
                    let mod_kcs = self.mod_keycodes(*mods);
                    for &kc in &mod_kcs {
                        (self.fake_key)(self.dpy, u32::from(kc), 1, 0);
                    }
                    let v_steps = dy.abs().round().min(20.0) as u32;
                    let v_btn = if *dy > 0.0 { 4 } else { 5 };
                    for _ in 0..v_steps {
                        (self.fake_button)(self.dpy, v_btn, 1, 0);
                        (self.fake_button)(self.dpy, v_btn, 0, 0);
                    }
                    let h_steps = dx.abs().round().min(20.0) as u32;
                    let h_btn = if *dx > 0.0 { 6 } else { 7 };
                    for _ in 0..h_steps {
                        (self.fake_button)(self.dpy, h_btn, 1, 0);
                        (self.fake_button)(self.dpy, h_btn, 0, 0);
                    }
                    for &kc in mod_kcs.iter().rev() {
                        (self.fake_key)(self.dpy, u32::from(kc), 0, 0);
                    }
                }
                NormalizedInput::KeyState { down, code, .. } => {
                    if let Some(kc) = w3c_code_to_keysym(code).and_then(|ks| self.keycode_for_keysym(ks)) {
                        (self.fake_key)(self.dpy, u32::from(kc), i32::from(*down), 0);
                        if *down {
                            self.held_keys.insert(kc);
                        } else {
                            self.held_keys.remove(&kc);
                        }
                    }
                }
                NormalizedInput::KeyPress { key, mods } => {
                    let ks = w3c_code_to_keysym(key).or_else(|| {
                        let mut chars = key.chars();
                        let c = chars.next()?;
                        chars.next().is_none().then(|| char_to_keysym(c))
                    });
                    if let Some(kc) = ks.and_then(|k| self.keycode_for_keysym(k)) {
                        let mod_kcs = self.mod_keycodes(*mods);
                        for &m in &mod_kcs {
                            (self.fake_key)(self.dpy, u32::from(m), 1, 0);
                        }
                        (self.fake_key)(self.dpy, u32::from(kc), 1, 0);
                        (self.fake_key)(self.dpy, u32::from(kc), 0, 0);
                        for &m in mod_kcs.iter().rev() {
                            (self.fake_key)(self.dpy, u32::from(m), 0, 0);
                        }
                    }
                }
                NormalizedInput::Text { text } => {
                    for ch in text.chars() {
                        let need_shift = ch.is_ascii_uppercase() || "!@#$%^&*()_+{}|:\"<>?~".contains(ch);
                        let ks = char_to_keysym(ch);
                        if let Some(kc) = self.keycode_for_keysym(ks) {
                            let shift = need_shift.then(|| self.keycode_for_keysym(0xffe1)).flatten();
                            if let Some(s) = shift {
                                (self.fake_key)(self.dpy, u32::from(s), 1, 0);
                            }
                            (self.fake_key)(self.dpy, u32::from(kc), 1, 0);
                            (self.fake_key)(self.dpy, u32::from(kc), 0, 0);
                            if let Some(s) = shift {
                                (self.fake_key)(self.dpy, u32::from(s), 0, 0);
                            }
                        }
                    }
                }
                NormalizedInput::ReleaseAll => {
                    self.release_all();
                }
            }
            (self.flush)(self.dpy);
        }
    }

    fn release_all(&mut self) {
        unsafe {
            for btn in self.held_buttons.drain() {
                (self.fake_button)(self.dpy, btn, 0, 0);
            }
            for kc in self.held_keys.drain() {
                (self.fake_key)(self.dpy, u32::from(kc), 0, 0);
            }
            (self.flush)(self.dpy);
        }
    }
}

impl Drop for XTestInjector {
    fn drop(&mut self) {
        self.release_all();
        unsafe {
            (self.close_display)(self.dpy);
        }
    }
}

// ── Backend 2: Direct Kernel `/dev/uinput` ──────────────────────────────────

struct UinputInjector {
    file: std::fs::File,
    held_keys: HashSet<u16>,
    held_buttons: HashSet<u16>,
}

impl UinputInjector {
    fn open() -> Option<Self> {
        let file = OpenOptions::new().write(true).open("/dev/uinput").ok()?;
        let fd = file.as_raw_fd();
        unsafe {
            let ioctl_u = |req: libc::c_ulong, val: c_int| libc::ioctl(fd, req as _, val) == 0;
            if !ioctl_u(UI_SET_EVBIT, c_int::from(EV_KEY))
                || !ioctl_u(UI_SET_EVBIT, c_int::from(EV_ABS))
                || !ioctl_u(UI_SET_EVBIT, c_int::from(EV_REL))
                || !ioctl_u(UI_SET_ABSBIT, c_int::from(ABS_X))
                || !ioctl_u(UI_SET_ABSBIT, c_int::from(ABS_Y))
                || !ioctl_u(UI_SET_RELBIT, c_int::from(REL_WHEEL))
                || !ioctl_u(UI_SET_RELBIT, c_int::from(REL_HWHEEL))
            {
                return None;
            }
            for btn in [0x110, 0x111, 0x112] {
                let _ = ioctl_u(UI_SET_KEYBIT, btn);
            }
            for key in 1..=248 {
                let _ = ioctl_u(UI_SET_KEYBIT, key);
            }
            for axis in [ABS_X, ABS_Y] {
                let abs = UinputAbsSetup {
                    code: axis,
                    _pad: 0,
                    absinfo: InputAbsinfo {
                        value: 0,
                        minimum: 0,
                        maximum: 65535,
                        fuzz: 0,
                        flat: 0,
                        resolution: 0,
                    },
                };
                if libc::ioctl(fd, UI_ABS_SETUP as _, &abs) < 0 {
                    return None;
                }
            }
            let mut setup = UinputSetup {
                id: InputId { bustype: BUS_VIRTUAL, vendor: 0x1234, product: 0x5678, version: 1 },
                name: [0; 80],
                ff_effects_max: 0,
            };
            let label = b"LinkShell Virtual Input";
            for (dst, &b) in setup.name.iter_mut().zip(label.iter()) {
                *dst = b as c_char;
            }
            if libc::ioctl(fd, UI_DEV_SETUP as _, &setup) < 0 {
                return None;
            }
            if libc::ioctl(fd, UI_DEV_CREATE as _) < 0 {
                return None;
            }
        }
        Some(Self {
            file,
            held_keys: HashSet::new(),
            held_buttons: HashSet::new(),
        })
    }

    fn emit(&mut self, kind: u16, code: u16, value: i32) {
        let ev = InputEvent { tv_sec: 0, tv_usec: 0, kind, code, value };
        let bytes = unsafe {
            std::slice::from_raw_parts(&ev as *const InputEvent as *const u8, std::mem::size_of::<InputEvent>())
        };
        let _ = self.file.write_all(bytes);
    }

    fn syn(&mut self) {
        self.emit(EV_SYN, SYN_REPORT, 0);
    }

    fn move_abs(&mut self, nx: f64, ny: f64) {
        let x = (nx.clamp(0.0, 1.0) * 65535.0).round() as i32;
        let y = (ny.clamp(0.0, 1.0) * 65535.0).round() as i32;
        self.emit(EV_ABS, ABS_X, x);
        self.emit(EV_ABS, ABS_Y, y);
        self.syn();
    }

    fn handle(&mut self, event: &NormalizedInput) {
        match event {
            NormalizedInput::Move { x, y } => self.move_abs(*x, *y),
            NormalizedInput::Button { down, button, clicks, mods, pos } => {
                if let Some((x, y)) = pos {
                    self.move_abs(*x, *y);
                }
                let btn = button.evdev_button();
                let mod_codes = modifier_evdev_codes(*mods);
                if *down {
                    for &m in &mod_codes {
                        self.emit(EV_KEY, m, 1);
                    }
                    if *clicks > 1 {
                        for _ in 0..(*clicks - 1) {
                            self.emit(EV_KEY, btn, 1);
                            self.syn();
                            self.emit(EV_KEY, btn, 0);
                            self.syn();
                        }
                    }
                    self.emit(EV_KEY, btn, 1);
                    self.held_buttons.insert(btn);
                    for &m in mod_codes.iter().rev() {
                        self.emit(EV_KEY, m, 0);
                    }
                } else {
                    self.emit(EV_KEY, btn, 0);
                    self.held_buttons.remove(&btn);
                }
                self.syn();
            }
            NormalizedInput::Scroll { pos, dx, dy, mods } => {
                if let Some((x, y)) = pos {
                    self.move_abs(*x, *y);
                }
                let mod_codes = modifier_evdev_codes(*mods);
                for &m in &mod_codes {
                    self.emit(EV_KEY, m, 1);
                }
                let vy = dy.round().clamp(-20.0, 20.0) as i32;
                let hx = dx.round().clamp(-20.0, 20.0) as i32;
                if vy != 0 {
                    self.emit(EV_REL, REL_WHEEL, vy);
                }
                if hx != 0 {
                    self.emit(EV_REL, REL_HWHEEL, hx);
                }
                for &m in mod_codes.iter().rev() {
                    self.emit(EV_KEY, m, 0);
                }
                self.syn();
            }
            NormalizedInput::KeyState { down, code, repeat } => {
                if let Some(kc) = w3c_code_to_evdev(code) {
                    let val = if *down { if *repeat { 2 } else { 1 } } else { 0 };
                    self.emit(EV_KEY, kc, val);
                    self.syn();
                    if *down {
                        self.held_keys.insert(kc);
                    } else {
                        self.held_keys.remove(&kc);
                    }
                }
            }
            NormalizedInput::KeyPress { key, mods } => {
                if let Some((kc, shift)) = key_name_to_evdev(key) {
                    let mut mod_codes = modifier_evdev_codes(*mods);
                    if shift && !mod_codes.contains(&42) {
                        mod_codes.push(42);
                    }
                    for &m in &mod_codes {
                        self.emit(EV_KEY, m, 1);
                    }
                    self.emit(EV_KEY, kc, 1);
                    self.syn();
                    self.emit(EV_KEY, kc, 0);
                    for &m in mod_codes.iter().rev() {
                        self.emit(EV_KEY, m, 0);
                    }
                    self.syn();
                }
            }
            NormalizedInput::Text { text } => {
                for ch in text.chars() {
                    if let Some((kc, shift)) = char_to_us_evdev(ch) {
                        if shift {
                            self.emit(EV_KEY, 42, 1);
                        }
                        self.emit(EV_KEY, kc, 1);
                        self.syn();
                        self.emit(EV_KEY, kc, 0);
                        if shift {
                            self.emit(EV_KEY, 42, 0);
                        }
                        self.syn();
                    }
                }
            }
            NormalizedInput::ReleaseAll => self.release_all(),
        }
    }

    fn release_all(&mut self) {
        let btns: Vec<u16> = self.held_buttons.drain().collect();
        let keys: Vec<u16> = self.held_keys.drain().collect();
        for b in btns {
            self.emit(EV_KEY, b, 0);
        }
        for k in keys {
            self.emit(EV_KEY, k, 0);
        }
        self.syn();
    }
}

impl Drop for UinputInjector {
    fn drop(&mut self) {
        self.release_all();
        unsafe {
            libc::ioctl(self.file.as_raw_fd(), UI_DEV_DESTROY as _);
        }
    }
}

// ── Unified Linux Input Controller ──────────────────────────────────────────

enum Backend {
    Portal {
        handle: Arc<dyn NativePortalInput>,
        node_id: u32,
        held_keys: HashSet<i32>,
        held_buttons: HashSet<i32>,
    },
    XTest(XTestInjector),
    Uinput(UinputInjector),
    HostFallback,
}

pub struct LinuxInputInjector {
    backend: Backend,
    display: DisplayInfo,
}

impl LinuxInputInjector {
    pub fn new(display: DisplayInfo, portal: Option<(Arc<dyn NativePortalInput>, u32)>) -> Self {
        let is_wayland = crate::capture::detect_display_server() == crate::capture::DisplayServer::Wayland;
        let backend = if let Some((handle, node_id)) = portal {
            Backend::Portal {
                handle,
                node_id,
                held_keys: HashSet::new(),
                held_buttons: HashSet::new(),
            }
        } else if !is_wayland {
            if let Some(xtest) = XTestInjector::open() {
                Backend::XTest(xtest)
            } else if let Some(uinput) = UinputInjector::open() {
                Backend::Uinput(uinput)
            } else {
                Backend::HostFallback
            }
        } else if let Some(uinput) = UinputInjector::open() {
            Backend::Uinput(uinput)
        } else {
            Backend::HostFallback
        };
        Self { backend, display }
    }

    #[allow(dead_code)]
    pub fn backend_name(&self) -> &'static str {
        match self.backend {
            Backend::Portal { .. } => "portal-remote-desktop",
            Backend::XTest(_) => "x11-xtest",
            Backend::Uinput(_) => "uinput",
            Backend::HostFallback => "host",
        }
    }

    #[allow(dead_code)]
    pub fn is_native(&self) -> bool {
        !matches!(self.backend, Backend::HostFallback)
    }

    pub fn set_display(&mut self, display: DisplayInfo) {
        self.display = display;
    }

    pub fn set_portal(&mut self, portal: Option<(Arc<dyn NativePortalInput>, u32)>) {
        if let Some((handle, node_id)) = portal {
            self.release_all();
            self.backend = Backend::Portal {
                handle,
                node_id,
                held_keys: HashSet::new(),
                held_buttons: HashSet::new(),
            };
        }
    }

    /// Injects `event`. Returns `Some(json)` ONLY when using `HostFallback` (or non-ASCII text
    /// on uinput) so the host's fallback control can deliver it.
    pub fn inject(&mut self, event: &NormalizedInput) -> Option<Value> {
        match &mut self.backend {
            Backend::Portal { handle, node_id, held_keys, held_buttons } => {
                let w = f64::from(self.display.w.max(1));
                let h = f64::from(self.display.h.max(1));
                match event {
                    NormalizedInput::Move { x, y } => {
                        handle.notify_pointer_motion_abs(*node_id, x.clamp(0.0, 1.0) * w, y.clamp(0.0, 1.0) * h);
                    }
                    NormalizedInput::Button { down, button, clicks, mods, pos } => {
                        if let Some((x, y)) = pos {
                            handle.notify_pointer_motion_abs(*node_id, x.clamp(0.0, 1.0) * w, y.clamp(0.0, 1.0) * h);
                        }
                        let btn = i32::from(button.evdev_button());
                        let mod_codes = modifier_evdev_codes(*mods);
                        if *down {
                            for &m in &mod_codes {
                                handle.notify_keyboard_keycode(i32::from(m), true);
                            }
                            if *clicks > 1 {
                                for _ in 0..(*clicks - 1) {
                                    handle.notify_pointer_button(btn, true);
                                    handle.notify_pointer_button(btn, false);
                                }
                            }
                            handle.notify_pointer_button(btn, true);
                            held_buttons.insert(btn);
                            for &m in mod_codes.iter().rev() {
                                handle.notify_keyboard_keycode(i32::from(m), false);
                            }
                        } else {
                            handle.notify_pointer_button(btn, false);
                            held_buttons.remove(&btn);
                        }
                    }
                    NormalizedInput::Scroll { pos, dx, dy, mods } => {
                        if let Some((x, y)) = pos {
                            handle.notify_pointer_motion_abs(*node_id, x.clamp(0.0, 1.0) * w, y.clamp(0.0, 1.0) * h);
                        }
                        let mod_codes = modifier_evdev_codes(*mods);
                        for &m in &mod_codes {
                            handle.notify_keyboard_keycode(i32::from(m), true);
                        }
                        // Portal NotifyPointerAxis uses logical pixels (negative dy = scroll up).
                        handle.notify_pointer_axis(*dx * 15.0, -(*dy) * 15.0);
                        for &m in mod_codes.iter().rev() {
                            handle.notify_keyboard_keycode(i32::from(m), false);
                        }
                    }
                    NormalizedInput::KeyState { down, code, .. } => {
                        if let Some(kc) = w3c_code_to_evdev(code) {
                            let k = i32::from(kc);
                            handle.notify_keyboard_keycode(k, *down);
                            if *down {
                                held_keys.insert(k);
                            } else {
                                held_keys.remove(&k);
                            }
                        }
                    }
                    NormalizedInput::KeyPress { key, mods } => {
                        if let Some((kc, shift)) = key_name_to_evdev(key) {
                            let mut mod_codes = modifier_evdev_codes(*mods);
                            if shift && !mod_codes.contains(&42) {
                                mod_codes.push(42);
                            }
                            for &m in &mod_codes {
                                handle.notify_keyboard_keycode(i32::from(m), true);
                            }
                            handle.notify_keyboard_keycode(i32::from(kc), true);
                            handle.notify_keyboard_keycode(i32::from(kc), false);
                            for &m in mod_codes.iter().rev() {
                                handle.notify_keyboard_keycode(i32::from(m), false);
                            }
                        }
                    }
                    NormalizedInput::Text { text } => {
                        for ch in text.chars() {
                            let ks = char_to_keysym(ch) as i32;
                            handle.notify_keyboard_keysym(ks, true);
                            handle.notify_keyboard_keysym(ks, false);
                        }
                    }
                    NormalizedInput::ReleaseAll => {
                        for btn in held_buttons.drain() {
                            handle.notify_pointer_button(btn, false);
                        }
                        for kc in held_keys.drain() {
                            handle.notify_keyboard_keycode(kc, false);
                        }
                    }
                }
                None
            }
            Backend::XTest(xtest) => {
                xtest.handle(&self.display, event);
                None
            }
            Backend::Uinput(uinput) => {
                uinput.handle(event);
                None
            }
            Backend::HostFallback => Some(event.to_host_json()),
        }
    }

    pub fn release_all(&mut self) {
        let _ = self.inject(&NormalizedInput::ReleaseAll);
    }
}

/// Probes whether native in-process input injection (`XTest` or `/dev/uinput`) is available right now.
pub fn probe_native_input_backend() -> &'static str {
    let is_wayland = crate::capture::detect_display_server() == crate::capture::DisplayServer::Wayland;
    if !is_wayland && XTestInjector::open().is_some() {
        "x11-xtest"
    } else if std::fs::OpenOptions::new().write(true).open("/dev/uinput").is_ok() {
        "uinput"
    } else if is_wayland {
        "portal-or-host"
    } else {
        "host"
    }
}
