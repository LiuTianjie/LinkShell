import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
@testable import LinkShell
@testable import LinkShellScreen
import WebRTC
import XCTest

final class MacAuditRegressionTests: XCTestCase {

  // MARK: - Helpers

  private final class DummyFrameSink: DesktopScreenFrameSink {
    func receive(_ picture: DesktopScreenFrame) {}
    func receiveImmediate(_ picture: DesktopScreenFrame) {}
  }

  private final class DummyScreenOutput: NSObject, DesktopScreenOutput {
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

  private final class MockTapHandle: SystemShortcutTapHandle {
    var enabled = true
    var invalidated = false
    func setEnabled(_ enabled: Bool) { self.enabled = enabled }
    func invalidate() { invalidated = true; enabled = false }
  }

  private func drainPipeLines(_ fd: Int32) -> [[String: Any]] {
    var flags = fcntl(fd, F_GETFL)
    flags |= O_NONBLOCK
    _ = fcntl(fd, F_SETFL, flags)
    var data = Data()
    var buf = [UInt8](repeating: 0, count: 4096)
    while true {
      let n = Darwin.read(fd, &buf, buf.count)
      if n > 0 { data.append(buf, count: n) } else { break }
    }
    return data.split(separator: 10).compactMap { line in
      (try? JSONSerialization.jsonObject(with: Data(line))) as? [String: Any]
    }
  }

  // MARK: - 1. NativeCompactInput Long Text Chunking (> 768 UTF-8 Bytes)

  func testNativeCompactInputChunksLongUTF8TextWithoutDroppingOrSplittingScalars() throws {
    let longText = String(repeating: "你好世界", count: 160) + "🚀" + String(repeating: "A", count: 500)
    XCTAssertGreaterThan(longText.utf8.count, 2000)

    let packed = NativeCompactInput.packAll(command: ["t": "text", "s": longText])
    XCTAssertGreaterThan(packed.count, 3)

    var reconstructed = ""
    for (idx, item) in packed.enumerated() {
      XCTAssertEqual(item.kind, 7)
      XCTAssertLessThanOrEqual(item.payload.count, NativeCompactInput.maxTextChunkUTF8Bytes)
      let unpacked = try XCTUnwrap(NativeCompactInput.unpack(event: NativeReliableInputEvent(
        generation: 1,
        seq: UInt32(idx + 1),
        kind: item.kind,
        payload: item.payload
      )))
      XCTAssertEqual(unpacked["t"] as? String, "text")
      let piece = try XCTUnwrap(unpacked["s"] as? String)
      XCTAssertFalse(piece.contains("\u{FFFD}"))
      reconstructed += piece
    }
    XCTAssertEqual(reconstructed, longText)
  }

  // MARK: - 2. NativeTransportSession Pre-Start Callback Registration & Clean Close

  func testNativeTransportSessionRegistersCallbacksBeforeEngineStartAndClosesCleanly() throws {
    var cfg = NativeTransportConfig()
    cfg.bindAddr = "127.0.0.1:0"
    cfg.advertisedIPs = ["127.0.0.1"]
    cfg.handshakeTimeoutMs = 1000

    var configuredInsideInit = false
    let sender = try XCTUnwrap(NativeTransportSession(sender: true, config: cfg, configure: { session in
      configuredInsideInit = true
      session.onStateChanged = { _, _, _ in }
      session.onLocalCandidate = { _ in }
    }))
    XCTAssertTrue(configuredInsideInit, "configure closure must run synchronously before engine start")
    let offer = try XCTUnwrap(sender.senderOfferJSON())
    XCTAssertFalse(offer.isEmpty)

    var receiverConfigured = false
    let receiver = try XCTUnwrap(NativeTransportSession(sender: false, config: cfg, configure: { session in
      receiverConfigured = true
      session.onStateChanged = { _, _, _ in }
      session.onVideoFrame = { _, _ in }
    }))
    XCTAssertTrue(receiverConfigured)

    // Concurrent close calls must be idempotent and safe against Rust thread teardown.
    DispatchQueue.concurrentPerform(iterations: 4) { _ in
      sender.close()
      receiver.close()
    }
  }

