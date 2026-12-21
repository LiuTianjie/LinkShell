import AppKit
import CoreGraphics
import CoreVideo
import Darwin
import Foundation
import XCTest
@testable import LinkShell
@testable import LinkShellScreen

final class LiveModuleTests: XCTestCase {

  // MARK: - 1. LiveBinaryPipe & 12B Big-Endian Framing

  func testLiveBinaryFrameRoundtripAndChunkedDecoding() throws {
    let audioMeta = LiveAudioHeader(sampleRate: 16_000, epoch: 7, channels: 1).encode()
    XCTAssertEqual(audioMeta.count, 8)
    XCTAssertEqual(LiveAudioHeader.decode(audioMeta), LiveAudioHeader(sampleRate: 16_000, epoch: 7, channels: 1))

    let frame1 = LiveBinaryFrame(
      kind: .videoFrame,
      flags: LiveBinaryFlags.videoIsROI | LiveBinaryFlags.videoIsSettleRefine,
      meta: Data("{\"reqId\":\"r1\"}".utf8),
      payload: Data([0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02])
    )
    let frame2 = LiveBinaryFrame(
      kind: .aiAudioFlush,
      flags: 0,
      meta: LiveAudioHeader(sampleRate: 24_000, epoch: 12, channels: 1).encode(),
      payload: Data()
    )
    let stream = try XCTUnwrap(frame1.encode()) + XCTUnwrap(frame2.encode())

    var decoder = LiveBinaryFrameDecoder()
    var decoded: [LiveBinaryFrame] = []
    // Feed in awkward byte-sized chunks to verify streaming reassembly.
    for i in stride(from: 0, to: stream.count, by: 5) {
      let end = min(i + 5, stream.count)
      decoded.append(contentsOf: try decoder.append(Data(stream[i..<end])))
    }
    XCTAssertEqual(decoded, [frame1, frame2])
  }

  func testLiveBinaryFrameRejectsInvalidVersionAndOversizedBounds() {
    var badVersion = Data(repeating: 0, count: LiveBinaryFrame.headerBytes)
    badVersion[0] = 99
    badVersion[1] = LiveBinaryKind.videoFrame.rawValue
    var decoder = LiveBinaryFrameDecoder()
    XCTAssertThrowsError(try decoder.append(badVersion))

    let tooBigMeta = LiveBinaryFrame(
      kind: .videoFrame,
      meta: Data(count: LiveBinaryFrame.maxMetaBytes + 1),
      payload: Data()
    )
    XCTAssertNil(tooBigMeta.encode())
  }

  func testLiveBinaryPipeUnixSocketDualPriorityDelivery() throws {
    var fds: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
    let clientPipe = LiveBinaryPipe(fileDescriptor: fds[0])
    let hostFD = fds[1]
    defer {
      clientPipe.close()
      Darwin.close(hostFD)
    }

    // Queue video first, then AX, then ROI, then mic BEFORE starting writer so priority order is deterministic.
    clientPipe.sendVideoFrame(jpeg: Data([1]), meta: ["seq": 1], isSettleRefine: false)
    clientPipe.sendVideoFrame(jpeg: Data([2]), meta: ["seq": 2], isSettleRefine: true) // overwrites seq 1
    clientPipe.sendROIFrame(jpeg: Data([9]), meta: ["reqId": "roi1"])
    clientPipe.sendMicUplink(pcm16: Data([0x10, 0x00]), sampleRate: 16_000, seq: 3, voiceActive: true)
    let stats = clientPipe.stats()
    XCTAssertEqual(stats.droppedVideo, 1)

    let exp = expectation(description: "received all prioritized frames")
    var received: [LiveBinaryFrame] = []
    Thread.detachNewThread {
      var dec = LiveBinaryFrameDecoder()
      var buf = [UInt8](repeating: 0, count: 4096)
      while received.count < 3 {
        let n = Darwin.read(hostFD, &buf, buf.count)
        if n <= 0 { break }
        if let frames = try? dec.append(Data(bytes: buf, count: n)) {
          received.append(contentsOf: frames)
        }
      }
      exp.fulfill()
    }
    clientPipe.start()
    wait(for: [exp], timeout: 2.0)

    XCTAssertEqual(received.count, 3)
    XCTAssertEqual(received[0].kind, .micUplink)
    XCTAssertEqual(received[1].kind, .videoFrame)
    XCTAssertEqual(received[1].flags & LiveBinaryFlags.videoIsROI, LiveBinaryFlags.videoIsROI)
    XCTAssertEqual(received[2].kind, .videoFrame)
    XCTAssertEqual(received[2].payload, Data([2]))
    XCTAssertEqual(received[2].flags & LiveBinaryFlags.videoIsSettleRefine, LiveBinaryFlags.videoIsSettleRefine)
  }

  // MARK: - 2. CaptureExclusionRegistry Multi-Bucket Union

  func testCaptureExclusionRegistryMergesBucketsWithoutOverwriting() {
    let center = NotificationCenter()
    let registry = CaptureExclusionRegistry(notificationCenter: center)
    var changes = 0
    let obs = center.addObserver(forName: CaptureExclusionRegistry.didChangeNotification, object: registry, queue: nil) { _ in
      changes += 1
    }
    defer { center.removeObserver(obs) }

    registry.set([101, 102], for: CaptureExclusionRegistry.privacyCurtainBucket)
    registry.set([201], for: CaptureExclusionRegistry.liveOverlayBucket)
    XCTAssertEqual(registry.allWindowIDs(), [101, 102, 201])
    XCTAssertEqual(changes, 2)

    // Setting identical IDs should not emit a duplicate notification.
    registry.set([201], for: CaptureExclusionRegistry.liveOverlayBucket)
    XCTAssertEqual(changes, 2)

    // Clearing one bucket preserves the other.
    registry.clear(bucket: CaptureExclusionRegistry.privacyCurtainBucket)
    XCTAssertEqual(registry.allWindowIDs(), [201])
    XCTAssertEqual(changes, 3)
  }

  // MARK: - 3. AXCore Normalization, Hashing & Sparse Heuristic

  func testAXCoreNormalizesMixedDPIAndNegativeMultiMonitorCoordinates() {
    // Secondary display positioned to the left of main display (negative origin, e.g. 3024x1964 @2x -> 1512x982 pts).
    let leftDisplay = CGRect(x: -1512, y: -200, width: 1512, height: 982)
    let elementRect = CGRect(x: -1134, y: 45.5, width: 378, height: 98.2)
    let norm = AXCore.normalizeRect(elementRect, in: leftDisplay)
    XCTAssertEqual(norm, [0.25, 0.25, 0.25, 0.1])

    // Verified center normalization for AXPress -> physical click fallback.
    let center = AXCore.normalizeCenter(of: elementRect, in: leftDisplay)
    XCTAssertNotNil(center)
    XCTAssertEqual(center?.x ?? -1, 0.375, accuracy: 0.001)
    XCTAssertEqual(center?.y ?? -1, 0.30, accuracy: 0.001)

    // Element completely outside the display is culled.
    XCTAssertNil(AXCore.normalizeRect(CGRect(x: 100, y: 100, width: 50, height: 50), in: leftDisplay))
    XCTAssertNil(AXCore.normalizeCenter(of: CGRect(x: 100, y: 100, width: 50, height: 50), in: leftDisplay))
  }

  func testLiveSessionResolveDisplayDisambiguatesScreenIndexFromCGDirectDisplayID() {
    let builtIn = Display(id: 1, bounds: CGRect(x: -1512, y: 0, width: 1512, height: 982), pixelWidth: 3024, pixelHeight: 1964)
    let external2K = Display(id: 4, bounds: CGRect(x: 0, y: 0, width: 2560, height: 1440), pixelWidth: 2560, pixelHeight: 1440)
    let displays = [builtIn, external2K]

    // Mobile sends 0-based index "1" while watching external2K (id=4): MUST resolve to external2K, NOT builtIn (id=1)!
    XCTAssertEqual(LiveSession.resolveDisplay(spec: "1", fallback: external2K, displays: displays).id, 4)
    XCTAssertEqual(LiveSession.resolveDisplay(spec: "1", fallback: nil, displays: displays).id, 4)
    // Exact CGDirectDisplayID "4" still resolves to external2K.
    XCTAssertEqual(LiveSession.resolveDisplay(spec: "4", fallback: external2K, displays: displays).id, 4)
    // Index "0" resolves to builtIn (id=1).
    XCTAssertEqual(LiveSession.resolveDisplay(spec: "0", fallback: external2K, displays: displays).id, 1)
    // Omitted/"main" follows the active captured stream display.
    XCTAssertEqual(LiveSession.resolveDisplay(spec: nil, fallback: external2K, displays: displays).id, 4)
    XCTAssertEqual(LiveSession.resolveDisplay(spec: "main", fallback: external2K, displays: displays).id, 4)
  }

  func testAXCoreSecureElementAndHashQuantizationAndSparseHeuristic() {
    XCTAssertTrue(AXCore.isSecureElement(role: "AXSecureTextField", subrole: nil))
    XCTAssertTrue(AXCore.isSecureElement(role: "AXTextField", subrole: "AXSecureTextField"))
    XCTAssertFalse(AXCore.isSecureElement(role: "AXTextField", subrole: "AXSearchField"))
    XCTAssertEqual(AXCore.shortRole(role: "AXTextField", subrole: "AXSearchField"), "search")
    XCTAssertEqual(AXCore.shortRole(role: "AXRadioButton", subrole: "AXTabButton"), "tab")

    // Small sub-0.002 jitter produces identical FNV-1a 64-bit hash.
    let e1 = LiveAxElement(id: "e1", r: "btn", t: "Run", v: nil, b: [0.1000, 0.2000, 0.08, 0.04], ax: ["press"], f: nil, dis: nil)
    let e2 = LiveAxElement(id: "e1", r: "btn", t: "Run", v: nil, b: [0.1005, 0.2004, 0.08, 0.04], ax: ["press"], f: nil, dis: nil)
    let h1 = AXCore.computeSnapshotHash(frontBundle: "com.apple.Terminal", frontTitle: "Terminal", windowRect: [0, 0, 1, 1], sparse: false, elements: [e1])
    let h2 = AXCore.computeSnapshotHash(frontBundle: "com.apple.Terminal", frontTitle: "Terminal", windowRect: [0, 0, 1, 1], sparse: false, elements: [e2])
    XCTAssertEqual(h1.count, 16)
    XCTAssertEqual(h1, h2)

    // Chrome with only tab/address-bar chrome buttons (<4 content interactive elements) is flagged sparse.
    let chromeBar: [LiveAxElement] = (0..<6).map { i in
      LiveAxElement(id: "e\(i + 1)", r: "btn", t: "Tab \(i)", v: nil, b: [Double(i) * 0.1, 0.02, 0.08, 0.03], ax: ["press"], f: nil, dis: nil)
    }
    XCTAssertTrue(AXCore.computeSparse(bundleId: "com.google.Chrome", windowRect: [0, 0, 1, 1], elements: chromeBar))

    let contentButtons: [LiveAxElement] = (0..<5).map { i in
      LiveAxElement(id: "e\(i + 1)", r: "btn", t: "Item \(i)", v: nil, b: [0.1, 0.25 + Double(i) * 0.1, 0.1, 0.05], ax: ["press"], f: nil, dis: nil)
    }
    XCTAssertFalse(AXCore.computeSparse(bundleId: "com.google.Chrome", windowRect: [0, 0, 1, 1], elements: contentButtons))
  }

  // MARK: - 4. InputArbiter (LSAI tag, deadzone, echo filter, double-Esc, fence, remote preemption)

