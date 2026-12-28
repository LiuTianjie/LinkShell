//! Compact binary input unpacking, W3C `KeyboardEvent.code` -> Linux evdev / X11 KeySym mapping,
//! and bounded off-I/O-thread input queue with replaceable pointer move coalescing.

use std::collections::VecDeque;

use serde_json::{json, Value};

pub const POINTER_FLAG_HAS_SCROLL: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

impl MouseButton {
    pub fn from_wire(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::Left),
            2 => Some(Self::Right),
            3 => Some(Self::Middle),
            _ => None,
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            "middle" => Some(Self::Middle),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
            Self::Middle => "middle",
        }
    }

    pub const fn x11_button(self) -> u32 {
        match self {
            Self::Left => 1,
            Self::Middle => 2,
            Self::Right => 3,
        }
    }

    pub const fn evdev_button(self) -> u16 {
        match self {
            Self::Left => 0x110,   // BTN_LEFT
            Self::Right => 0x111,  // BTN_RIGHT
            Self::Middle => 0x112, // BTN_MIDDLE
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum NormalizedInput {
    Move {
        x: f64,
        y: f64,
    },
    Button {
        down: bool,
        button: MouseButton,
        clicks: u8,
        mods: u8,
        pos: Option<(f64, f64)>,
    },
    Scroll {
        pos: Option<(f64, f64)>,
        dx: f64,
        dy: f64,
        mods: u8,
    },
    KeyPress {
        key: String,
        mods: u8,
    },
    KeyState {
        down: bool,
        code: String,
        repeat: bool,
    },
    Text {
        text: String,
    },
    ReleaseAll,
}

impl NormalizedInput {
    pub fn is_pure_move(&self) -> bool {
        matches!(self, Self::Move { .. })
    }

    pub fn is_release_all(&self) -> bool {
        matches!(self, Self::ReleaseAll)
    }

    /// Converts back to Host JSON format (for compatibility fallback when native input is unavailable).
    pub fn to_host_json(&self) -> Value {
        match self {
            Self::Move { x, y } => json!({ "t": "move", "x": x, "y": y }),
            Self::Button { down, button, clicks, mods, pos } => {
                let mut ev = json!({
                    "t": if *down { "down" } else { "up" },
                    "b": button.as_str(),
                    "n": (*clicks).clamp(1, 3),
                });
                if let Some((x, y)) = pos {
                    ev["x"] = json!(x);
                    ev["y"] = json!(y);
                }
                with_modifiers(ev, *mods)
            }
            Self::Scroll { pos, dx, dy, mods } => {
                let mut ev = json!({ "t": "scroll", "dx": dx, "dy": dy });
                if let Some((x, y)) = pos {
                    ev["x"] = json!(x);
                    ev["y"] = json!(y);
                }
                with_modifiers(ev, *mods)
            }
            Self::KeyPress { key, mods } => with_modifiers(json!({ "t": "key", "k": key }), *mods),
            Self::KeyState { down, code, repeat } => {
                let mut ev = json!({ "t": if *down { "keydown" } else { "keyup" }, "c": code });
                if *repeat {
                    ev["r"] = json!(true);
                }
                ev
            }
            Self::Text { text } => json!({ "t": "text", "s": text }),
            Self::ReleaseAll => json!({ "t": "releaseAll" }),
        }
    }

    pub fn from_json(value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        let kind = obj.get("t")?.as_str()?;
        let mods = parse_modifiers(obj.get("m"));
        match kind {
            "move" => Some(Self::Move {
                x: obj.get("x")?.as_f64()?.clamp(0.0, 1.0),
                y: obj.get("y")?.as_f64()?.clamp(0.0, 1.0),
            }),
            "down" | "up" => {
                let button = MouseButton::from_name(obj.get("b")?.as_str()?)?;
                let clicks = obj.get("n").and_then(Value::as_u64).unwrap_or(1).clamp(1, 3) as u8;
                let pos = match (obj.get("x").and_then(Value::as_f64), obj.get("y").and_then(Value::as_f64)) {
                    (Some(x), Some(y)) => Some((x.clamp(0.0, 1.0), y.clamp(0.0, 1.0))),
                    _ => None,
                };
                Some(Self::Button { down: kind == "down", button, clicks, mods, pos })
            }
            "scroll" => {
                let dx = obj.get("dx").and_then(Value::as_f64).unwrap_or(0.0);
                let dy = obj.get("dy").and_then(Value::as_f64).unwrap_or(0.0);
                let pos = match (obj.get("x").and_then(Value::as_f64), obj.get("y").and_then(Value::as_f64)) {
                    (Some(x), Some(y)) => Some((x.clamp(0.0, 1.0), y.clamp(0.0, 1.0))),
                    _ => None,
                };
                Some(Self::Scroll { pos, dx, dy, mods })
            }
            "key" => {
                let key = obj.get("k")?.as_str()?.to_owned();
                (!key.is_empty()).then_some(Self::KeyPress { key, mods })
            }
            "keydown" | "keyup" => {
                let code = obj.get("c")?.as_str()?.to_owned();
                let repeat = obj.get("r").and_then(Value::as_bool).unwrap_or(false);
                (!code.is_empty()).then_some(Self::KeyState { down: kind == "keydown", code, repeat })
            }
            "text" => {
                let text = obj.get("s")?.as_str()?.to_owned();
                (!text.is_empty()).then_some(Self::Text { text })
            }
            "releaseAll" => Some(Self::ReleaseAll),
            _ => None,
        }
    }
}

const MODIFIERS: [(u8, &str); 4] = [(1, "cmd"), (2, "shift"), (4, "alt"), (8, "ctrl")];

fn parse_modifiers(value: Option<&Value>) -> u8 {
    let Some(arr) = value.and_then(Value::as_array) else {
        return 0;
    };
    let mut mask = 0u8;
    for entry in arr {
        if let Some(name) = entry.as_str() {
            for (bit, label) in MODIFIERS {
                if name == label {
                    mask |= bit;
                }
            }
        }
    }
    mask
}

fn with_modifiers(mut event: Value, mask: u8) -> Value {
    let held: Vec<&str> = MODIFIERS
        .iter()
        .filter(|(bit, _)| mask & bit != 0)
        .map(|(_, name)| *name)
        .collect();
    if !held.is_empty() {
        event["m"] = json!(held);
    }
    event
}

fn unit(value: u16) -> f64 {
    f64::from(value) / 65535.0
}

pub fn decode_pointer(x: u16, y: u16, mods: u8, dx: i16, dy: i16, flags: u8) -> NormalizedInput {
    if (flags & POINTER_FLAG_HAS_SCROLL) != 0 || dx != 0 || dy != 0 {
        NormalizedInput::Scroll {
            pos: Some((unit(x), unit(y))),
            dx: f64::from(dx) / 10.0,
            dy: f64::from(dy) / 10.0,
            mods,
        }
    } else {
        NormalizedInput::Move { x: unit(x), y: unit(y) }
    }
}

pub fn decode_reliable(kind: u8, payload: &[u8]) -> Option<NormalizedInput> {
    let text = |bytes: &[u8]| std::str::from_utf8(bytes).ok().map(str::to_owned);
    match kind {
        1 | 2 => {
            let button = MouseButton::from_wire(*payload.first()?)?;
            let clicks = (*payload.get(1)?).clamp(1, 3);
            let mods = *payload.get(2)?;
            let pos = if payload.len() >= 7 {
                Some((
                    unit(u16::from_be_bytes([payload[3], payload[4]])),
                    unit(u16::from_be_bytes([payload[5], payload[6]])),
                ))
            } else {
                None
            };
            Some(NormalizedInput::Button {
                down: kind == 1,
                button,
                clicks,
                mods,
                pos,
            })
        }
        3 => {
            if payload.len() < 5 {
                return None;
            }
            let dx = i16::from_be_bytes([payload[0], payload[1]]);
            let dy = i16::from_be_bytes([payload[2], payload[3]]);
            Some(NormalizedInput::Scroll {
                pos: None,
                dx: f64::from(dx) / 10.0,
                dy: f64::from(dy) / 10.0,
                mods: payload[4],
            })
        }
        4 => {
            let key = text(payload.get(1..)?).filter(|s| !s.is_empty())?;
            Some(NormalizedInput::KeyPress { key, mods: payload[0] })
        }
        5 | 6 => {
            let code = text(payload.get(1..)?).filter(|s| !s.is_empty())?;
            Some(NormalizedInput::KeyState {
                down: kind == 5,
                code,
                repeat: payload[0] != 0,
            })
        }
        7 => Some(NormalizedInput::Text {
            text: text(payload).filter(|s| !s.is_empty())?,
        }),
        8 => Some(NormalizedInput::ReleaseAll),
        9 => {
            let val: Value = serde_json::from_slice(payload).ok()?;
            NormalizedInput::from_json(&val)
        }
        _ => None,
    }
}

// ── Bounded Off-I/O-Thread Input Queue with Coalescing ──────────────────────

#[derive(Debug, Clone)]
pub struct QueuedInput {
    pub event: NormalizedInput,
    pub is_lossy_pointer: bool,
}

/// Exact parity with Windows `NativeScreenSender`'s `input_queue_`:
/// coalesces trailing pure pointer moves and sheds oldest lossy pointer events first under load.
pub struct InputQueue {
    cap: usize,
    items: VecDeque<QueuedInput>,
}

impl InputQueue {
    pub fn new(cap: usize) -> Self {
        Self {
            cap: cap.max(16),
            items: VecDeque::with_capacity(cap.min(256)),
        }
    }

    pub fn push(&mut self, event: NormalizedInput, is_lossy_pointer: bool) {
        if event.is_release_all() {
            self.items.clear();
            self.items.push_back(QueuedInput { event, is_lossy_pointer: false });
            return;
        }
        if is_lossy_pointer && event.is_pure_move() {
            if let Some(back) = self.items.back_mut() {
                if back.is_lossy_pointer && back.event.is_pure_move() {
                    back.event = event;
                    return;
                }
            }
        }
        if self.items.len() >= self.cap {
            if let Some(pos) = self.items.iter().position(|q| q.is_lossy_pointer) {
                self.items.remove(pos);
            } else {
                self.items.pop_front();
            }
        }
        self.items.push_back(QueuedInput { event, is_lossy_pointer });
    }

    pub fn pop(&mut self) -> Option<QueuedInput> {
        self.items.pop_front()
    }

    pub fn clear(&mut self) {
        self.items.clear();
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }
}

// ── W3C KeyboardEvent.code / Legacy Key Name -> Linux Evdev & X11 KeySym ────

/// Maps W3C `KeyboardEvent.code` (e.g. `"KeyA"`, `"ShiftLeft"`, `"Space"`) to Linux evdev keycode
/// (`linux/input-event-codes.h`). Used by Portal `RemoteDesktop::NotifyKeyboardKeycode` and `uinput`.
pub fn w3c_code_to_evdev(code: &str) -> Option<u16> {
    let k = match code {
        "Escape" => 1,
        "Digit1" => 2, "Digit2" => 3, "Digit3" => 4, "Digit4" => 5, "Digit5" => 6,
        "Digit6" => 7, "Digit7" => 8, "Digit8" => 9, "Digit9" => 10, "Digit0" => 11,
        "Minus" => 12, "Equal" => 13, "Backspace" => 14, "Tab" => 15,
        "KeyQ" => 16, "KeyW" => 17, "KeyE" => 18, "KeyR" => 19, "KeyT" => 20,
        "KeyY" => 21, "KeyU" => 22, "KeyI" => 23, "KeyO" => 24, "KeyP" => 25,
        "BracketLeft" => 26, "BracketRight" => 27, "Enter" => 28, "ControlLeft" => 29,
        "KeyA" => 30, "KeyS" => 31, "KeyD" => 32, "KeyF" => 33, "KeyG" => 34,
        "KeyH" => 35, "KeyJ" => 36, "KeyK" => 37, "KeyL" => 38, "Semicolon" => 39,
        "Quote" => 40, "Backquote" => 41, "ShiftLeft" => 42, "Backslash" => 43,
        "KeyZ" => 44, "KeyX" => 45, "KeyC" => 46, "KeyV" => 47, "KeyB" => 48,
        "KeyN" => 49, "KeyM" => 50, "Comma" => 51, "Period" => 52, "Slash" => 53,
        "ShiftRight" => 54, "NumpadMultiply" => 55, "AltLeft" => 56, "Space" => 57,
        "CapsLock" => 58,
        "F1" => 59, "F2" => 60, "F3" => 61, "F4" => 62, "F5" => 63, "F6" => 64,
        "F7" => 65, "F8" => 66, "F9" => 67, "F10" => 68, "NumLock" => 69, "ScrollLock" => 70,
        "Numpad7" => 71, "Numpad8" => 72, "Numpad9" => 73, "NumpadSubtract" => 74,
        "Numpad4" => 75, "Numpad5" => 76, "Numpad6" => 77, "NumpadAdd" => 78,
        "Numpad1" => 79, "Numpad2" => 80, "Numpad3" => 81, "Numpad0" => 82, "NumpadDecimal" => 83,
        "IntlBackslash" => 86, "F11" => 87, "F12" => 88,
        "NumpadEnter" => 96, "ControlRight" => 97, "NumpadDivide" => 98, "PrintScreen" => 99,
        "AltRight" => 100, "Home" => 102, "ArrowUp" => 103, "PageUp" => 104,
        "ArrowLeft" => 105, "ArrowRight" => 106, "End" => 107, "ArrowDown" => 108,
        "PageDown" => 109, "Insert" => 110, "Delete" => 111, "Pause" => 119,
        "MetaLeft" | "OSLeft" => 125,
        "MetaRight" | "OSRight" => 126,
        "ContextMenu" => 127,
        _ => return None,
    };
    Some(k)
}

/// Maps legacy key names (e.g. `"Enter"`, `"a"`, `"ArrowLeft"`) to Linux evdev keycodes.
pub fn key_name_to_evdev(name: &str) -> Option<(u16, bool)> {
    if let Some(code) = w3c_code_to_evdev(name) {
        return Some((code, false));
    }
    let lower = name.to_ascii_lowercase();
    let (code, shift) = match lower.as_str() {
        "esc" | "escape" => (1, false),
        "return" | "enter" => (28, false),
        "backspace" => (14, false),
        "tab" => (15, false),
        "space" | " " => (57, false),
        "del" | "delete" => (111, false),
        "up" | "arrowup" => (103, false),
        "down" | "arrowdown" => (108, false),
        "left" | "arrowleft" => (105, false),
        "right" | "arrowright" => (106, false),
        "home" => (102, false),
        "end" => (107, false),
        "pageup" => (104, false),
        "pagedown" => (109, false),
        "insert" => (110, false),
        "capslock" => (58, false),
        "f1" => (59, false), "f2" => (60, false), "f3" => (61, false), "f4" => (62, false),
        "f5" => (63, false), "f6" => (64, false), "f7" => (65, false), "f8" => (66, false),
        "f9" => (67, false), "f10" => (68, false), "f11" => (87, false), "f12" => (88, false),
        _ => {
            let mut chars = name.chars();
            let ch = chars.next()?;
            if chars.next().is_some() {
                return None;
            }
            return char_to_us_evdev(ch);
        }
    };
    Some((code, shift))
}

pub fn char_to_us_evdev(ch: char) -> Option<(u16, bool)> {
    let res = match ch {
        'a'..='z' => (w3c_code_to_evdev(&format!("Key{}", ch.to_ascii_uppercase()))?, false),
        'A'..='Z' => (w3c_code_to_evdev(&format!("Key{ch}"))?, true),
        '0'..='9' => (w3c_code_to_evdev(&format!("Digit{ch}"))?, false),
        ' ' => (57, false),
        '\n' | '\r' => (28, false),
        '\t' => (15, false),
        '-' => (12, false), '_' => (12, true),
        '=' => (13, false), '+' => (13, true),
        '[' => (26, false), '{' => (26, true),
        ']' => (27, false), '}' => (27, true),
        ';' => (39, false), ':' => (39, true),
        '\'' => (40, false), '"' => (40, true),
        '`' => (41, false), '~' => (41, true),
        '\\' => (43, false), '|' => (43, true),
        ',' => (51, false), '<' => (51, true),
        '.' => (52, false), '>' => (52, true),
        '/' => (53, false), '?' => (53, true),
        '!' => (2, true), '@' => (3, true), '#' => (4, true), '$' => (5, true), '%' => (6, true),
        '^' => (7, true), '&' => (8, true), '*' => (9, true), '(' => (10, true), ')' => (11, true),
        _ => return None,
    };
    Some(res)
}

/// Maps a modifier bitmask (`1=cmd, 2=shift, 4=alt, 8=ctrl`) to Linux evdev keycodes.
pub fn modifier_evdev_codes(mask: u8) -> Vec<u16> {
    let mut out = Vec::new();
    if mask & 1 != 0 { out.push(125); } // KEY_LEFTMETA
    if mask & 2 != 0 { out.push(42); }  // KEY_LEFTSHIFT
    if mask & 4 != 0 { out.push(56); }  // KEY_LEFTALT
    if mask & 8 != 0 { out.push(29); }  // KEY_LEFTCTRL
    out
}

/// Maps W3C `KeyboardEvent.code` or key name to an X11 KeySym (for `XKeysymToKeycode` + `XTest` / Portal KeySym).
pub fn w3c_code_to_keysym(code: &str) -> Option<u32> {
    let ks = match code {
        "Escape" => 0xff1b,
        "Backspace" => 0xff08,
        "Tab" => 0xff09,
        "Enter" => 0xff0d,
        "Space" => 0x0020,
        "Delete" => 0xffff,
        "Insert" => 0xff63,
        "Home" => 0xff50,
        "End" => 0xff57,
        "PageUp" => 0xff55,
        "PageDown" => 0xff56,
        "ArrowLeft" => 0xff51,
        "ArrowUp" => 0xff52,
        "ArrowRight" => 0xff53,
        "ArrowDown" => 0xff54,
        "ShiftLeft" => 0xffe1,
        "ShiftRight" => 0xffe2,
        "ControlLeft" => 0xffe3,
        "ControlRight" => 0xffe4,
        "CapsLock" => 0xffe5,
        "AltLeft" => 0xffe9,
        "AltRight" => 0xffea,
        "MetaLeft" | "OSLeft" => 0xffeb,
        "MetaRight" | "OSRight" => 0xffec,
        "F1" => 0xffbe, "F2" => 0xffbf, "F3" => 0xffc0, "F4" => 0xffc1,
        "F5" => 0xffc2, "F6" => 0xffc3, "F7" => 0xffc4, "F8" => 0xffc5,
        "F9" => 0xffc6, "F10" => 0xffc7, "F11" => 0xffc8, "F12" => 0xffc9,
        "Minus" => 0x002d, "Equal" => 0x003d, "BracketLeft" => 0x005b, "BracketRight" => 0x005d,
        "Backslash" => 0x005c, "Semicolon" => 0x003b, "Quote" => 0x0027, "Backquote" => 0x0060,
        "Comma" => 0x002c, "Period" => 0x002e, "Slash" => 0x002f,
        _ => {
            if let Some(rest) = code.strip_prefix("Key") {
                let ch = rest.chars().next()?;
                if rest.len() == 1 && ch.is_ascii_alphabetic() {
                    return Some(u32::from(ch.to_ascii_lowercase() as u8));
                }
            } else if let Some(rest) = code.strip_prefix("Digit") {
                let ch = rest.chars().next()?;
                if rest.len() == 1 && ch.is_ascii_digit() {
                    return Some(u32::from(ch as u8));
                }
            }
            return None;
        }
    };
    Some(ks)
}

/// Maps any Unicode character to its X11 KeySym (ASCII direct, Unicode `0x01000000 | codepoint`).
pub fn char_to_keysym(ch: char) -> u32 {
    match ch {
        '\n' | '\r' => 0xff0d,
        '\t' => 0xff09,
        '\x08' => 0xff08,
        c if (0x20..=0x7e).contains(&(c as u32)) => c as u32,
        c => 0x0100_0000 | (c as u32),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_compact_wire_events_and_coalesces_moves() {
        assert_eq!(
            decode_pointer(65535, 0, 0, 0, 0, 0),
            NormalizedInput::Move { x: 1.0, y: 0.0 }
        );
        assert_eq!(
            decode_pointer(0, 0, 2, 0, -30, POINTER_FLAG_HAS_SCROLL),
            NormalizedInput::Scroll { pos: Some((0.0, 0.0)), dx: 0.0, dy: -3.0, mods: 2 }
        );
        assert_eq!(
            decode_reliable(1, &[1, 2, 8]),
            Some(NormalizedInput::Button { down: true, button: MouseButton::Left, clicks: 2, mods: 8, pos: None })
        );
        assert_eq!(
            decode_reliable(5, &[1, b'K', b'e', b'y', b'A']),
            Some(NormalizedInput::KeyState { down: true, code: "KeyA".into(), repeat: true })
        );
        assert_eq!(
            decode_reliable(7, "你好".as_bytes()),
            Some(NormalizedInput::Text { text: "你好".into() })
        );
        assert_eq!(decode_reliable(8, &[]), Some(NormalizedInput::ReleaseAll));

        let mut q = InputQueue::new(32);
        q.push(NormalizedInput::Move { x: 0.1, y: 0.1 }, true);
        q.push(NormalizedInput::Move { x: 0.9, y: 0.8 }, true);
        q.push(NormalizedInput::KeyState { down: true, code: "Space".into(), repeat: false }, false);
        assert_eq!(q.pop().unwrap().event, NormalizedInput::Move { x: 0.9, y: 0.8 });
        assert_eq!(
            q.pop().unwrap().event,
            NormalizedInput::KeyState { down: true, code: "Space".into(), repeat: false }
        );
        assert!(q.is_empty());
    }

    #[test]
    fn maps_w3c_codes_to_evdev_and_keysym() {
        assert_eq!(w3c_code_to_evdev("KeyA"), Some(30));
        assert_eq!(w3c_code_to_evdev("Space"), Some(57));
        assert_eq!(w3c_code_to_evdev("MetaLeft"), Some(125));
        assert_eq!(w3c_code_to_keysym("KeyA"), Some(b'a' as u32));
        assert_eq!(w3c_code_to_keysym("Enter"), Some(0xff0d));
        assert_eq!(char_to_keysym('你'), 0x0100_4f60);
    }
}