  // MARK: - 3. NativeDirectReceiver Deinit Without Deadlock & configure.error Recovery

  func testNativeDirectReceiverDeinitDoesNotDeadlockWhenReleasedWithoutStop() {
    let sink = DummyFrameSink()
    weak var weakReceiver: NativeDirectReceiver?
    let done = expectation(description: "receiver deinitialized cleanly")

    DispatchQueue.global(qos: .userInteractive).async {
      autoreleasepool {
        let receiver = NativeDirectReceiver(frameSink: sink)
        weakReceiver = receiver
        receiver.receiveSignal([
          "session": [
            "t": "capabilities",
            "version": 1,
            "configure": true,
            "display": 0,
            "generation": 1,
            "paused": false,
          ],
        ])
        receiver.setControl(true)
        // Release without calling `stop()` first; deinit must not call `queue.sync` or deadlock.
        _ = receiver
      }
      // Give any queued async blocks a brief moment to complete and release weak captures.
      Thread.sleep(forTimeInterval: 0.05)
      done.fulfill()
    }

    wait(for: [done], timeout: 3.0)
    XCTAssertNil(weakReceiver, "NativeDirectReceiver must deallocate cleanly without self-deadlock")
  }

  func testNativeDirectReceiverClearsPendingConfigOnConfigureError() {
    let sink = DummyFrameSink()
    let receiver = NativeDirectReceiver(frameSink: sink)
    defer { receiver.stop() }

    let controlRequestedAgain = expectation(description: "control re-requested after configure.error")
    var controlRequests = 0
    receiver.onSignal = { signal in
      if signal["t"] as? String == "control" {
        controlRequests += 1
        if controlRequests == 2 {
          controlRequestedAgain.fulfill()
        }
      }
    }

    receiver.setControl(true)
    receiver.receiveSignal([
      "session": [
        "t": "capabilities",
        "version": 1,
        "configure": true,
        "display": 0,
        "generation": 1,
        "paused": false,
      ],
    ])
    // Begin an in-band configure that sets `pendingConfigRequestId = 2` and locks input.
    receiver.receiveSignal([
      "t": "screen.configure",
      "requestId": 2,
      "display": 1,
      "paused": false,
    ])
    // Host rejects the configure; receiver must clear `pendingConfigRequestId` so input unlocks.
    receiver.receiveSignal([
      "session": [
        "t": "configure.error",
        "requestId": 2,
        "message": "所选显示器已断开",
      ],
    ])

    wait(for: [controlRequestedAgain], timeout: 3.0)
    XCTAssertEqual(controlRequests, 2)
  }

  // MARK: - 4. ScreenPrivacy Retain Cycle Fix & Curtain Hot-Update Notification

  func testScreenPrivacyDeallocatesCleanlyAndPostsCurtainChangeNotifications() {
    weak var weakPrivacy: ScreenPrivacy?
    var notifications = 0
    var observer: NSObjectProtocol?

    autoreleasepool {
      var appliedStates: [Bool] = []
      let privacy = ScreenPrivacy(
        applyCurtain: { enabled in
          appliedStates.append(enabled)
          return enabled ? [CGWindowID(4242)] : []
        },
        lockHost: {}
      )
      weakPrivacy = privacy
      observer = NotificationCenter.default.addObserver(
        forName: ScreenPrivacy.curtainDidChangeNotification,
        object: privacy,
        queue: nil
      ) { _ in
        notifications += 1
      }

      _ = privacy.apply(curtain: true, lockOnDisconnect: false)
      XCTAssertEqual(privacy.curtainWindowIDs(), [4242])
      XCTAssertEqual(notifications, 1)

      _ = privacy.apply(curtain: false)
      XCTAssertTrue(privacy.curtainWindowIDs().isEmpty)
      XCTAssertEqual(notifications, 2)

      _ = privacy.apply(curtain: true)
      XCTAssertEqual(notifications, 3)

      _ = privacy.viewerDisconnected(remainingViewers: 0)
      XCTAssertTrue(privacy.curtainWindowIDs().isEmpty)
      XCTAssertEqual(notifications, 4)
      XCTAssertEqual(appliedStates, [true, false, true, false])
    }

    if let observer {
      NotificationCenter.default.removeObserver(observer)
    }
    XCTAssertNil(weakPrivacy, "ScreenPrivacy must not self-retain via closure capture")
  }

