import CoreFoundation
import Foundation
import LinkShellScreen
import WebRTC
import XCTest
@testable import LinkShell

final class DesktopScreenReceiverTests: XCTestCase {
  func testOnlyCanonicalSizedUUIDsIdentifyAScreenMount() {
    let value = UUID().uuidString
    XCTAssertEqual(DesktopScreenBridge.identifier(value), value)
    XCTAssertNil(DesktopScreenBridge.identifier(value + " "))
    XCTAssertNil(DesktopScreenBridge.identifier("not-a-screen"))
    XCTAssertNil(DesktopScreenBridge.identifier(123))
  }

  func testBridgeRejectsNonJSONAndOversizedPayloads() {
    XCTAssertTrue(DesktopScreenBridge.validMessage(["rtc": ["t": "offer", "sdp": "v=0"]]))
    XCTAssertFalse(DesktopScreenBridge.validMessage(["sdp": String(repeating: "x", count: 262_144)]))
    XCTAssertFalse(DesktopScreenBridge.validMessage(["value": Double.nan]))
    XCTAssertFalse(DesktopScreenBridge.validMessage(["value": Date()]))
  }

  func testCoordinatesMustBeFiniteBoundedNumbers() throws {
    let frame: [String: Any] = ["x": -20, "y": 56, "width": 800, "height": 480]
    XCTAssertEqual(try XCTUnwrap(DesktopScreenBridge.rect(frame)), CGRect(x: -20, y: 56, width: 800, height: 480))
    for (key, value) in [("x", Double.infinity), ("y", Double.nan), ("width", -1.0), ("height", 16_385.0)] {
      var malformed = frame
      malformed[key] = value
      XCTAssertNil(DesktopScreenBridge.rect(malformed), key)
    }
    var boolean = frame
    boolean["x"] = true
    XCTAssertNil(DesktopScreenBridge.rect(boolean))
  }

  func testBridgeParsesBoundedCutoutHolesWithDefaultAndExplicitRadius() throws {
    let raw: [Any] = [
      ["x": 120, "y": 48, "width": 220, "height": 280],
      ["x": 400, "y": 80, "width": 180, "height": 120, "radius": 14],
      ["x": 10, "y": 10, "width": 0, "height": 40],
      ["x": true, "y": 10, "width": 40, "height": 40],
    ]
    let parsed = try XCTUnwrap(DesktopScreenBridge.holes(raw))
    XCTAssertEqual(parsed, [
      DesktopScreenHole(rect: CGRect(x: 120, y: 48, width: 220, height: 280), radius: 10),
      DesktopScreenHole(rect: CGRect(x: 400, y: 80, width: 180, height: 120), radius: 14),
    ])
    XCTAssertNil(DesktopScreenBridge.holes(nil))
  }

  func testActiveReceiverPreservesLiveStatusAcrossVisibilityChangesAndAppliesInBandPacing() {
    final class DummyOutput: NSObject, DesktopScreenOutput {
      var onInput: (([String: Any], Bool) -> Void)?
      var onFirstFrame: (() -> Void)?
      var onFailure: ((String) -> Void)?
      var controlEnabled = false
      var physicalKeys = false
      func updateCursor(_ message: [String: Any]) {}
      func setSize(_ size: CGSize) {}
      func renderFrame(_ frame: WebRTC.RTCVideoFrame?) {}
      func stop() {}
    }

    let output = DummyOutput()
    var statuses: [[String: Any]] = []
    let liveExpectation = expectation(description: "live status")
    let pacingExpectation = expectation(description: "in-band pacing")
    pacingExpectation.expectedFulfillmentCount = 2

    let receiver = DesktopScreenReceiver(
      surface: output,
      smooth: false,
      onSignal: { _ in },
      onStatus: { status in
        statuses.append(status)
        if status["live"] as? Bool == true { liveExpectation.fulfill() }
        if status["pacing"] != nil { pacingExpectation.fulfill() }
      },
      onFailure: { XCTFail("Unexpected failure: \($0)") }
    )
    defer { receiver.stop() }

    receiver.receive(["rtc": ["t": "config", "iceServers": []]])
    receiver.pictureArrived()
    wait(for: [liveExpectation], timeout: 3.0)

    // Transient visibility changes on an active peer must NEVER emit `live: false`.
    receiver.setPresentationVisible(false)
    receiver.setPresentationVisible(true)
    receiver.setSmooth(true)
    receiver.setSmooth(false)
    wait(for: [pacingExpectation], timeout: 3.0)

    XCTAssertFalse(statuses.contains { ($0["live"] as? Bool) == false }, "Active receiver must not flash live: false")
    let pacings = statuses.compactMap { $0["pacing"] as? String }
    XCTAssertEqual(pacings, ["smooth", "immediate"])
  }

