import CoreFoundation
import Foundation

enum ScreenConfigurationAction {
  case ignored
  case send([String: Any])
  case alreadyApplied([String: Any])
}

/// The page owns request IDs. Native input waits for that exact applied target, so a late
/// resume acknowledgement cannot enable the pointer over a different or hidden display.
struct ScreenSessionState {
  private struct AppliedTarget: Equatable {
    let display: Int
    let width: Int?
    let maxFps: Int?
    let paused: Bool
  }

  private static let nativeWidthPixels = 3840

  private(set) var active = true
  private(set) var supportsConfiguration = false
  private(set) var supportsPause = false
  private(set) var supportsPhysicalKeys = false
  private(set) var latestRequestID: Int?
  private var awaitingConfiguration = false
  private var needsConfiguration = false
  private var requestedPaused = false
  private var requestedDisplay: Int?
  private var generation: Int?
  private var initialApplied: AppliedTarget?
  var currentGeneration: Int? { generation }
  var allowsInput: Bool { active && !awaitingConfiguration && (!supportsConfiguration || generation != nil) }

  func acceptsInput(_ message: [String: Any]) -> Bool {
    allowsInput && (!supportsConfiguration || Self.integer(message["screenGeneration"]) == generation)
  }

  mutating func setActive(_ value: Bool) {
    guard active != value else { return }
    active = value
    if supportsConfiguration {
      awaitingConfiguration = true
      initialApplied = nil
      if !value { needsConfiguration = true }
    }
  }

  mutating func receive(_ session: [String: Any]) {
    switch session["t"] as? String {
    case "capabilities":
      guard Self.integer(session["version"]) == 1 else { return }
      supportsConfiguration = Self.boolean(session["configure"]) == true
      supportsPause = supportsConfiguration && Self.boolean(session["pause"]) == true
      supportsPhysicalKeys = Self.boolean(session["keys"]) == true
      if !supportsConfiguration {
        generation = nil
        initialApplied = nil
        return
      }
      // New hosts include the initial stream target and input generation in `capabilities` so
      // mobile adopts them immediately and skips the redundant startup `screen.configure` RTT.
      guard !needsConfiguration, !awaitingConfiguration, latestRequestID == nil,
            let generation = Self.integer(session["generation"]), generation >= 0,
            let display = Self.integer(session["display"]), display >= 0,
            let paused = Self.boolean(session["paused"]) else { return }
      let width = Self.normalizedWidth(session["width"])
      let maxFps = Self.integer(session["maxFps"]).flatMap { [30, 60, 120].contains($0) ? $0 : nil }
      self.generation = generation
      self.awaitingConfiguration = paused || !active
      self.initialApplied = AppliedTarget(display: display, width: width, maxFps: maxFps, paused: paused)
    case "configured":
      guard !needsConfiguration, let requestID = Self.integer(session["requestId"]), requestID == latestRequestID,
            let display = Self.integer(session["display"]), display == requestedDisplay,
            let generation = Self.integer(session["generation"]), generation >= 0,
            let paused = Self.boolean(session["paused"]), paused == requestedPaused else { return }
      self.generation = generation
      self.initialApplied = nil
      awaitingConfiguration = paused || !active
    default: break
    }
  }

  mutating func prepareConfiguration(_ message: [String: Any], maxFps: Int) -> ScreenConfigurationAction {
    guard message["t"] as? String == "screen.configure",
          let requestID = Self.integer(message["requestId"]), requestID >= 0,
          requestID > (latestRequestID ?? -1),
          let display = Self.integer(message["display"]), display >= 0,
          let paused = Self.boolean(message["paused"]) else { return .ignored }
    guard let normalizedWidth = Self.normalizedWidth(message["width"]) else { return .ignored }
    let widthPayload: Any = (message["width"] as? String == "native") ? "native" : normalizedWidth
    let requestedFps = message["maxFps"] == nil ? maxFps : Self.integer(message["maxFps"])
    guard let requestedFps, [30, 60, 120].contains(requestedFps), [30, 60, 120].contains(maxFps) else { return .ignored }
    let effectiveFps = min(requestedFps, maxFps)

    if supportsConfiguration,
       latestRequestID == nil,
       !needsConfiguration,
       active,
       !paused,
       let gen = generation,
       let applied = initialApplied,
       applied.display == display,
       applied.paused == paused,
       applied.width == normalizedWidth,
       (applied.maxFps == nil || applied.maxFps == effectiveFps) {
      latestRequestID = requestID
      requestedPaused = paused
      requestedDisplay = display
      awaitingConfiguration = false
      initialApplied = nil
      return .alreadyApplied([
        "t": "configured",
        "requestId": requestID,
        "display": display,
        "width": normalizedWidth,
        "maxFps": effectiveFps,
        "paused": false,
        "generation": gen,
      ])
    }

    latestRequestID = requestID
    requestedPaused = paused
    requestedDisplay = display
    awaitingConfiguration = true
    needsConfiguration = false
    initialApplied = nil
    return .send([
      "t": "screen.configure",
      "requestId": requestID,
      "display": display,
      "width": widthPayload,
      "maxFps": effectiveFps,
      "paused": requestedPaused,
    ])
  }

  mutating func configuration(_ message: [String: Any], maxFps: Int) -> [String: Any]? {
    if case .send(let payload) = prepareConfiguration(message, maxFps: maxFps) {
      return payload
    }
    return nil
  }

  private static func normalizedWidth(_ value: Any?) -> Int? {
    if value as? String == "native" { return nativeWidthPixels }
    if let number = Self.integer(value), (640...nativeWidthPixels).contains(number) { return number }
    if let text = value as? String, let number = Int(text), (640...nativeWidthPixels).contains(number) { return number }
    return nil
  }

  private static func integer(_ value: Any?) -> Int? {
    guard let value = value as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() else { return nil }
    let number = value.doubleValue
    guard number.isFinite, number.rounded() == number, abs(number) <= 9_007_199_254_740_991 else { return nil }
    return Int(number)
  }

  private static func boolean(_ value: Any?) -> Bool? {
    guard let value = value as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { return nil }
    return value.boolValue
  }
}