  // MARK: - 5. ScreenMicRingBuffer Heap-Allocated unfair lock Concurrent Stress

  func testScreenMicRingBufferConcurrentReadWriteIsThreadSafe() {
    let ring = ScreenMicRingBuffer()
    let group = DispatchGroup()
    let sampleBlock = [Float](repeating: 0.25, count: 480)

    group.enter()
    DispatchQueue.global(qos: .userInteractive).async {
      for _ in 0..<400 {
        ring.write(sampleBlock)
      }
      group.leave()
    }

    group.enter()
    DispatchQueue.global(qos: .userInteractive).async {
      var out = [Float](repeating: 0, count: 480)
      for _ in 0..<400 {
        out.withUnsafeMutableBufferPointer { ptr in
          if let base = ptr.baseAddress {
            ring.readInto(base, count: 480)
          }
        }
        for s in out {
          XCTAssertTrue(s.isFinite && s >= -1.0 && s <= 1.0)
        }
      }
      group.leave()
    }

    XCTAssertEqual(group.wait(timeout: .now() + 5.0), .success)
    ring.reset()
    XCTAssertEqual(ring.availableFrames, 0)
  }

  // MARK: - 6. ScreenAudioEncoder Thread-Safe onPacket Mutation

  func testScreenAudioEncoderOnPacketSynchronization() {
    let encoder = ScreenAudioEncoder(preferOpus: false)
    DispatchQueue.concurrentPerform(iterations: 100) { i in
      if i % 2 == 0 {
        encoder.onPacket = { _ in }
      } else {
        encoder.onPacket = nil
      }
      encoder.reset()
    }
    XCTAssertNotNil(encoder)
  }

  // MARK: - 7. Control Preserves Physically Held Modifiers Across Key & Mouse Release

  func testControlPreservesPhysicalModifiersAcrossKeyAndButtonRelease() throws {
    var fds: [Int32] = [0, 0]
    XCTAssertEqual(Darwin.pipe(&fds), 0)
    defer {
      Darwin.close(fds[0])
      Darwin.close(fds[1])
    }

    let link = Link(input: fds[0], output: fds[1])
    let control = Control(
      id: "v1",
      link: link,
      bounds: { CGRect(x: 0, y: 0, width: 1440, height: 900) },
      dryRun: true,
      trustedOverride: true
    )

    // Hold physical Command (`MetaLeft`), then invoke synthetic `key` with `shift`, then mouse down/up with `cmd`.
    control.handle(["t": "keydown", "c": "MetaLeft"])
    control.handle(["t": "key", "k": "c", "m": ["shift"]])
    control.handle(["t": "down", "b": "left", "n": 1, "m": ["cmd"]])
    control.handle(["t": "up", "b": "left", "n": 1, "m": []])
    control.releaseAll()

    let events = drainPipeLines(fds[0])
    let keyEvents = events.filter { ($0["kind"] as? String) == "keydown" && ($0["k"] as? String) == "c" }
    XCTAssertEqual(keyEvents.count, 1)
    let keyFlags = CGEventFlags(rawValue: (keyEvents[0]["flags"] as? NSNumber)?.uint64Value ?? 0)
    XCTAssertTrue(keyFlags.contains(.maskCommand), "key() must preserve physically held Command flag")
    XCTAssertTrue(keyFlags.contains(.maskShift), "key() must include requested Shift flag")

    // Only Shift should be pressed/released around `key`, NEVER Command (which stays physically held until releaseAll).
    let modUpsBeforeReleaseAll = events.dropLast().filter {
      ($0["kind"] as? String) == "modup" && (($0["k"] as? String) == "cmd" || ($0["c"] as? String) == "MetaLeft")
    }
    XCTAssertTrue(modUpsBeforeReleaseAll.isEmpty, "Synthetic key/button release must not clear physically held Command")
    XCTAssertEqual(events.last?["kind"] as? String, "modup")
    XCTAssertEqual(events.last?["c"] as? String, "MetaLeft")
  }