  func testReceiverRequestsControlWithGenerationAfterInitialConfigureHandshake() {
    final class DummyOutput: NSObject, DesktopScreenOutput {
      var onInput: (([String: Any], Bool) -> Void)?
      var onFirstFrame: (() -> Void)?
      var onFailure: ((String) -> Void)?
      var controlEnabled = false
      var physicalKeys = false
      func updateCursor(_ message: [String: Any]) {}
      func setSize(_ size: CGSize) {}
      func renderFrame(_ frame: WebRTC.RTCVideoFrame?) {}
      func stop() {}
    }

    let output = DummyOutput()
    var signals: [[String: Any]] = []
    let controlSignalExpectation = expectation(description: "control signal with generation")

    let receiver = DesktopScreenReceiver(
      surface: output,
      smooth: false,
      onSignal: { message in
        signals.append(message)
        if message["t"] as? String == "control" {
          controlSignalExpectation.fulfill()
        }
      },
      onStatus: { _ in },
      onFailure: { XCTFail("Unexpected failure: \($0)") }
    )
    defer { receiver.stop() }

    receiver.receive(["session": capabilities])
    receiver.setControl(true)
    receiver.receive(request(1))
    receiver.receive(["session": ack(1, generation: 7)])
    wait(for: [controlSignalExpectation], timeout: 3.0)

    let controlSignal = signals.last { ($0["t"] as? String) == "control" }
    XCTAssertEqual(controlSignal?["screenGeneration"] as? Int, 7)
  }

  func testRequestIDsCannotBeBooleansFractionsOrUnsafeJSONIntegers() {
    XCTAssertEqual(DesktopScreenBridge.integer(9_007_199_254_740_991 as Int64), 9_007_199_254_740_991)
    for invalid: Any in [true, false, 1.25, Double.nan, Double.infinity, 9_007_199_254_740_992.0, "1"] {
      XCTAssertNil(DesktopScreenBridge.integer(invalid))
    }
  }

  func testPausesRequireRealJSONBooleans() {
    XCTAssertEqual(DesktopScreenBridge.boolean(true), true)
    XCTAssertEqual(DesktopScreenBridge.boolean(false), false)
    for invalid: Any in [0, 1, "true", NSNull()] { XCTAssertNil(DesktopScreenBridge.boolean(invalid)) }
    var state = configuredState()
    XCTAssertFalse(state.configure(request(2, paused: 1)))
    XCTAssertTrue(state.allowsInput, "A malformed request must not change the accepted display")
  }

  func testConfigurationCapableHostBlocksInputUntilItsMatchingAcknowledgment() {
    var state = DesktopScreenInputState()
    state.receive(capabilities)
    XCTAssertFalse(state.allowsInput)
    XCTAssertTrue(state.configure(request(1)))
    state.receive(ack(1, generation: 4))
    XCTAssertTrue(state.allowsInput)
    XCTAssertEqual(state.generation, 4)
  }

  func testCapabilitiesWithInitialGenerationUnlocksInputWithoutConfigureRoundTrip() {
    var state = DesktopScreenInputState()
    state.receive(["t": "capabilities", "version": 1, "configure": true, "pause": true, "generation": 1, "display": 0, "paused": false])
    XCTAssertTrue(state.allowsInput)
    XCTAssertEqual(state.generation, 1)
    XCTAssertEqual(state.display, 0)
    // Subsequent display switch still blocks until matching ack arrives.
    XCTAssertTrue(state.configure(request(1, display: 1)))
    XCTAssertFalse(state.allowsInput)
    state.receive(ack(1, display: 1, generation: 2))
    XCTAssertTrue(state.allowsInput)
    XCTAssertEqual(state.generation, 2)
  }