  func testInputArbiterTagDeadzoneEchoAndDoubleEsc() {
    XCTAssertEqual(InputArbiter.aiEventTag, 0x4C53_4149)

    let arbiter = InputArbiter(mode: .copilot, fence: .full)

    // Idle copilot (not actively executing AI input): casual mouse moves, clicks, and typing must
    // NEVER trigger local_mouse / local_key barge-in storms.
    XCTAssertNil(arbiter.processEvent(type: .mouseMoved, userData: 0, location: CGPoint(x: 10, y: 10), keyCode: 0, isAutorepeat: false, now: 0.5))
    XCTAssertNil(arbiter.processEvent(type: .mouseMoved, userData: 0, location: CGPoint(x: 200, y: 200), keyCode: 0, isAutorepeat: false, now: 0.6))
    XCTAssertNil(arbiter.processEvent(type: .leftMouseDown, userData: 0, location: CGPoint(x: 200, y: 200), keyCode: 0, isAutorepeat: false, now: 0.7))
    XCTAssertNil(arbiter.processEvent(type: .keyDown, userData: 0, location: .zero, keyCode: 0, isAutorepeat: false, now: 0.8))
    XCTAssertEqual(arbiter.currentEpoch, 0)

    // While AI is actively executing:
    arbiter.setAiExecuting(true)
    // Synthetic AI & remote-human events must never self-preempt.
    XCTAssertNil(arbiter.processEvent(type: .leftMouseDown, userData: InputArbiter.aiEventTag, location: .zero, keyCode: 0, isAutorepeat: false, now: 1.0))
    XCTAssertNil(arbiter.processEvent(type: .keyDown, userData: InputArbiter.remoteHumanTag, location: .zero, keyCode: 36, isAutorepeat: false, now: 1.0))
    XCTAssertEqual(arbiter.currentEpoch, 0)

    // AI echo within 15ms and 2.5pt is filtered out.
    arbiter.recordAiPointerLocation(CGPoint(x: 100, y: 100))
    XCTAssertNil(arbiter.processEvent(type: .mouseMoved, userData: 0, location: CGPoint(x: 101, y: 101), keyCode: 0, isAutorepeat: false))

    // Micro jitter (<12pt within 250ms) stays quiet; intentional >=12pt move preempts ONCE and
    // clears `_aiExecuting` so continued mouse motion doesn't spam duplicate barge-ins.
    XCTAssertNil(arbiter.processEvent(type: .mouseMoved, userData: 0, location: CGPoint(x: 300, y: 300), keyCode: 0, isAutorepeat: false, now: 10.0))
    XCTAssertNil(arbiter.processEvent(type: .mouseMoved, userData: 0, location: CGPoint(x: 306, y: 304), keyCode: 0, isAutorepeat: false, now: 10.05))
    let moveHit = arbiter.processEvent(type: .mouseMoved, userData: 0, location: CGPoint(x: 315, y: 300), keyCode: 0, isAutorepeat: false, now: 10.10)
    XCTAssertEqual(moveHit?.reason, .localMouse)
    XCTAssertEqual(moveHit?.epoch, 1)
    XCTAssertNil(arbiter.processEvent(type: .mouseMoved, userData: 0, location: CGPoint(x: 420, y: 300), keyCode: 0, isAutorepeat: false, now: 10.12))

    // Single Esc while AI is executing triggers localKey; second Esc within 350ms escalates to emergencyStop
    // even after `_aiExecuting` cleared.
    arbiter.setAiExecuting(true)
    let firstEsc = arbiter.processEvent(type: .keyDown, userData: 0, location: .zero, keyCode: 53, isAutorepeat: false, now: 20.1)
    XCTAssertEqual(firstEsc?.reason, .localKey)
    let stopHit = arbiter.processEvent(type: .keyDown, userData: 0, location: .zero, keyCode: 53, isAutorepeat: false, now: 20.25)
    XCTAssertEqual(stopHit?.reason, .emergencyStop)
    XCTAssertEqual(arbiter.mode, .tutor)

    // Double-Esc ALWAYS triggers emergencyStop even when idle (`_aiExecuting == false`).
    arbiter.mode = .copilot
    XCTAssertNil(arbiter.processEvent(type: .keyDown, userData: 0, location: .zero, keyCode: 53, isAutorepeat: false, now: 25.0))
    let idleStop = arbiter.processEvent(type: .keyDown, userData: 0, location: .zero, keyCode: 53, isAutorepeat: false, now: 25.2)
    XCTAssertEqual(idleStop?.reason, .emergencyStop)
    XCTAssertEqual(arbiter.mode, .tutor)

    // Autorepeated Esc in tutor mode must never trigger emergencyStop.
    XCTAssertNil(arbiter.processEvent(type: .keyDown, userData: 0, location: .zero, keyCode: 53, isAutorepeat: true, now: 30.0))
    XCTAssertNil(arbiter.processEvent(type: .keyDown, userData: 0, location: .zero, keyCode: 53, isAutorepeat: true, now: 30.1))

    // Host barge-in sync advances epoch and clears `_aiExecuting` cleanly.
    arbiter.mode = .copilot
    arbiter.setAiExecuting(true)
    arbiter.syncFromHostBargeIn(epoch: 42, isEmergency: false)
    XCTAssertEqual(arbiter.currentEpoch, 42)
    XCTAssertNil(arbiter.processEvent(type: .leftMouseDown, userData: 0, location: .zero, keyCode: 0, isAutorepeat: false, now: 31.0))

    // Remote emergency stop always bumps epoch even in tutor mode.
    let before = arbiter.currentEpoch
    var observed: (Int, LiveBargeInReason)?
    arbiter.onBargeIn = { observed = ($0, $1) }
    arbiter.preemptByRemoteInput(reason: .emergencyStop)
    XCTAssertEqual(observed?.0, before + 1)
    XCTAssertEqual(observed?.1, .emergencyStop)
  }

  func testSpatialFenceAndKeyNormalizer() {
    let appFence = LiveFence(kind: .apps, bundleIds: ["com.apple.Safari"])
    XCTAssertTrue(LiveSpatialFence.allows(fence: appFence, displayID: 1, targetDisplayID: 1, bundleId: "com.apple.Safari"))
    XCTAssertFalse(LiveSpatialFence.allows(fence: appFence, displayID: 1, targetDisplayID: 1, bundleId: "com.apple.Terminal"))

    let displayFence = LiveFence(kind: .display, displayId: "42")
    XCTAssertTrue(LiveSpatialFence.allows(fence: displayFence, displayID: 42, targetDisplayID: 1, bundleId: nil))
    XCTAssertFalse(LiveSpatialFence.allows(fence: displayFence, displayID: 7, targetDisplayID: 1, bundleId: nil))

    XCTAssertEqual(LiveKeyNormalizer.normalizeKey("Return"), "return")
    XCTAssertEqual(LiveKeyNormalizer.normalizeKey("ArrowLeft"), "left")
    XCTAssertEqual(LiveKeyNormalizer.normalizeMods(["meta", "shift"]), ["cmd", "shift"])
  }

  // MARK: - 5. LivePrivacyGuard Pure Evaluation

  func testLivePrivacyGuardPrioritizesReasonsAccurately() {
    XCTAssertNil(LivePrivacyGuard.evaluate(LivePrivacySnapshot(
      screenLocked: false,
      secureEventInput: false,
      frontBundleId: "com.apple.Safari",
      focusedElementIsSecure: false,
      visibleSensitiveWindowBundle: nil
    )))
    XCTAssertEqual(LivePrivacyGuard.evaluate(LivePrivacySnapshot(
      screenLocked: true,
      secureEventInput: true,
      frontBundleId: "com.1password.1password",
      focusedElementIsSecure: true,
      visibleSensitiveWindowBundle: "com.apple.SecurityAgent"
    )), .screenLocked)
    XCTAssertEqual(LivePrivacyGuard.evaluate(LivePrivacySnapshot(
      screenLocked: false,
      secureEventInput: true,
      frontBundleId: "com.apple.Terminal",
      focusedElementIsSecure: false,
      visibleSensitiveWindowBundle: nil
    )), .secureInput)
    XCTAssertEqual(LivePrivacyGuard.evaluate(LivePrivacySnapshot(
      screenLocked: false,
      secureEventInput: false,
      frontBundleId: "com.apple.Safari",
      focusedElementIsSecure: false,
      visibleSensitiveWindowBundle: "com.apple.SecurityAgent"
    )), .passwordApp)
    XCTAssertEqual(LivePrivacyGuard.evaluate(LivePrivacySnapshot(
      screenLocked: false,
      secureEventInput: false,
      frontBundleId: "com.apple.Safari",
      focusedElementIsSecure: true,
      visibleSensitiveWindowBundle: nil
    )), .secureField)
  }

  // MARK: - 6. LiveCursorSpring & DesktopLiveOverlayLayer Epoch Guard

  func testLiveCursorSpringConvergesWithoutOvershoot() {
    var spring = LiveCursorSpring(x: 0.0, y: 0.0, omega: 28.0)
    spring.setTarget(x: 0.8, y: 0.6)
    var maxX = 0.0
    var maxY = 0.0
    for _ in 0..<60 {
      _ = spring.step(dt: 1.0 / 120.0)
      maxX = max(maxX, spring.x)
      maxY = max(maxY, spring.y)
    }
    XCTAssertLessThanOrEqual(maxX, 0.8001)
    XCTAssertLessThanOrEqual(maxY, 0.6001)
    XCTAssertEqual(spring.x, 0.8, accuracy: 0.002)
    XCTAssertEqual(spring.y, 0.6, accuracy: 0.002)
  }

  func testDesktopLiveOverlayLayerIgnoresStaleEpochAfterBargeIn() {
    let layer = DesktopLiveOverlayLayer()
    layer.setStageRect(CGRect(x: 0, y: 0, width: 1000, height: 600))
    layer.apply([
      "epoch": 2,
      "seq": 10,
      "items": [["k": "box", "id": "b1", "r": [0.1, 0.1, 0.2, 0.1], "c": "accent"]],
    ])
    XCTAssertEqual(layer.opacity, 1.0)
    layer.optimisticBargeIn() // localEpoch becomes 3, opacity dimmed to 0.15
    XCTAssertEqual(layer.opacity, 0.15, accuracy: 0.001)

    // Stale packet from epoch 2 must NOT restore opacity.
    layer.apply([
      "epoch": 2,
      "seq": 11,
      "items": [["k": "box", "id": "b1", "r": [0.2, 0.2, 0.2, 0.1], "c": "warn"]],
    ])
    XCTAssertEqual(layer.opacity, 0.15, accuracy: 0.001)

    // Fresh packet from epoch 3 restores full opacity.
    layer.apply([
      "epoch": 3,
      "seq": 1,
      "items": [["k": "cursor", "x": 0.5, "y": 0.5, "s": "move"]],
    ])
    XCTAssertEqual(layer.opacity, 1.0, accuracy: 0.001)
  }

  func testDesktopLiveOverlayLayerPreservesSketchesWithoutFlickerAndParsesRichColors() {
    let parsed = LiveOverlayElement.parse([
      "k": "path",
      "id": "cat-body",
      "pts": [[0.2, 0.3], [0.5, 0.3], [0.5, 0.6]],
      "c": "warn",
      "hex": "#ff8c2a",
      "closed": true,
      "fill": true,
      "fillOpacity": 0.85,
      "w": 4.0,
      "ttl": 15_000,
    ])
    guard case let .path(id, pts, _, hex, closed, fill, fillOpacity, width, _, _) = parsed else {
      return XCTFail("Expected .path element")
    }
    XCTAssertEqual(id, "cat-body")
    XCTAssertEqual(pts.count, 3)
    XCTAssertEqual(hex, "#ff8c2a")
    XCTAssertTrue(closed)
    XCTAssertTrue(fill)
    XCTAssertEqual(fillOpacity, 0.85, accuracy: 0.001)
    XCTAssertEqual(width, 4.0, accuracy: 0.001)
    XCTAssertNotNil(LiveOverlayPalette.parseHex("#ff8c2a"))
    XCTAssertNil(LiveOverlayPalette.parseHex("not-hex"))

    // Applying cursor + ripple updates must preserve the exact CAShapeLayer instance for the sketch (zero flicker).
    let layer = DesktopLiveOverlayLayer()
    layer.setStageRect(CGRect(x: 0, y: 0, width: 1280, height: 720))
    layer.apply([
      "epoch": 1,
      "seq": 1,
      "items": [[
        "k": "path",
        "id": "sketch-1",
        "pts": [[0.2, 0.2], [0.4, 0.4], [0.6, 0.2]],
        "c": "warn",
        "hex": "#ff8c2a",
        "closed": true,
        "fill": true,
        "fillOpacity": 0.85,
      ]],
    ])
    let shapesLayer = layer.sublayers?.first
    let initialSketchSublayer = shapesLayer?.sublayers?.first
    XCTAssertNotNil(initialSketchSublayer)

    layer.apply([
      "epoch": 1,
      "seq": 2,
      "items": [
        ["k": "cursor", "x": 0.45, "y": 0.35, "s": "click"],
        ["k": "ripple", "id": "r1", "x": 0.45, "y": 0.35, "c": "accent"],
      ],
    ])
    let afterCursorSublayer = shapesLayer?.sublayers?.first
    XCTAssertTrue(initialSketchSublayer === afterCursorSublayer, "Cursor and ripple updates must NEVER recreate or flicker sketch sublayers")
  }

  // MARK: - 7. Virtual Display Product ID Partition

  func testVirtualDisplayProductIDPartition() {
    XCTAssertEqual(FusionProtocol.virtualDisplayKind(vendor: 0x4C53, model: 0x4601), .fusion)
    XCTAssertEqual(FusionProtocol.virtualDisplayKind(vendor: 0x4C53, model: 0x4700), .screenMatch)
    XCTAssertEqual(FusionProtocol.virtualDisplayKind(vendor: 0x4C53, model: 0x4800), .live)
    XCTAssertNil(FusionProtocol.virtualDisplayKind(vendor: 0x1234, model: 0x4800))
  }

  // MARK: - 8. LiveAudioBridge DSP Roundtrip

  func testLiveAudioBridgePCM16AndResamplingRoundtrip() {
    let tone = (0..<960).map { i -> Float in
      sin(Float(i) * 2.0 * .pi * 440.0 / 48_000.0) * 0.5
    }
    let down16 = LiveAudioBridge.downsampleFrom48k(tone, toRate: 16_000)
    XCTAssertEqual(down16.count, 320)

    let pcm = LiveAudioBridge.floatToPCM16LE(down16)
    XCTAssertEqual(pcm.count, 640)
    let back = LiveAudioBridge.pcm16LEToFloatMono(pcm, channels: 1)
    XCTAssertEqual(back.count, 320)
    XCTAssertEqual(back[50], down16[50], accuracy: 0.001)

    let pipeFDs: [Int32] = [0, 0]
    var fds = pipeFDs
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
    let pipe = LiveBinaryPipe(fileDescriptor: fds[0])
    defer {
      pipe.close()
      Darwin.close(fds[1])
    }
    let bridge = LiveAudioBridge(pipe: pipe, targetSampleRate: 16_000)
    let up48 = bridge.upsampleTo48k(back, fromRate: 16_000)
    XCTAssertEqual(up48.count, 960)
    XCTAssertTrue(up48.allSatisfy { $0.isFinite && $0 >= -1.0 && $0 <= 1.0 })

    // 24 kHz -> 48 kHz Catmull-Rom upsampling preserves continuous chunk boundaries.
    let tone24 = (0..<480).map { i -> Float in
      sin(Float(i) * 2.0 * .pi * 440.0 / 24_000.0) * 0.5
    }
    let chunkA = bridge.upsampleTo48k(Array(tone24[0..<240]), fromRate: 24_000)
    let chunkB = bridge.upsampleTo48k(Array(tone24[240..<480]), fromRate: 24_000)
    XCTAssertEqual(chunkA.count, 480)
    XCTAssertEqual(chunkB.count, 480)
    XCTAssertLessThan(abs(chunkB[0] - chunkA[chunkA.count - 1]), 0.12)

    // Modular UInt16 epoch ordering wraps cleanly across 65535 -> 0.
    XCTAssertTrue(LiveAudioBridge.isEpochNewer(0, than: 65535))
    XCTAssertTrue(LiveAudioBridge.isEpochAtLeast(0, min: 65535))
    XCTAssertFalse(LiveAudioBridge.isEpochNewer(65535, than: 0))
  }