  // MARK: - 8. DesktopScreenSurface Option+<key> Physical Forwarding & Modifier Sync

  func testDesktopScreenSurfaceForwardsOptionShortcutAsPhysicalKeyAndSyncsModifiers() throws {
    let surface = DesktopScreenSurface(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
    defer { surface.stop() }
    surface.fillsBounds = true
    surface.controlEnabled = true
    surface.physicalKeys = true

    var events: [[String: Any]] = []
    surface.onInput = { msg, _ in events.append(msg) }

    // 1. `syncPhysicalModifiers` emits `MetaLeft` once and stays idempotent on repeat calls.
    surface.syncPhysicalModifiers([.maskCommand])
    surface.syncPhysicalModifiers([.maskCommand])
    XCTAssertEqual(events.count, 1)
    XCTAssertEqual(events[0]["t"] as? String, "keydown")
    XCTAssertEqual(events[0]["c"] as? String, "MetaLeft")
    events.removeAll()

    // 2. Option+A (`keyCode: 0`, macOS Option character "å") must send physical `keydown KeyA`
    //    (with `AltLeft` synced) rather than sending `"t": "text", "s": "å"`.
    let optA = try XCTUnwrap(NSEvent.keyEvent(
      with: .keyDown,
      location: .zero,
      modifierFlags: [.option],
      timestamp: ProcessInfo.processInfo.systemUptime,
      windowNumber: 0,
      context: nil,
      characters: "å",
      charactersIgnoringModifiers: "a",
      isARepeat: false,
      keyCode: 0
    ))
    surface.keyDown(with: optA)

    XCTAssertFalse(events.contains { ($0["t"] as? String) == "text" }, "Option+key in physical mode must not emit garbled Option text")
    XCTAssertTrue(events.contains { ($0["t"] as? String) == "keydown" && ($0["c"] as? String) == "AltLeft" })
    XCTAssertTrue(events.contains { ($0["t"] as? String) == "keydown" && ($0["c"] as? String) == "KeyA" })
  }

  // MARK: - 9. SystemShortcutCapture IME Composition Guard & Preceding Modifier Sync

  func testSystemShortcutCaptureSkipsWhileComposingIMEAndSyncsModifiersBeforeShortcut() {
    var recorded: [[String: Any]] = []
    var composing = true
    let surface = DesktopScreenSurface(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
    defer { surface.stop() }
    surface.fillsBounds = true
    surface.controlEnabled = true
    surface.physicalKeys = true
    surface.onInput = { msg, _ in recorded.append(msg) }

    let capture = SystemShortcutCapture(
      physicalKeys: true,
      forwardsModifiers: false,
      isTrusted: { true },
      makeTap: { _ in MockTapHandle() }
    )
    capture.isComposingText = { composing }
    capture.syncModifierFlags = { flags in surface.syncPhysicalModifiers(flags) }
    capture.onInput = { msg in recorded.append(msg) }
    XCTAssertTrue(capture.updateState(enabled: true, windowIsKey: true, appIsActive: true, surfaceActive: true, surfaceFocused: true))

    // While CJK IME marked text is active, Cmd+Space / Ctrl+Up must NOT be stolen.
    XCTAssertFalse(capture.process(.init(type: .keyDown, keyCode: 49, flags: [.maskCommand])))
    XCTAssertTrue(recorded.isEmpty)

    // Once composition finishes, Cmd+Tab must sync `MetaLeft` BEFORE `Tab`.
    composing = false
    XCTAssertTrue(capture.process(.init(type: .keyDown, keyCode: 48, flags: [.maskCommand])))
    XCTAssertEqual(recorded.count, 2)
    XCTAssertEqual(recorded[0]["t"] as? String, "keydown")
    XCTAssertEqual(recorded[0]["c"] as? String, "MetaLeft")
    XCTAssertEqual(recorded[1]["t"] as? String, "keydown")
    XCTAssertEqual(recorded[1]["c"] as? String, "Tab")
  }

  // MARK: - 10. DesktopScreenReceiver Releases Held Keys Before Closing Input Gate

  func testDesktopScreenReceiverReleasesHeldKeysBeforeDisablingControl() throws {
    let senderFactory = Engine.screenFactory(maximumFrameRate: 60)
    let senderConfig = RTCConfiguration()
    senderConfig.sdpSemantics = .unifiedPlan
    senderConfig.bundlePolicy = .maxBundle
    senderConfig.rtcpMuxPolicy = .require

    final class SenderDelegate: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
      var onIce: ((RTCIceCandidate) -> Void)?
      var onOpen: (() -> Void)?
      var onMessage: (([String: Any]) -> Void)?
      func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
      func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
      func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
      func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
      func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
      func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
      func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) { onIce?(candidate) }
      func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
      func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
      func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        if dataChannel.readyState == .open { onOpen?() }
      }
      func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        if !buffer.isBinary, let obj = (try? JSONSerialization.jsonObject(with: buffer.data)) as? [String: Any] {
          onMessage?(obj)
        }
      }
    }