  func testReceiverSkipsRedundantControlSignalWhenPreArmedControlTrustedArrivesWithInitialGeneration() {
    final class DummyOutput: NSObject, DesktopScreenOutput {
      var onInput: (([String: Any], Bool) -> Void)?
      var onFirstFrame: (() -> Void)?
      var onFailure: ((String) -> Void)?
      var controlEnabled = false
      var physicalKeys = false
      func updateCursor(_ message: [String: Any]) {}
      func setSize(_ size: CGSize) {}
      func renderFrame(_ frame: WebRTC.RTCVideoFrame?) {}
      func stop() {}
    }

    let output = DummyOutput()
    var signals: [[String: Any]] = []
    let receiver = DesktopScreenReceiver(
      surface: output,
      smooth: false,
      onSignal: { signals.append($0) },
      onStatus: { _ in },
      onFailure: { XCTFail("Unexpected failure: \($0)") }
    )
    defer { receiver.stop() }

    receiver.setControl(true)
    receiver.receive(["control": ["available": true, "trusted": true]])
    receiver.receive(["session": ["t": "capabilities", "version": 1, "configure": true, "pause": true, "generation": 1, "display": 0, "paused": false]])
    RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    XCTAssertFalse(signals.contains { ($0["t"] as? String) == "control" }, "Pre-armed control=1 stream should not send a redundant control signal")
  }

  func testReceiverReportsUntrustedControlErrorWhenPreArmedWithInitialGeneration() {
    final class DummyOutput: NSObject, DesktopScreenOutput {
      var onInput: (([String: Any], Bool) -> Void)?
      var onFirstFrame: (() -> Void)?
      var onFailure: ((String) -> Void)?
      var controlEnabled = false
      var physicalKeys = false
      func updateCursor(_ message: [String: Any]) {}
      func setSize(_ size: CGSize) {}
      func renderFrame(_ frame: WebRTC.RTCVideoFrame?) {}
      func stop() {}
    }

    let output = DummyOutput()
    let gotError = expectation(description: "untrusted controlError status")
    var reportedError: String?
    let receiver = DesktopScreenReceiver(
      surface: output,
      smooth: false,
      onSignal: { _ in },
      onStatus: { status in
        if let err = status["controlError"] as? String, !err.isEmpty, reportedError == nil {
          reportedError = err
          gotError.fulfill()
        }
      },
      onFailure: { XCTFail("Unexpected failure: \($0)") }
    )
    defer { receiver.stop() }

    receiver.setControl(true)
    receiver.receive(["session": ["t": "capabilities", "version": 1, "configure": true, "pause": true, "generation": 1, "display": 0, "paused": false]])
    receiver.receive(["control": ["available": true, "trusted": false, "app": "LinkShell.app"]])
    wait(for: [gotError], timeout: 3.0)
    XCTAssertNotNil(reportedError)
  }

  func testRapidDisplayChangesRejectOldOrMismatchedAcknowledgments() {
    var state = configuredState()
    XCTAssertTrue(state.configure(request(2, display: 1)))
    XCTAssertTrue(state.configure(request(3, display: 2)))
    for response in [ack(2, display: 1, generation: 5), ack(3, display: 1, generation: 6), ack(3, display: 2, generation: -1)] {
      state.receive(response)
      XCTAssertFalse(state.allowsInput)
      XCTAssertEqual(state.generation, 4, "An unaccepted acknowledgment must not change the input generation")
    }
    state.receive(ack(3, display: 2, generation: 6))
    XCTAssertTrue(state.allowsInput)
    XCTAssertEqual(state.generation, 6)
  }

  func testPauseCannotBeUndoneByAnOldResumeAcknowledgment() {
    var state = configuredState()
    XCTAssertTrue(state.configure(request(2, paused: true)))
    state.receive(ack(2, paused: true, generation: 5))
    XCTAssertFalse(state.allowsInput)
    state.receive(ack(1, generation: 4))
    XCTAssertFalse(state.allowsInput)
    XCTAssertEqual(state.generation, 5)
    XCTAssertTrue(state.configure(request(3)))
    state.receive(ack(3, paused: true, generation: 6))
    XCTAssertFalse(state.allowsInput)
    state.receive(ack(3, generation: 6))
    XCTAssertTrue(state.allowsInput)
  }