  func testLiveAudioBridgeFlushBlocksStaleEpochAndTeardownNeverCrashes() throws {
    var fds: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
    let pipe = LiveBinaryPipe(fileDescriptor: fds[0])
    defer {
      pipe.close()
      Darwin.close(fds[1])
    }

    let bridge = LiveAudioBridge(pipe: pipe, targetSampleRate: 16_000)
    let flushExp = expectation(description: "received flush epoch")
    var flushedEpoch: UInt16 = 0
    var emittedCount = 0
    let countLock = NSLock()
    bridge.onDownlinkPacket = { _ in
      countLock.lock()
      emittedCount += 1
      countLock.unlock()
    }
    bridge.onAudioFlush = { ep in
      flushedEpoch = ep
      flushExp.fulfill()
    }

    // Flush to epoch 5 first, then feed stale epoch 4 audio (must be dropped completely).
    let flushFrame = LiveBinaryFrame(
      kind: .aiAudioFlush,
      meta: LiveAudioHeader(sampleRate: 24_000, epoch: 5, channels: 1).encode(),
      payload: Data()
    )
    let staleAudio = LiveBinaryFrame(
      kind: .aiAudio,
      meta: LiveAudioHeader(sampleRate: 24_000, epoch: 4, channels: 1).encode(),
      payload: Data(repeating: 0x20, count: 4800)
    )
    bridge.handleHostFrame(flushFrame)
    bridge.handleHostFrame(staleAudio)
    wait(for: [flushExp], timeout: 2.0)
    XCTAssertEqual(flushedEpoch, 5)
    usleep(30_000)
    countLock.lock()
    let staleEmitted = emittedCount
    countLock.unlock()
    XCTAssertEqual(staleEmitted, 0, "Stale pre-flush audio epoch must never be encoded or emitted")

    // Verify LivePerceptionTap + LiveOverlayWindow + LivePrivacyGuard deinit never traps (`objc_initWeak`).
    autoreleasepool {
      let guardObj = LivePrivacyGuard()
      let tap = LivePerceptionTap(displayID: CGMainDisplayID(), pipe: pipe, privacyGuard: guardObj)
      tap.stop()
      let overlay = LiveOverlayWindow(displayID: CGMainDisplayID())
      overlay.close()
    }
  }

  // MARK: - 9. NativeCompactInput Live Barge-In Roundtrip

  func testNativeCompactInputLiveBargeInRoundtrip() {
    let packed = NativeCompactInput.packLiveBargeIn(reason: .emergencyStop)
    XCTAssertEqual(packed.kind, 10)
    XCTAssertEqual(packed.payload, Data([2]))
    let ev = NativeReliableInputEvent(generation: 99, seq: 1, kind: packed.kind, payload: packed.payload)
    XCTAssertEqual(NativeCompactInput.unpackLiveBargeIn(event: ev), .emergencyStop)
  }

  // MARK: - 10. LivePixelDiff (64x64 Luma Patch Sampling & Mean Abs Diff)

  func testLivePixelDiffMeanAbsDiffAndThreshold() {
    let base = [UInt8](repeating: 100, count: 256)
    let identical = [UInt8](repeating: 100, count: 256)
    let subtle = [UInt8](repeating: 103, count: 256) // diff = 3.0 < 3.5
    let changed = [UInt8](repeating: 104, count: 256) // diff = 4.0 >= 3.5

    XCTAssertEqual(LivePixelDiff.meanAbsDiff(base, identical), 0.0, accuracy: 0.001)
    XCTAssertFalse(LivePixelDiff.didChange(base, identical))
    XCTAssertEqual(LivePixelDiff.meanAbsDiff(base, subtle), 3.0, accuracy: 0.001)
    XCTAssertFalse(LivePixelDiff.didChange(base, subtle))
    XCTAssertEqual(LivePixelDiff.meanAbsDiff(base, changed), 4.0, accuracy: 0.001)
    XCTAssertTrue(LivePixelDiff.didChange(base, changed))
    XCTAssertEqual(LivePixelDiff.meanAbsDiff([], base), 0.0)
    XCTAssertEqual(LivePixelDiff.meanAbsDiff([1, 2], [1]), 0.0)
  }

  func testLivePixelDiffSamplesBGRAAndNV12PixelBuffersWithEdgeClamping() throws {
    // 1. 32BGRA buffer: left half dark (luma ~20), right half bright (luma ~220).
    let bgra = try makeSyntheticBGRABuffer(width: 128, height: 128) { x, _, ptr in
      let v: UInt8 = x < 64 ? 20 : 220
      ptr[0] = v; ptr[1] = v; ptr[2] = v; ptr[3] = 255
    }
    let leftPatch = try XCTUnwrap(LivePixelDiff.sampleLumaPatch64(from: bgra, atNormalizedPoint: CGPoint(x: 0.0, y: 0.0)))
    let rightPatch = try XCTUnwrap(LivePixelDiff.sampleLumaPatch64(from: bgra, atNormalizedPoint: CGPoint(x: 1.0, y: 1.0)))
    XCTAssertEqual(leftPatch.count, 256)
    XCTAssertEqual(rightPatch.count, 256)
    XCTAssertEqual(Double(leftPatch[0]), 20.0, accuracy: 2.0)
    XCTAssertEqual(Double(rightPatch[0]), 220.0, accuracy: 2.0)
    XCTAssertGreaterThan(LivePixelDiff.meanAbsDiff(leftPatch, rightPatch), 190.0)
    XCTAssertTrue(LivePixelDiff.didChange(leftPatch, rightPatch))

    // 2. 420YpCbCr8BiPlanarVideoRange buffer: video-range Y=16 -> 0, Y=235 -> 255.
    let nv12Dark = try makeSyntheticNV12Buffer(width: 128, height: 128, yValue: 40)
    let nv12Bright = try makeSyntheticNV12Buffer(width: 128, height: 128, yValue: 180)
    let pDark = try XCTUnwrap(LivePixelDiff.sampleLumaPatch64(from: nv12Dark, atNormalizedPoint: CGPoint(x: 0.5, y: 0.5)))
    let pBright = try XCTUnwrap(LivePixelDiff.sampleLumaPatch64(from: nv12Bright, atNormalizedPoint: CGPoint(x: 0.5, y: 0.5)))
    XCTAssertEqual(pDark.count, 256)
    XCTAssertGreaterThan(LivePixelDiff.meanAbsDiff(pDark, pBright), 150.0)
    XCTAssertTrue(LivePixelDiff.didChange(pDark, pBright))
  }

  func testLivePerceptionTapBandwidthCapsAndSomAnnotator() throws {
    XCTAssertEqual(LivePerceptionTap.maxRegularWidth, 1600)
    XCTAssertEqual(LivePerceptionTap.maxROIWidth, 896)
    XCTAssertEqual(LivePerceptionTap.maxJPEGBytes, 450 * 1024)
    XCTAssertEqual(LivePerceptionTap.maxROIJPEGBytes, 180 * 1024)
    XCTAssertEqual(LivePerceptionTap.regularMinInterval, 0.45, accuracy: 0.001)

    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    let ctx = try XCTUnwrap(CGContext(
      data: nil,
      width: 320,
      height: 180,
      bitsPerComponent: 8,
      bytesPerRow: 0,
      space: cs,
      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    ))
    ctx.setFillColor(CGColor(colorSpace: cs, components: [0.2, 0.2, 0.2, 1.0])!)
    ctx.fill(CGRect(x: 0, y: 0, width: 320, height: 180))
    let blank = try XCTUnwrap(ctx.makeImage())

    let el = LiveAxElement(id: "e1", r: "btn", t: "Send", v: nil, b: [0.4, 0.4, 0.2, 0.15], ax: ["press"], f: nil, dis: nil)
    let annotated = LiveSomAnnotator.annotate(cgImage: blank, crop: CGRect(x: 0, y: 0, width: 1, height: 1), axElements: [el])
    XCTAssertEqual(annotated.width, 320)
    XCTAssertEqual(annotated.height, 180)
    let annotatedData = try XCTUnwrap(annotated.dataProvider?.data as Data?)
    let blankData = try XCTUnwrap(blank.dataProvider?.data as Data?)
    XCTAssertNotEqual(annotatedData, blankData, "Model-only SoM ruler & [e1] badge should modify AI JPEG pixels")

    // Skydive-clean vision mode (`drawElementBadges: false`) omits `[e1]` badge boxes so tiny icons stay unoccluded.
    let cleanNoBadges = LiveSomAnnotator.annotate(
      cgImage: blank,
      crop: CGRect(x: 0, y: 0, width: 1, height: 1),
      axElements: [el],
      drawElementBadges: false
    )
    let cleanData = try XCTUnwrap(cleanNoBadges.dataProvider?.data as Data?)
    XCTAssertNotEqual(cleanData, annotatedData, "drawElementBadges=false must omit [e1] stickers over UI controls")
  }

  // MARK: - 11. LiveSvgSanitizer Defense-in-Depth & Stroke-by-Stroke HTML

