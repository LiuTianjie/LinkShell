import XCTest
@testable import ScreenTiming

final class ScreenSessionStateTests: XCTestCase {
  private let capability: [String: Any] = ["t": "capabilities", "version": 1, "configure": true, "pause": true]
  private func configuration(_ id: Int, paused: Bool = false) -> [String: Any] {
    ["t": "screen.configure", "requestId": id, "display": 0, "width": "1920", "maxFps": 120, "paused": paused]
  }
  private func applied(_ id: Int, paused: Bool = false) -> [String: Any] {
    ["t": "configured", "requestId": id, "display": 0, "paused": paused, "generation": id]
  }

  func testLegacyRequiresNoConfigurationButDoesNotRetain() {
    var state = ScreenSessionState()
    XCTAssertTrue(state.allowsInput)
    XCTAssertFalse(state.supportsPause)
    state.receive(["t": "capabilities", "version": 2, "configure": true, "pause": true])
    XCTAssertFalse(state.supportsConfiguration)
    state.setActive(false)
    XCTAssertFalse(state.allowsInput)
  }

  func testOnlyLatestAppliedTargetEnablesInput() {
    var state = ScreenSessionState()
    state.receive(capability)
    XCTAssertTrue(state.supportsPause)
    XCTAssertNotNil(state.configuration(configuration(1), maxFps: 120))
    XCTAssertNotNil(state.configuration(configuration(2), maxFps: 120))
    state.receive(applied(1))
    XCTAssertFalse(state.allowsInput)
    state.receive(applied(2))
    XCTAssertTrue(state.allowsInput)
    XCTAssertTrue(state.acceptsInput(["screenGeneration": 2]))
    XCTAssertFalse(state.acceptsInput(["screenGeneration": 1]))
    XCTAssertFalse(state.acceptsInput([:]))
    XCTAssertNil(state.configuration(configuration(1), maxFps: 120))
    XCTAssertNil(state.configuration(configuration(2), maxFps: 120))
  }

  func testPauseAndResumeRejectAcksFromBeforeVisibilityChange() {
    var state = ScreenSessionState()
    state.receive(capability)
    _ = state.configuration(configuration(1), maxFps: 120)
    state.receive(applied(1))
    state.setActive(false)
    XCTAssertFalse(state.allowsInput)
    state.setActive(true)
    state.receive(applied(1))
    XCTAssertFalse(state.allowsInput)
    _ = state.configuration(configuration(2), maxFps: 120)
    state.receive(applied(2))
    XCTAssertTrue(state.allowsInput)
  }

  func testPageResumeQueuedBeforeNativeVisibilityKeepsItsRequest() {
    var state = ScreenSessionState()
    state.receive(capability)
    state.setActive(false)
    let sent = state.configuration(configuration(1), maxFps: 60)
    XCTAssertEqual(sent?["paused"] as? Bool, false)
    XCTAssertEqual(sent?["maxFps"] as? Int, 60)
    XCTAssertFalse(state.allowsInput)
    state.setActive(true)
    state.receive(applied(1))
    XCTAssertTrue(state.allowsInput)
  }

  func testMalformedConfigurationDoesNotChangePendingRequest() {
    var state = ScreenSessionState()
    state.receive(capability)
    _ = state.configuration(configuration(1), maxFps: 120)
    for (key, value) in [("requestId", true as Any), ("requestId", 1.5), ("display", -1),
                         ("width", "600"), ("width", "3841"), ("maxFps", 90), ("paused", 0)] {
      var invalid = configuration(2)
      invalid[key] = value
      XCTAssertNil(state.configuration(invalid, maxFps: 120), key)
    }
    state.receive(["t": "configured", "paused": false])
    XCTAssertFalse(state.allowsInput)
    state.receive(applied(1))
    XCTAssertTrue(state.allowsInput)
  }