  func testErrorsLeaveInputSuspendedUntilANewConfigurationSucceeds() {
    var state = configuredState()
    XCTAssertTrue(state.configure(request(2, display: 1)))
    state.receive(["t": "error", "requestId": 2, "message": "display was unplugged"])
    XCTAssertFalse(state.allowsInput)
    XCTAssertTrue(state.configure(request(3)))
    state.receive(ack(3, generation: 6))
    XCTAssertTrue(state.allowsInput)
  }

  func testOldRequestCannotReplaceTheNewestPendingConfiguration() {
    var state = configuredState()
    XCTAssertTrue(state.configure(request(3, display: 1)))
    XCTAssertFalse(state.configure(request(2)))
    XCTAssertFalse(state.configure(request(3)))
    state.receive(ack(2, generation: 5))
    XCTAssertFalse(state.allowsInput)
    state.receive(ack(3, display: 1, generation: 6))
    XCTAssertTrue(state.allowsInput)
  }

  func testCandidatePathClassifiesRelayLanAndDirectConnections() {
    XCTAssertEqual(
      DesktopScreenReceiver.candidatePath(localType: "relay", remoteType: "srflx", localAddress: "1.2.3.4", remoteAddress: "5.6.7.8"),
      "relay"
    )
    XCTAssertEqual(
      DesktopScreenReceiver.candidatePath(localType: "host", remoteType: "relay", localAddress: "192.168.1.2", remoteAddress: "203.0.113.5"),
      "relay"
    )
    XCTAssertEqual(
      DesktopScreenReceiver.candidatePath(localType: "host", remoteType: "host", localAddress: "192.168.1.2", remoteAddress: "192.168.1.9"),
      "lan"
    )
    XCTAssertEqual(
      DesktopScreenReceiver.candidatePath(localType: "host", remoteType: "prflx", localAddress: "10.0.0.5", remoteAddress: "172.16.4.8"),
      "lan"
    )
    XCTAssertEqual(
      DesktopScreenReceiver.candidatePath(localType: "srflx", remoteType: "srflx", localAddress: "198.51.100.1", remoteAddress: "203.0.113.9"),
      "direct"
    )
    XCTAssertNil(
      DesktopScreenReceiver.candidatePath(localType: nil, remoteType: nil, localAddress: nil, remoteAddress: nil)
    )
  }

  func testDirectCommandInputValidationMatchesJSONPath() throws {
    let validMove: [String: Any] = ["t": "move", "x": 0.25, "y": 0.75, "i": 12]
    let direct = try XCTUnwrap(InputEvent(command: validMove))
    XCTAssertEqual(direct.kind, "move")
    XCTAssertEqual(direct.number, 12)
    let fromJson = try XCTUnwrap(InputEvent(json: try JSONSerialization.data(withJSONObject: validMove)))
    XCTAssertEqual(fromJson.kind, direct.kind)
    XCTAssertEqual(fromJson.number, direct.number)
    XCTAssertNil(InputEvent(command: ["t": "move", "x": 1.5, "y": 0.5]))
    XCTAssertNil(InputEvent(command: ["t": "unknown"]))
  }

  func testVirtualHostCandidatesAreFilteredWhileRealLanAndSrflxStay() {
    let virtual: Set<String> = ["192.168.3.1", "192.168.139.3"]
    XCTAssertTrue(Networks.isUselessHost("candidate:1 1 udp 2122260223 192.168.3.1 54321 typ host", virtual: virtual))
    XCTAssertFalse(Networks.isUselessHost("candidate:2 1 udp 2122260223 192.168.100.133 54321 typ host", virtual: virtual))
    XCTAssertFalse(Networks.isUselessHost("candidate:3 1 udp 1686052607 192.168.3.1 54321 typ srflx raddr 0.0.0.0 rport 0", virtual: virtual))
  }

