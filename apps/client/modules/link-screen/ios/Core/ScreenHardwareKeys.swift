import Foundation

/// Translates iOS/iPadOS hardware keyboard USB HID usage codes (including Apple Universal Control,
/// Magic Keyboard, and Bluetooth keyboards) into LinkShell's remote input events.
enum ScreenHardwareKeys {
  /// USB HID Keyboard/Keypad Page (0x07) usage ID -> W3C `KeyboardEvent.code`.
  /// Matches Mac `PhysicalKeys.macKeys` and Windows `MapW3CCodeToScan`.
  static let hidToW3C: [Int: String] = [
    // Letters A-Z (0x04 - 0x1D)
    0x04: "KeyA", 0x05: "KeyB", 0x06: "KeyC", 0x07: "KeyD", 0x08: "KeyE", 0x09: "KeyF",
    0x0A: "KeyG", 0x0B: "KeyH", 0x0C: "KeyI", 0x0D: "KeyJ", 0x0E: "KeyK", 0x0F: "KeyL",
    0x10: "KeyM", 0x11: "KeyN", 0x12: "KeyO", 0x13: "KeyP", 0x14: "KeyQ", 0x15: "KeyR",
    0x16: "KeyS", 0x17: "KeyT", 0x18: "KeyU", 0x19: "KeyV", 0x1A: "KeyW", 0x1B: "KeyX",
    0x1C: "KeyY", 0x1D: "KeyZ",
    // Digits 1-0 (0x1E - 0x27)
    0x1E: "Digit1", 0x1F: "Digit2", 0x20: "Digit3", 0x21: "Digit4", 0x22: "Digit5",
    0x23: "Digit6", 0x24: "Digit7", 0x25: "Digit8", 0x26: "Digit9", 0x27: "Digit0",
    // Core control & punctuation (0x28 - 0x38)
    0x28: "Enter", 0x29: "Escape", 0x2A: "Backspace", 0x2B: "Tab", 0x2C: "Space",
    0x2D: "Minus", 0x2E: "Equal", 0x2F: "BracketLeft", 0x30: "BracketRight",
    0x31: "Backslash", 0x32: "Backslash", 0x33: "Semicolon", 0x34: "Quote",
    0x35: "Backquote", 0x36: "Comma", 0x37: "Period", 0x38: "Slash", 0x39: "CapsLock",
    // Function keys F1-F12 (0x3A - 0x45)
    0x3A: "F1", 0x3B: "F2", 0x3C: "F3", 0x3D: "F4", 0x3E: "F5", 0x3F: "F6",
    0x40: "F7", 0x41: "F8", 0x42: "F9", 0x43: "F10", 0x44: "F11", 0x45: "F12",
    // Navigation & editing (0x49 - 0x52)
    0x49: "Help", 0x4A: "Home", 0x4B: "PageUp", 0x4C: "Delete", 0x4D: "End", 0x4E: "PageDown",
    0x4F: "ArrowRight", 0x50: "ArrowLeft", 0x51: "ArrowDown", 0x52: "ArrowUp",
    // Numpad & international (0x53 - 0x6F, 0x85 - 0x91)
    0x53: "NumLock", 0x54: "NumpadDivide", 0x55: "NumpadMultiply", 0x56: "NumpadSubtract",
    0x57: "NumpadAdd", 0x58: "NumpadEnter",
    0x59: "Numpad1", 0x5A: "Numpad2", 0x5B: "Numpad3", 0x5C: "Numpad4", 0x5D: "Numpad5",
    0x5E: "Numpad6", 0x5F: "Numpad7", 0x60: "Numpad8", 0x61: "Numpad9", 0x62: "Numpad0",
    0x63: "NumpadDecimal", 0x64: "IntlBackslash", 0x65: "ContextMenu", 0x67: "NumpadEqual",
    0x68: "F13", 0x69: "F14", 0x6A: "F15", 0x6B: "F16", 0x6C: "F17", 0x6D: "F18",
    0x6E: "F19", 0x6F: "F20",
    0x85: "NumpadComma", 0x87: "IntlRo", 0x89: "IntlYen", 0x90: "Lang1", 0x91: "Lang2",
    // Modifiers (0xE0 - 0xE7)
    0xE0: "ControlLeft", 0xE1: "ShiftLeft", 0xE2: "AltLeft", 0xE3: "MetaLeft",
    0xE4: "ControlRight", 0xE5: "ShiftRight", 0xE6: "AltRight", 0xE7: "MetaRight",
  ]