  func testCapabilitiesGenerationAdoptsInitialTargetAndSkipsStartupConfigureRTT() {
    var state = ScreenSessionState()
    state.receive([
      "t": "capabilities",
      "version": 1,
      "configure": true,
      "pause": true,
      "generation": 1,
      "display": 0,
      "width": 1920,
      "maxFps": 120,
      "paused": false,
    ])
    XCTAssertTrue(state.supportsConfiguration)
    XCTAssertTrue(state.supportsPause)
    XCTAssertEqual(state.currentGeneration, 1)
    XCTAssertTrue(state.allowsInput)
    XCTAssertTrue(state.acceptsInput(["screenGeneration": 1]))
    XCTAssertFalse(state.acceptsInput(["screenGeneration": 2]))

    // Matching startup screen.configure from the viewer page is satisfied locally without network RTT.
    switch state.prepareConfiguration(configuration(1), maxFps: 120) {
    case .alreadyApplied(let ack):
      XCTAssertEqual(ack["t"] as? String, "configured")
      XCTAssertEqual(ack["requestId"] as? Int, 1)
      XCTAssertEqual(ack["display"] as? Int, 0)
      XCTAssertEqual(ack["width"] as? Int, 1920)
      XCTAssertEqual(ack["maxFps"] as? Int, 120)
      XCTAssertEqual(ack["paused"] as? Bool, false)
      XCTAssertEqual(ack["generation"] as? Int, 1)
    default:
      XCTFail("Expected matching startup screen.configure to be satisfied locally")
    }
    XCTAssertTrue(state.allowsInput)
    XCTAssertEqual(state.latestRequestID, 1)

    // Subsequent changes (display/width/pause) still travel to the host as real screen.configure messages.
    var switchDisplay = configuration(2)
    switchDisplay["display"] = 1
    switch state.prepareConfiguration(switchDisplay, maxFps: 120) {
    case .send(let payload):
      XCTAssertEqual(payload["requestId"] as? Int, 2)
      XCTAssertEqual(payload["display"] as? Int, 1)
    default:
      XCTFail("Expected subsequent screen.configure to be sent to host")
    }
    XCTAssertFalse(state.allowsInput)
  }

  func testCapabilitiesGenerationMatchesNativeWidthAndClampedMaxFps() {
    var state = ScreenSessionState()
    state.receive([
      "t": "capabilities",
      "version": 1,
      "configure": true,
      "pause": true,
      "generation": 3,
      "display": 0,
      "width": 3840,
      "maxFps": 60,
      "paused": false,
    ])
    let nativeReq: [String: Any] = [
      "t": "screen.configure",
      "requestId": 1,
      "display": 0,
      "width": "native",
      "maxFps": 120,
      "paused": false,
    ]
    switch state.prepareConfiguration(nativeReq, maxFps: 60) {
    case .alreadyApplied(let ack):
      XCTAssertEqual(ack["width"] as? Int, 3840)
      XCTAssertEqual(ack["maxFps"] as? Int, 60)
      XCTAssertEqual(ack["generation"] as? Int, 3)
    default:
      XCTFail("Expected native width (3840) + clamped 60fps startup configure to skip RTT")
    }
  }

  func testCapabilitiesGenerationSendsConfigureWhenStartupTargetDiffersOrPaused() {
    var state = ScreenSessionState()
    state.receive([
      "t": "capabilities",
      "version": 1,
      "configure": true,
      "pause": true,
      "generation": 1,
      "display": 0,
      "width": 1920,
      "maxFps": 120,
      "paused": false,
    ])
    var differentWidth = configuration(1)
    differentWidth["width"] = "2560"
    switch state.prepareConfiguration(differentWidth, maxFps: 120) {
    case .send(let payload):
      XCTAssertEqual(payload["width"] as? Int, 2560)
    default:
      XCTFail("Expected mismatched startup width to send screen.configure")
    }
    XCTAssertFalse(state.allowsInput)

    // Visibility pause before startup configure must never skip the round-trip.
    var pausedState = ScreenSessionState()
    pausedState.receive([
      "t": "capabilities",
      "version": 1,
      "configure": true,
      "pause": true,
      "generation": 1,
      "display": 0,
      "width": 1920,
      "maxFps": 120,
      "paused": false,
    ])
    pausedState.setActive(false)
    XCTAssertFalse(pausedState.allowsInput)
    switch pausedState.prepareConfiguration(configuration(1, paused: true), maxFps: 120) {
    case .send(let payload):
      XCTAssertEqual(payload["paused"] as? Bool, true)
    default:
      XCTFail("Expected paused configure to be sent to host")
    }
  }
}