  func testMoveAndCursorJSONAreLocaleIndependentAndRoundTripThroughFastPathInputEvent() throws {
    let moveWithGen = DesktopScreenReceiver.moveJSON(x: 0.123456, y: 0.75, sequence: 99, generation: 7)
    XCTAssertEqual(moveWithGen, "{\"t\":\"move\",\"x\":0.12346,\"y\":0.75,\"i\":99,\"screenGeneration\":7}")
    XCTAssertFalse(moveWithGen.contains(",\"x\":0,"), "Decimal separator must always be '.' regardless of locale")

    let parsed = try XCTUnwrap(InputEvent(json: Data(moveWithGen.utf8)))
    XCTAssertEqual(parsed.kind, "move")
    XCTAssertEqual(parsed.number, 99)
    XCTAssertEqual(parsed.screenGeneration, 7)
    let coords = try XCTUnwrap(parsed.move)
    XCTAssertEqual(coords.x, 0.12346, accuracy: 1e-6)
    XCTAssertEqual(coords.y, 0.75, accuracy: 1e-6)
    // Lazy dictionary reconstruction remains intact for callers that inspect `event.command`.
    XCTAssertEqual(parsed.command["t"] as? String, "move")
    XCTAssertEqual(try XCTUnwrap(parsed.command["x"] as? Double), 0.12346, accuracy: 1e-6)

    let moveNoGen = DesktopScreenReceiver.moveJSON(x: -0.5, y: 1.5, sequence: 1, generation: nil)
    XCTAssertEqual(moveNoGen, "{\"t\":\"move\",\"x\":0,\"y\":1,\"i\":1}")
    let parsedClamped = try XCTUnwrap(InputEvent(json: Data(moveNoGen.utf8)))
    XCTAssertNil(parsedClamped.screenGeneration)
    XCTAssertEqual(try XCTUnwrap(parsedClamped.move).x, 0, accuracy: 1e-6)
    XCTAssertEqual(try XCTUnwrap(parsedClamped.move).y, 1, accuracy: 1e-6)

    // Non-canonical move JSON (reversed keys / scientific notation) falls back cleanly to JSONSerialization.
    let nonCanonical = Data("{\"y\": 1e-3, \"t\": \"move\", \"x\": 0.5, \"i\": 5}".utf8)
    let fallbackParsed = try XCTUnwrap(InputEvent(json: nonCanonical))
    XCTAssertEqual(fallbackParsed.kind, "move")
    XCTAssertEqual(fallbackParsed.number, 5)
    XCTAssertEqual(try XCTUnwrap(fallbackParsed.move).y, 0.001, accuracy: 1e-6)

    // Out-of-range moves remain rejected on both fast path and fallback.
    XCTAssertNil(InputEvent(json: Data("{\"t\":\"move\",\"x\":1.2,\"y\":0.5,\"i\":1}".utf8)))
    XCTAssertNil(InputEvent(json: Data("{\"t\":\"move\",\"x\":-0.1,\"y\":0.5,\"i\":1}".utf8)))

    // Cursor JSON emitted by ScreenSession must also stay strictly valid dot-decimal JSON.
    let cursor = ScreenSession.cursorJSON(x: 0.333333, y: 0.666666, sequence: 42)
    XCTAssertEqual(cursor, "{\"t\":\"cursor\",\"x\":0.33333,\"y\":0.66667,\"i\":42}")
    let cursorObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(cursor.utf8)) as? [String: Any])
    XCTAssertEqual(cursorObj["t"] as? String, "cursor")
    XCTAssertEqual(cursorObj["i"] as? Int, 42)
  }

  func testEnginePreGeneratedCertificateAndCachedHighRateFactory() throws {
    let cert = try XCTUnwrap(Engine.certificate)
    XCTAssertFalse(cert.getFingerprints().isEmpty, "Pre-generated ECDSA DTLS certificate must carry fingerprints")
    XCTAssertTrue(
      Engine.screenFactory(maximumFrameRate: 120) === Engine.screenFactory(maximumFrameRate: 120),
      "High-rate sender factory must be cached instead of spawning 3 new WebRTC threads per session"
    )
    XCTAssertTrue(
      Engine.screenFactory(maximumFrameRate: 60) === Engine.factory,
      "Standard 60 fps factory remains shared"
    )
  }

  func testDisplayRefreshRatePreservesHighRefreshVirtualDisplayAndMatchOverride() {
    XCTAssertEqual(Display.resolveRefreshRate(screenHz: 0, modeHz: 120), 120)
    XCTAssertEqual(Display.resolveRefreshRate(screenHz: 60, modeHz: 120), 120)
    XCTAssertEqual(Display.resolveRefreshRate(screenHz: 120, modeHz: 0), 120)
    XCTAssertEqual(Display.resolveRefreshRate(screenHz: 60, modeHz: 60, overrideHz: 120), 120)
    XCTAssertEqual(Display.resolveRefreshRate(screenHz: 0, modeHz: 0), 60)
  }

  func testReceiverEmitsAnswerStrictlyBeforeAnyPooledIceCandidate() throws {
    final class DummyOutput: NSObject, DesktopScreenOutput {
      var onInput: (([String: Any], Bool) -> Void)?
      var onFirstFrame: (() -> Void)?
      var onFailure: ((String) -> Void)?
      var controlEnabled = false
      var physicalKeys = false
      func updateCursor(_ message: [String: Any]) {}
      func setSize(_ size: CGSize) {}
      func renderFrame(_ frame: WebRTC.RTCVideoFrame?) {}
      func stop() {}
    }

    // Build a real WebRTC offer with a video transceiver + DataChannel so DesktopScreenReceiver
    // creates a real PeerConnection with `iceCandidatePoolSize = 2` and answers it.
    let senderFactory = Engine.screenFactory(maximumFrameRate: 120)
    let senderConfig = RTCConfiguration()
    senderConfig.sdpSemantics = .unifiedPlan
    senderConfig.bundlePolicy = .maxBundle
    senderConfig.rtcpMuxPolicy = .require
    let senderPeer = try XCTUnwrap(senderFactory.peerConnection(
      with: senderConfig,
      constraints: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil),
      delegate: nil
    ))
    defer { senderPeer.close() }
    let source = senderFactory.videoSource(forScreenCast: true)
    let track = senderFactory.videoTrack(with: source, trackId: "screen")
    let txInit = RTCRtpTransceiverInit()
    txInit.direction = .sendOnly
    _ = senderPeer.addTransceiver(with: track, init: txInit)
    _ = senderPeer.dataChannel(forLabel: "input", configuration: RTCDataChannelConfiguration())

    let offerReady = expectation(description: "sender offer")
    var offerSdp = ""
    senderPeer.offer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { desc, err in
      XCTAssertNil(err)
      offerSdp = desc?.sdp ?? ""
      offerReady.fulfill()
    }
    wait(for: [offerReady], timeout: 5.0)
    XCTAssertFalse(offerSdp.isEmpty)

    let output = DummyOutput()
    var signalTypes: [String] = []
    let gotAnswerAndIce = expectation(description: "answer followed by ice")
    var fulfilled = false
    let receiver = DesktopScreenReceiver(
      surface: output,
      smooth: false,
      onSignal: { msg in
        guard let kind = msg["t"] as? String else { return }
        signalTypes.append(kind)
        if !fulfilled, signalTypes.contains("rtc.answer"), signalTypes.contains("rtc.ice") {
          fulfilled = true
          gotAnswerAndIce.fulfill()
        }
      },
      onStatus: { _ in },
      onFailure: { XCTFail("Unexpected receiver failure: \($0)") }
    )
    defer { receiver.stop() }

    receiver.receive(["rtc": ["t": "config", "iceServers": []]])
    // Pause briefly so the candidate pool pre-gathers host candidates before the offer arrives.
    RunLoop.main.run(until: Date().addingTimeInterval(0.08))
    receiver.receive(["rtc": ["t": "offer", "sdp": offerSdp]])

    wait(for: [gotAnswerAndIce], timeout: 5.0)
    XCTAssertEqual(signalTypes.first, "rtc.answer", "rtc.answer must ALWAYS be emitted before any pooled rtc.ice candidate; got \(signalTypes)")
  }

  private var capabilities: [String: Any] { ["t": "capabilities", "version": 1, "configure": true, "pause": true] }

  private func configuredState() -> DesktopScreenInputState {
    var state = DesktopScreenInputState()
    state.receive(capabilities)
    XCTAssertTrue(state.configure(request(1)))
    state.receive(ack(1, generation: 4))
    return state
  }

  private func request(_ id: Int, display: Int = 0, paused: Any = false) -> [String: Any] {
    ["t": "screen.configure", "requestId": id, "display": display, "paused": paused, "width": "1920", "maxFps": 60]
  }

  private func ack(_ id: Int, display: Int = 0, paused: Bool = false, generation: Int) -> [String: Any] {
    ["t": "configured", "requestId": id, "display": display, "paused": paused, "generation": generation]
  }
}