  private static let modifierCodes: Set<String> = [
    "ControlLeft", "ControlRight", "ShiftLeft", "ShiftRight",
    "AltLeft", "AltRight", "MetaLeft", "MetaRight",
  ]

  private static let hidToNamedKey: [Int: String] = [
    0x28: "return", 0x58: "return", 0x29: "escape", 0x2A: "backspace", 0x2B: "tab",
    0x4A: "home", 0x4B: "pageup", 0x4C: "delete", 0x4D: "end", 0x4E: "pagedown",
    0x4F: "right", 0x50: "left", 0x51: "down", 0x52: "up",
    0x3A: "f1", 0x3B: "f2", 0x3C: "f3", 0x3D: "f4", 0x3E: "f5", 0x3F: "f6",
    0x40: "f7", 0x41: "f8", 0x42: "f9", 0x43: "f10", 0x44: "f11", 0x45: "f12",
  ]

  static func w3cCode(forUsage usage: Int) -> String? {
    hidToW3C[usage]
  }

  static func isModifier(code: String) -> Bool {
    modifierCodes.contains(code)
  }

  /// Logical `key` / `text` event for older hosts that do not advertise physical `keys: true`.
  static func fallbackEvent(
    usage: Int,
    characters: String,
    charactersIgnoringModifiers: String,
    modifiers: [String]
  ) -> [String: Any]? {
    if let code = hidToW3C[usage], modifierCodes.contains(code) {
      return nil
    }
    if let named = hidToNamedKey[usage] {
      return keyMessage(named, modifiers: modifiers)
    }
    let hasShortcutModifier = modifiers.contains { $0 == "cmd" || $0 == "ctrl" || $0 == "alt" }
    if usage == 0x2C {
      return hasShortcutModifier ? keyMessage("space", modifiers: modifiers) : ["t": "text", "s": " "]
    }
    if hasShortcutModifier {
      let base = charactersIgnoringModifiers.lowercased()
      if base.count == 1, let scalar = base.unicodeScalars.first, scalar.value >= 0x20, scalar.value != 0x7F, !(0xF700...0xF8FF).contains(scalar.value) {
        return keyMessage(base == " " ? "space" : base, modifiers: modifiers)
      }
      if let letter = fallbackKeyName(forUsage: usage) {
        return keyMessage(letter, modifiers: modifiers)
      }
      return nil
    }
    guard !characters.isEmpty else { return nil }
    let printable = characters.unicodeScalars.allSatisfy { scalar in
      scalar.value >= 0x20 && scalar.value != 0x7F && !(0xF700...0xF8FF).contains(scalar.value)
    }
    guard printable else { return nil }
    return ["t": "text", "s": characters]
  }

  private static func keyMessage(_ name: String, modifiers: [String]) -> [String: Any] {
    modifiers.isEmpty ? ["t": "key", "k": name] : ["t": "key", "k": name, "m": modifiers]
  }

  private static func fallbackKeyName(forUsage usage: Int) -> String? {
    if (0x04...0x1D).contains(usage), let scalar = UnicodeScalar(Int(UnicodeScalar("a").value) + (usage - 0x04)) {
      return String(scalar)
    }
    if (0x1E...0x26).contains(usage) {
      return String(usage - 0x1E + 1)
    }
    if usage == 0x27 { return "0" }
    return nil
  }

  /// Normalizes a point in view coordinates into `[0, 1] × [0, 1]` relative to `pictureRect`.
  /// Returns nil when the point lies outside the displayed remote picture.
  static func normalizedPoint(
    x: Double,
    y: Double,
    rectX: Double,
    rectY: Double,
    rectWidth: Double,
    rectHeight: Double
  ) -> (x: Double, y: Double)? {
    guard rectWidth > 0, rectHeight > 0 else { return nil }
    let u = (x - rectX) / rectWidth
    let v = (y - rectY) / rectHeight
    guard u >= 0, u <= 1, v >= 0, v <= 1 else { return nil }
    return (x: u, y: v)
  }

  /// Accumulates sub-pixel scroll deltas and emits whole-pixel steps for remote scroll events.
  static func consumeScrollDelta(
    deltaX: Double,
    deltaY: Double,
    remainderX: inout Double,
    remainderY: inout Double,
    gain: Double = 1.8
  ) -> (dx: Int, dy: Int)? {
    remainderX += deltaX * gain
    remainderY += deltaY * gain
    let dx = Int(remainderX.rounded(.towardZero))
    let dy = Int(remainderY.rounded(.towardZero))
    guard dx != 0 || dy != 0 else { return nil }
    remainderX -= Double(dx)
    remainderY -= Double(dy)
    return (dx: dx, dy: dy)
  }
}
