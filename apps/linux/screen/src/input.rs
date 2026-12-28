//! The transport's compact input events as the JSON events the host's input control takes.

use serde_json::{json, Value};

const MODIFIERS: [(u8, &str); 4] = [(1, "cmd"), (2, "shift"), (4, "alt"), (8, "ctrl")];

fn modifiers(mask: u8) -> Vec<&'static str> {
    MODIFIERS.iter().filter(|(bit, _)| mask & bit != 0).map(|(_, name)| *name).collect()
}

fn with_modifiers(mut event: Value, mask: u8) -> Value {
    let held = modifiers(mask);
    if !held.is_empty() {
        event["m"] = json!(held);
    }
    event
}

fn unit(value: u16) -> f64 {
    f64::from(value) / 65535.0
}

pub fn pointer(x: u16, y: u16, mods: u8, dx: i16, dy: i16, has_scroll: bool) -> Value {
    if has_scroll || dx != 0 || dy != 0 {
        let event = json!({ "t": "scroll", "x": unit(x), "y": unit(y), "dx": f64::from(dx) / 10.0, "dy": f64::from(dy) / 10.0 });
        return with_modifiers(event, mods);
    }
    json!({ "t": "move", "x": unit(x), "y": unit(y) })
}

pub fn reliable(kind: u8, payload: &[u8]) -> Option<Value> {
    let text = |bytes: &[u8]| String::from_utf8(bytes.to_vec()).ok();
    match kind {
        1 | 2 => {
            let button = match *payload.first()? {
                1 => "left",
                2 => "right",
                3 => "middle",
                _ => return None,
            };
            let (clicks, mods) = (*payload.get(1)?, *payload.get(2)?);
            let mut event = json!({ "t": if kind == 1 { "down" } else { "up" }, "b": button, "n": clicks.clamp(1, 3) });
            if payload.len() >= 7 {
                event["x"] = json!(unit(u16::from_be_bytes([payload[3], payload[4]])));
                event["y"] = json!(unit(u16::from_be_bytes([payload[5], payload[6]])));
            }
            Some(with_modifiers(event, mods))
        }
        3 => {
            if payload.len() < 5 {
                return None;
            }
            let dx = i16::from_be_bytes([payload[0], payload[1]]);
            let dy = i16::from_be_bytes([payload[2], payload[3]]);
            Some(with_modifiers(json!({ "t": "scroll", "dx": f64::from(dx) / 10.0, "dy": f64::from(dy) / 10.0 }), payload[4]))
        }
        4 => {
            let key = text(payload.get(1..)?).filter(|key| !key.is_empty())?;
            Some(with_modifiers(json!({ "t": "key", "k": key }), payload[0]))
        }
        5 | 6 => {
            let code = text(payload.get(1..)?).filter(|code| !code.is_empty())?;
            let mut event = json!({ "t": if kind == 5 { "keydown" } else { "keyup" }, "c": code });
            if payload[0] != 0 {
                event["r"] = json!(true);
            }
            Some(event)
        }
        7 => Some(json!({ "t": "text", "s": text(payload).filter(|s| !s.is_empty())? })),
        8 => Some(json!({ "t": "releaseAll" })),
        9 => {
            let mut event: Value = serde_json::from_slice(payload).ok()?;
            let object = event.as_object_mut()?;
            object.remove("i");
            object.remove("screenGeneration");
            Some(event)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_what_the_viewer_packs() {
        assert_eq!(pointer(65535, 0, 0, 0, 0, false), json!({ "t": "move", "x": 1.0, "y": 0.0 }));
        assert_eq!(pointer(0, 0, 2, 0, -30, true), json!({ "t": "scroll", "x": 0.0, "y": 0.0, "dx": 0.0, "dy": -3.0, "m": ["shift"] }));
        assert_eq!(reliable(1, &[1, 2, 8]), Some(json!({ "t": "down", "b": "left", "n": 2, "m": ["ctrl"] })));
        assert_eq!(reliable(2, &[3, 1, 0, 0xff, 0xff, 0, 0]), Some(json!({ "t": "up", "b": "middle", "n": 1, "x": 1.0, "y": 0.0 })));
        assert_eq!(reliable(4, &[1, b'c']), Some(json!({ "t": "key", "k": "c", "m": ["cmd"] })));
        assert_eq!(reliable(7, "你好".as_bytes()), Some(json!({ "t": "text", "s": "你好" })));
        assert_eq!(reliable(9, br#"{"t":"key","k":"Enter","i":4}"#), Some(json!({ "t": "key", "k": "Enter" })));
        assert_eq!(reliable(1, &[9, 1, 0]), None);
        assert_eq!(reliable(42, &[]), None);
    }
}