    let senderDel = SenderDelegate()
    let senderPeer = try XCTUnwrap(senderFactory.peerConnection(
      with: senderConfig,
      constraints: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil),
      delegate: senderDel
    ))
    defer { senderPeer.close() }
    let source = senderFactory.videoSource(forScreenCast: true)
    let track = senderFactory.videoTrack(with: source, trackId: "screen")
    let txInit = RTCRtpTransceiverInit()
    txInit.direction = .sendOnly
    _ = senderPeer.addTransceiver(with: track, init: txInit)
    let inputChannel = try XCTUnwrap(senderPeer.dataChannel(forLabel: "input", configuration: RTCDataChannelConfiguration()))
    inputChannel.delegate = senderDel

    let channelOpen = expectation(description: "input DataChannel open")
    let receivedAllKeyUps = expectation(description: "receiver released held keys before closing gate")
    var channelOpenFulfilled = false
    var receivedEvents: [[String: Any]] = []
    let receivedLock = NSLock()

    senderDel.onOpen = {
      if !channelOpenFulfilled {
        channelOpenFulfilled = true
        channelOpen.fulfill()
      }
    }
    senderDel.onMessage = { msg in
      receivedLock.lock()
      receivedEvents.append(msg)
      let keyUps = Set(receivedEvents.compactMap { ($0["t"] as? String) == "keyup" ? ($0["c"] as? String) : nil })
      let done = keyUps.contains("KeyA") && keyUps.contains("MetaLeft")
      receivedLock.unlock()
      if done {
        receivedAllKeyUps.fulfill()
      }
    }

    let output = DummyScreenOutput()
    let receiver = DesktopScreenReceiver(
      surface: output,
      smooth: false,
      audioOutputEnabled: false,
      onSignal: { msg in
        if msg["t"] as? String == "rtc.answer", let sdp = msg["sdp"] as? String {
          senderPeer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { _ in }
        } else if msg["t"] as? String == "rtc.ice", let cand = msg["candidate"] as? String {
          let idx = (msg["sdpMLineIndex"] as? NSNumber)?.int32Value ?? 0
          senderPeer.add(RTCIceCandidate(sdp: cand, sdpMLineIndex: idx, sdpMid: msg["sdpMid"] as? String)) { _ in }
        }
      },
      onStatus: { _ in },
      onFailure: { _ in }
    )
    defer { receiver.stop() }

    senderDel.onIce = { cand in
      receiver.receive([
        "rtc": [
          "t": "ice",
          "candidate": cand.sdp,
          "sdpMid": (cand.sdpMid as Any?) ?? NSNull(),
          "sdpMLineIndex": Int(cand.sdpMLineIndex),
        ],
      ])
    }

    let offerReady = expectation(description: "offer ready")
    var offerSdp = ""
    senderPeer.offer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { desc, _ in
      guard let desc else { return }
      offerSdp = desc.sdp
      senderPeer.setLocalDescription(desc) { _ in offerReady.fulfill() }
    }
    wait(for: [offerReady], timeout: 5.0)

    receiver.receive(["rtc": ["t": "config", "iceServers": []]])
    receiver.receive(["rtc": ["t": "offer", "sdp": offerSdp]])
    wait(for: [channelOpen], timeout: 5.0)

    receiver.pictureArrived()
    receiver.receive([
      "session": [
        "t": "capabilities",
        "version": 1,
        "configure": true,
        "display": 0,
        "generation": 1,
        "paused": false,
        "keys": true,
      ],
    ])
    receiver.receive(["control": ["available": true, "trusted": true]])
    receiver.setControl(true)
    RunLoop.main.run(until: Date().addingTimeInterval(0.05))

    // Hold MetaLeft + KeyA, then disable control — receiver must emit keyups BEFORE gate closes.
    output.onInput?(["t": "keydown", "c": "MetaLeft"], false)
    output.onInput?(["t": "keydown", "c": "KeyA"], false)
    receiver.setControl(false)

    wait(for: [receivedAllKeyUps], timeout: 5.0)

    receivedLock.lock()
    let snapshot = receivedEvents
    receivedLock.unlock()
    let upEvents = snapshot.filter { ($0["t"] as? String) == "keyup" }.compactMap { $0["c"] as? String }
    let idxKeyA = try XCTUnwrap(upEvents.firstIndex(of: "KeyA"))
    let idxMeta = try XCTUnwrap(upEvents.firstIndex(of: "MetaLeft"))
    XCTAssertLessThan(idxKeyA, idxMeta, "Regular keys must be released before modifier keys")
  }

  // MARK: - 11. Display Off-Main-Thread Safety

  func testDisplayRefreshRateAndListAreSafeOffMainThread() {
    // Prime cache on main, then access from a background thread without triggering AppKit main-thread UB.
    _ = Display.main.refreshRate
    let done = expectation(description: "background display queries completed")
    DispatchQueue.global(qos: .userInitiated).async {
      XCTAssertNil(Display.main.screen, "Display.screen must return nil off the main thread")
      XCTAssertGreaterThanOrEqual(Display.main.refreshRate, 60)
      let list = Display.list()
      XCTAssertFalse(list.isEmpty)
      done.fulfill()
    }
    wait(for: [done], timeout: 3.0)
  }

  // MARK: - 12. FusionSampler Repeated Start Cancels Previous Timer

  func testFusionSamplerRepeatedStartCancelsPreviousTimerAndStopsCleanly() {
    let sampler = FusionSampler()
    for _ in 0..<5 {
      sampler.start()
    }
    sampler.lock.lock()
    let activeTimer = sampler.timer
    sampler.lock.unlock()
    XCTAssertNotNil(activeTimer)

    sampler.stop()
    sampler.lock.lock()
    let clearedTimer = sampler.timer
    sampler.lock.unlock()
    XCTAssertNil(clearedTimer)
  }

  // MARK: - 13. StubClient Safe Socket Close & Oversized Line Protection

  func testStubClientClosesSafelyWithoutFdRaceAndDisconnectsOnOversizedLine() {
    var fds: [Int32] = [-1, -1]
    XCTAssertEqual(Darwin.socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
    defer { Darwin.close(fds[1]) }

    let client = StubClient(fd: fds[0], owner: nil)
    client.startReading()
    client.send(["t": "welcome", "hubPid": Int(getpid())])
    client.close()
    XCTAssertTrue(client.closed)

    // Closing twice must remain idempotent.
    client.close()
    XCTAssertTrue(client.closed)

    // Verify oversized line without newline triggers reader disconnect.
    var fds2: [Int32] = [-1, -1]
    XCTAssertEqual(Darwin.socketpair(AF_UNIX, SOCK_STREAM, 0, &fds2), 0)
    defer { Darwin.close(fds2[1]) }

    let client2 = StubClient(fd: fds2[0], owner: nil)
    client2.startReading()
    let payload = [UInt8](repeating: 0x41, count: 65536) // 'A', no newline
    let targetBytes = StubClient.maxLineBufferBytes + 262_144
    var noSigPipe: Int32 = 1
    _ = Darwin.setsockopt(fds2[1], SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
    DispatchQueue.global(qos: .userInitiated).async {
      var sent = 0
      while sent < targetBytes {
        let written = payload.withUnsafeBytes { raw -> Int in
          guard let base = raw.baseAddress else { return -1 }
          return Darwin.write(fds2[1], base, raw.count)
        }
        if written < 0 && errno == EINTR { continue }
        if written <= 0 { break }
        sent += written
      }
    }
    let deadline = Date().addingTimeInterval(3.0)
    while !client2.closed && Date() < deadline {
      RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    }
    XCTAssertTrue(client2.closed, "Oversized unterminated line must close StubClient")
  }

  // MARK: - 14. VideoCompressor Refine-to-IDR QP Isolation & Pre-IDR LTR Safety

  func testVideoCompressorRefineDoesNotBleedIntoIdrAndEncodesCleanly() throws {
    let compressor: VideoCompressor
    do {
      compressor = try VideoCompressor(.init(
        width: 320,
        height: 180,
        fps: 60,
        bitrate: 4_000_000,
        ceiling: nil,
        lowLatency: true,
        longTermReferences: true,
        codec: kCMVideoCodecType_H264,
        chroma: .yuv420
      ))
    } catch {
      throw XCTSkip("Hardware VideoToolbox H.264 encoder unavailable on this host")
    }
    defer { compressor.finish() }

    var pb: CVPixelBuffer?
    XCTAssertEqual(
      CVPixelBufferCreate(
        nil, 320, 180,
        kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary,
        &pb
      ),
      kCVReturnSuccess
    )
    let buffer = try XCTUnwrap(pb)

    let exp1 = expectation(description: "initial keyframe")
    let exp2 = expectation(description: "refine p-frame")
    let exp3 = expectation(description: "idr superseding refine")

    var idrFrame: VideoCompressor.Frame?
    compressor.encode(buffer, at: CMTime(value: 1, timescale: 60), key: true) { _ in exp1.fulfill() }
    wait(for: [exp1], timeout: 3.0)

    // Submit refine frame and immediately follow with an IDR while refine may still be in flight.
    compressor.encode(buffer, at: CMTime(value: 2, timescale: 60), key: false, refresh: false, acknowledged: [], refine: true) { _ in exp2.fulfill() }
    compressor.encode(buffer, at: CMTime(value: 3, timescale: 60), key: true, refresh: false, acknowledged: []) { res in
      if case .success(let f?) = res { idrFrame = f }
      exp3.fulfill()
    }
    wait(for: [exp2, exp3], timeout: 5.0)
    XCTAssertTrue(idrFrame?.key == true, "IDR immediately following refine frame must succeed cleanly")
  }
}
