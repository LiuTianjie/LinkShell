import AVFoundation
import CoreFoundation
import CoreMedia
import CoreVideo
import Foundation
@testable import LinkShellScreen
import LinkShellTransportShim
import VideoToolbox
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

  func testNativeVideoDecoderPreservesSessionAndAllowsLtrRefreshWhileAwaitingRecovery() throws {
    let supports444 = NativeVideoDecoder.probeStatic444Decode() && VideoCompressor.supportsHardware444()
    let codec: CMVideoCodecType = supports444 ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
    let chroma: VideoCompressor.ChromaMode = supports444 ? .yuv444 : .yuv420

    let compressor = try VideoCompressor(.init(
      width: 320,
      height: 180,
      fps: 60,
      bitrate: 4_000_000,
      ceiling: nil,
      lowLatency: true,
      longTermReferences: true,
      codec: codec,
      chroma: chroma
    ))
    defer { compressor.finish() }
    guard compressor.longTermReferences else {
      throw XCTSkip("Hardware VideoToolbox encoder does not support EnableLTR on this host")
    }

    var pb: CVPixelBuffer?
    let fmt: OSType = supports444 ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 320, 180, fmt, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &pb),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pb)

    func encodeOne(idx: Int64, key: Bool, refresh: Bool, acked: [UInt64]) throws -> VideoCompressor.Frame {
      let exp = expectation(description: "enc-\(idx)")
      var out: VideoCompressor.Frame?
      compressor.encode(buffer, at: CMTime(value: idx, timescale: 60), key: key, refresh: refresh, acknowledged: acked) { res in
        if case .success(let f?) = res { out = f }
        exp.fulfill()
      }
      wait(for: [exp], timeout: 3.0)
      return try XCTUnwrap(out)
    }

    let decCodec: NativeVideoCodec = supports444 ? .hevc : .h264
    let decChroma: NativeChromaMode = compressor.actualChroma == .yuv444 ? .yuv444 : .yuv420
    let decoder = NativeVideoDecoder()

    // 1. Decode IDR anchor (frameId 1) -> creates VTDecompressionSession #1 and establishes LTR reference in DPB.
    let f0 = try encodeOne(idx: 0, key: true, refresh: false, acked: [])
    let token0 = try XCTUnwrap(f0.referenceToken)
    let (pic0, ok0) = decoder.decode(annexB: try XCTUnwrap(f0.accessUnit()), codec: decCodec, chroma: decChroma, frameId: 1)
    XCTAssertTrue(ok0)
    XCTAssertNotNil(pic0)
    XCTAssertEqual(decoder.sessionCreateCount, 1)
    XCTAssertFalse(decoder.isAwaitingRecovery)
    if supports444 {
      XCTAssertEqual(decoder.lastDecodedChroma, .yuv444)
      XCTAssertEqual(decoder.lastDecodedPixelFormat, kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange,
        "HEVC Main44410 should prefer native 10-bit x444 output")
    }

    // 2. Drop frameId 2 (`f1`) on the wire and deliver orphaned delta frameId 3 (`f2`):
    //    decoder must detect the missing reference gap BEFORE poisoning AppleAVD, flip
    //    `isAwaitingRecovery == true`, and keep the VT session & DPB alive.
    let f1 = try encodeOne(idx: 1, key: false, refresh: false, acked: [token0])
    _ = f1 // simulated packet loss on the wire
    let f2 = try encodeOne(idx: 2, key: false, refresh: false, acked: [])
    let (orphanPic, orphanOk) = decoder.decode(
      annexB: try XCTUnwrap(f2.accessUnit()),
      codec: decCodec,
      chroma: decChroma,
      isLtrRefresh: false,
      frameId: 3
    )
    XCTAssertNil(orphanPic)
    XCTAssertFalse(orphanOk)
    XCTAssertTrue(decoder.isAwaitingRecovery, "Missing predecessor gap must put decoder into recovery-awaiting state")
    XCTAssertEqual(decoder.sessionCreateCount, 1)

    // 3. Another regular delta while awaiting recovery MUST be dropped cleanly.
    let f2Next = try encodeOne(idx: 3, key: false, refresh: false, acked: [])
    let (droppedPic, droppedOk) = decoder.decode(
      annexB: try XCTUnwrap(f2Next.accessUnit()),
      codec: decCodec,
      chroma: decChroma,
      isLtrRefresh: false,
      frameId: 4
    )
    XCTAssertNil(droppedPic)
    XCTAssertFalse(droppedOk)
    XCTAssertTrue(decoder.isAwaitingRecovery)

    // 4. Non-IDR LTR-refresh frame (`isLtrRefresh: true`) MUST pass through while `needsKey == true`,
    //    decode cleanly against the preserved DPB WITHOUT recreating the VT session, and clear recovery state!
    let f3 = try encodeOne(idx: 4, key: false, refresh: true, acked: [])
    XCTAssertFalse(f3.key, "LTR refresh must be a non-IDR P-frame")
    let (recoveredPic, recoveredOk) = decoder.decode(
      annexB: try XCTUnwrap(f3.accessUnit()),
      codec: decCodec,
      chroma: decChroma,
      isLtrRefresh: true,
      frameId: 5
    )
    XCTAssertTrue(recoveredOk, "LTR refresh must decode cleanly while needsKey == true")
    XCTAssertNotNil(recoveredPic)
    XCTAssertFalse(decoder.isAwaitingRecovery, "Successful LTR refresh must exit recovery state")
    XCTAssertEqual(decoder.sessionCreateCount, 1, "VTDecompressionSession must NOT be torn down across dropped delta recovery")

    // 5. Follow-up delta frame after LTR-refresh continues cleanly on the same session.
    let f4 = try encodeOne(idx: 5, key: false, refresh: false, acked: [])
    let (postPic, postOk) = decoder.decode(
      annexB: try XCTUnwrap(f4.accessUnit()),
      codec: decCodec,
      chroma: decChroma,
      frameId: 6
    )
    XCTAssertTrue(postOk)
    XCTAssertNotNil(postPic)
    XCTAssertEqual(decoder.sessionCreateCount, 1)

    // 6. A genuinely corrupted delta slice MUST NOT call VTDecompressionSessionInvalidate; subsequent
    //    same-format IDR recovers cleanly on the existing VT session without teardown thrash.
    let corruptDelta: Data = decCodec == .hevc
      ? Data([0, 0, 0, 1, 0x02, 0x01, 0xFF, 0xEE, 0xDD, 0xCC])
      : Data([0, 0, 0, 1, 0x41, 0xFF, 0xEE, 0xDD, 0xCC])
    let (badPic, badOk) = decoder.decode(annexB: corruptDelta, codec: decCodec, chroma: decChroma, frameId: 7)
    XCTAssertNil(badPic)
    XCTAssertFalse(badOk)
    XCTAssertTrue(decoder.isAwaitingRecovery)
    XCTAssertEqual(decoder.sessionCreateCount, 1)

    let f5 = try encodeOne(idx: 6, key: true, refresh: false, acked: [])
    let (idrPic, idrOk) = decoder.decode(annexB: try XCTUnwrap(f5.accessUnit()), codec: decCodec, chroma: decChroma, frameId: 8)
    XCTAssertTrue(idrOk)
    XCTAssertNotNil(idrPic)
    XCTAssertFalse(decoder.isAwaitingRecovery)
    XCTAssertEqual(decoder.sessionCreateCount, 1, "Same-format IDR after transient delta error must reuse existing VT session")

    // 7. Non-consecutive `frameId` whose explicit `refFrameId` matches `lastDecodedFrameId` (8)
    //    must NOT false-trigger recovery!
    let f6 = try encodeOne(idx: 7, key: false, refresh: false, acked: [])
    let (nonConsecPic, nonConsecOk) = decoder.decode(
      annexB: try XCTUnwrap(f6.accessUnit()),
      codec: decCodec,
      chroma: decChroma,
      frameId: 12,
      refFrameId: 8
    )
    XCTAssertTrue(nonConsecOk, "Explicit refFrameId matching lastDecodedFrameId must decode even if frameId skipped")
    XCTAssertNotNil(nonConsecPic)
    XCTAssertFalse(decoder.isAwaitingRecovery)
    XCTAssertEqual(decoder.sessionCreateCount, 1)

    // 8. A failed `isLtrRefresh` decode indicates a broken DPB reference and MUST invalidate the session
    //    so the next IDR rebuilds cleanly without incrementing terminal key failures.
    let (badLtrPic, badLtrOk) = decoder.decode(
      annexB: corruptDelta,
      codec: decCodec,
      chroma: decChroma,
      isLtrRefresh: true,
      frameId: 13
    )
    XCTAssertNil(badLtrPic)
    XCTAssertFalse(badLtrOk)
    XCTAssertTrue(decoder.isAwaitingRecovery)
    XCTAssertFalse(decoder.hasTerminalFailure)

    let f7 = try encodeOne(idx: 8, key: true, refresh: false, acked: [])
    let (rebuiltPic, rebuiltOk) = decoder.decode(annexB: try XCTUnwrap(f7.accessUnit()), codec: decCodec, chroma: decChroma, frameId: 14)
    XCTAssertTrue(rebuiltOk)
    XCTAssertNotNil(rebuiltPic)
    XCTAssertEqual(decoder.sessionCreateCount, 2, "Failed LTR refresh must invalidate session so next IDR rebuilds fresh")
  }

  func testStaticBlob444DecodeProbeRunsWithoutEncoderAndReportsActualDecodedChroma() throws {
    let probeResult = NativeVideoDecoder.probeStatic444Decode()
    XCTAssertEqual(probeResult, NativeVideoDecoder.supportsHardware444)
    if VideoCompressor.supportsHardware444() {
      XCTAssertTrue(probeResult, "Static 16x16 Main44410 IDR blob must probe true on Apple Silicon HW 4:4:4 decoder")
    }

    // Verify `decodedChroma(of:)` reports true pixel-buffer subsampling (never lies 4:4:4 for 420v).
    var pb420: CVPixelBuffer?
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 64, 64, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &pb420),
      kCVReturnSuccess
    )
    XCTAssertEqual(NativeVideoDecoder.decodedChroma(of: try XCTUnwrap(pb420)), .yuv420)

    var pb444TenBit: CVPixelBuffer?
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 64, 64, kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &pb444TenBit),
      kCVReturnSuccess
    )
    XCTAssertEqual(NativeVideoDecoder.decodedChroma(of: try XCTUnwrap(pb444TenBit)), .yuv444)
  }

  func testCompactInput7ByteClickPackingAnd3ByteBackwardsCompatibility() throws {
    // 7-byte click payload: [button, clicks, mods, x_hi, x_lo, y_hi, y_lo]
    let packedDown = try XCTUnwrap(NativeCompactInput.pack(command: [
      "t": "down",
      "b": "left",
      "n": 2,
      "m": ["cmd", "shift"],
      "x": 0.25,
      "y": 0.75,
    ]))
    XCTAssertEqual(packedDown.kind, UInt8(LS_INPUT_MOUSE_DOWN.rawValue))
    XCTAssertEqual(packedDown.payload.count, 7)
    let expectedX = NativeCompactInput.encodeNormalized(0.25)
    let expectedY = NativeCompactInput.encodeNormalized(0.75)
    XCTAssertEqual(Array(packedDown.payload), [
      1, 2, UInt8(LS_MOD_CMD | LS_MOD_SHIFT),
      UInt8(expectedX >> 8), UInt8(expectedX & 0xFF),
      UInt8(expectedY >> 8), UInt8(expectedY & 0xFF),
    ])

    let unpackedDown = try XCTUnwrap(NativeCompactInput.unpack(event: NativeReliableInputEvent(
      generation: 3, seq: 9, kind: packedDown.kind, payload: packedDown.payload
    )))
    XCTAssertEqual(unpackedDown["t"] as? String, "down")
    XCTAssertEqual(unpackedDown["b"] as? String, "left")
    XCTAssertEqual(unpackedDown["n"] as? Int, 2)
    XCTAssertEqual(try XCTUnwrap(unpackedDown["x"] as? Double), 0.25, accuracy: 0.0001)
    XCTAssertEqual(try XCTUnwrap(unpackedDown["y"] as? Double), 0.75, accuracy: 0.0001)

    // Legacy 3-byte click payload remains accepted for backwards compatibility.
    let unpackedLegacy = try XCTUnwrap(NativeCompactInput.unpack(event: NativeReliableInputEvent(
      generation: 3, seq: 10, kind: UInt8(LS_INPUT_MOUSE_UP.rawValue), payload: Data([2, 1, 0])
    )))
    XCTAssertEqual(unpackedLegacy["t"] as? String, "up")
    XCTAssertEqual(unpackedLegacy["b"] as? String, "right")
    XCTAssertNil(unpackedLegacy["x"])
  }

  func testNativeDirectReceiverRoutesContinuousScrollViaPointerAndPacks7ByteClicksAndAudioStatus() throws {
    final class CountingSink: DesktopScreenFrameSink {
      let onFrame: () -> Void
      init(onFrame: @escaping () -> Void) { self.onFrame = onFrame }
      func receive(_ picture: DesktopScreenFrame) { onFrame() }
      func receiveImmediate(_ picture: DesktopScreenFrame) { onFrame() }
    }

    var senderCfg = NativeTransportConfig()
    senderCfg.bindAddr = "127.0.0.1:0"
    senderCfg.advertisedIPs = ["127.0.0.1"]
    senderCfg.supportsHevc = false
    senderCfg.supportsYuv444 = false
    senderCfg.supportsLtr = true
    let sender = try XCTUnwrap(NativeTransportSession(sender: true, config: senderCfg))
    defer { sender.close() }

    let firstFrameExp = expectation(description: "first frame received")
    var firstFrameOnce = false
    let sink = CountingSink {
      if !firstFrameOnce { firstFrameOnce = true; firstFrameExp.fulfill() }
    }
    let receiver = NativeDirectReceiver(frameSink: sink, smooth: true, preferH264: true, audioMuted: true)
    defer { receiver.stop() }

    let senderConnected = expectation(description: "sender connected")
    var senderConnOnce = false
    sender.onStateChanged = { st, _, _ in
      if st == .connected && !senderConnOnce { senderConnOnce = true; senderConnected.fulfill() }
    }

    let pointerScrollExp = expectation(description: "continuous scroll via CompactPointerState")
    var pointerScrollEvents: [NativePointerEvent] = []
    let eventLock = NSLock()
    var fulfilledScroll = false
    sender.onPointerEvent = { ev in
      eventLock.lock()
      if (ev.flags & UInt8(LS_POINTER_FLAG_HAS_SCROLL)) != 0 {
        pointerScrollEvents.append(ev)
        if !fulfilledScroll {
          fulfilledScroll = true
          pointerScrollExp.fulfill()
        }
      }
      eventLock.unlock()
    }

    let reliableEventsExp = expectation(description: "discrete scroll + 7-byte click")
    var reliableEvents: [NativeReliableInputEvent] = []
    var fulfilledReliable = false
    sender.onInputEvent = { ev in
      eventLock.lock()
      reliableEvents.append(ev)
      let hasClick = reliableEvents.contains { $0.kind == UInt8(LS_INPUT_MOUSE_DOWN.rawValue) }
      let hasDiscreteScroll = reliableEvents.contains { $0.kind == UInt8(LS_INPUT_SCROLL.rawValue) }
      if !fulfilledReliable && hasClick && hasDiscreteScroll {
        fulfilledReliable = true
        reliableEventsExp.fulfill()
      }
      eventLock.unlock()
    }

    var statuses: [[String: Any]] = []
    let audioStatusExp = expectation(description: "audioAvailable/audioMuted status")
    var audioFulfilled = false
    receiver.onStatus = { status in
      eventLock.lock()
      statuses.append(status)
      if !audioFulfilled, status["audioAvailable"] as? Bool == true, status["audioMuted"] as? Bool == false {
        audioFulfilled = true
        audioStatusExp.fulfill()
      }
      eventLock.unlock()
    }
    receiver.onSignal = { msg in
      if msg["t"] as? String == "native.answer", let answer = msg["answer"] as? String {
        _ = sender.senderAcceptAnswer(json: answer)
      }
    }

    let offer = try XCTUnwrap(sender.senderOfferJSON())
    receiver.receiveSignal(["session": ["t": "capabilities", "configure": true, "generation": 1, "paused": false, "keys": true]])
    receiver.receiveSignal(["control": ["available": true, "trusted": true]])
    receiver.setControl(true)
    receiver.receiveSignal(["native": ["t": "offer", "offer": offer]])
    wait(for: [senderConnected], timeout: 3.0)

    // Encode and send 1 H.264 IDR frame so `receivedFirstFrame` flips true and unlocks input.
    let compressor = try VideoCompressor(.init(
      width: 256, height: 144, fps: 60, bitrate: 2_000_000, ceiling: nil,
      lowLatency: true, longTermReferences: false, codec: kCMVideoCodecType_H264, chroma: .yuv420
    ))
    defer { compressor.finish() }
    var pb: CVPixelBuffer?
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 256, 144, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &pb),
      kCVReturnSuccess
    )
    let encExp = expectation(description: "encode idr")
    var encoded: VideoCompressor.Frame?
    compressor.encode(try XCTUnwrap(pb), at: .zero, key: true) { res in
      if case .success(let f?) = res { encoded = f }
      encExp.fulfill()
    }
    wait(for: [encExp], timeout: 3.0)
    let annexB = try XCTUnwrap(encoded?.accessUnit())
    let meta = NativeFrameMeta(frameId: 1, width: 256, height: 144, codec: .h264, chroma: .yuv420, flags: NativeFrameFlags.key)
    XCTAssertNotNil(sender.sendVideoFrame(meta: meta, data: annexB))
    wait(for: [firstFrameExp], timeout: 3.0)

    // Verify mute toggle publishes accurate audioAvailable + audioMuted.
    receiver.setAudioMuted(false)
    wait(for: [audioStatusExp], timeout: 2.0)

    // Give receiver queue a brief moment to flip `receivedFirstFrame` and `canSendInput`.
    Thread.sleep(forTimeInterval: 0.03)

    // 1. Send continuous scroll WITH embedded (x, y) BEFORE any prior pointer move -> must route via
    //    CompactPointerState using exact (0.2, 0.8), never teleporting to default (0.5, 0.5).
    receiver.sendInput(["t": "scroll", "dx": -3.5, "dy": 12.0, "x": 0.2, "y": 0.8, "c": true, "p": 2, "mp": 0, "m": ["alt"]], replaceable: true)
    wait(for: [pointerScrollExp], timeout: 2.0)

    // 2. Move pointer to (0.4, 0.6), then send discrete wheel tick (`replaceable: false`) and click
    //    -> MUST go via reliable input with 7-byte coords at (0.4, 0.6).
    receiver.sendPointerMove(x: 0.4, y: 0.6, replaceable: true)
    receiver.sendInput(["t": "scroll", "dx": 0.0, "dy": -36.0, "c": false, "p": 0, "mp": 0, "m": []], replaceable: false)
    receiver.sendInput(["t": "down", "b": "left", "n": 1, "m": []], replaceable: false)
    wait(for: [reliableEventsExp], timeout: 2.0)

    eventLock.lock()
    defer { eventLock.unlock() }
    let scrollPtr = try XCTUnwrap(pointerScrollEvents.first)
    XCTAssertEqual(scrollPtr.x, 0.2, accuracy: 0.001, "Continuous scroll before first move must use scroll's own (x, y), not (0.5, 0.5)")
    XCTAssertEqual(scrollPtr.y, 0.8, accuracy: 0.001)
    XCTAssertEqual(scrollPtr.scrollDx, -35)
    XCTAssertEqual(scrollPtr.scrollDy, 120)
    XCTAssertEqual(scrollPtr.modsMask, UInt8(LS_MOD_ALT))

    let reliableScrolls = reliableEvents.filter { $0.kind == UInt8(LS_INPUT_SCROLL.rawValue) }
    XCTAssertEqual(reliableScrolls.count, 1, "Continuous mid-stream scroll must NOT enter reliable InputSenderQueue")

    let clickEvt = try XCTUnwrap(reliableEvents.first { $0.kind == UInt8(LS_INPUT_MOUSE_DOWN.rawValue) })
    XCTAssertEqual(clickEvt.payload.count, 7, "Mouse down must carry 7-byte payload with embedded (x_u16, y_u16)")
    let unpackedClick = try XCTUnwrap(NativeCompactInput.unpack(event: clickEvt))
    XCTAssertEqual(try XCTUnwrap(unpackedClick["x"] as? Double), 0.4, accuracy: 0.001)
    XCTAssertEqual(try XCTUnwrap(unpackedClick["y"] as? Double), 0.6, accuracy: 0.001)
  }

  func testNativeDirectReceiverOfferReachabilityShortensWanUnmatchedTimeout() {
    let lanOffer = "{\"endpoints\":[\"192.168.1.16:5000\",\"100.121.94.123:5000\"]}"
    XCTAssertEqual(
      NativeDirectReceiver.classifyOfferReachability(offerJson: lanOffer, localIPs: ["192.168.1.9"]),
      .localLan
    )
    let wanPrivateOnly = "{\"endpoints\":[\"192.168.50.10:5000\"]}"
    let unmatched = NativeDirectReceiver.classifyOfferReachability(offerJson: wanPrivateOnly, localIPs: ["192.168.1.9"])
    XCTAssertEqual(unmatched, .privateUnmatched)
    XCTAssertLessThanOrEqual(NativeDirectReceiver.handshakeTimeoutMs(for: unmatched), 500)

    let wanStunOffer = "{\"endpoints\":[\"192.168.50.10:5000\",\"203.0.113.42:54321\"]}"
    XCTAssertEqual(
      NativeDirectReceiver.classifyOfferReachability(offerJson: wanStunOffer, localIPs: ["192.168.1.9"]),
      .directWanOrOverlay
    )
  }

  func testNativeDirectReceiverTurnConfigParsingReachabilityAndTimeouts() throws {
    // 1. `parseTurnConfig` supports ICE server dict arrays, pre-serialized JSON strings, and rejects bools.
    let fromArray = NativeDirectReceiver.parseTurnConfig(from: [
      "turnServers": [
        ["urls": ["turn:1.2.3.4:3478?transport=udp"], "username": "u", "credential": "p"],
      ],
      "relayKbps": 4500,
    ])
    XCTAssertNotNil(fromArray.turnServersJson)
    XCTAssertTrue(NativeDirectReceiver.hasUdpTurnUrl(in: fromArray.turnServersJson))
    XCTAssertEqual(fromArray.turnMaxKbps, 4500)

    let fromString = NativeDirectReceiver.parseTurnConfig(from: [
      "turnServers": "[{\"urls\":\"turn:1.2.3.4:3478\",\"username\":\"u\",\"credential\":\"p\"}]",
      "relayKbps": true, // JSON boolean must never coerce to 1 kbps
    ])
    XCTAssertEqual(fromString.turnServersJson, "[{\"urls\":\"turn:1.2.3.4:3478\",\"username\":\"u\",\"credential\":\"p\"}]")
    XCTAssertTrue(NativeDirectReceiver.hasUdpTurnUrl(in: fromString.turnServersJson))
    XCTAssertNil(fromString.turnMaxKbps)

    // Unauthenticated turn:, STUN-only, TCP-only TURN, and turns: are not usable UDP TURN relays.
    XCTAssertFalse(NativeDirectReceiver.hasUdpTurnUrl(in: "[{\"urls\":[\"turn:1.2.3.4:3478\"]}]"))
    XCTAssertFalse(NativeDirectReceiver.hasUdpTurnUrl(in: "[{\"urls\":[\"stun:stun.l.google.com:19302\"]}]"))
    XCTAssertFalse(NativeDirectReceiver.hasUdpTurnUrl(in: "[{\"urls\":[\"turn:1.2.3.4:3478?transport=tcp\"],\"username\":\"u\",\"credential\":\"p\"}]"))
    XCTAssertFalse(NativeDirectReceiver.hasUdpTurnUrl(in: "[{\"urls\":[\"turns:1.2.3.4:5349\"],\"username\":\"u\",\"credential\":\"p\"}]"))
    XCTAssertFalse(NativeDirectReceiver.hasUdpTurnUrl(in: nil))

    // Gateway/Host STUN URLs inside `turnServers` are extracted in order and deduplicated into CSV.
    let mixedIceJson = """
    [
      {"urls":["stun:turn.cn.example.com:3478?transport=udp","turn:turn.cn.example.com:3478?transport=udp"],"username":"u","credential":"p"},
      {"urls":["stun:turn.cn.example.com:3478","stuns:ignored.example.com:5349","stun:tcp.example.com:3478?transport=tcp","stun:stun.cloudflare.com:3478"]}
    ]
    """
    XCTAssertEqual(
      NativeDirectReceiver.extractStunServersCsv(from: mixedIceJson),
      "turn.cn.example.com:3478,stun.cloudflare.com:3478"
    )
    XCTAssertNil(NativeDirectReceiver.extractStunServersCsv(from: fromArray.turnServersJson))

    // 2. Tagged Phase 6A endpoints ("turn:", "pred:") and Global IPv6 vs ULA classify accurately.
    XCTAssertEqual(
      NativeDirectReceiver.classifyOfferReachability(
        offerJson: "{\"endpoints\":[\"192.168.50.10:5000\",\"turn:203.0.113.5:3478\"]}",
        localIPs: ["192.168.1.9"]
      ),
      .directWanOrOverlay
    )
    XCTAssertEqual(
      NativeDirectReceiver.classifyOfferReachability(
        offerJson: "{\"endpoints\":[\"192.168.50.10:5000\",\"pred:203.0.113.5:54321\"]}",
        localIPs: ["192.168.1.9"]
      ),
      .directWanOrOverlay
    )
    XCTAssertEqual(
      NativeDirectReceiver.classifyOfferReachability(
        offerJson: "{\"endpoints\":[\"[240e:390:1234::1]:54321\"]}",
        localIPs: ["192.168.1.9"]
      ),
      .directWanOrOverlay
    )
    XCTAssertEqual(
      NativeDirectReceiver.classifyOfferReachability(
        offerJson: "{\"endpoints\":[\"[fd7a:115c:a1e0::1]:54321\"]}",
        localIPs: ["192.168.1.9"]
      ),
      .privateUnmatched
    )

    // 3. TURN-enabled sessions use a 6000 ms handshake timeout (even on LAN for AP-isolated Wi-Fi)
    //    while non-TURN sessions keep fast fallback timeouts.
    XCTAssertEqual(NativeDirectReceiver.handshakeTimeoutMs(for: .privateUnmatched, hasTurn: false), 400)
    XCTAssertEqual(NativeDirectReceiver.handshakeTimeoutMs(for: .localLan, hasTurn: true), 6000)
    XCTAssertEqual(NativeDirectReceiver.handshakeTimeoutMs(for: .privateUnmatched, hasTurn: true), 6000)
    XCTAssertEqual(NativeDirectReceiver.handshakeTimeoutMs(for: .directWanOrOverlay, hasTurn: true), 6000)
  }

  func testNativeDirectReceiverEarlyCandidateFifoAndRelayPathStatusTransitions() throws {
    final class DummySink: DesktopScreenFrameSink {
      func receive(_ picture: DesktopScreenFrame) {}
      func receiveImmediate(_ picture: DesktopScreenFrame) {}
    }

    var senderCfg = NativeTransportConfig()
    senderCfg.bindAddr = "127.0.0.1:0"
    senderCfg.advertisedIPs = ["127.0.0.1"]
    senderCfg.stunServers = "off"
    senderCfg.supportsHevc = false
    senderCfg.supportsYuv444 = false
    senderCfg.supportsLtr = true
    let sender = try XCTUnwrap(NativeTransportSession(sender: true, config: senderCfg))
    defer { sender.close() }

    // Replace the sender's initial offer endpoint with an unreachable TEST-NET IP so the receiver
    // can ONLY connect if early-queued `native.candidate` FIFO flush actually feeds Rust!
    let rawOffer = try XCTUnwrap(sender.senderOfferJSON())
    var offerObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(rawOffer.utf8)) as? [String: Any])
    offerObj["endpoints"] = ["192.0.2.1:9"]
    let unreachableOfferData = try JSONSerialization.data(withJSONObject: offerObj)
    let unreachableOffer = try XCTUnwrap(String(data: unreachableOfferData, encoding: .utf8))

    let receiver = NativeDirectReceiver(frameSink: DummySink(), smooth: true, preferH264: true)
    receiver.stunServersOverride = "off"
    defer { receiver.stop() }

    let stateLock = NSLock()
    var emittedSignals: [[String: Any]] = []
    var emittedStatuses: [[String: Any]] = []
    let directPathExp = expectation(description: "connected direct path + native.path(false)")
    let relayedPathExp = expectation(description: "late relayed candidate flips native.path(true) + path=relay")
    var directFulfilled = false
    var relayedFulfilled = false

    receiver.onSignal = { msg in
      stateLock.lock()
      emittedSignals.append(msg)
      let kind = msg["t"] as? String
      if kind == "native.answer", let answer = msg["answer"] as? String {
        stateLock.unlock()
        _ = sender.senderAcceptAnswer(json: answer)
        return
      }
      if kind == "native.candidate", let cand = msg["candidate"] as? String {
        stateLock.unlock()
        _ = sender.addRemoteCandidateJson(cand)
        return
      }
      if kind == "native.path", let relayed = msg["relayed"] as? Bool {
        if !relayed && !directFulfilled {
          directFulfilled = true
          directPathExp.fulfill()
        } else if relayed && !relayedFulfilled {
          relayedFulfilled = true
          relayedPathExp.fulfill()
        }
      }
      stateLock.unlock()
    }

    receiver.onStatus = { status in
      stateLock.lock()
      emittedStatuses.append(status)
      stateLock.unlock()
    }

    // 1. Deliver `native.config` AND an early `native.candidate` BEFORE `native.offer` arrives.
    receiver.receiveSignal([
      "native": [
        "t": "config",
        "turnServers": [["urls": ["stun:127.0.0.1:9"]]],
        "relayKbps": 4500,
      ],
    ])
    let directCandidateJson = "{\"ip\":\"127.0.0.1\",\"port\":\(sender.localPort),\"relayed\":false}"
    receiver.receiveSignal(["native": ["t": "candidate", "candidate": directCandidateJson]])

    // 2. Deliver `native.offer` with unreachable endpoint -> must flush early candidate and connect!
    receiver.receiveSignal(["native": ["t": "offer", "offer": unreachableOffer]])
    wait(for: [directPathExp], timeout: 3.0)

    // 3. Now trickle a late `relayed: true` candidate for the active peer -> Rust flips `is_relayed = 1`
    //    and re-emits `onStateChanged(.connected)` -> receiver must emit `native.path(true)` + `path: "relay"`.
    let relayedCandidateJson = "{\"ip\":\"127.0.0.1\",\"port\":\(sender.localPort),\"relayed\":true}"
    receiver.receiveSignal(["native": ["t": "candidate", "candidate": relayedCandidateJson]])
    wait(for: [relayedPathExp], timeout: 3.0)
    // Allow status callback posted right after `syncLocalRelayPath` on `queue` to settle.
    Thread.sleep(forTimeInterval: 0.03)

    stateLock.lock()
    let signals = emittedSignals
    let statuses = emittedStatuses
    stateLock.unlock()

    XCTAssertEqual(signals.first?["t"] as? String, "native.answer", "native.answer must precede native.path/native.candidate")
    let pathSignals = signals.filter { ($0["t"] as? String) == "native.path" }.compactMap { $0["relayed"] as? Bool }
    XCTAssertEqual(pathSignals, [false, true], "native.path must be deduplicated and emit false -> true transition")
    XCTAssertTrue(
      statuses.contains { ($0["relayed"] as? Bool) == false && ($0["path"] as? String) == "lan" },
      "Initial loopback connect must publish relayed=false, path=lan"
    )
    XCTAssertTrue(
      statuses.contains { ($0["relayed"] as? Bool) == true && ($0["path"] as? String) == "relay" },
      "Relayed transition must publish relayed=true, path=relay"
    )
  }

  func testScreenAudioSupportsMonoPacketsAndAdaptive20To40MsJitterPolicy() throws {
    let player = ScreenAudioPlayer(muted: false, outputEnabled: false)
    defer { player.stop() }

    // 1. PCM16 Mono packet decodes cleanly into stereo canonical Float32 buffer (L == R).
    var monoPayload = Data(count: ScreenAudioConstants.micPCM16FrameBytes)
    monoPayload.withUnsafeMutableBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for i in 0..<ScreenAudioConstants.frameSamples {
        samples[i] = Int16(8192).littleEndian // +0.25
      }
    }
    let monoPacket = ScreenAudioPacket(codec: .pcm16Mono, seq: 1, timestampMs: 20, payload: monoPayload).encode()
    let decodedMono = try XCTUnwrap(player.decodePacket(monoPacket))
    XCTAssertEqual(decodedMono.format.channelCount, 2)
    XCTAssertEqual(decodedMono.frameLength, AVAudioFrameCount(ScreenAudioConstants.frameSamples))
    XCTAssertEqual(decodedMono.floatChannelData![0][0], 0.25, accuracy: 0.001)
    XCTAssertEqual(decodedMono.floatChannelData![1][0], 0.25, accuracy: 0.001)

    // 2. Adaptive 20-40ms jitter policy accounting for the 1 actively playing buffer:
    //    Clean LAN targets 2 in-flight (1 playing + 1 queued = 20-40ms); queued 0..3 play normally,
    //    queued == 4 gently shaves <= 1.7% (12/960 samples), queued == 5 drops without stop(), queued == 8 flushes.
    var policy = ScreenAudioJitterPolicy()
    XCTAssertEqual(policy.decide(packetTimestampMs: 0, arrivalMs: 100, queuedBuffers: 0, frameLength: 960), .play)
    XCTAssertEqual(policy.decide(packetTimestampMs: 20, arrivalMs: 120, queuedBuffers: 1, frameLength: 960), .play)
    XCTAssertEqual(policy.decide(packetTimestampMs: 40, arrivalMs: 140, queuedBuffers: 2, frameLength: 960), .play)
    XCTAssertEqual(policy.decide(packetTimestampMs: 60, arrivalMs: 160, queuedBuffers: 3, frameLength: 960), .play)
    XCTAssertEqual(policy.targetBuffers, 2)
    if case .compress(let trimmed) = policy.decide(packetTimestampMs: 80, arrivalMs: 180, queuedBuffers: 4, frameLength: 960) {
      XCTAssertEqual(trimmed, 948, "Mild drift compression must stay subtle (~1.25%, 12 samples off 960)")
    } else {
      XCTFail("Expected gentle frame time-compression at softCeilingBuffers (4)")
    }
    XCTAssertEqual(policy.decide(packetTimestampMs: 100, arrivalMs: 200, queuedBuffers: 5, frameLength: 960), .drop)
    XCTAssertEqual(policy.decide(packetTimestampMs: 120, arrivalMs: 220, queuedBuffers: 8, frameLength: 960), .flushAndPlay)

    // High-jitter WAN adapts upward to targetBuffers == 3 (40-60ms), soft == 5, hard == 6.
    var wanPolicy = ScreenAudioJitterPolicy()
    for i in 0..<20 {
      let ts = UInt32(i * 20)
      let arrival = Double(i * 20) + (i % 2 == 0 ? 0.0 : 35.0)
      _ = wanPolicy.decide(packetTimestampMs: ts, arrivalMs: arrival, queuedBuffers: 2, frameLength: 960)
    }
    XCTAssertEqual(wanPolicy.targetBuffers, 3)
    XCTAssertEqual(wanPolicy.decide(packetTimestampMs: 400, arrivalMs: 420, queuedBuffers: 4, frameLength: 960), .play)
    XCTAssertEqual(wanPolicy.decide(packetTimestampMs: 420, arrivalMs: 440, queuedBuffers: 5, frameLength: 960), .compress(948))
    XCTAssertEqual(wanPolicy.decide(packetTimestampMs: 440, arrivalMs: 460, queuedBuffers: 6, frameLength: 960), .drop)
  }

  func testNativeVideoDecoderDistinguishesSoftDiscontinuityFromHardVtError() throws {
    let supports444 = NativeVideoDecoder.probeStatic444Decode() && VideoCompressor.supportsHardware444()
    let codec: CMVideoCodecType = supports444 ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
    let chroma: VideoCompressor.ChromaMode = supports444 ? .yuv444 : .yuv420

    let compressor = try VideoCompressor(.init(
      width: 256,
      height: 144,
      fps: 60,
      bitrate: 3_000_000,
      ceiling: nil,
      lowLatency: true,
      longTermReferences: true,
      codec: codec,
      chroma: chroma
    ))
    defer { compressor.finish() }
    guard compressor.longTermReferences else {
      throw XCTSkip("Hardware VideoToolbox encoder does not support EnableLTR on this host")
    }

    var pb: CVPixelBuffer?
    let fmt: OSType = supports444 ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 256, 144, fmt, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &pb),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pb)

    func encodeOne(idx: Int64, key: Bool, refresh: Bool, acked: [UInt64]) throws -> VideoCompressor.Frame {
      let exp = expectation(description: "enc-res-\(idx)")
      var out: VideoCompressor.Frame?
      compressor.encode(buffer, at: CMTime(value: idx, timescale: 60), key: key, refresh: refresh, acknowledged: acked) { res in
        if case .success(let f?) = res { out = f }
        exp.fulfill()
      }
      wait(for: [exp], timeout: 3.0)
      return try XCTUnwrap(out)
    }

    let decCodec: NativeVideoCodec = supports444 ? .hevc : .h264
    let decChroma: NativeChromaMode = compressor.actualChroma == .yuv444 ? .yuv444 : .yuv420
    let decoder = NativeVideoDecoder()

    let f0 = try encodeOne(idx: 0, key: true, refresh: false, acked: [])
    let token0 = try XCTUnwrap(f0.referenceToken)
    let f1 = try encodeOne(idx: 1, key: false, refresh: false, acked: [token0])
    let f2 = try encodeOne(idx: 2, key: false, refresh: false, acked: [])
    let f3 = try encodeOne(idx: 3, key: false, refresh: false, acked: [])
    let f4 = try encodeOne(idx: 4, key: false, refresh: true, acked: [])

    // 1. Cold start delta (session == nil) -> hard `.error` (`decode_ok = 0`), demands true IDR.
    if case .error = decoder.decodeResult(annexB: try XCTUnwrap(f1.accessUnit()), codec: decCodec, chroma: decChroma, frameId: 2, refFrameId: 1) {
      XCTAssertTrue(decoder.requiresTrueKeyframe)
    } else {
      XCTFail("Cold-start delta without an active VT session must return .error")
    }

    // 2. Decode IDR anchor -> `.decoded`.
    if case .decoded = decoder.decodeResult(annexB: try XCTUnwrap(f0.accessUnit()), codec: decCodec, chroma: decChroma, frameId: 1, refFrameId: 0) {
      XCTAssertFalse(decoder.isAwaitingRecovery)
      XCTAssertFalse(decoder.requiresTrueKeyframe)
    } else {
      XCTFail("IDR anchor must decode cleanly")
    }

    // 3. Continuity gap (dropped frameId 2; frameId 3 references 2 != 1) -> soft `.discontinuity` (`decode_ok = 2`).
    if case .discontinuity = decoder.decodeResult(annexB: try XCTUnwrap(f2.accessUnit()), codec: decCodec, chroma: decChroma, frameId: 3, refFrameId: 2) {
      XCTAssertTrue(decoder.isAwaitingRecovery)
      XCTAssertFalse(decoder.requiresTrueKeyframe, "Continuity gap must preserve LTR (not demand true IDR)")
    } else {
      XCTFail("refFrameId continuity gap must return .discontinuity so LTR is preserved")
    }

    // 4. Subsequent regular delta while awaiting soft LTR recovery MUST ALSO return `.discontinuity`
    //    so it does not wipe `confirmed_ltr_token` before the LTR-refresh arrives.
    if case .discontinuity = decoder.decodeResult(annexB: try XCTUnwrap(f3.accessUnit()), codec: decCodec, chroma: decChroma, frameId: 4, refFrameId: 3) {
      XCTAssertFalse(decoder.requiresTrueKeyframe)
    } else {
      XCTFail("Regular delta skipped during soft recovery must return .discontinuity")
    }

    // 5. Non-IDR LTR-refresh recovers cleanly on the preserved VT session.
    if case .decoded = decoder.decodeResult(
      annexB: try XCTUnwrap(f4.accessUnit()),
      codec: decCodec,
      chroma: decChroma,
      isLtrRefresh: true,
      frameId: 5,
      refFrameId: 1
    ) {
      XCTAssertFalse(decoder.isAwaitingRecovery)
      XCTAssertEqual(decoder.sessionCreateCount, 1)
    } else {
      XCTFail("LTR refresh must decode cleanly after soft discontinuity")
    }

    // 6. Actual VTDecompressionSession failure on corrupt slice -> hard `.error` (`decode_ok = 0`).
    let corruptDelta: Data = decCodec == .hevc
      ? Data([0, 0, 0, 1, 0x02, 0x01, 0xFF, 0xEE, 0xDD, 0xCC])
      : Data([0, 0, 0, 1, 0x41, 0xFF, 0xEE, 0xDD, 0xCC])
    if case .error = decoder.decodeResult(annexB: corruptDelta, codec: decCodec, chroma: decChroma, frameId: 6, refFrameId: 5) {
      XCTAssertTrue(decoder.isAwaitingRecovery)
      XCTAssertTrue(decoder.requiresTrueKeyframe, "Real VT hardware decode failure must latch requiresTrueKeyframe")
    } else {
      XCTFail("Actual VTDecompressionSession failure must return .error")
    }

    // 7. Subsequent regular delta after real VT error stays `.error` until true IDR arrives.
    if case .error = decoder.decodeResult(annexB: try XCTUnwrap(f3.accessUnit()), codec: decCodec, chroma: decChroma, frameId: 7, refFrameId: 6) {
      XCTAssertTrue(decoder.requiresTrueKeyframe)
    } else {
      XCTFail("Delta skipped after real VT decode error must keep returning .error")
    }
  }

  func testNativeDirectReceiverDrains12FrameTakeReadyBurstWithoutShedOrRecovery() throws {
    final class CountingSink: DesktopScreenFrameSink {
      private let lock = NSLock()
      private var count = 0
      private let onCount: (Int) -> Void
      init(onCount: @escaping (Int) -> Void) { self.onCount = onCount }
      func receive(_ picture: DesktopScreenFrame) { bump() }
      func receiveImmediate(_ picture: DesktopScreenFrame) { bump() }
      private func bump() {
        lock.lock()
        count += 1
        let next = count
        lock.unlock()
        onCount(next)
      }
      var total: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
      }
    }

    let compressor = try VideoCompressor(.init(
      width: 256,
      height: 144,
      fps: 60,
      bitrate: 2_500_000,
      ceiling: nil,
      lowLatency: true,
      longTermReferences: false,
      codec: kCMVideoCodecType_H264,
      chroma: .yuv420
    ))
    defer { compressor.finish() }

    var pb: CVPixelBuffer?
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 256, 144, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &pb),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pb)

    // Pre-encode 1 IDR + 12 chained delta P-frames (simulating a 12-frame Wi-Fi `take_ready()` flush).
    var encodedFrames: [(meta: NativeFrameMeta, data: Data)] = []
    for idx in 0..<13 {
      let exp = expectation(description: "burst-enc-\(idx)")
      var out: VideoCompressor.Frame?
      compressor.encode(buffer, at: CMTime(value: Int64(idx), timescale: 60), key: idx == 0) { res in
        if case .success(let f?) = res { out = f }
        exp.fulfill()
      }
      wait(for: [exp], timeout: 3.0)
      let frame = try XCTUnwrap(out)
      let fid = UInt32(idx + 1)
      let meta = NativeFrameMeta(
        frameId: fid,
        refFrameId: idx == 0 ? 0 : fid - 1,
        width: 256,
        height: 144,
        codec: .h264,
        chroma: .yuv420,
        flags: idx == 0 ? NativeFrameFlags.key : 0
      )
      encodedFrames.append((meta: meta, data: try XCTUnwrap(frame.accessUnit())))
    }

    let allDecoded = expectation(description: "all 13 frames (IDR + 12-frame burst) decoded")
    var decodedDone = false
    let sink = CountingSink { count in
      if count == 13 && !decodedDone {
        decodedDone = true
        allDecoded.fulfill()
      }
    }
    let receiver = NativeDirectReceiver(frameSink: sink, smooth: true, preferH264: true)
    defer { receiver.stop() }

    let feedbackLock = NSLock()
    var feedbacks: [(frameId: UInt32, feedback: NativeDirectReceiver.DecodeFeedback)] = []
    receiver.onDecodeFeedbackForTesting = { fid, _, fb in
      feedbackLock.lock()
      feedbacks.append((frameId: fid, feedback: fb))
      feedbackLock.unlock()
    }

    // Hold `decodeQueue` on frame #1 so all 12 delta frames (#2..#13) pile into the mailbox in <0.1 ms,
    // reproducing `engine.rs` `while let Some(next) = reassembler.take_ready()`.
    let decodeStarted = DispatchSemaphore(value: 0)
    let releaseDecode = DispatchSemaphore(value: 0)
    receiver.beforeDecodeFrameForTesting = { meta in
      if meta.frameId == 1 {
        decodeStarted.signal()
        _ = releaseDecode.wait(timeout: .now() + 2.0)
      }
    }

    receiver.enqueueDecodeFrame(meta: encodedFrames[0].meta, data: encodedFrames[0].data, session: nil)
    XCTAssertEqual(decodeStarted.wait(timeout: .now() + 2.0), .success)

    for i in 1..<encodedFrames.count {
      receiver.enqueueDecodeFrame(meta: encodedFrames[i].meta, data: encodedFrames[i].data, session: nil)
    }
    releaseDecode.signal()

    wait(for: [allDecoded], timeout: 5.0)
    XCTAssertEqual(sink.total, 13, "All 12 burst deltas plus anchor IDR must decode cleanly")
    XCTAssertEqual(receiver.shedCount, 0, "12-frame take_ready() burst must NOT overflow 24-slot mailbox")

    feedbackLock.lock()
    let captured = feedbacks
    feedbackLock.unlock()
    XCTAssertEqual(captured.count, 13)
    XCTAssertTrue(
      captured.allSatisfy { $0.feedback == .ok },
      "12-frame burst must produce 0 recovery requests; got \(captured.filter { $0.feedback != .ok })"
    )
  }

  func testNativeDirectReceiverOverflowAndStaleAgeGuardUseSoftDiscontinuityAndPreserveFrontAnchor() throws {
    final class CountingSink: DesktopScreenFrameSink {
      private let lock = NSLock()
      private var count = 0
      private let onCount: (Int) -> Void
      init(onCount: @escaping (Int) -> Void) { self.onCount = onCount }
      func receive(_ picture: DesktopScreenFrame) { bump() }
      func receiveImmediate(_ picture: DesktopScreenFrame) { bump() }
      private func bump() {
        lock.lock()
        count += 1
        let next = count
        lock.unlock()
        onCount(next)
      }
      var total: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
      }
    }

    let compressor = try VideoCompressor(.init(
      width: 256,
      height: 144,
      fps: 60,
      bitrate: 2_000_000,
      ceiling: nil,
      lowLatency: true,
      longTermReferences: false,
      codec: kCMVideoCodecType_H264,
      chroma: .yuv420
    ))
    defer { compressor.finish() }

    var pb: CVPixelBuffer?
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 256, 144, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &pb),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pb)

    func encodeOne(idx: Int64, key: Bool) throws -> Data {
      let exp = expectation(description: "ovf-enc-\(idx)")
      var out: VideoCompressor.Frame?
      compressor.encode(buffer, at: CMTime(value: idx, timescale: 60), key: key) { res in
        if case .success(let f?) = res { out = f }
        exp.fulfill()
      }
      wait(for: [exp], timeout: 3.0)
      return try XCTUnwrap(try XCTUnwrap(out).accessUnit())
    }

    let idrData = try encodeOne(idx: 0, key: true)
    let deltaData = try encodeOne(idx: 1, key: false)

    // 1. Overflow (>24 queued deltas) + unread front IDR anchor preservation + soft discontinuity (never .error).
    let frontIdrDecoded = expectation(description: "preserved front IDR decoded after overflow")
    var frontIdrFulfilled = false
    let sink1 = CountingSink { count in
      if count == 2 && !frontIdrFulfilled {
        frontIdrFulfilled = true
        frontIdrDecoded.fulfill()
      }
    }
    let receiver1 = NativeDirectReceiver(frameSink: sink1, smooth: true, preferH264: true)
    defer { receiver1.stop() }

    let lock1 = NSLock()
    var feedbacks1: [(frameId: UInt32, feedback: NativeDirectReceiver.DecodeFeedback)] = []
    receiver1.onDecodeFeedbackForTesting = { fid, _, fb in
      lock1.lock()
      feedbacks1.append((frameId: fid, feedback: fb))
      lock1.unlock()
    }

    let block1Entered = DispatchSemaphore(value: 0)
    let block1Release = DispatchSemaphore(value: 0)
    receiver1.beforeDecodeFrameForTesting = { meta in
      if meta.frameId == 1 {
        block1Entered.signal()
        _ = block1Release.wait(timeout: .now() + 2.0)
      }
    }

    let idr1 = NativeFrameMeta(frameId: 1, refFrameId: 0, width: 256, height: 144, codec: .h264, chroma: .yuv420, flags: NativeFrameFlags.key)
    receiver1.enqueueDecodeFrame(meta: idr1, data: idrData, session: nil)
    XCTAssertEqual(block1Entered.wait(timeout: .now() + 2.0), .success)

    // Queue a newer IDR (#10) followed by 24 deltas (#11..#34): slot #25 (#34) triggers overflow,
    // which MUST shed stale deltas via `.discontinuity` while preserving unread front IDR #10!
    let idr10 = NativeFrameMeta(frameId: 10, refFrameId: 0, width: 256, height: 144, codec: .h264, chroma: .yuv420, flags: NativeFrameFlags.key)
    receiver1.enqueueDecodeFrame(meta: idr10, data: idrData, session: nil)
    for fid in UInt32(11)...UInt32(34) {
      let deltaMeta = NativeFrameMeta(frameId: fid, refFrameId: fid - 1, width: 256, height: 144, codec: .h264, chroma: .yuv420, flags: 0)
      receiver1.enqueueDecodeFrame(meta: deltaMeta, data: deltaData, session: nil)
    }
    block1Release.signal()
    wait(for: [frontIdrDecoded], timeout: 5.0)

    XCTAssertEqual(receiver1.shedCount, 1)
    lock1.lock()
    let fb1 = feedbacks1
    lock1.unlock()
    XCTAssertTrue(fb1.contains { $0.frameId == 34 && $0.feedback == .discontinuity }, "Overflow must report soft .discontinuity")
    XCTAssertTrue(fb1.contains { $0.frameId == 10 && $0.feedback == .ok }, "Unread front IDR anchor must NOT be evicted on overflow")
    XCTAssertFalse(fb1.contains { $0.feedback == .error }, "Mailbox overflow must NEVER report hard .error (RECOVERY_DECODE_ERR)")

    // 2. Stale-delta age guard (> 400 ms) tolerates 300 ms Wi-Fi pauses without shedding, sheds
    //    backed-up deltas past 400 ms via `.discontinuity` (never `.error`), and incoming
    //    independent frame supersedes stale queued deltas cleanly with 0 recovery requests.
    let supersedingIdrDecoded = expectation(description: "superseding IDR decoded after age shed")
    var supFulfilled = false
    let sink2 = CountingSink { count in
      if count == 2 && !supFulfilled {
        supFulfilled = true
        supersedingIdrDecoded.fulfill()
      }
    }
    let receiver2 = NativeDirectReceiver(frameSink: sink2, smooth: true, preferH264: true)
    defer { receiver2.stop() }

    let clockLock = NSLock()
    var fakeTime: Double = 100.0
    receiver2.nowUptime = {
      clockLock.lock()
      defer { clockLock.unlock() }
      return fakeTime
    }

    let lock2 = NSLock()
    var feedbacks2: [(frameId: UInt32, feedback: NativeDirectReceiver.DecodeFeedback)] = []
    receiver2.onDecodeFeedbackForTesting = { fid, _, fb in
      lock2.lock()
      feedbacks2.append((frameId: fid, feedback: fb))
      lock2.unlock()
    }

    let block2Entered = DispatchSemaphore(value: 0)
    let block2Release = DispatchSemaphore(value: 0)
    receiver2.beforeDecodeFrameForTesting = { meta in
      if meta.frameId == 1 {
        block2Entered.signal()
        _ = block2Release.wait(timeout: .now() + 2.0)
      }
    }

    receiver2.enqueueDecodeFrame(meta: idr1, data: idrData, session: nil)
    XCTAssertEqual(block2Entered.wait(timeout: .now() + 2.0), .success)

    // Enqueue delta #2 at t=100.0; a 300 ms Wi-Fi pause (t=100.30) must NOT shed under 400 ms guard.
    let d2 = NativeFrameMeta(frameId: 2, refFrameId: 1, width: 256, height: 144, codec: .h264, chroma: .yuv420, flags: 0)
    let d2b = NativeFrameMeta(frameId: 20, refFrameId: 2, width: 256, height: 144, codec: .h264, chroma: .yuv420, flags: 0)
    let d3 = NativeFrameMeta(frameId: 3, refFrameId: 20, width: 256, height: 144, codec: .h264, chroma: .yuv420, flags: 0)
    receiver2.enqueueDecodeFrame(meta: d2, data: deltaData, session: nil)
    clockLock.lock()
    fakeTime = 100.30
    clockLock.unlock()
    receiver2.enqueueDecodeFrame(meta: d2b, data: deltaData, session: nil)
    XCTAssertEqual(receiver2.shedCount, 0, "300 ms Wi-Fi pause must NOT trip the 400 ms stale-delta age guard")

    // Now advance virtual clock past 400 ms (t=100.42) and enqueue delta #3 -> age shed!
    clockLock.lock()
    fakeTime = 100.42
    clockLock.unlock()
    receiver2.enqueueDecodeFrame(meta: d3, data: deltaData, session: nil)
    XCTAssertEqual(receiver2.shedCount, 1, "Delta backlog older than 400 ms must trigger soft age shed")

    // Enqueue two more deltas (#4, #5) and then supersede them immediately with IDR #6 (0 extra sheds).
    let d4 = NativeFrameMeta(frameId: 4, refFrameId: 3, width: 256, height: 144, codec: .h264, chroma: .yuv420, flags: 0)
    let d5 = NativeFrameMeta(frameId: 5, refFrameId: 4, width: 256, height: 144, codec: .h264, chroma: .yuv420, flags: 0)
    let idr6 = NativeFrameMeta(frameId: 6, refFrameId: 0, width: 256, height: 144, codec: .h264, chroma: .yuv420, flags: NativeFrameFlags.key)
    receiver2.enqueueDecodeFrame(meta: d4, data: deltaData, session: nil)
    receiver2.enqueueDecodeFrame(meta: d5, data: deltaData, session: nil)
    receiver2.enqueueDecodeFrame(meta: idr6, data: idrData, session: nil)

    block2Release.signal()
    wait(for: [supersedingIdrDecoded], timeout: 5.0)

    XCTAssertEqual(receiver2.shedCount, 1, "Superseding IDR must not count as overflow shed")
    lock2.lock()
    let fb2 = feedbacks2
    lock2.unlock()
    XCTAssertTrue(fb2.contains { $0.frameId == 3 && $0.feedback == .discontinuity }, "Stale age shed must report .discontinuity")
    XCTAssertTrue(fb2.contains { $0.frameId == 6 && $0.feedback == .ok }, "Superseding IDR must decode immediately")
    XCTAssertFalse(fb2.contains { $0.frameId == 4 || $0.frameId == 5 }, "Superseded stale deltas must be dropped before decode")
    XCTAssertFalse(fb2.contains { $0.feedback == .error }, "Stale age shed must NEVER report hard .error")

    // 3. Dequeue-time stale-delta age guard (> 400 ms): deltas enqueued together in <1 ms that age
    //    past 400 ms while a prior frame stalls decode must shed cleanly via `.discontinuity` on dequeue
    //    instead of wasting VT decode time on a stale multi-frame backlog.
    let dequeueShedExp = expectation(description: "dequeue-time stale delta shed reported")
    var dequeueShedFulfilled = false
    let sink3 = CountingSink { _ in }
    let receiver3 = NativeDirectReceiver(frameSink: sink3, smooth: true, preferH264: true)
    defer { receiver3.stop() }

    let clockLock3 = NSLock()
    var fakeTime3: Double = 200.0
    receiver3.nowUptime = {
      clockLock3.lock()
      defer { clockLock3.unlock() }
      return fakeTime3
    }

    let lock3 = NSLock()
    var feedbacks3: [(frameId: UInt32, feedback: NativeDirectReceiver.DecodeFeedback)] = []
    receiver3.onDecodeFeedbackForTesting = { fid, _, fb in
      lock3.lock()
      feedbacks3.append((frameId: fid, feedback: fb))
      let hit = (fid == 4 && fb == .discontinuity)
      lock3.unlock()
      if hit && !dequeueShedFulfilled {
        dequeueShedFulfilled = true
        dequeueShedExp.fulfill()
      }
    }

    let block3Entered = DispatchSemaphore(value: 0)
    let block3Release = DispatchSemaphore(value: 0)
    receiver3.beforeDecodeFrameForTesting = { meta in
      if meta.frameId == 1 {
        block3Entered.signal()
        _ = block3Release.wait(timeout: .now() + 2.0)
      }
    }

    receiver3.enqueueDecodeFrame(meta: idr1, data: idrData, session: nil)
    XCTAssertEqual(block3Entered.wait(timeout: .now() + 2.0), .success)
    // All 3 deltas arrive together at t=200.0 (no enqueue-time overflow or age trigger).
    receiver3.enqueueDecodeFrame(meta: d2, data: deltaData, session: nil)
    receiver3.enqueueDecodeFrame(meta: d3, data: deltaData, session: nil)
    receiver3.enqueueDecodeFrame(meta: d4, data: deltaData, session: nil)
    XCTAssertEqual(receiver3.shedCount, 0)

    // Advance virtual clock past 400 ms before releasing frame #1 -> dequeue pops d2 with [d3, d4] behind it and sheds.
    clockLock3.lock()
    fakeTime3 = 200.45
    clockLock3.unlock()
    block3Release.signal()

    wait(for: [dequeueShedExp], timeout: 5.0)
    XCTAssertEqual(receiver3.shedCount, 1)
    lock3.lock()
    let fb3 = feedbacks3
    lock3.unlock()
    XCTAssertTrue(fb3.contains { $0.frameId == 1 && $0.feedback == .ok })
    XCTAssertTrue(fb3.contains { $0.frameId == 4 && $0.feedback == .discontinuity })
    XCTAssertFalse(fb3.contains { $0.feedback == .error }, "Dequeue-time age shed must NEVER report hard .error")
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
