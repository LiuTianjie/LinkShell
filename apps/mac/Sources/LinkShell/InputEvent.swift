import Foundation

/// One event from a viewer that reached the app directly (a data channel), checked as the host
/// checks the ones it passes on (`inputEvent` in packages/host/src/input.ts): what is not one of
/// these, exactly, is dropped. Keys it doesn't know are ignored, as the host's check strips them.
struct InputEvent {
  let kind: String
  private let rawCommand: [String: Any]?
  /// Direct unit coordinates when `kind == "move"`, avoiding ObjC dictionary bridging at 250 Hz.
  let move: (x: Double, y: Double)?
  /// "i": the viewer's own count of its events, when it numbers them (see `ScreenSession`).
  let number: Int?
  let screenGeneration: Int?

  var command: [String: Any] {
    if let rawCommand { return rawCommand }
    guard let move else { return ["t": kind] }
    var dict: [String: Any] = ["t": "move", "x": move.x, "y": move.y]
    if let number { dict["i"] = number }
    if let screenGeneration { dict["screenGeneration"] = screenGeneration }
    return dict
  }

  private static let modifierNames: Set<String> = ["cmd", "shift", "alt", "ctrl"]
  private static let movePrefix = Array("{\"t\":\"move\",\"x\":".utf8)
  private static let moveYPrefix = Array(",\"y\":".utf8)
  private static let moveIPrefix = Array(",\"i\":".utf8)
  private static let moveGenPrefix = Array(",\"screenGeneration\":".utf8)

  private init(kind: String, rawCommand: [String: Any]?, move: (x: Double, y: Double)?, number: Int?, screenGeneration: Int?) {
    self.kind = kind
    self.rawCommand = rawCommand
    self.move = move
    self.number = number
    self.screenGeneration = screenGeneration
  }

  init?(json data: Data) {
    guard data.count <= Tuning.maxEventBytes else { return nil }
    if let fast = Self.parseFastMove(data) {
      self.init(kind: "move", rawCommand: nil, move: (fast.x, fast.y), number: fast.number, screenGeneration: fast.screenGeneration)
      return
    }
    guard let command = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
    self.init(command: command)
  }

  init?(command: [String: Any]) {
    guard let kind = command["t"] as? String else { return nil }
    let number = InputEvent.number
    var parsedMove: (Double, Double)?
    switch kind {
    case "move":
      guard let x = number(command["x"]), let y = number(command["y"]), (0...1).contains(x), (0...1).contains(y) else { return nil }
      parsedMove = (x, y)
    case "down", "up":
      guard let button = command["b"] as? String, ["left", "right", "middle"].contains(button) else { return nil }
      if let clicks = command["n"] {
        guard let count = number(clicks), count == count.rounded(), (1...3).contains(count) else { return nil }
      }
      guard InputEvent.modifiers(command["m"]) else { return nil }
    case "scroll":
      guard number(command["dx"]) != nil, number(command["dy"]) != nil, InputEvent.modifiers(command["m"]) else { return nil }
    case "key":
      guard let key = command["k"] as? String, (1...16).contains(key.utf16.count), InputEvent.modifiers(command["m"]) else { return nil }
    case "text":
      guard let text = command["s"] as? String, (1...4000).contains(text.utf16.count) else { return nil }
    case "keydown", "keyup":
      guard let code = command["c"] as? String, (1...32).contains(code.utf16.count) else { return nil }
      if let again = command["r"] { guard let value = again as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { return nil } }
    case "prompt":
      break
    default:
      return nil
    }
    self.kind = kind
    self.rawCommand = command
    self.move = parsedMove
    self.number = number(command["i"]).flatMap { $0 >= 0 && $0 == $0.rounded() && $0 < 9e15 ? Int($0) : nil }
    screenGeneration = number(command["screenGeneration"]).flatMap { $0 >= 0 && $0 == $0.rounded() && $0 <= 9_007_199_254_740_991 ? Int($0) : nil }
  }

  /// Zero-allocation parser for compact `{"t":"move","x":...,"y":...[,"i":...][,"screenGeneration":...]}`
  /// DataChannel payloads arriving at 120-250 Hz. Anything non-canonical falls back to JSONSerialization.
  private static func parseFastMove(_ data: Data) -> (x: Double, y: Double, number: Int?, screenGeneration: Int?)? {
    let prefixCount = movePrefix.count
    guard data.count >= prefixCount + 10, data.count <= 128 else { return nil }
    return data.withUnsafeBytes { raw -> (Double, Double, Int?, Int?)? in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return nil }
      let count = data.count
      guard base[count - 1] == 0x7D else { return nil } // '}'
      for i in 0..<prefixCount where base[i] != movePrefix[i] { return nil }
      var cursor = prefixCount

      func parseUnitDecimal() -> Double? {
        guard cursor < count else { return nil }
        var whole = 0
        var wholeDigits = 0
        while cursor < count {
          let c = base[cursor]
          guard c >= 0x30 && c <= 0x39 else { break }
          whole = whole * 10 + Int(c - 0x30)
          wholeDigits += 1
          if wholeDigits > 2 { return nil }
          cursor += 1
        }
        guard wholeDigits > 0 else { return nil }
        var value = Double(whole)
        if cursor < count, base[cursor] == 0x2E { // '.'
          cursor += 1
          var scale = 0.1
          var fracDigits = 0
          while cursor < count {
            let c = base[cursor]
            guard c >= 0x30 && c <= 0x39 else { break }
            value += Double(c - 0x30) * scale
            scale *= 0.1
            fracDigits += 1
            if fracDigits > 12 { return nil }
            cursor += 1
          }
          guard fracDigits > 0 else { return nil }
        }
        guard value.isFinite, (0...1).contains(value) else { return nil }
        return value
      }

      func parseSafeInt(maxValue: Int) -> Int? {
        guard cursor < count else { return nil }
        var value = 0
        var digits = 0
        while cursor < count {
          let c = base[cursor]
          guard c >= 0x30 && c <= 0x39 else { break }
          let (mul, o1) = value.multipliedReportingOverflow(by: 10)
          let (add, o2) = mul.addingReportingOverflow(Int(c - 0x30))
          guard !o1, !o2, add <= maxValue else { return nil }
          value = add
          digits += 1
          cursor += 1
        }
        return digits > 0 ? value : nil
      }

      func consume(_ expected: [UInt8]) -> Bool {
        guard cursor + expected.count <= count else { return false }
        for i in 0..<expected.count where base[cursor + i] != expected[i] { return false }
        cursor += expected.count
        return true
      }

      guard let x = parseUnitDecimal(),
            consume(moveYPrefix),
            let y = parseUnitDecimal() else { return nil }
      var seq: Int?
      var gen: Int?
      if consume(moveIPrefix) {
        guard let parsed = parseSafeInt(maxValue: 8_999_999_999_999_999) else { return nil }
        seq = parsed
      }
      if consume(moveGenPrefix) {
        guard let parsed = parseSafeInt(maxValue: 9_007_199_254_740_991) else { return nil }
        gen = parsed
      }
      guard cursor + 1 == count else { return nil }
      return (x, y, seq, gen)
    }
  }

  /// A JSON number (always finite), and not `true` or `false`, which Foundation reads as numbers too.
  private static func number(_ value: Any?) -> Double? {
    guard let value = value as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() else { return nil }
    return value.doubleValue
  }

  /// Absent, or up to four of the names.
  private static func modifiers(_ value: Any?) -> Bool {
    guard let value else { return true }
    guard let names = value as? [String] else { return false }
    return names.count <= 4 && names.allSatisfy(modifierNames.contains)
  }
}