  func testLiveSvgSanitizerBlocksXSSExternalURLsAndInjectsStaggeredDrawIn() throws {
    let hostile = """
    <?xml version="1.0"?>
    <!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" onload="alert(1)" ONCLICK='evil()'>
      <defs>
        <linearGradient id="catGrad"><stop offset="0%" stop-color="#ff9f43"/><stop offset="100%" stop-color="#ee5253"/></linearGradient>
      </defs>
      <style>@import url("https://evil.example/x.css"); .a { fill: url(#catGrad); background: url(https://evil.example/a.png); mask: \\75rl(https://evil.example/m.svg); }</style>
      <script>alert("xss")</script>
      <scr<script>ipt>alert("nested")</scr</script>ipt>
      <foreignObject width="200" height="200"><div>bad</div></foreignObject>
      <iframe src="https://evil.example"></iframe>
      <set attributeName="href" to="javascript:alert(1)"/>
      <animate attributeName="href" values="javascript:alert(1)"/>
      <feImage href="https://evil.example/f.png"/>
      <a href="javascript:alert(2)" xlink:href="&#x6a;avascript:alert(3)"><rect width="5" height="5"/></a>
      <a/href="//evil.com/x"><rect width="5" height="5"/></a>
      <path d="M 100 100 Q 200 50 300 100"/onclick="alert(1)" fill="url(#catGrad)" stroke="#111" stroke-width="6" onmouseover=steal()/>
      <image href="https://evil.example/pixel.png" xlink:href="//evil.example/p.png" width="10" height="10"/>
      <image/href="data:text/html,<script>alert(4)</script>" width="10" height="10"/>
      <image href="data:image/svg+xml,<svg onload=alert(5)/>" width="10" height="10"/>
      <circle cx="500" cy="500" r="80" fill="#ffd166" stroke="#222" stroke-width="5"/>
      <ellipse cx="470" cy="480" rx="10" ry="14" fill="#fff"/>
    </svg>
    """

    let cleaned = try XCTUnwrap(LiveSvgSanitizer.sanitize(hostile))
    let lower = cleaned.lowercased()
    XCTAssertFalse(lower.contains("<script"))
    XCTAssertFalse(lower.contains("<foreignobject"))
    XCTAssertFalse(lower.contains("<iframe"))
    XCTAssertFalse(lower.contains("<set"))
    XCTAssertFalse(lower.contains("<animate"))
    XCTAssertFalse(lower.contains("<feimage"))
    XCTAssertFalse(lower.contains("<a"))
    XCTAssertFalse(lower.contains("<image"))
    XCTAssertFalse(lower.contains("<!doctype"))
    XCTAssertFalse(lower.contains("<!entity"))
    XCTAssertFalse(lower.contains("onload"))
    XCTAssertFalse(lower.contains("onclick"))
    XCTAssertFalse(lower.contains("onmouseover"))
    XCTAssertFalse(lower.contains("javascript:"))
    XCTAssertFalse(lower.contains("https://"))
    XCTAssertFalse(lower.contains("http://"))
    XCTAssertFalse(lower.contains("//evil.example"))
    XCTAssertFalse(lower.contains("//evil.com"))
    XCTAssertFalse(lower.contains("@import"))
    XCTAssertFalse(lower.contains("data:text/html"))
    XCTAssertFalse(lower.contains("data:image/svg"))

    // Explicit regression assertions for HTML5 `/` attribute-separator XSS payloads (#127).
    let slashBypass = try XCTUnwrap(LiveSvgSanitizer.sanitize(
      #"<svg/onload=alert(1)><path d="M0 0"/onclick="alert(1)"/><a/href="//evil.com/x">x</a></svg>"#
    ))
    let slashLower = slashBypass.lowercased()
    XCTAssertFalse(slashLower.contains("onload"))
    XCTAssertFalse(slashLower.contains("onclick"))
    XCTAssertFalse(slashLower.contains("alert"))
    XCTAssertFalse(slashLower.contains("<a"))
    XCTAssertFalse(slashLower.contains("evil.com"))
    XCTAssertTrue(slashBypass.contains(#"<path d="M0 0""#))

    // Safe geometry and internal gradient reference stay intact with sequential stroke stagger metadata.
    XCTAssertTrue(cleaned.contains("url(#catGrad)"))
    XCTAssertTrue(cleaned.contains("pathLength=\"100\""))
    XCTAssertTrue(cleaned.contains("--ls-d:0ms;"))
    XCTAssertTrue(cleaned.contains("--ls-d:110ms;"))
    XCTAssertTrue(cleaned.contains("--ls-d:220ms;"))

    // Non-SVG payloads are rejected cleanly.
    XCTAssertNil(LiveSvgSanitizer.sanitize("<div><script>alert(1)</script></div>"))
    XCTAssertNil(LiveSvgSanitizer.sanitize(""))

    let html = LiveSvgSanitizer.buildHTML(items: [
      LiveSvgSanitizer.RenderItem(id: "cat", sanitizedSvg: cleaned, rect: CGRect(x: 0, y: 0, width: 1, height: 1), ttlMs: 12_000, isNew: true),
    ])
    XCTAssertTrue(html.contains(LiveSvgSanitizer.cspHeaderValue))
    XCTAssertTrue(html.contains("stroke-dashoffset"))
    XCTAssertTrue(html.contains("320ms"))
    XCTAssertTrue(html.contains("ls-fill-in"))

    // Verify `LiveOverlayElement.parse` supports `k: "svg"` and `append: true`.
    let parsedSvg = LiveOverlayElement.parse([
      "k": "svg",
      "id": "cat-step-2",
      "svg": "<svg viewBox=\"0 0 100 100\"><circle cx=\"50\" cy=\"50\" r=\"20\"/></svg>",
      "x": 0.1,
      "y": 0.2,
      "w": 0.5,
      "h": 0.6,
      "ttl": 10_000,
      "append": true,
    ])
    guard case let .svg(id, _, rect, ttlMs, append) = parsedSvg else {
      return XCTFail("Expected .svg overlay element")
    }
    XCTAssertEqual(id, "cat-step-2")
    XCTAssertEqual(rect.minX, 0.1, accuracy: 0.001)
    XCTAssertEqual(rect.minY, 0.2, accuracy: 0.001)
    XCTAssertEqual(rect.width, 0.5, accuracy: 0.001)
    XCTAssertEqual(rect.height, 0.6, accuracy: 0.001)
    XCTAssertEqual(ttlMs, 10_000)
    XCTAssertTrue(append)
  }

  // MARK: - 12. LiveWindowLayout Multi-Monitor Geometry, Layout Rects & Alias Matching

  func testLiveWindowLayoutRectsAndMultiMonitorCoordinateConversion() {
    // Built-in MacBook (main: 1512x982 @ (0,0)) + External 2K Display 4 (2560x1440 at CG origin (1512, 0)).
    // In AppKit coords (origin bottom-left of main, Y up), Display 4's visibleFrame (25pt menu bar, 60pt Dock):
    // top = 982 - 25 = 957, height = 1355 -> bottom = 957 - 1355 = -398.
    let appKitVisible = CGRect(x: 1512, y: -398, width: 2560, height: 1355)
    let cgVisible = LiveWindowLayout.appKitRectToCG(appKitVisible, mainScreenHeight: 982)
    XCTAssertEqual(cgVisible, CGRect(x: 1512, y: 25, width: 2560, height: 1355))

    let leftRect = LiveWindowLayout.targetFrame(action: .left, visibleFrame: cgVisible, currentFrame: nil)
    XCTAssertEqual(leftRect, CGRect(x: 1512, y: 25, width: 1280, height: 1355))

    let rightRect = LiveWindowLayout.targetFrame(action: .right, visibleFrame: cgVisible, currentFrame: nil)
    XCTAssertEqual(rightRect, CGRect(x: 2792, y: 25, width: 1280, height: 1355))

    let maxRect = LiveWindowLayout.targetFrame(action: .max, visibleFrame: cgVisible, currentFrame: nil)
    XCTAssertEqual(maxRect, cgVisible)

    // Window currently on built-in MacBook (x=100, y=60, 1200x800) pulled to Display 4 via `move_here`.
    let onBuiltIn = CGRect(x: 100, y: 60, width: 1200, height: 800)
    let movedHere = LiveWindowLayout.targetFrame(action: .moveHere, visibleFrame: cgVisible, currentFrame: onBuiltIn)
    XCTAssertEqual(movedHere, CGRect(x: 1512 + 680, y: 25 + 278, width: 1200, height: 800))

    // `focus` on a window on another display also pulls it onto active display; already on active display keeps frame.
    let focusPulled = LiveWindowLayout.targetFrame(action: .focus, visibleFrame: cgVisible, currentFrame: onBuiltIn)
    XCTAssertNotNil(focusPulled)
    let alreadyOnDisplay4 = CGRect(x: 1700, y: 120, width: 1000, height: 700)
    XCTAssertNil(LiveWindowLayout.targetFrame(action: .focus, visibleFrame: cgVisible, currentFrame: alreadyOnDisplay4))

    // Oversized window moved onto smaller built-in display gets clamped cleanly to fit.
    let builtInVisible = CGRect(x: 0, y: 37, width: 1512, height: 900)
    let oversized = CGRect(x: 1600, y: 50, width: 2200, height: 1200)
    let clamped = LiveWindowLayout.targetFrame(action: .moveHere, visibleFrame: builtInVisible, currentFrame: oversized)
    XCTAssertEqual(clamped, builtInVisible)

    XCTAssertNil(LiveWindowLayout.targetFrame(action: .minimize, visibleFrame: cgVisible, currentFrame: onBuiltIn))
    XCTAssertNil(LiveWindowLayout.targetFrame(action: .close, visibleFrame: cgVisible, currentFrame: onBuiltIn))

    // Display ownership lookup across multi-monitor setup.
    let displays = [
      Display(id: 1, bounds: CGRect(x: -1512, y: 0, width: 1512, height: 982), pixelWidth: 3024, pixelHeight: 1964),
      Display(id: 4, bounds: CGRect(x: 0, y: 0, width: 2560, height: 1440), pixelWidth: 2560, pixelHeight: 1440),
    ]
    XCTAssertEqual(LiveWindowLayout.displayID(forWindowFrame: CGRect(x: -1400, y: 80, width: 1000, height: 700), displays: displays), 1)
    XCTAssertEqual(LiveWindowLayout.displayID(forWindowFrame: CGRect(x: 200, y: 100, width: 1200, height: 900), displays: displays), 4)

    // Bilingual app alias matching.
    let candidates = [
      LiveWindowCandidate(pid: 10, app: "Google Chrome", bundle: "com.google.Chrome", bundleName: "Google Chrome"),
      LiveWindowCandidate(pid: 11, app: "WeChat", bundle: "com.tencent.xinWeChat", bundleName: "WeChat"),
      LiveWindowCandidate(pid: 12, app: "访达", bundle: "com.apple.finder", bundleName: "Finder"),
      LiveWindowCandidate(pid: 13, app: "Feishu", bundle: "com.electron.lark", bundleName: "Feishu"),
    ]
    XCTAssertEqual(LiveWindowLayout.matchRunningApp(query: "Chrome", candidates: candidates)?.pid, 10)
    XCTAssertEqual(LiveWindowLayout.matchRunningApp(query: "谷歌浏览器", candidates: candidates)?.pid, 10)
    XCTAssertEqual(LiveWindowLayout.matchRunningApp(query: "微信", candidates: candidates)?.pid, 11)
    XCTAssertEqual(LiveWindowLayout.matchRunningApp(query: "Finder", candidates: candidates)?.pid, 12)
    XCTAssertEqual(LiveWindowLayout.matchRunningApp(query: "飞书", candidates: candidates)?.pid, 13)
  }

  // MARK: - 13. Multi-Display Point Projection, Click Pixel Diff & Stepped Drag

  func testMultiDisplayPointProjectionAndClickDiffAndSteppedDrag() throws {
    // Non-zero secondary display origins (negative left display & offset right display).
    let leftBounds = CGRect(x: -1512, y: 0, width: 1512, height: 982)
    let pLeft = try XCTUnwrap(LiveActionExecutor.projectPoint(x: 0.5, y: 0.5, in: leftBounds))
    XCTAssertEqual(pLeft.x, -1512 + 0.5 * 1511, accuracy: 0.01)
    XCTAssertEqual(pLeft.y, 0.5 * 981, accuracy: 0.01)

    let rightBounds = CGRect(x: 1512, y: -200, width: 2560, height: 1440)
    let pRight = try XCTUnwrap(LiveActionExecutor.projectPoint(x: 0.25, y: 0.75, in: rightBounds))
    XCTAssertEqual(pRight.x, 1512 + 0.25 * 2559, accuracy: 0.01)
    XCTAssertEqual(pRight.y, -200 + 0.75 * 1439, accuracy: 0.01)

    // Verify pre/post click luma diff reporting in `LiveActionExecutor`.
    var fds: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
    defer {
      Darwin.close(fds[0])
      Darwin.close(fds[1])
    }
    let link = Link(input: fds[0], output: fds[0])
    let arbiter = InputArbiter(mode: .copilot, fence: .full)
    let executor = LiveActionExecutor(
      arbiter: arbiter,
      axInspector: LiveAXInspector(),
      privacyGuard: LivePrivacyGuard(),
      link: link,
      dryRunOverride: true,
      trustedOverride: true
    )

    var sampleCall = 0
    executor.sampleLumaPatch = { _ in
      sampleCall += 1
      return [UInt8](repeating: sampleCall == 1 ? 40 : 120, count: 256)
    }

    let clickExp = expectation(description: "click returns visualChanged=true")
    var clickRes: LiveActionExecutor.ExecutionResult?
    executor.execute(epoch: 0, actions: [.click(x: 0.5, y: 0.5, button: "left", clicks: 1)], verifyAxMs: nil, displayID: CGMainDisplayID()) { res in
      clickRes = res
      clickExp.fulfill()
    }
    wait(for: [clickExp], timeout: 3.0)
    XCTAssertEqual(clickRes?.ok, true)
    XCTAssertEqual(clickRes?.visualChanged, true)
    XCTAssertEqual(clickRes?.visualDiff ?? 0, 80.0, accuracy: 0.1)

    // Unchanged pixels report `visualChanged = false`.
    executor.sampleLumaPatch = { _ in [UInt8](repeating: 90, count: 256) }
    let staticExp = expectation(description: "static click returns visualChanged=false")
    var staticRes: LiveActionExecutor.ExecutionResult?
    executor.execute(epoch: 0, actions: [.click(x: 0.5, y: 0.5, button: "left", clicks: 1)], verifyAxMs: nil, displayID: CGMainDisplayID()) { res in
      staticRes = res
      staticExp.fulfill()
    }
    wait(for: [staticExp], timeout: 3.0)
    XCTAssertEqual(staticRes?.ok, true)
    XCTAssertEqual(staticRes?.visualChanged, false)
    XCTAssertEqual(staticRes?.visualDiff ?? -1, 0.0, accuracy: 0.01)

    // Verify stepped drag completes cleanly and posts `down`, 14 `drag` steps, and `up`.
    let dragExp = expectation(description: "stepped drag completes")
    var dragRes: LiveActionExecutor.ExecutionResult?
    executor.execute(epoch: 0, actions: [.drag(fromX: 0.2, fromY: 0.2, toX: 0.8, toY: 0.6)], verifyAxMs: nil, displayID: CGMainDisplayID()) { res in
      dragRes = res
      dragExp.fulfill()
    }
    wait(for: [dragExp], timeout: 3.0)
    XCTAssertEqual(dragRes?.ok, true)
    XCTAssertEqual(dragRes?.completed, 1)

    // Read dry-run emitted events from the peer socket and verify stepped drag sequence.
    var flags = fcntl(fds[1], F_GETFL, 0)
    _ = fcntl(fds[1], F_SETFL, flags | O_NONBLOCK)
    var collected = Data()
    var buf = [UInt8](repeating: 0, count: 8192)
    while true {
      let n = Darwin.read(fds[1], &buf, buf.count)
      if n <= 0 { break }
      collected.append(contentsOf: buf[0..<n])
    }
    flags &= ~O_NONBLOCK
    _ = fcntl(fds[1], F_SETFL, flags)
    let lines = String(decoding: collected, as: UTF8.self).split(separator: "\n")
    let dragEvents = lines.filter { $0.contains("\"kind\":\"drag\"") }
    XCTAssertGreaterThanOrEqual(dragEvents.count, LiveActionExecutor.dragStepCount)
  }

  // MARK: - 14. live.captureNow Routing, 600ms AX Throttle & Curved Arc Cursor

  func testLiveCaptureNowRoutingAndThrottleAndCurvedCursorArc() {
    var fds: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
    defer {
      Darwin.close(fds[0])
      Darwin.close(fds[1])
    }
    let link = Link(input: fds[0], output: fds[0])
    let session = LiveSession(id: "live-test", command: ["mode": "copilot"], link: link)
    defer { session.close(emitClosed: false, reason: nil) }

    var nowSec: CFTimeInterval = 10.0
    var frameDelays: [Int] = []
    var axInvocations: [Bool] = []
    var pushedSeqs: [Int] = []
    var nextAxUnchanged = false
    var nextAxSeq = 0

    session.captureNowClock = { nowSec }
    session.onCaptureNowFrameOverride = { delayMs in
      frameDelays.append(delayMs)
    }
    session.onCaptureNowAxOverride = { displayID, force, done in
      axInvocations.append(force)
      if nextAxUnchanged {
        done(LiveAXInspector.InspectResult(unchanged: true, snapshot: nil))
      } else {
        nextAxSeq += 1
        let snap = LiveAxSnapshot(
          seq: nextAxSeq,
          tsMs: 1234,
          display: LiveAxSnapshot.DisplayInfo(id: String(displayID), w: 1280, h: 720, scale: 2.0),
          frontApp: LiveAxSnapshot.FrontAppInfo(bundle: "com.apple.Safari", title: "Safari", pid: 42),
          windowRect: [0, 0, 1, 1],
          sparse: false,
          hash: "0123456789abcdef",
          elements: []
        )
        done(LiveAXInspector.InspectResult(unchanged: false, snapshot: snap))
      }
    }
    session.onCaptureNowSendAxOverride = { snap in
      pushedSeqs.append(snap.seq)
    }

    // 1. First voice-onset capture fires immediate 0ms frame + AX snapshot push.
    session.handle(["t": "live.captureNow"])
    XCTAssertEqual(frameDelays, [0])
    XCTAssertEqual(axInvocations, [false])
    XCTAssertEqual(pushedSeqs, [1])

    // 2. Within 600ms throttle window: frame still captures immediately, AX is throttled.
    nowSec = 10.25
    session.handle(["t": "live.captureNow"])
    XCTAssertEqual(frameDelays, [0, 0])
    XCTAssertEqual(axInvocations, [false])
    XCTAssertEqual(pushedSeqs, [1])

    // 3. Explicit `forceAx: true` bypasses throttle; unchanged AX does NOT push duplicate 0x05 frame.
    nextAxUnchanged = true
    nowSec = 10.30
    session.handle(["t": "live.captureNow", "forceAx": true])
    XCTAssertEqual(frameDelays, [0, 0, 0])
    XCTAssertEqual(axInvocations, [false, true])
    XCTAssertEqual(pushedSeqs, [1])

    // 4. After >= 600ms elapsed: AX runs again and pushes fresh changed snapshot.
    nextAxUnchanged = false
    nowSec = 10.95
    session.handle(["t": "live.captureNow"])
    XCTAssertEqual(frameDelays, [0, 0, 0, 0])
    XCTAssertEqual(axInvocations, [false, true, false])
    XCTAssertEqual(pushedSeqs, [1, 2])

    // Curved arc cursor glide: 0 offset at endpoints, smooth upward perpendicular bow at midpoint.
    let start = CGPoint(x: 0.2, y: 0.5)
    let end = CGPoint(x: 0.8, y: 0.5)
    let atStart = DesktopLiveOverlayLayer.curvedArcPoint(start: start, end: end, current: start)
    let atEnd = DesktopLiveOverlayLayer.curvedArcPoint(start: start, end: end, current: end)
    let atMid = DesktopLiveOverlayLayer.curvedArcPoint(start: start, end: end, current: CGPoint(x: 0.5, y: 0.5))
    XCTAssertEqual(atStart.x, start.x, accuracy: 0.0001)
    XCTAssertEqual(atStart.y, start.y, accuracy: 0.0001)
    XCTAssertEqual(atEnd.x, end.x, accuracy: 0.0001)
    XCTAssertEqual(atEnd.y, end.y, accuracy: 0.0001)
    XCTAssertLessThan(atMid.y, 0.5, "Horizontal cursor travel should lift gently upward along arc")
  }

  // MARK: - Synthetic CVPixelBuffer Helpers

  private func makeSyntheticBGRABuffer(
    width: Int,
    height: Int,
    fill: (Int, Int, UnsafeMutablePointer<UInt8>) -> Void
  ) throws -> CVPixelBuffer {
    var pb: CVPixelBuffer?
    let status = CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA, nil, &pb)
    XCTAssertEqual(status, kCVReturnSuccess)
    let buffer = try XCTUnwrap(pb)
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    let base = try XCTUnwrap(CVPixelBufferGetBaseAddress(buffer)).assumingMemoryBound(to: UInt8.self)
    let bpr = CVPixelBufferGetBytesPerRow(buffer)
    for y in 0..<height {
      for x in 0..<width {
        fill(x, y, base.advanced(by: y * bpr + x * 4))
      }
    }
    return buffer
  }

  private func makeSyntheticNV12Buffer(width: Int, height: Int, yValue: UInt8) throws -> CVPixelBuffer {
    var pb: CVPixelBuffer?
    let status = CVPixelBufferCreate(
      kCFAllocatorDefault,
      width,
      height,
      kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
      nil,
      &pb
    )
    XCTAssertEqual(status, kCVReturnSuccess)
    let buffer = try XCTUnwrap(pb)
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    let yBase = try XCTUnwrap(CVPixelBufferGetBaseAddressOfPlane(buffer, 0)).assumingMemoryBound(to: UInt8.self)
    let yBpr = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
    for y in 0..<height {
      memset(yBase.advanced(by: y * yBpr), Int32(yValue), width)
    }
    return buffer
  }

  // MARK: - 15. Hot Corner Safety Inset & Scroll Normalization

  func testHotCornerSafetyInsetAndScrollNormalization() throws {
    let bounds = CGRect(x: 0, y: 0, width: 2560, height: 1440)
    // All 4 screen corners must be pulled >= 12pt inward so AI moves never trigger macOS Hot Corners.
    let tl = try XCTUnwrap(LiveActionExecutor.safeAiPoint(x: 0.0, y: 0.0, in: bounds))
    XCTAssertEqual(tl.x, 12.0, accuracy: 0.01)
    XCTAssertEqual(tl.y, 12.0, accuracy: 0.01)

    let tr = try XCTUnwrap(LiveActionExecutor.safeAiPoint(x: 1.0, y: 0.0, in: bounds))
    XCTAssertEqual(tr.x, 2547.0, accuracy: 0.01)
    XCTAssertEqual(tr.y, 12.0, accuracy: 0.01)

    let br = try XCTUnwrap(LiveActionExecutor.safeAiPoint(x: 1.0, y: 1.0, in: bounds))
    XCTAssertEqual(br.x, 2547.0, accuracy: 0.01)
    XCTAssertEqual(br.y, 1427.0, accuracy: 0.01)

    let bl = try XCTUnwrap(LiveActionExecutor.safeAiPoint(x: 0.0, y: 1.0, in: bounds))
    XCTAssertEqual(bl.x, 12.0, accuracy: 0.01)
    XCTAssertEqual(bl.y, 1427.0, accuracy: 0.01)

    // Non-corner edge targets (center menu bar & center Dock) remain untouched.
    let topMid = try XCTUnwrap(LiveActionExecutor.safeAiPoint(x: 0.5, y: 0.0, in: bounds))
    XCTAssertEqual(topMid.y, 0.0, accuracy: 0.01)
    let botMid = try XCTUnwrap(LiveActionExecutor.safeAiPoint(x: 0.5, y: 1.0, in: bounds))
    XCTAssertEqual(botMid.y, 1439.0, accuracy: 0.01)

    // Scroll normalization: small wheel notches scale by 36px; huge pixel values clamp cleanly to 720px.
    XCTAssertEqual(LiveActionExecutor.normalizeScrollPixels(-6), -216.0, accuracy: 0.01)
    XCTAssertEqual(LiveActionExecutor.normalizeScrollPixels(800), 720.0, accuracy: 0.01)
    XCTAssertEqual(LiveActionExecutor.normalizeScrollPixels(-800), -720.0, accuracy: 0.01)
  }

  // MARK: - 16. Multi-Monitor Display Resolution, Peek Banner, Last-Click Crosshair & Text Match Scoring

  func testMultiMonitorTargetResolutionAndTextMatchScoringAndAnnotators() throws {
    let d1 = Display(id: 1, bounds: CGRect(x: -1512, y: 0, width: 1512, height: 982), pixelWidth: 3024, pixelHeight: 1964)
    let d4 = Display(id: 4, bounds: CGRect(x: 0, y: 0, width: 2560, height: 1440), pixelWidth: 2560, pixelHeight: 1440)
    let names: [CGDirectDisplayID: String] = [1: "Built-in Retina Display", 4: "LG UltraGear 2K"]

    XCTAssertEqual(LiveWindowManager.resolveDisplayTarget(spec: "other", activeDisplayID: 4, displays: [d1, d4], screenNames: names)?.id, 1)
    XCTAssertEqual(LiveWindowManager.resolveDisplayTarget(spec: "副屏", activeDisplayID: 4, displays: [d1, d4], screenNames: names)?.id, 1)
    XCTAssertEqual(LiveWindowManager.resolveDisplayTarget(spec: "active", activeDisplayID: 4, displays: [d1, d4], screenNames: names)?.id, 4)
    XCTAssertEqual(LiveWindowManager.resolveDisplayTarget(spec: "1", activeDisplayID: 4, displays: [d1, d4], screenNames: names)?.id, 1)
    XCTAssertEqual(LiveWindowManager.resolveDisplayTarget(spec: "UltraGear", activeDisplayID: 1, displays: [d1, d4], screenNames: names)?.id, 4)

    // Semantic AX/OCR match scoring: exact interactive beats substring, and `near` disambiguates duplicates.
    let exactScore = LiveAXInspector.scoreTextMatch(query: "设置", candidate: "设置", interactive: true, center: CGPoint(x: 0.9, y: 0.1), near: nil)
    let subScore = LiveAXInspector.scoreTextMatch(query: "设置", candidate: "系统设置中心", interactive: false, center: CGPoint(x: 0.9, y: 0.1), near: nil)
    XCTAssertGreaterThan(exactScore, subScore)
    let nearHit = LiveAXInspector.scoreTextMatch(query: "关闭", candidate: "关闭", interactive: true, center: CGPoint(x: 0.95, y: 0.05), near: CGPoint(x: 0.94, y: 0.06))
    let farHit = LiveAXInspector.scoreTextMatch(query: "关闭", candidate: "关闭", interactive: true, center: CGPoint(x: 0.10, y: 0.90), near: CGPoint(x: 0.94, y: 0.06))
    XCTAssertGreaterThan(nearHit, farHit)

    // Verify 4-edge ruler + lastClickPoint crosshair + PEEK banner render cleanly without crashing.
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    let ctx = try XCTUnwrap(CGContext(
      data: nil, width: 320, height: 180, bitsPerComponent: 8, bytesPerRow: 0,
      space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    ))
    ctx.setFillColor(CGColor(colorSpace: colorSpace, components: [0.1, 0.1, 0.15, 1.0])!)
    ctx.fill(CGRect(x: 0, y: 0, width: 320, height: 180))
    let baseImg = try XCTUnwrap(ctx.makeImage())
    let annotated = LiveSomAnnotator.annotate(cgImage: baseImg, lastClickPoint: CGPoint(x: 0.85, y: 0.15))
    XCTAssertEqual(annotated.width, 320)
    XCTAssertEqual(annotated.height, 180)
    let peeked = LiveSomAnnotator.annotatePeekBanner(cgImage: baseImg, label: "PEEK: Display 1 · Built-in")
    XCTAssertEqual(peeked.width, 320)
    XCTAssertEqual(peeked.height, 180)
  }

  // MARK: - 17. Bilingual AX Synonym Matching & Interactive Desktop Canvas Widgets

  func testBilingualAxSynonymsAndDesktopCanvasHelpers() throws {
    // Chinese "删除" matches English Gmail "Delete" / "Move to Trash", NOT "Report spam".
    let deleteScore = LiveAXInspector.scoreTextMatch(query: "删除", candidate: "Delete", interactive: true, center: CGPoint(x: 0.3, y: 0.15), near: nil)
    let spamScore = LiveAXInspector.scoreTextMatch(query: "删除", candidate: "Report spam", interactive: true, center: CGPoint(x: 0.25, y: 0.15), near: nil)
    XCTAssertGreaterThan(deleteScore, 0.7)
    XCTAssertEqual(spamScore, 0.0, accuracy: 0.001)

    // Scoreboard widget spec parsing & display-clamped panel origin.
    let spec = try XCTUnwrap(LiveCanvasWidgetManager.WidgetSpec.parse([
      "id": "nba_game",
      "widget": "scoreboard",
      "title": "NBA 实时比分",
      "badge": "Q4",
      "home": "Lakers",
      "homeScore": "108",
      "away": "Celtics",
      "awayScore": "105",
      "x": 0.88,
      "y": 0.16,
    ]))
    XCTAssertEqual(spec.id, "nba_game")
    XCTAssertEqual(spec.widget, "scoreboard")
    XCTAssertEqual(spec.home, "Lakers")
    XCTAssertEqual(spec.homeScore, "108")

    let frame = CGRect(x: 0, y: 0, width: 2560, height: 1440)
    let origin = LiveCanvasWidgetManager.panelOrigin(
      normalizedX: 0.99,
      normalizedY: 0.01,
      size: NSSize(width: 280, height: 140),
      in: frame
    )
    XCTAssertLessThanOrEqual(origin.x + 280, frame.maxX - 16)
    XCTAssertLessThanOrEqual(origin.y + 140, frame.maxY - 16)

    // Highlight SVG generator produces valid SVG for circle/box/underline/arrow with callout pill.
    let svg = LiveOverlayWindow.buildHighlightSvg(
      rect: CGRect(x: 0.2, y: 0.3, width: 0.25, height: 0.05),
      style: "circle",
      color: "warn",
      label: "重点段落"
    )
    XCTAssertTrue(svg.contains("<svg"))
    XCTAssertTrue(svg.contains("重点段落"))
  }

  // MARK: - 18. AX Empty-String Fix, Enhanced Web AX, Off-Screen Sliver & Drift Protection

  func testAXEmptyTitleFallbackEnhancedWebBundlesAndSliverDriftGuards() {
    // Regression: Chrome/Gmail/Gemini buttons have `AXTitle == ""` (non-nil!) while `AXDescription`
    // holds the real label ("删除" / "发起新对话"). Empty strings must never short-circuit fallback.
    XCTAssertEqual(LiveAXInspector.firstNonEmptyText("", "   \n ", "删除", "help"), "删除")
    XCTAssertEqual(LiveAXInspector.firstNonEmptyText(nil, "", "发起新对话"), "发起新对话")
    XCTAssertNil(LiveAXInspector.firstNonEmptyText(nil, "", "   "))

    // Enhanced web AX (`AXManualAccessibility` + `AXEnhancedUserInterface`) must cover Chrome PWAs,
    // Gemini macOS, Antigravity, Claude Desktop, Feishu/Lark, Safari, and Electron apps.
    XCTAssertTrue(LiveAXInspector.needsEnhancedWebAccessibility(bundleId: "com.google.GeminiMacOS"))
    XCTAssertTrue(LiveAXInspector.needsEnhancedWebAccessibility(bundleId: "com.google.antigravity"))
    XCTAssertTrue(LiveAXInspector.needsEnhancedWebAccessibility(bundleId: "com.google.Chrome.app.gemini123"))
    XCTAssertTrue(LiveAXInspector.needsEnhancedWebAccessibility(bundleId: "com.anthropic.claudefordesktop"))
    XCTAssertTrue(LiveAXInspector.needsEnhancedWebAccessibility(bundleId: "com.electron.lark"))
    XCTAssertTrue(LiveAXInspector.needsEnhancedWebAccessibility(bundleId: "com.apple.Safari"))
    XCTAssertFalse(LiveAXInspector.needsEnhancedWebAccessibility(bundleId: "com.apple.finder"))
    XCTAssertFalse(LiveAXInspector.needsEnhancedWebAccessibility(bundleId: "com.apple.Terminal"))

    // Display 4 (2560x1440 @ (0,0)) & Display 1 (1800x1169 @ (-1800,271)) bounds validation.
    let display4 = CGRect(x: 0, y: 0, width: 2560, height: 1440)
    let display1 = CGRect(x: -1800, y: 271, width: 1800, height: 1169)

    // Regression for `pt=(0.196, 0.994)` bug: an element scrolled 82% off the bottom edge
    // (8px sliver of a 44px button) MUST be rejected instead of clamping its click center to y=0.994!
    let bottomSliver = CGRect(x: 460, y: 1432, width: 100, height: 44)
    XCTAssertNil(LiveAXInspector.validatedVisibleFrame(elementFrame: bottomSliver, clipBounds: display4))

    // Completely off-window or collapsed elements are rejected.
    let windowClip = CGRect(x: 100, y: 60, width: 1200, height: 900)
    XCTAssertNil(LiveAXInspector.validatedVisibleFrame(elementFrame: CGRect(x: 200, y: 1050, width: 100, height: 40), clipBounds: windowClip))
    XCTAssertNil(LiveAXInspector.validatedVisibleFrame(elementFrame: CGRect(x: 200, y: 200, width: 0, height: 32), clipBounds: windowClip))

    // Valid element on Display 1 (negative X, non-zero Y) passes cleanly.
    let btnOnDisplay1 = CGRect(x: -1400, y: 400, width: 160, height: 36)
    let visibleD1 = LiveAXInspector.validatedVisibleFrame(elementFrame: btnOnDisplay1, clipBounds: display1)
    XCTAssertEqual(visibleD1, btnOnDisplay1)

    // Expected-center drift guard rejects e44 drifting from (0.152, 0.158) down to bottom edge (0.196, 0.994).
    let expectedNear = CGPoint(x: 0.152, y: 0.158)
    let driftedFrame = CGRect(x: 450, y: 1400, width: 100, height: 32)
    let nearFrame = CGRect(x: 340, y: 210, width: 100, height: 34)
    XCTAssertFalse(LiveAXInspector.isWithinExpectedCenter(driftedFrame, expectedNormalized: expectedNear, displayBounds: display4))
    XCTAssertTrue(LiveAXInspector.isWithinExpectedCenter(nearFrame, expectedNormalized: expectedNear, displayBounds: display4))

    // Bilingual synonyms include Gemini / macOS Dock menu terms.
    XCTAssertGreaterThan(
      LiveAXInspector.scoreTextMatch(query: "发起新对话", candidate: "New chat", interactive: true, center: CGPoint(x: 0.1, y: 0.15), near: nil),
      80.0
    )
    XCTAssertGreaterThan(
      LiveAXInspector.scoreTextMatch(query: "在程序坞中保留", candidate: "Keep in Dock", interactive: true, center: CGPoint(x: 0.5, y: 0.8), near: nil),
      80.0
    )
  }

  // MARK: - 19. Accurate Apple Vision Chinese + English OCR on Dark-Mode 2K & Retina Frames

  func testVisionAccurateChineseAndEnglishOCROnDarkMode2KAndRetinaImages() throws {
    func renderDarkScreen(width: Int, height: Int, fontSize: CGFloat, labels: [(text: String, normX: Double, normY: Double)]) throws -> CGImage {
      let cs = CGColorSpace(name: CGColorSpace.sRGB)!
      let ctx = try XCTUnwrap(CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
      ))
      ctx.setFillColor(CGColor(srgbRed: 0.11, green: 0.11, blue: 0.13, alpha: 1.0))
      ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
      let nsCtx = NSGraphicsContext(cgContext: ctx, flipped: false)
      NSGraphicsContext.saveGraphicsState()
      NSGraphicsContext.current = nsCtx
      let attrs: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: fontSize, weight: .medium),
        .foregroundColor: NSColor.white,
      ]
      for item in labels {
        let px = CGFloat(item.normX) * CGFloat(width)
        let pyCG = CGFloat(1.0 - item.normY) * CGFloat(height) - fontSize * 0.6
        (item.text as NSString).draw(at: NSPoint(x: px, y: pyCG), withAttributes: attrs)
      }
      NSGraphicsContext.restoreGraphicsState()
      return try XCTUnwrap(ctx.makeImage())
    }

    // Regression: Display 4 (2560x1440 @1x, dark mode, 13pt Chinese UI labels — exact Gemini failure!).
    let img2K = try renderDarkScreen(
      width: 2560,
      height: 1440,
      fontSize: 13.0,
      labels: [
        ("左侧栏  发起新对话  历史记录", 0.08, 0.14),
        ("系统设置", 0.72, 0.84),
        ("Delete", 0.28, 0.34),
      ]
    )

    // 1. Full-screen tiled OCR finds Chinese substring "发起新对话" tightly inside the wider line!
    let fullHit = LivePerceptionTap.recognizeText(in: img2K, query: "发起新对话", near: nil)
    let bestFull = try XCTUnwrap(fullHit.best, "Accurate tiled Vision OCR must find 13pt dark-mode Chinese '发起新对话' on 2560x1440")
    XCTAssertTrue(bestFull.text.contains("发起新对话"))
    XCTAssertEqual(Double(bestFull.center.x), 0.118, accuracy: 0.03)
    XCTAssertEqual(Double(bestFull.center.y), 0.140, accuracy: 0.025)

    // 2. Focused `near` ROI hits the same label accurately and fast.
    let nearHit = LivePerceptionTap.recognizeText(in: img2K, query: "系统设置", near: CGPoint(x: 0.74, y: 0.84))
    let bestNear = try XCTUnwrap(nearHit.best)
    XCTAssertEqual(Double(bestNear.center.x), 0.732, accuracy: 0.025)
    XCTAssertEqual(Double(bestNear.center.y), 0.840, accuracy: 0.025)

    // 3. Bilingual synonym ("删除" -> "Delete") matches English OCR button label accurately.
    let synHit = LivePerceptionTap.recognizeText(in: img2K, query: "删除", near: CGPoint(x: 0.29, y: 0.34))
    let bestSyn = try XCTUnwrap(synHit.best)
    XCTAssertEqual(bestSyn.text.lowercased(), "delete")
    XCTAssertEqual(Double(bestSyn.center.x), 0.290, accuracy: 0.025)
    XCTAssertEqual(Double(bestSyn.center.y), 0.340, accuracy: 0.025)

    // 4. Display 1 (3600x2338 @2x Retina, dark mode, 26px = 13pt) OCR maps accurately.
    let imgRetina = try renderDarkScreen(
      width: 3600,
      height: 2338,
      fontSize: 26.0,
      labels: [("发起新对话", 0.15, 0.20)]
    )
    let retinaHit = LivePerceptionTap.recognizeText(in: imgRetina, query: "发起新对话", near: nil)
    let bestRetina = try XCTUnwrap(retinaHit.best)
    XCTAssertEqual(Double(bestRetina.center.x), 0.17, accuracy: 0.03)
    XCTAssertEqual(Double(bestRetina.center.y), 0.20, accuracy: 0.025)

    // 5. Pure Vision ROI -> full-screen top-down coordinate math & compact CJK substring range.
    let roi = CGRect(x: 0.0, y: 0.44, width: 0.56, height: 0.56)
    let mapped = LivePerceptionTap.mapVisionRect(CGRect(x: 0.5, y: 0.5, width: 0.2, height: 0.1), inVisionROI: roi)
    XCTAssertEqual(mapped.minX, 0.28, accuracy: 0.0001)
    XCTAssertEqual(mapped.minY, 1.0 - (0.44 + 0.6 * 0.56), accuracy: 0.0001)
    XCTAssertNotNil(LivePerceptionTap.matchedRange(in: "菜单 发起 新对话 按钮", query: "发起新对话"))
    XCTAssertNotNil(LivePerceptionTap.matchedRange(in: "Move to Delete", query: "删除"))
  }

  // MARK: - 20. Fallback Desktop Guard, Multi-Line IME-Safe Split & No Duplicate Fake Cursor

  func testFallbackDesktopGuardTypingLineSplitAndNoFakeCursorOverlay() {
    // Regression: NEVER fall back to clicking Finder desktop (`访达:other(桌面)`) for a Gemini/Chrome AX element!
    XCTAssertFalse(LiveActionExecutor.fallbackTargetAllowed(
      expectedPid: 500,
      expectedBundleId: "com.google.GeminiMacOS",
      hitPid: 1147,
      hitBundleId: "com.apple.finder",
      hitIsDesktop: true,
      windowPid: nil,
      windowBundleId: nil
    ))
    // Empty desktop (nil hit & nil window) rejected for non-Finder apps.
    XCTAssertFalse(LiveActionExecutor.fallbackTargetAllowed(
      expectedPid: 500,
      expectedBundleId: "com.google.Chrome",
      hitPid: nil,
      hitBundleId: nil,
      hitIsDesktop: false,
      windowPid: nil,
      windowBundleId: nil
    ))
    // Occluding unrelated app rejected.
    XCTAssertFalse(LiveActionExecutor.fallbackTargetAllowed(
      expectedPid: 500,
      expectedBundleId: "com.google.Chrome",
      hitPid: 999,
      hitBundleId: "com.apple.Terminal",
      hitIsDesktop: false,
      windowPid: 999,
      windowBundleId: "com.apple.Terminal"
    ))
    // Exact PID match allowed (works for Dock, Menus, Popovers, and normal windows).
    XCTAssertTrue(LiveActionExecutor.fallbackTargetAllowed(
      expectedPid: 500,
      expectedBundleId: "com.google.GeminiMacOS",
      hitPid: 500,
      hitBundleId: "com.google.GeminiMacOS",
      hitIsDesktop: false,
      windowPid: 500,
      windowBundleId: "com.google.GeminiMacOS"
    ))

    // Multi-line typing split preserves CRLF/LF/CR line breaks cleanly.
    XCTAssertEqual(LiveActionExecutor.splitTypingLines("cat ~/.zshrc\r\nls -la\npwd"), ["cat ~/.zshrc", "ls -la", "pwd"])
    XCTAssertEqual(LiveActionExecutor.splitTypingLines("你好世界"), ["你好世界"])

    // LiveOverlayWindow MUST NEVER pass fake `k: "cursor"` arrows onto the desktop overlay.
    let moveOnly = LiveOverlayWindow.sanitizeOverlayItemsNoFakeCursor([
      ["k": "cursor", "x": 0.4, "y": 0.5, "s": "move"],
    ])
    XCTAssertTrue(moveOnly.isEmpty)

    let clickCursor = LiveOverlayWindow.sanitizeOverlayItemsNoFakeCursor([
      ["k": "cursor", "x": 0.4, "y": 0.5, "s": "click", "c": "accent"],
    ])
    XCTAssertEqual(clickCursor.count, 1)
    XCTAssertEqual(clickCursor.first?["k"] as? String, "ripple")

    let withExistingRipple = LiveOverlayWindow.sanitizeOverlayItemsNoFakeCursor([
      ["k": "cursor", "x": 0.4, "y": 0.5, "s": "click"],
      ["k": "ripple", "id": "r1", "x": 0.4, "y": 0.5, "c": "accent"],
      ["k": "box", "id": "b1", "r": [0.1, 0.1, 0.2, 0.1], "c": "warn"],
    ])
    XCTAssertEqual(withExistingRipple.count, 2)
    XCTAssertFalse(withExistingRipple.contains { ($0["k"] as? String) == "cursor" })
  }

  func testSkydiveInputGuardSmallDiffLogCursorAndWaypointDrag() throws {
    // 1. Dual-dimension InputArbiter observation guard + 3-tier classified quiet windows.
    let arbiter = InputArbiter(mode: .copilot, fence: .full)
    let initialGen = arbiter.displayGeneration
    XCTAssertEqual(initialGen, 1)
    XCTAssertNil(arbiter.validateObservation(expectedDisplayGen: 1, expectedSteeringRev: nil))

    let nextGen = arbiter.bumpDisplayGeneration()
    XCTAssertEqual(nextGen, 2)
    XCTAssertEqual(arbiter.validateObservation(expectedDisplayGen: 1, expectedSteeringRev: nil), .staleObservation)
    XCTAssertNil(arbiter.validateObservation(expectedDisplayGen: 2, expectedSteeringRev: nil))

    arbiter.updateSteeringRevision(3)
    XCTAssertEqual(arbiter.steeringRevision, 3)
    XCTAssertEqual(arbiter.validateObservation(expectedDisplayGen: 2, expectedSteeringRev: 2), .superseded)
    XCTAssertNil(arbiter.validateObservation(expectedDisplayGen: 2, expectedSteeringRev: 3))

    XCTAssertEqual(InputArbiter.quietPeriodMs(for: .localMouse, isMouseMove: true), 350)
    XCTAssertEqual(InputArbiter.quietPeriodMs(for: .localMouse, isMouseMove: false), 800)
    XCTAssertEqual(InputArbiter.quietPeriodMs(for: .localKey), 1200)
    XCTAssertEqual(InputArbiter.quietPeriodMs(for: .emergencyStop), 0)

    // 2. Small-control peak-cell diff catches a 14px checkbox toggle even when 64x64 mean diff < 1.0.
    let base = [UInt8](repeating: 100, count: 256)
    var checkbox = base
    for i in [119, 120, 135, 136] { checkbox[i] = 130 }
    XCTAssertLessThan(LivePixelDiff.meanAbsDiff(base, checkbox), 1.0)
    XCTAssertFalse(LivePixelDiff.didChange(base, checkbox))
    XCTAssertTrue(LivePixelDiff.didSmallControlChange(base, checkbox))

    var noise = base
    noise[0] = 128
    noise[1] = 128
    XCTAssertFalse(LivePixelDiff.didSmallControlChange(base, noise))

    // 3. Logarithmic cursor settle timing.
    XCTAssertEqual(LiveActionExecutor.cursorMoveDelayMs(distancePoints: 15), 0)
    XCTAssertEqual(LiveActionExecutor.cursorMoveDelayMs(distancePoints: 500, fast: true), 0)
    let shortDelay = LiveActionExecutor.cursorMoveDelayMs(distancePoints: 80)
    let longDelay = LiveActionExecutor.cursorMoveDelayMs(distancePoints: 1600)
    XCTAssertGreaterThan(shortDelay, 0)
    XCTAssertGreaterThan(longDelay, shortDelay)
    XCTAssertLessThanOrEqual(longDelay, 85)

    // 4. Catmull-Rom multi-waypoint drag interpolation passes smoothly to destination.
    let waypoints = [
      CGPoint(x: 100, y: 100),
      CGPoint(x: 240, y: 180),
      CGPoint(x: 420, y: 120),
    ]
    let path = LiveActionExecutor.interpolateDragPath(points: waypoints, stepPx: 34.0)
    XCTAssertGreaterThanOrEqual(path.count, 8)
    let finalPt = try XCTUnwrap(path.last)
    XCTAssertEqual(finalPt.x, 420, accuracy: 0.5)
    XCTAssertEqual(finalPt.y, 120, accuracy: 0.5)
  }

  // MARK: - 21. Skydive Speed & Execution Overhaul (SVG Patch, Tiling Verify, Spatial Anchor, Dock Guard, OCR Merge, Audio Gap)

  func testOverhaulSvgPatchExactWhitespaceZeroMatchAppendAndSummary() {
    let rawSvg = """
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">
      <!-- dog base -->
      <circle
        cx="500"
        cy="500"
        r="120"
        fill="#ff9f43"
        stroke="#222222" />
      <ellipse cx="460" cy="470" rx="14" ry="18" fill="#111111"/>
    </svg>
    """
    let sanitized = LiveSvgSanitizer.sanitize(rawSvg) ?? rawSvg

    // 1. Exact literal match replaces cleanly and reports matchedCount == 1.
    let exact = LiveOverlayWindow.applySvgPatch(
      rawSvg: rawSvg,
      sanitizedSvg: sanitized,
      find: ##"fill="#ff9f43""##,
      replace: ##"fill="#38bdf8""##,
      append: nil
    )
    XCTAssertEqual(exact.matchedCount, 1)
    XCTAssertTrue(exact.updatedRaw.contains(##"fill="#38bdf8""##))
    XCTAssertFalse(exact.updatedRaw.contains(##"fill="#ff9f43""##))

    // 2. Whitespace-tolerant regex matches across newlines/indentation differences.
    let wsMatch = LiveOverlayWindow.applySvgPatch(
      rawSvg: rawSvg,
      sanitizedSvg: sanitized,
      find: ##"<circle cx="500" cy="500" r="120" fill="#ff9f43" stroke="#222222"/>"##,
      replace: ##"<circle cx="500" cy="500" r="150" fill="#f59e0b" stroke="#222222"/>"##,
      append: nil
    )
    XCTAssertEqual(wsMatch.matchedCount, 1)
    XCTAssertTrue(wsMatch.updatedRaw.contains(##"r="150""##))
    XCTAssertTrue(wsMatch.updatedRaw.contains(##"fill="#f59e0b""##))

    // 3. Zero-match returns matchedCount == 0 and leaves rawSvg untouched.
    let miss = LiveOverlayWindow.applySvgPatch(
      rawSvg: rawSvg,
      sanitizedSvg: sanitized,
      find: "does-not-exist-anywhere",
      replace: "noop",
      append: nil
    )
    XCTAssertEqual(miss.matchedCount, 0)
    XCTAssertEqual(miss.updatedRaw, rawSvg)

    // 4. Append inserts new SVG fragment immediately before closing `</svg>`.
    let appended = LiveOverlayWindow.applySvgPatch(
      rawSvg: rawSvg,
      sanitizedSvg: sanitized,
      find: nil,
      replace: nil,
      append: ##"<rect id="hat" x="420" y="260" width="160" height="55" fill="#ef4444"/>"##
    )
    XCTAssertEqual(appended.matchedCount, 0)
    XCTAssertTrue(appended.updatedRaw.contains(##"<rect id="hat" x="420" y="260" width="160" height="55" fill="#ef4444"/></svg>"##))

    // 5. Element summary lists concise opening tags/comments and enforces limit.
    let summary = LiveOverlayWindow.summarizeSvgElements(rawSvg, limit: 3)
    XCTAssertEqual(summary.count, 3)
    XCTAssertTrue(summary[0].hasPrefix("<svg "))
    XCTAssertEqual(summary[1], "<!-- dog base -->")
    XCTAssertTrue(summary[2].hasPrefix("<circle cx=\"500\""))
  }

  func testOverhaulWindowLayoutFrameMatchesTargetJitterVsStall() {
    let leftTarget = CGRect(x: 0, y: 25, width: 1280, height: 1355)
    let rightTarget = CGRect(x: 1280, y: 25, width: 1280, height: 1355)
    let maxTarget = CGRect(x: 0, y: 25, width: 2560, height: 1355)

    // Terminal character-cell rounding jitter (within dx<=64, dy<=64, dw<=140, dh<=140) passes cleanly.
    let cellRoundedLeft = CGRect(x: 0, y: 25, width: 1212, height: 1290)
    XCTAssertTrue(LiveWindowLayout.frameMatchesTarget(cellRoundedLeft, target: leftTarget, action: .left))

    // Window that stalled small fails `.left` and `.max`.
    let stalledSmall = CGRect(x: 0, y: 25, width: 720, height: 480)
    XCTAssertFalse(LiveWindowLayout.frameMatchesTarget(stalledSmall, target: leftTarget, action: .left))
    XCTAssertFalse(LiveWindowLayout.frameMatchesTarget(stalledSmall, target: maxTarget, action: .max))

    // Window stuck on the wrong half of the screen fails `.left`, passes `.right`.
    let stuckRight = CGRect(x: 1280, y: 25, width: 1280, height: 1355)
    XCTAssertFalse(LiveWindowLayout.frameMatchesTarget(stuckRight, target: leftTarget, action: .left))
    XCTAssertTrue(LiveWindowLayout.frameMatchesTarget(stuckRight, target: rightTarget, action: .right))
  }

  func testOverhaulCanvasSpatialAnchorAndPanelOriginOrientation() throws {
    let topRight = try XCTUnwrap(LiveCanvasWidgetManager.resolveAnchor("top-right"))
    let topRightCn = try XCTUnwrap(LiveCanvasWidgetManager.resolveAnchor("右上角"))
    let bottomRight = try XCTUnwrap(LiveCanvasWidgetManager.resolveAnchor("bottom-right"))
    let bottomRightCn = try XCTUnwrap(LiveCanvasWidgetManager.resolveAnchor("右下角"))
    XCTAssertEqual(topRight.x, 0.85, accuracy: 0.001)
    XCTAssertEqual(topRight.y, 0.14, accuracy: 0.001)
    XCTAssertEqual(topRightCn.x, topRight.x, accuracy: 0.001)
    XCTAssertEqual(topRightCn.y, topRight.y, accuracy: 0.001)
    XCTAssertEqual(bottomRight.x, 0.85, accuracy: 0.001)
    XCTAssertEqual(bottomRight.y, 0.84, accuracy: 0.001)
    XCTAssertEqual(bottomRightCn.x, bottomRight.x, accuracy: 0.001)
    XCTAssertEqual(bottomRightCn.y, bottomRight.y, accuracy: 0.001)

    // Semantic `anchor` overrides inverted raw `x`/`y` in `WidgetSpec.parse`.
    let spec = try XCTUnwrap(LiveCanvasWidgetManager.WidgetSpec.parse([
      "id": "nba_76ers",
      "widget": "scoreboard",
      "anchor": "top-right",
      "home": "76人",
      "homeScore": "111",
      "away": "独行侠",
      "awayScore": "108",
      "x": 0.12,
      "y": 0.90,
    ]))
    XCTAssertEqual(spec.x ?? -1, 0.85, accuracy: 0.001)
    XCTAssertEqual(spec.y ?? -1, 0.14, accuracy: 0.001)

    // In AppKit coordinates (Y grows upward), "top-right" MUST land near maxY and "bottom-right" near minY
    // on BOTH main display and non-zero-origin secondary display — NEVER inverted!
    let panelSize = CGSize(width: 280, height: 140)
    let displays = [
      CGRect(x: 0, y: 0, width: 2560, height: 1440),
      CGRect(x: 1512, y: -398, width: 2560, height: 1440),
    ]
    for screenFrame in displays {
      let trOrigin = LiveCanvasWidgetManager.panelOrigin(
        normalizedX: topRight.x,
        normalizedY: topRight.y,
        size: panelSize,
        in: screenFrame
      )
      let brOrigin = LiveCanvasWidgetManager.panelOrigin(
        normalizedX: bottomRight.x,
        normalizedY: bottomRight.y,
        size: panelSize,
        in: screenFrame
      )
      XCTAssertGreaterThan(trOrigin.x, screenFrame.midX, "top-right must sit on right half")
      XCTAssertGreaterThan(brOrigin.x, screenFrame.midX, "bottom-right must sit on right half")
      XCTAssertGreaterThan(trOrigin.y, screenFrame.midY, "top-right must sit in upper half (AppKit Y-up)")
      XCTAssertLessThan(brOrigin.y, screenFrame.midY, "bottom-right must sit in lower half (AppKit Y-up)")
      XCTAssertGreaterThan(trOrigin.y - brOrigin.y, 700, "top-right and bottom-right must stay clearly separated")
      XCTAssertLessThanOrEqual(trOrigin.y + panelSize.height, screenFrame.maxY - 16, "top-right must clear top edge/menu bar")
      XCTAssertGreaterThanOrEqual(brOrigin.y, screenFrame.minY + 16, "bottom-right must clear bottom edge/Dock")
    }
  }

  func testOverhaulScoreTextMatchDockCrossBarGuardOcrMergeAndAudioGap() {
    // 1. Dock click with `near=[0.65, 0.97]` strongly rejects top-left Menu Bar `(0.031, 0.010)` (< 52.0)
    //    while bottom Dock `(0.64, 0.96)` scores >= 100.0.
    let dockNear = CGPoint(x: 0.65, y: 0.97)
    let topMenuBarScore = LiveAXInspector.scoreTextMatch(
      query: "Ghostty",
      candidate: "Ghostty",
      interactive: true,
      center: CGPoint(x: 0.031, y: 0.010),
      near: dockNear
    )
    let bottomDockScore = LiveAXInspector.scoreTextMatch(
      query: "Ghostty",
      candidate: "Ghostty",
      interactive: true,
      center: CGPoint(x: 0.64, y: 0.96),
      near: dockNear
    )
    XCTAssertLessThan(topMenuBarScore, 52.0, "Top-left menu bar must be strongly rejected when near targets bottom Dock")
    XCTAssertGreaterThanOrEqual(bottomDockScore, 100.0, "Bottom Dock match near [0.65, 0.97] must score >= 100")

    // Bilingual/typo app alias variants cover Ghosty -> Ghostty and 微信 -> WeChat.
    XCTAssertTrue(LiveAXInspector.queryVariants(for: "ghosty").contains("ghostty"))
    XCTAssertTrue(LiveAXInspector.queryVariants(for: "微信").contains("wechat"))

    // 2. OCR fallback merge deduplicates against existing AX elements while preserving unique `oN` items.
    let axElements = [
      LiveAxElement(id: "e1", r: "btn", t: "发送", v: nil, b: [0.80, 0.88, 0.06, 0.04], ax: ["press"], f: nil, dis: nil),
      LiveAxElement(id: "e2", r: "field", t: "搜索", v: nil, b: [0.10, 0.08, 0.14, 0.04], ax: ["press"], f: nil, dis: nil),
    ]
    let ocrElements = [
      // Duplicate of `e1` within 0.03 center distance with matching text -> MUST be deduplicated.
      LiveAxElement(id: "o1", r: "ocr", t: "发送", v: nil, b: [0.805, 0.882, 0.055, 0.036], ax: ["press"], f: nil, dis: nil),
      // Unique OCR chat row & button -> MUST be preserved and re-indexed as `o1`, `o2`.
      LiveAxElement(id: "o2", r: "ocr", t: "文件传输助手", v: nil, b: [0.12, 0.24, 0.12, 0.04], ax: ["press"], f: nil, dis: nil),
      LiveAxElement(id: "o3", r: "ocr", t: "通讯录", v: nil, b: [0.03, 0.22, 0.05, 0.04], ax: ["press"], f: nil, dis: nil),
    ]
    let merged = LivePerceptionTap.mergeOcrFallbackElements(axElements: axElements, ocrElements: ocrElements, maxTotal: 40)
    XCTAssertEqual(merged.count, 4)
    XCTAssertEqual(merged[0].id, "e1")
    XCTAssertEqual(merged[1].id, "e2")
    XCTAssertEqual(merged[2].id, "o1")
    XCTAssertEqual(merged[2].r, "ocr")
    XCTAssertEqual(merged[2].t, "文件传输助手")
    XCTAssertEqual(merged[2].ax, ["press"])
    XCTAssertEqual(merged[3].id, "o2")
    XCTAssertEqual(merged[3].t, "通讯录")

    // 3. Handsfree uplink anti-chop silence gap is raised to 480ms (explicit PTT stays 0ms).
    XCTAssertEqual(LiveAudioBridge.uplinkEndOfSpeechGapMs, 480)
    XCTAssertEqual(LiveAudioBridge.uplinkMinVoicedPackets, 3)
  }

  func testWave3CodexBundleAliasMenuCategoryGuardAndOcrThreshold() {
    // 1. `Codex` MUST match `com.openai.codex` (even when localizedName is "ChatGPT") over `Codex 原文批注`.
    let candidates = [
      LiveWindowCandidate(pid: 101, app: "Codex 原文批注", bundle: "local.sidelark.codex-origin", bundleName: "Codex 原文批注", isRegular: true),
      LiveWindowCandidate(pid: 202, app: "ChatGPT", bundle: "com.openai.codex", bundleName: "Codex", isRegular: true),
    ]
    let ranked = LiveWindowLayout.matchRunningApps(query: "Codex", candidates: candidates)
    XCTAssertEqual(ranked.first?.bundle, "com.openai.codex")

    // 2. Bare top-level menu category ("Window", "File") MUST stay strictly below trigger threshold (55)
    //    so `"Window"` NEVER triggers `"File > New Window"`, while specific commands still trigger cleanly.
    let windowToNewWindow = LiveMenuMatcher.score(query: "Window", title: "New Window", path: "File > New Window")
    XCTAssertLessThan(windowToNewWindow, 55.0, "Bare 'Window' must never auto-trigger 'File > New Window'")
    let windowToOwnSubmenu = LiveMenuMatcher.score(query: "Window", title: "Minimize", path: "Window > Minimize")
    XCTAssertLessThan(windowToOwnSubmenu, 55.0, "Bare 'Window' must stay below trigger threshold")
    XCTAssertGreaterThanOrEqual(windowToOwnSubmenu, 35.0, "Bare 'Window' should still appear in action=list")

    let explicitNewWindow = LiveMenuMatcher.score(query: "New Window", title: "New Window", path: "File > New Window")
    XCTAssertGreaterThanOrEqual(explicitNewWindow, 100.0)
    let bareTabToCloseTab = LiveMenuMatcher.score(query: "Tab", title: "Close Tab", path: "File > Close Tab")
    XCTAssertLessThan(bareTabToCloseTab, 55.0)

    // 3. Sparse OCR fallback threshold covers WeChat/Ghostty/Blender even with toolbar controls.
    XCTAssertEqual(LiveSession.ocrFallbackElementThreshold, 14)
  }

  func testWave4WindowRectVisionROIClippingAndControlAbortedDuringPost() throws {
    // 1. WeChat window rect [0.075, 0.1306, 0.4078, 0.6535] (left 40% of a 2560x1440 screen)
    //    must convert cleanly to bottom-left Vision ROI strictly staying within the left half.
    let wechatRect = [0.075, 0.1306, 0.4078, 0.6535]
    let roi = try XCTUnwrap(LivePerceptionTap.visionROI(fromWindowRect: wechatRect))
    XCTAssertEqual(Double(roi.minX), 0.067, accuracy: 0.002)
    XCTAssertEqual(Double(roi.width), 0.4238, accuracy: 0.002)
    // Bottom-left Y = 1 - (0.1306 + 0.6535 + 0.008) = 0.2079
    XCTAssertEqual(Double(roi.minY), 0.2079, accuracy: 0.002)
    XCTAssertEqual(Double(roi.height), 0.6695, accuracy: 0.002)
    XCTAssertLessThan(Double(roi.maxX), 0.52, "Active-window ROI must never leak into the right-side background app")
    XCTAssertNil(LivePerceptionTap.visionROI(fromWindowRect: nil))
    XCTAssertNil(LivePerceptionTap.visionROI(fromWindowRect: [0.0, 0.0, 0.01, 0.01]))

    // 2. Render synthetic 2-column image: "WeChatMsg" on left (inside windowRect) vs "BackgroundIDE"
    //    on right (outside windowRect). Window-clipped OCR MUST find only left text and ignore right text!
    let width = 1280
    let height = 720
    let rep = try XCTUnwrap(NSBitmapImageRep(
      bitmapDataPlanes: nil,
      pixelsWide: width,
      pixelsHigh: height,
      bitsPerSample: 8,
      samplesPerPixel: 4,
      hasAlpha: true,
      isPlanar: false,
      colorSpaceName: .deviceRGB,
      bytesPerRow: 0,
      bitsPerPixel: 0
    ))
    let gctx = try XCTUnwrap(NSGraphicsContext(bitmapImageRep: rep))
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = gctx
    NSColor.white.setFill()
    NSRect(x: 0, y: 0, width: width, height: height).fill()
    let attrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 36, weight: .semibold),
      .foregroundColor: NSColor.black,
    ]
    // AppKit Y grows upward: y=460 is top-left area (~0.32 top-down); x=160 is inside [0.075..0.483].
    NSAttributedString(string: "WeChatMsg", attributes: attrs).draw(at: NSPoint(x: 160, y: 460))
    // Right half: x=820 (~0.64 normalized) sits strictly outside WeChat's windowRect.
    NSAttributedString(string: "BackgroundIDE", attributes: attrs).draw(at: NSPoint(x: 820, y: 460))
    NSGraphicsContext.restoreGraphicsState()
    let cgImage = try XCTUnwrap(rep.cgImage)

    let clipped = LivePerceptionTap.extractVisibleTextElements(from: cgImage, maxItems: 16, budgetSeconds: 1.5, windowRect: wechatRect)
    XCTAssertTrue(clipped.contains { $0.t?.contains("WeChatMsg") == true }, "Expected left-window OCR hit; got \(clipped.compactMap(\.t))")
    XCTAssertFalse(clipped.contains { $0.t?.contains("BackgroundIDE") == true }, "Background text outside windowRect must be excluded; got \(clipped.compactMap(\.t))")

    // 3. Control.abortedDuringPost flips true whenever `shouldAbort` suppresses a synthetic click
    //    so `LiveActionExecutor` NEVER lies `ok: true` when a click was actually dropped.
    var fds: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
    defer {
      Darwin.close(fds[0])
      Darwin.close(fds[1])
    }
    let link = Link(input: fds[0], output: fds[1])
    var abortFlag = false
    let ctrl = Control(
      id: "wave4-test",
      link: link,
      bounds: { CGRect(x: 0, y: 0, width: 2560, height: 1440) },
      dryRun: true,
      trustedOverride: true,
      origin: .aiAgent,
      shouldAbort: { abortFlag }
    )
    ctrl.handleAiAbsoluteMove(to: CGPoint(x: 500, y: 400))
    XCTAssertFalse(ctrl.abortedDuringPost)
    abortFlag = true
    ctrl.handle(["t": "down", "b": "left", "n": 1])
    XCTAssertTrue(ctrl.abortedDuringPost, "Suppressed mouseDown must set abortedDuringPost so executor aborts truthfully")
  }

  func testWave5MagneticAxSnappingAntiOverlapCanvasLayoutAndPatchSvgEmptyFindGuard() throws {
    // 1. Magnetic AX snapping: a corner click at (0.714, 0.858) grazing Antigravity's tiny 21x20pt
    //    `Expand queued messages` button [0.7059, 0.8569, 0.0082, 0.0139] snaps dead-center!
    let displayBounds = CGRect(x: 0, y: 0, width: 2560, height: 1440)
    let expandHit = LiveAXInspector.HitElementInfo(
      app: "Antigravity",
      role: "btn",
      title: "Expand queued messages",
      bounds: [0.7059, 0.8569, 0.0082, 0.0139]
    )
    let snapped = try XCTUnwrap(
      LiveActionExecutor.magneticSnapPoint(
        requested: CGPoint(x: 0.714, y: 0.858),
        hit: expandHit,
        displayBounds: displayBounds
      )
    )
    XCTAssertEqual(Double(snapped.x), 0.7100, accuracy: 0.0005)
    XCTAssertEqual(Double(snapped.y), 0.8639, accuracy: 0.0005)

    // Large containers (> 140pt wide) or non-interactive roles MUST NEVER snap!
    let largeContainer = LiveAXInspector.HitElementInfo(
      app: "WeChat",
      role: "other",
      title: nil,
      bounds: [0.075, 0.130, 0.408, 0.653]
    )
    XCTAssertNil(LiveActionExecutor.magneticSnapPoint(requested: CGPoint(x: 0.15, y: 0.30), hit: largeContainer, displayBounds: displayBounds))

    // 2. Anti-overlap card stacking: placing a second card at the exact same `top-left` origin
    //    MUST automatically stack cleanly below the first card with >= 14pt gap and ZERO intersection!
    let visible = CGRect(x: 0, y: 60, width: 2560, height: 1355)
    let cardSize = CGSize(width: 280, height: 140)
    let firstOrigin = LiveCanvasWidgetManager.panelOrigin(normalizedX: 0.15, normalizedY: 0.14, size: cardSize, in: visible)
    let firstFrame = CGRect(origin: firstOrigin, size: cardSize)
    let secondOrigin = LiveCanvasWidgetManager.resolveNonOverlappingOrigin(
      desired: firstOrigin,
      size: cardSize,
      existingFrames: [firstFrame],
      in: visible,
      gap: 14
    )
    let secondFrame = CGRect(origin: secondOrigin, size: cardSize)
    XCTAssertFalse(firstFrame.intersects(secondFrame), "Second card at same anchor must NEVER overlap first card")
    XCTAssertLessThanOrEqual(secondFrame.maxY, firstFrame.minY - 13, "Second card must cascade cleanly below first card in AppKit Y-up coords")
  }

  /// Calculator replay (live-976e19139936): text="AC" must never match Antigravity's "Go Back", and
  /// keypad glyphs the model reads off the screen must reach the AX names Calculator publishes.
  func testBenchmarkD6ShortAndSymbolQueriesMatchWholeLabelsOnly() {
    let near = CGPoint(x: 0.273, y: 0.281)
    let goBack = LiveAXInspector.scoreTextMatch(query: "AC", candidate: "Go Back", interactive: true, center: CGPoint(x: 0.052, y: 0.035), near: near)
    XCTAssertEqual(goBack, 0, "substring 'ac' inside 'back' is not a match")
    let allClear = LiveAXInspector.scoreTextMatch(query: "AC", candidate: "全部清除", interactive: true, center: CGPoint(x: 0.152, y: 0.25), near: near)
    XCTAssertGreaterThanOrEqual(allClear, 92)
    XCTAssertGreaterThanOrEqual(LiveAXInspector.scoreTextMatch(query: "×", candidate: "乘", interactive: true, center: .zero, near: nil), 92)
    XCTAssertGreaterThanOrEqual(LiveAXInspector.scoreTextMatch(query: "=", candidate: "等于", interactive: true, center: .zero, near: nil), 92)
    XCTAssertGreaterThanOrEqual(LiveAXInspector.scoreTextMatch(query: "7", candidate: "7", interactive: true, center: .zero, near: nil), 100)
    XCTAssertEqual(LiveAXInspector.scoreTextMatch(query: "7", candidate: "2027年报", interactive: true, center: .zero, near: nil), 0)
    // Live replay live-7b69e93252f1: digits inside version strings / OCR menu-bar lines are not keys.
    XCTAssertEqual(LiveAXInspector.scoreTextMatch(query: "1", candidate: "Checking Commits For 8.1.16 OTA", interactive: true, center: .zero, near: nil), 0)
    XCTAssertEqual(LiveAXInspector.scoreTextMatch(query: "乘", candidate: "Q + N ⅔× 12月21日周- 16:34", interactive: false, center: .zero, near: nil), 0)
    XCTAssertGreaterThanOrEqual(LiveAXInspector.scoreTextMatch(query: "6", candidate: "\u{200e}6", interactive: true, center: .zero, near: nil), 100)
    // Latin words match on word boundaries only.
    XCTAssertGreaterThan(LiveAXInspector.scoreTextMatch(query: "back", candidate: "Go Back", interactive: true, center: .zero, near: nil), 52)
    XCTAssertEqual(LiveAXInspector.scoreTextMatch(query: "ack", candidate: "Go Back", interactive: true, center: .zero, near: nil), 0)
    // Two-character CJK words stay fuzzy (发送(S), 系统设置中心).
    XCTAssertGreaterThan(LiveAXInspector.scoreTextMatch(query: "发送", candidate: "发送(S)", interactive: true, center: .zero, near: nil), 52)
    // A partial match far from where the model pointed is a different control.
    XCTAssertEqual(LiveAXInspector.scoreTextMatch(query: "设置", candidate: "系统设置中心", interactive: true, center: CGPoint(x: 0.9, y: 0.9), near: CGPoint(x: 0.1, y: 0.1)), 0)
  }

  func testBenchmarkD5MultiDisplayNormalizedRectAndLiveMoveRect() throws {
    // [B5.1] Top-down normalized rect round-trip on BOTH main 2560x1440 AND negative-origin secondary (-1800, 271) displays:
    let mainScreen = CGRect(x: 0, y: 0, width: 2560, height: 1440)
    let secondaryScreen = CGRect(x: -1800, y: 271, width: 1800, height: 1169)
    let size = CGSize(width: 280, height: 140)

    for screen in [mainScreen, secondaryScreen] {
      for (nx, ny) in [(0.15, 0.14), (0.85, 0.14), (0.15, 0.84), (0.85, 0.84), (0.50, 0.50)] {
        let origin = LiveCanvasWidgetManager.panelOrigin(normalizedX: nx, normalizedY: ny, size: size, in: screen)
        let norm = LiveCanvasWidgetManager.normalizedRect(for: CGRect(origin: origin, size: size), in: screen)
        XCTAssertEqual(norm.count, 4)
        let midX = norm[0] + norm[2] * 0.5
        let midY = norm[1] + norm[3] * 0.5
        XCTAssertEqual(midX, nx, accuracy: 0.015, "Horizontal center must round-trip cleanly on \(screen)")
        XCTAssertEqual(midY, ny, accuracy: 0.015, "Vertical top-down center must round-trip cleanly on \(screen)")
      }
    }

    // [B5.2] Moving an SVG via `moveCanvasObjectReturningRect` reports the exact live normalized rect back to Host
    // so subsequent relative placements (`above`/`below`/`leftOf`/`rightOf`) NEVER read stale coordinates!
    let overlay = LiveOverlayWindow(displayID: CGMainDisplayID())
    let sampleSvg = ##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="200" fill="#fbbf24"/></svg>"##
    XCTAssertTrue(overlay.upsertCanvasSvg(id: "svg_weather", rawSvg: sampleSvg, rect: CGRect(x: 0.38, y: 0.05, width: 0.24, height: 0.28)))
    let moveRes = overlay.moveCanvasObjectReturningRect(
      id: "svg_weather",
      rect: CGRect(x: 0.73, y: 0.66, width: 0.24, height: 0.28),
      x: 0.85,
      y: 0.84,
      w: nil,
      h: nil
    )
    XCTAssertTrue(moveRes.moved)
    let liveRect = try XCTUnwrap(moveRes.rect)
    XCTAssertEqual(liveRect[0], 0.73, accuracy: 0.001)
    XCTAssertEqual(liveRect[1], 0.66, accuracy: 0.001)
    XCTAssertEqual(liveRect[2], 0.24, accuracy: 0.001)
    XCTAssertEqual(liveRect[3], 0.28, accuracy: 0.001)

    // [B5.3] `patchCanvasSvg` MUST return `ok: false` when `find` matches 0 substrings even when `rect` is supplied.
    let badPatch = overlay.patchCanvasSvg(
      id: "svg_weather",
      find: "NON_EXISTENT_TOKEN",
      replace: "#000000",
      append: nil,
      rect: CGRect(x: 0.73, y: 0.355, width: 0.24, height: 0.28)
    )
    XCTAssertFalse(badPatch.ok)
    XCTAssertEqual(badPatch.matchedCount, 0)
  }
}
