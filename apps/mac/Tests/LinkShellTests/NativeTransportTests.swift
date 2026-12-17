import CoreMedia
import CoreVideo
import XCTest
@testable import LinkShell
@testable import LinkShellScreen

final class NativeTransportTests: XCTestCase {
  func testDirtyRegionTrackerUnionAndClassification() {
    let frame = CGSize(width: 1920, height: 1080)
    // Exact non-overlapping + overlapping union (should never exceed 1.0 or double-count overlap).
    let r1 = CGRect(x: 0, y: 0, width: 960, height: 1080)     // 50%
    let r2 = CGRect(x: 480, y: 0, width: 960, height: 1080)   // overlaps 25%, adds 25% -> total 75%
    let ratio = DirtyRegionTracker.unionRatio(rects: [r1, r2], frameSize: frame)
    XCTAssertEqual(ratio, 0.75, accuracy: 0.001)

    // Out-of-bounds rect clamped cleanly to frame bounds.
    let huge = CGRect(x: -500, y: -500, width: 5000, height: 5000)
    XCTAssertEqual(DirtyRegionTracker.unionRatio(rects: [huge], frameSize: frame), 1.0, accuracy: 0.0001)

    // Empty list -> 0.
    XCTAssertEqual(DirtyRegionTracker.unionRatio(rects: [], frameSize: frame), 0.0, accuracy: 0.0001)

    // Classification + progressive still-frame refinement + duplicate skipping.
    let tracker = DirtyRegionTracker()
    let typing = tracker.evaluate(
      dirtyRects: [CGRect(x: 100, y: 100, width: 300, height: 40)], // ~0.58%
      frameSize: frame,
      nowSeconds: 1.0
    )
    XCTAssertEqual(typing.motionClass, .localizedEdit)
    XCTAssertFalse(typing.shouldRefineStill)
    XCTAssertFalse(typing.shouldSkipDuplicate)

    let scroll = tracker.evaluate(
      dirtyRects: [CGRect(x: 0, y: 0, width: 1000, height: 600)], // ~28.9%
      frameSize: frame,
      nowSeconds: 1.05
    )
    XCTAssertEqual(scroll.motionClass, .partialMotion)

    let full = tracker.evaluate(
      dirtyRects: [CGRect(x: 0, y: 0, width: 1920, height: 1080)],
      frameSize: frame,
      nowSeconds: 1.10
    )
    XCTAssertEqual(full.motionClass, .fullSceneChange)

    // First still frame right after motion: wait to settle.
    let still1 = tracker.evaluate(dirtyRects: [], frameSize: frame, nowSeconds: 1.15, isRepeat: true)
    XCTAssertEqual(still1.motionClass, .still)
    XCTAssertFalse(still1.shouldRefineStill)

    // Second consecutive still frame triggers one crisp refinement frame.
    let still2 = tracker.evaluate(dirtyRects: [], frameSize: frame, nowSeconds: 1.25, isRepeat: true)
    XCTAssertEqual(still2.motionClass, .still)
    XCTAssertTrue(still2.shouldRefineStill)
    XCTAssertFalse(still2.shouldSkipDuplicate)

    // Subsequent identical repeats are skipped immediately once refined (0 fps idle).
    let still3 = tracker.evaluate(dirtyRects: [], frameSize: frame, nowSeconds: 1.35, isRepeat: true)
    XCTAssertFalse(still3.shouldRefineStill)
    XCTAssertTrue(still3.shouldSkipDuplicate)
    XCTAssertEqual(still3.bitrateScale, 1.0)
    let still4 = tracker.evaluate(dirtyRects: [], frameSize: frame, nowSeconds: 1.45, isRepeat: true)
    XCTAssertFalse(still4.shouldRefineStill)
    XCTAssertTrue(still4.shouldSkipDuplicate)
    XCTAssertEqual(typing.bitrateScale, 1.0)
    XCTAssertEqual(scroll.bitrateScale, 1.0)
    XCTAssertEqual(full.bitrateScale, 1.0)
  }

  func testNativeEncodeGateCapsPendingFramesAndCoalescesLatest() {
    let gate = NativeEncodeGate<Int>(maxPendingFrames: 2)
    let f1 = gate.submit(1)
    let f2 = gate.submit(2)
    XCTAssertEqual(f1.admitted, 1)
    XCTAssertEqual(f2.admitted, 2)
    XCTAssertEqual(gate.pendingCount, 2)

    // Frames 3..5 arrive while 2 frames are in flight: none admitted, single coalesced slot holds latest (5).
    let f3 = gate.submit(3)
    let f4 = gate.submit(4)
    let f5 = gate.submit(5)
    XCTAssertNil(f3.admitted)
    XCTAssertFalse(f3.replacedEarlier)
    XCTAssertNil(f4.admitted)
    XCTAssertTrue(f4.replacedEarlier)
    XCTAssertNil(f5.admitted)
    XCTAssertTrue(f5.replacedEarlier)
    XCTAssertEqual(gate.pendingCount, 2)
    XCTAssertEqual(gate.droppedCount, 3)

    // Completing frame 1 transfers its slot directly to the newest coalesced frame (5).
    let next = gate.release(generation: f1.generation, drainCoalesced: true)
    XCTAssertTrue(next.valid)
    XCTAssertEqual(next.next, 5)
    XCTAssertEqual(gate.pendingCount, 2)

    // Completing frame 2 and frame 5 returns pendingCount to 0.
    let r2 = gate.release(generation: f2.generation, drainCoalesced: true)
    XCTAssertTrue(r2.valid)
    XCTAssertNil(r2.next)
    XCTAssertEqual(gate.pendingCount, 1)
    let r5 = gate.release(generation: next.generation, drainCoalesced: true)
    XCTAssertTrue(r5.valid)
    XCTAssertNil(r5.next)
    XCTAssertEqual(gate.pendingCount, 0)

    // Reset invalidates stale generation callbacks (`valid == false`) so old callbacks never inject stale frames.
    let stale = gate.submit(10)
    XCTAssertEqual(stale.admitted, 10)
    gate.reset()
    XCTAssertEqual(gate.pendingCount, 0)
    let fresh = gate.submit(20)
    XCTAssertEqual(fresh.admitted, 20)
    XCTAssertEqual(gate.pendingCount, 1)
    let staleRel = gate.release(generation: stale.generation, drainCoalesced: true)
    XCTAssertFalse(staleRel.valid, "stale generation release must report valid == false")
    XCTAssertEqual(gate.pendingCount, 1, "stale generation release must not decrement active pending count")

    // `resetAndClaimSlot()` (dynamic chroma switch) invalidates prior generation while holding 1 slot.
    let newGen = gate.resetAndClaimSlot()
    XCTAssertEqual(gate.pendingCount, 1)
    XCTAssertFalse(gate.release(generation: fresh.generation, drainCoalesced: true).valid)

    // `deferWhileBusy` defers P-frame N+1 when another frame is in flight (`pending == 2`) and
    // transfers it cleanly once frame N finishes (prevents leaking held QP without blocking).
    let second = gate.submit(30)
    XCTAssertEqual(second.admitted, 30)
    XCTAssertEqual(gate.pendingCount, 2)
    XCTAssertTrue(gate.deferWhileBusy(30, generation: newGen))
    XCTAssertEqual(gate.pendingCount, 1)
    // When only 1 frame is in flight, deferWhileBusy returns false so caller encodes immediately.
    XCTAssertFalse(gate.deferWhileBusy(30, generation: newGen))
    let drained = gate.release(generation: newGen, drainCoalesced: true)
    XCTAssertTrue(drained.valid)
    XCTAssertEqual(drained.next, 30)
    XCTAssertEqual(gate.pendingCount, 1)

    // `release(drainCoalesced: false)` clears any coalesced frame when pending drops to 0 (no stranded buffers).
    _ = gate.submit(40) // pending = 2
    _ = gate.submit(50) // coalesced = 50
    _ = gate.release(generation: newGen, drainCoalesced: false) // pending = 1
    _ = gate.release(generation: newGen, drainCoalesced: false) // pending = 0, coalesced cleared
    XCTAssertEqual(gate.pendingCount, 0)
    let afterClear = gate.submit(60)
    XCTAssertEqual(afterClear.admitted, 60)
    XCTAssertNil(gate.release(generation: afterClear.generation, drainCoalesced: true).next)
  }

  func testDirtyRegionTrackerTriggersOneShotSettleRefinementAt120ms() {
    let frame = CGSize(width: 1920, height: 1080)
    let tracker = DirtyRegionTracker()
    _ = tracker.evaluate(dirtyRects: [CGRect(x: 0, y: 0, width: 1920, height: 1080)], frameSize: frame, nowSeconds: 10.0)
    // Single settle repeat arriving at +0.15 s triggers refinement immediately (`consecutiveStill == 1`).
    let settle = tracker.evaluate(dirtyRects: [], frameSize: frame, nowSeconds: 10.15, isRepeat: true)
    XCTAssertEqual(settle.motionClass, .still)
    XCTAssertTrue(settle.shouldRefineStill)
    XCTAssertFalse(settle.shouldSkipDuplicate)
    // Subsequent repeat is skipped (0 fps idle).
    let idle = tracker.evaluate(dirtyRects: [], frameSize: frame, nowSeconds: 10.30, isRepeat: true)
    XCTAssertFalse(idle.shouldRefineStill)
    XCTAssertTrue(idle.shouldSkipDuplicate)
  }

  func testNativeRecoveryGateSingleFlightCooldownAndDroppedKeyRetry() {
    let gate = NativeRecoveryGate()

    // Startup: only the first frame gets `.keyframe`; overlapping frames while in-flight get `.none`.
    let d1 = gate.decide(requestKeyframe: true, requestLtrRefresh: false, canLtrRefresh: false, now: 1.00, rttMs: 12)
    XCTAssertEqual(d1.action, .keyframe)
    XCTAssertTrue(gate.isInFlight)
    XCTAssertFalse(gate.shouldTriggerResend(now: 1.01, rttMs: 12))

    for step in 1...4 {
      let dup = gate.decide(requestKeyframe: true, requestLtrRefresh: false, canLtrRefresh: false, now: 1.00 + Double(step) * 0.008, rttMs: 12)
      XCTAssertEqual(dup.action, .none, "startup recovery must be single-flight (no 4x IDR bomb)")
    }

    // If VT drops the keyframe (.success(nil)), forceKey is restored immediately with no cooldown penalty.
    gate.complete(emitted: false, generation: d1.generation, now: 1.03)
    XCTAssertFalse(gate.isInFlight)
    XCTAssertTrue(gate.hasPendingKey)
    let retry = gate.decide(requestKeyframe: false, requestLtrRefresh: false, canLtrRefresh: false, now: 1.035, rttMs: 12)
    XCTAssertEqual(retry.action, .keyframe)

    // Once emitted, cooldown (>= 120 ms) blocks redundant recovery requests and resends.
    gate.complete(emitted: true, generation: retry.generation, now: 1.05)
    XCTAssertFalse(gate.isInFlight)
    XCTAssertEqual(
      gate.decide(requestKeyframe: true, requestLtrRefresh: false, canLtrRefresh: true, now: 1.12, rttMs: 12).action,
      .none
    )
    XCTAssertFalse(gate.shouldTriggerResend(now: 1.12, rttMs: 12))

    // After >= 120 ms cooldown, LTR refresh is admitted when an LTR anchor exists, or promoted to keyframe otherwise.
    let promoted = gate.decide(requestKeyframe: false, requestLtrRefresh: true, canLtrRefresh: false, now: 1.20, rttMs: 12)
    XCTAssertEqual(promoted.action, .keyframe)
    gate.complete(emitted: true, generation: promoted.generation, now: 1.21)

    let ltr = gate.decide(requestKeyframe: false, requestLtrRefresh: true, canLtrRefresh: true, now: 1.35, rttMs: 12)
    XCTAssertEqual(ltr.action, .ltrRefresh)
    gate.complete(emitted: true, generation: ltr.generation, now: 1.36)
  }

  func testNativeChromaPolicyAutoBudgetAndDynamicSwitching() {
    // 1080p60 & 1440p60 on clean LAN pick crisp 4:4:4; 1440p120 & 4K60 pick ultra-fast NV12 4:2:0.
    XCTAssertEqual(
      NativeChromaPolicy.initialChroma(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, width: 1920, height: 1080, fps: 60, isLan: true, bitrateBps: 20_000_000),
      .yuv444
    )
    XCTAssertEqual(
      NativeChromaPolicy.initialChroma(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, width: 2560, height: 1440, fps: 60, isLan: true, bitrateBps: 20_000_000),
      .yuv444
    )
    XCTAssertEqual(
      NativeChromaPolicy.initialChroma(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, width: 2560, height: 1440, fps: 120, isLan: true, bitrateBps: 20_000_000),
      .yuv420
    )
    XCTAssertEqual(
      NativeChromaPolicy.initialChroma(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, width: 3840, height: 2160, fps: 60, isLan: true, bitrateBps: 20_000_000),
      .yuv420
    )
    // Constrained 5.5M WAN starts in sharper 4:2:0.
    XCTAssertEqual(
      NativeChromaPolicy.initialChroma(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, width: 1920, height: 1080, fps: 60, isLan: false, bitrateBps: 5_500_000),
      .yuv420
    )
    // Explicit chroma="444" is always honored when hardware + peer support it.
    XCTAssertEqual(
      NativeChromaPolicy.initialChroma(preference: "444", codec: .hevc, localSupports444: true, peerSupports444: true, width: 2560, height: 1440, fps: 120, isLan: true, bitrateBps: 20_000_000),
      .yuv444
    )

    // Dynamic bandwidth downgrade (< 8 Mbps for >= 1.5 s) and recovery (>= 16 Mbps for >= 3.0 s).
    var policy = NativeChromaPolicy()
    var chroma: NativeChromaMode = .yuv444
    chroma = policy.evaluateDynamic(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, current: chroma, width: 1920, height: 1080, fps: 60, isLan: false, targetBitrateBps: 5_500_000, now: 10.0)
    XCTAssertEqual(chroma, .yuv444)
    chroma = policy.evaluateDynamic(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, current: chroma, width: 1920, height: 1080, fps: 60, isLan: false, targetBitrateBps: 5_500_000, now: 11.6)
    XCTAssertEqual(chroma, .yuv420, "sustained < 8 Mbps must switch auto chroma down to 4:2:0")

    // Recovers above 16 Mbps: respects 3 s hold & cooldown before switching back up to 4:4:4.
    chroma = policy.evaluateDynamic(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, current: chroma, width: 1920, height: 1080, fps: 60, isLan: false, targetBitrateBps: 18_000_000, now: 12.0)
    XCTAssertEqual(chroma, .yuv420)
    chroma = policy.evaluateDynamic(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, current: chroma, width: 1920, height: 1080, fps: 60, isLan: false, targetBitrateBps: 18_000_000, now: 15.1)
    XCTAssertEqual(chroma, .yuv444, "sustained >= 16 Mbps must switch auto chroma back up to 4:4:4")
  }

  func testNativeSenderInputAccepts3ByteAnd7ByteClicksAndPointerScroll() throws {
    // 1. Legacy 3-byte mouse down payload.
    let legacy = NativeReliableInputEvent(generation: 3, seq: 11, kind: NativeSenderInput.mouseDownKind, payload: Data([1, 2, 1]))
    let decodedLegacy = try XCTUnwrap(NativeSenderInput.unpackReliable(legacy))
    XCTAssertNil(decodedLegacy.movePoint)
    XCTAssertEqual(decodedLegacy.command["t"] as? String, "down")
    XCTAssertEqual(decodedLegacy.command["b"] as? String, "left")
    XCTAssertEqual(decodedLegacy.command["n"] as? Int, 2)
    XCTAssertEqual(decodedLegacy.command["m"] as? [String], ["cmd"])

    // 2. Atomic 7-byte mouse down/up payload `[button, clicks, mods, x_hi, x_lo, y_hi, y_lo]`.
    let xRaw = NativeCompactInput.encodeNormalized(0.75)
    let yRaw = NativeCompactInput.encodeNormalized(0.25)
    let payload7 = Data([
      2, 1, 2,
      UInt8((xRaw >> 8) & 0xff), UInt8(xRaw & 0xff),
      UInt8((yRaw >> 8) & 0xff), UInt8(yRaw & 0xff),
    ])
    let atomicUp = NativeReliableInputEvent(generation: 3, seq: 12, kind: NativeSenderInput.mouseUpKind, payload: payload7)
    let decoded7 = try XCTUnwrap(NativeSenderInput.unpackReliable(atomicUp))
    let pt = try XCTUnwrap(decoded7.movePoint)
    XCTAssertEqual(pt.x, 0.75, accuracy: 0.0001)
    XCTAssertEqual(pt.y, 0.25, accuracy: 0.0001)
    XCTAssertEqual(decoded7.command["t"] as? String, "up")
    XCTAssertEqual(decoded7.command["b"] as? String, "right")
    XCTAssertEqual(decoded7.command["m"] as? [String], ["shift"])

    // 3. Continuous scroll via CompactPointerState (`0.1 px` fixed-point units).
    let pointerScroll = NativePointerEvent(
      generation: 3,
      seq: 99,
      x: 0.5,
      y: 0.5,
      buttonsMask: 0,
      modsMask: 1,
      scrollDx: -125,
      scrollDy: 345,
      flags: NativeSenderInput.pointerFlagHasScroll
    )
    let scrollCmd = try XCTUnwrap(NativeSenderInput.pointerScrollCommand(pointerScroll))
    XCTAssertEqual(scrollCmd["t"] as? String, "scroll")
    XCTAssertEqual(try XCTUnwrap(scrollCmd["dx"] as? Double), -12.5, accuracy: 0.001)
    XCTAssertEqual(try XCTUnwrap(scrollCmd["dy"] as? Double), 34.5, accuracy: 0.001)
    XCTAssertEqual(scrollCmd["c"] as? Bool, true)
    XCTAssertEqual(scrollCmd["m"] as? [String], ["cmd"])

    let moveOnly = NativePointerEvent(generation: 3, seq: 100, x: 0.4, y: 0.6, buttonsMask: 0, modsMask: 0, scrollDx: 0, scrollDy: 0, flags: 1)
    XCTAssertNil(NativeSenderInput.pointerScrollCommand(moveOnly))
  }

  func testHevc444SrgbTransferAvoidsBt709GammaWarp() throws {
    guard VideoCompressor.supportsHardware444() else {
      throw XCTSkip("Hardware HEVC 4:4:4 not supported on this host")
    }
    let compressor = try VideoCompressor(.init(
      width: 128,
      height: 128,
      fps: 60,
      bitrate: 10_000_000,
      ceiling: nil,
      lowLatency: true,
      longTermReferences: false,
      codec: kCMVideoCodecType_HEVC,
      chroma: .yuv444,
      speedFirst: true,
      srgbTransfer: true
    ))
    defer { compressor.finish() }
    XCTAssertTrue(compressor.srgbTransfer)

    var pb: CVPixelBuffer?
    XCTAssertEqual(
      CVPixelBufferCreate(nil, 128, 128, kCVPixelFormatType_32BGRA, [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary, &pb),
      kCVReturnSuccess
    )
    let buf = try XCTUnwrap(pb)
    if let srgb = CGColorSpace(name: CGColorSpace.sRGB) {
      CVBufferSetAttachment(buf, kCVImageBufferCGColorSpaceKey, srgb, .shouldPropagate)
    }
    CVPixelBufferLockBaseAddress(buf, [])
    if let base = CVPixelBufferGetBaseAddress(buf) {
      let ptr = base.assumingMemoryBound(to: UInt8.self)
      let stride = CVPixelBufferGetBytesPerRow(buf)
      for y in 0..<128 {
        for x in 0..<128 {
          let off = y * stride + x * 4
          ptr[off] = 128; ptr[off + 1] = 128; ptr[off + 2] = 128; ptr[off + 3] = 255
        }
      }
    }
    CVPixelBufferUnlockBaseAddress(buf, [])

    let exp = expectation(description: "encode-srgb-444")
    var encoded: VideoCompressor.Frame?
    compressor.encode(buf, at: CMTime(value: 0, timescale: 60), key: true) { result in
      if case .success(let f?) = result { encoded = f }
      exp.fulfill()
    }
    wait(for: [exp], timeout: 3.0)
    let annexB = try XCTUnwrap(encoded?.accessUnit())
    let decoder = NativeVideoDecoder()
    let (decoded, ok) = decoder.decode(annexB: annexB, codec: .hevc, chroma: .yuv444)
    XCTAssertTrue(ok)
    let outBuf = try XCTUnwrap(decoded?.buffer)
    let decTF = CVBufferCopyAttachment(outBuf, kCVImageBufferTransferFunctionKey, nil) as? String
    XCTAssertEqual(decTF, kCVImageBufferTransferFunction_sRGB as String)
    CVPixelBufferLockBaseAddress(outBuf, .readOnly)
    let pixFmt = CVPixelBufferGetPixelFormatType(outBuf)
    let yVal: UInt8
    if pixFmt == kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange
      || pixFmt == kCVPixelFormatType_444YpCbCr10BiPlanarFullRange {
      let base = CVPixelBufferGetBaseAddressOfPlane(outBuf, 0)!
      let bpr = CVPixelBufferGetBytesPerRowOfPlane(outBuf, 0)
      let row = base.advanced(by: 64 * bpr).assumingMemoryBound(to: UInt16.self)
      // 10-bit biplanar stores MSB-aligned 10-bit luma in 16-bit lanes; top 8 bits match 8-bit Y.
      yVal = UInt8(row[64] >> 8)
    } else if pixFmt == kCVPixelFormatType_32BGRA {
      let base = CVPixelBufferGetBaseAddress(outBuf)!
      let bpr = CVPixelBufferGetBytesPerRow(outBuf)
      let px = base.advanced(by: 64 * bpr + 64 * 4).assumingMemoryBound(to: UInt8.self)
      // Neutral gray BGRA (128,128,128) -> equivalent video-range Y (16 + 219 * rgb / 255).
      yVal = UInt8((16.0 + 219.0 * Double(px[1]) / 255.0).rounded())
    } else {
      yVal = CVPixelBufferGetBaseAddressOfPlane(outBuf, 0)!.assumingMemoryBound(to: UInt8.self)[64 * CVPixelBufferGetBytesPerRowOfPlane(outBuf, 0) + 64]
    }
    CVPixelBufferUnlockBaseAddress(outBuf, .readOnly)
    // Neutral sRGB 128 maps to video-range Y = 16 + 219 * 128 / 255 = 126 (BT.709 warp gave 116!).
    XCTAssertGreaterThanOrEqual(yVal, 123)
    XCTAssertLessThanOrEqual(yVal, 129)
  }

  func testCompactInputBinaryRoundTrips() throws {
    let cases: [[String: Any]] = [
      ["t": "down", "b": "left", "n": 2, "m": ["cmd", "shift"]],
      ["t": "up", "b": "right", "n": 1, "m": ["alt", "ctrl"]],
      ["t": "down", "b": "middle", "n": 1, "m": []],
      ["t": "scroll", "dx": -12.5, "dy": 48.25, "c": true, "p": 4, "mp": 2, "m": ["cmd"]],
      ["t": "scroll", "dx": 0.0, "dy": -120.0, "c": false],
      ["t": "keydown", "c": "KeyA", "r": true],
      ["t": "keyup", "c": "MetaLeft"],
      ["t": "key", "k": "Enter", "m": ["ctrl", "shift"]],
      ["t": "text", "s": "你好 LinkShell 🚀 4:4:4!"],
      ["t": "prompt"],
      ["t": "releaseAll"],
    ]

    for original in cases {
      let packed = try XCTUnwrap(NativeCompactInput.pack(command: original), "failed to pack \(original)")
      let evt = NativeReliableInputEvent(generation: 1, seq: 1, kind: packed.kind, payload: packed.payload)
      let unpacked = try XCTUnwrap(NativeCompactInput.unpack(event: evt), "failed to unpack \(original)")
      XCTAssertEqual(unpacked["t"] as? String, original["t"] as? String)
      if let s = original["s"] as? String {
        XCTAssertEqual(unpacked["s"] as? String, s)
      }
      if let c = original["c"] as? String {
        XCTAssertEqual(unpacked["c"] as? String, c)
      }
      if let k = original["k"] as? String {
        XCTAssertEqual(unpacked["k"] as? String, k)
      }
      if let b = original["b"] as? String {
        XCTAssertEqual(unpacked["b"] as? String, b)
      }
      if let dx = original["dx"] as? Double, let dy = original["dy"] as? Double {
        XCTAssertEqual(try XCTUnwrap(unpacked["dx"] as? Double), dx, accuracy: 0.15)
        XCTAssertEqual(try XCTUnwrap(unpacked["dy"] as? Double), dy, accuracy: 0.15)
      }
    }

    // Unknown or empty text must fail cleanly.
    XCTAssertNil(NativeCompactInput.pack(command: ["t": "unknown_verb"]))
    XCTAssertNil(NativeCompactInput.pack(command: ["t": "text", "s": ""]))
  }

  func testHardwareHevc444AndLtrEncodeDecodeRoundTrip() throws {
    let supports444 = VideoCompressor.supportsHardware444()
    let codec: CMVideoCodecType = supports444 ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
    let requestedChroma: VideoCompressor.ChromaMode = supports444 ? .yuv444 : .yuv420

    let compressor = try VideoCompressor(.init(
      width: 320,
      height: 180,
      fps: 60,
      bitrate: 4_000_000,
      ceiling: 6_000_000,
      lowLatency: true,
      longTermReferences: true,
      codec: codec,
      chroma: requestedChroma
    ))

    if supports444 {
      XCTAssertEqual(compressor.actualChroma, .yuv444)
      XCTAssertTrue(NativeVideoDecoder.supportsHardware444)
    }

    let pixelFormat = supports444 ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    let buffer = try makeTestPixelBuffer(width: 320, height: 180, format: pixelFormat)

    var encodedFrames: [VideoCompressor.Frame] = []
    for i in 0..<3 {
      let exp = expectation(description: "encode-\(i)")
      let pts = CMTime(value: Int64(i), timescale: 60)
      compressor.encode(buffer, at: pts, key: i == 0, refresh: false, acknowledged: []) { result in
        if case .success(let frame?) = result {
          encodedFrames.append(frame)
        }
        exp.fulfill()
      }
      wait(for: [exp], timeout: 3.0)
    }
    compressor.finish()
    XCTAssertEqual(encodedFrames.count, 3)
    XCTAssertTrue(encodedFrames[0].key)

    let decoder = NativeVideoDecoder()
    var decodedCount = 0
    for frame in encodedFrames {
      let annexB = try XCTUnwrap(frame.accessUnit())
      let (decoded, ok) = decoder.decode(
        annexB: annexB,
        codec: supports444 ? .hevc : .h264,
        chroma: compressor.actualChroma == .yuv444 ? .yuv444 : .yuv420
      )
      XCTAssertTrue(ok)
      let picture = try XCTUnwrap(decoded)
      XCTAssertEqual(picture.width, 320)
      XCTAssertEqual(picture.height, 180)
      decodedCount += 1
    }
    XCTAssertEqual(decodedCount, 3)
  }

  func testNativeUdpSwiftAbiEndToEndVideoLtrAndInput() throws {
    let supports444 = VideoCompressor.supportsHardware444()
    let compressor = try VideoCompressor(.init(
      width: 256,
      height: 144,
      fps: 60,
      bitrate: 3_000_000,
      ceiling: 4_500_000,
      lowLatency: true,
      longTermReferences: true,
      codec: supports444 ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
      chroma: supports444 ? .yuv444 : .yuv420
    ))

    var senderCfg = NativeTransportConfig()
    senderCfg.bindAddr = "127.0.0.1:0"
    senderCfg.advertisedIPs = ["127.0.0.1"]
    senderCfg.supportsHevc = true
    senderCfg.supportsYuv444 = supports444
    senderCfg.supportsLtr = true

    var receiverCfg = NativeTransportConfig()
    receiverCfg.bindAddr = "127.0.0.1:0"
    receiverCfg.supportsHevc = true
    receiverCfg.supportsYuv444 = supports444
    receiverCfg.supportsLtr = true

    let sender = try XCTUnwrap(NativeTransportSession(sender: true, config: senderCfg))
    let receiver = try XCTUnwrap(NativeTransportSession(sender: false, config: receiverCfg))
    defer {
      sender.close()
      receiver.close()
    }

    let senderConnected = expectation(description: "sender-connected")
    let receiverConnected = expectation(description: "receiver-connected")
    let frameReceived = expectation(description: "frame-received")
    let pointerReceived = expectation(description: "pointer-received")
    let reliableInputReceived = expectation(description: "reliable-input-received")
    let cursorReceived = expectation(description: "cursor-received")
    let controlReceived = expectation(description: "control-received")
    let audioReceived = expectation(description: "audio-received")

    var senderConnOnce = false
    var receiverConnOnce = false
    var frameOnce = false
    var pointerOnce = false
    var reliableOnce = false
    var cursorOnce = false
    var controlOnce = false
    var audioOnce = false

    sender.onStateChanged = { state, _, _ in
      if state == .connected && !senderConnOnce {
        senderConnOnce = true
        senderConnected.fulfill()
      }
    }
    receiver.onStateChanged = { state, _, _ in
      if state == .connected && !receiverConnOnce {
        receiverConnOnce = true
        receiverConnected.fulfill()
      }
    }

    let decoder = NativeVideoDecoder()
    var decodedPixelSize = CGSize.zero
    receiver.onVideoFrame = { meta, data in
      let (decoded, ok) = decoder.decode(annexB: data, codec: meta.codec, chroma: meta.chroma)
      receiver.notifyFrameDecoded(frameId: meta.frameId, ltrToken: meta.ltrToken, ok: ok)
      if let decoded, !frameOnce {
        frameOnce = true
        decodedPixelSize = CGSize(width: decoded.width, height: decoded.height)
        frameReceived.fulfill()
      }
    }

    var gotPointer = CGPoint.zero
    sender.onPointerEvent = { event in
      if !pointerOnce {
        pointerOnce = true
        gotPointer = CGPoint(x: event.x, y: event.y)
        pointerReceived.fulfill()
      }
    }

    var gotText = ""
    sender.onInputEvent = { event in
      if let cmd = NativeCompactInput.unpack(event: event),
         let text = cmd["s"] as? String, !reliableOnce {
        reliableOnce = true
        gotText = text
        reliableInputReceived.fulfill()
      }
    }

    receiver.onCursorEvent = { seq, x, y, _ in
      if !cursorOnce, seq == 42, abs(x - 0.35) < 0.002, abs(y - 0.72) < 0.002 {
        cursorOnce = true
        cursorReceived.fulfill()
      }
    }
    receiver.onControlMessage = { data in
      if !controlOnce, String(data: data, encoding: .utf8) == "{\"t\":\"shape\",\"id\":\"arrow\"}" {
        controlOnce = true
        controlReceived.fulfill()
      }
    }
    receiver.onAudioPacket = { isMic, data in
      if !audioOnce, !isMic, data == Data([1, 2, 3, 4, 5, 6, 7, 8]) {
        audioOnce = true
        audioReceived.fulfill()
      }
    }

    let offer = try XCTUnwrap(sender.senderOfferJSON())
    let answer = try XCTUnwrap(receiver.receiverConnectOffer(json: offer))
    XCTAssertTrue(sender.senderAcceptAnswer(json: answer))
    wait(for: [senderConnected, receiverConnected], timeout: 3.0)

    // Encode a real hardware frame with LTR mark & transmit over encrypted UDP.
    let pb = try makeTestPixelBuffer(
      width: 256,
      height: 144,
      format: supports444 ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    )
    let encodeDone = expectation(description: "encode-one")
    var encoded: VideoCompressor.Frame?
    compressor.encode(pb, at: CMTime(value: 1, timescale: 60), key: true, refresh: false, acknowledged: []) { result in
      if case .success(let f?) = result { encoded = f }
      encodeDone.fulfill()
    }
    wait(for: [encodeDone], timeout: 3.0)
    let frame = try XCTUnwrap(encoded)
    let annexB = try XCTUnwrap(frame.accessUnit())

    var flags = NativeFrameFlags.key | NativeFrameFlags.ltrMark
    if compressor.actualChroma == .yuv444 { flags |= NativeFrameFlags.yuv444 }
    let ltrToken: UInt32 = 77
    let meta = NativeFrameMeta(
      frameId: 1,
      ltrToken: ltrToken,
      capturedUs: 1000,
      width: 256,
      height: 144,
      codec: supports444 ? .hevc : .h264,
      chroma: compressor.actualChroma == .yuv444 ? .yuv444 : .yuv420,
      flags: flags,
      dirtyPct: 100
    )
    XCTAssertNotNil(sender.sendVideoFrame(meta: meta, data: annexB))

    // Simultaneously send binary input, cursor, reliable control, and audio.
    receiver.sendPointer(generation: 1, x: 0.625, y: 0.375)
    let packedText = try XCTUnwrap(NativeCompactInput.pack(command: ["t": "text", "s": "极速直连"]))
    receiver.sendInputEvent(generation: 1, kind: packedText.kind, payload: packedText.payload)
    sender.sendCursor(seq: 42, x: 0.35, y: 0.72)
    sender.sendControl(Data("{\"t\":\"shape\",\"id\":\"arrow\"}".utf8))
    sender.sendAudio(isMic: false, data: Data([1, 2, 3, 4, 5, 6, 7, 8]))

    wait(for: [frameReceived, pointerReceived, reliableInputReceived, cursorReceived, controlReceived, audioReceived], timeout: 3.0)
    XCTAssertEqual(decodedPixelSize, CGSize(width: 256, height: 144))
    XCTAssertEqual(gotPointer.x, 0.625, accuracy: 0.001)
    XCTAssertEqual(gotPointer.y, 0.375, accuracy: 0.001)
    XCTAssertEqual(gotText, "极速直连")

    // Wait briefly for the FRAME_ACK to reach sender and confirm LTR ACK visibility.
    let deadline = Date().addingTimeInterval(1.0)
    var sawAck = false
    while Date() < deadline {
      if let advice = sender.queryEncoderAdvice(dirtyPct: 50),
         advice.hasAckedLtr && advice.ackedLtrToken == ltrToken {
        sawAck = true
        break
      }
      Thread.sleep(forTimeInterval: 0.01)
    }
    XCTAssertTrue(sawAck, "sender should receive hardware-decoded LTR acknowledgement token 77")
  }

  func testNativeDirectReceiverFallbackOnNativeOff() {
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 320, height: 180), smooth: false)
    let receiver = NativeDirectReceiver(frameSink: surface.frameSink, smooth: false, preferH264: false)
    defer {
      receiver.stop()
      surface.stop()
    }

    let fallbackExp = expectation(description: "fallback-triggered")
    var fallbackReason = ""
    receiver.onFallbackToWebRTC = { reason in
      fallbackReason = reason
      fallbackExp.fulfill()
    }

    receiver.receiveSignal(["native": ["t": "off", "reason": "turn_required"]])
    wait(for: [fallbackExp], timeout: 2.0)
    XCTAssertEqual(fallbackReason, "turn_required")
  }

  func testNativeDirectReceiverReports0RTTControlDenialWithoutControlAsked() {
    let surface = DesktopScreenSurface(frame: CGRect(x: 0, y: 0, width: 320, height: 180), smooth: false)
    let receiver = NativeDirectReceiver(frameSink: surface.frameSink, smooth: false, preferH264: false)
    defer {
      receiver.stop()
      surface.stop()
    }

    var signals: [[String: Any]] = []
    receiver.onSignal = { signals.append($0) }

    let deniedExp = expectation(description: "0rtt-control-denied")
    var reportedStatus: [String: Any]?
    receiver.onStatus = { status in
      if status["controlError"] != nil, reportedStatus == nil {
        reportedStatus = status
        deniedExp.fulfill()
      }
    }

    // Simulate `?control=1`: viewer requests control, host sends capabilities with configure=true
    // and generation=0 (so requestControlIfReady has NOT set controlAsked=true yet), then sends
    // untrusted Accessibility state.
    receiver.setControl(true)
    receiver.receiveSignal([
      "session": [
        "t": "capabilities",
        "version": 1,
        "configure": true,
        "pause": true,
        "generation": 0,
        "paused": false,
      ]
    ])
    receiver.receiveSignal([
      "control": [
        "available": true,
        "trusted": false,
        "reason": "请在远程 Mac 授予辅助功能权限",
      ]
    ])

    wait(for: [deniedExp], timeout: 2.0)
    XCTAssertEqual(reportedStatus?["control"] as? Bool, false)
    XCTAssertEqual(reportedStatus?["controlRequested"] as? Bool, false)
    XCTAssertEqual(reportedStatus?["controlError"] as? String, "请在远程 Mac 授予辅助功能权限")
    XCTAssertFalse(
      signals.contains { ($0["t"] as? String) == "control" },
      "must not emit premature t:control before activeGeneration > 0"
    )
  }

  func testNativeVideoDecoderReachesTerminalFailureWhenMakeSessionFails() throws {
    let compressor = try VideoCompressor(.init(
      width: 256,
      height: 144,
      fps: 60,
      bitrate: 2_000_000,
      ceiling: 3_000_000,
      lowLatency: true,
      longTermReferences: false,
      codec: kCMVideoCodecType_H264,
      chroma: .yuv420
    ))
    defer { compressor.finish() }

    let pb = try makeTestPixelBuffer(
      width: 256,
      height: 144,
      format: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    )
    let encExp = expectation(description: "encode-key")
    var encoded: VideoCompressor.Frame?
    compressor.encode(pb, at: CMTime(value: 0, timescale: 60), key: true) { result in
      if case .success(let f?) = result { encoded = f }
      encExp.fulfill()
    }
    wait(for: [encExp], timeout: 3.0)
    let annexB = try XCTUnwrap(encoded?.accessUnit())

    let decoder = NativeVideoDecoder()
    decoder.makeSessionOverride = { _ in false }

    let r1 = decoder.decode(annexB: annexB, codec: .h264, chroma: .yuv420)
    XCTAssertNil(r1.frame)
    XCTAssertFalse(r1.ok)
    XCTAssertFalse(decoder.hasTerminalFailure)

    let r2 = decoder.decode(annexB: annexB, codec: .h264, chroma: .yuv420)
    XCTAssertNil(r2.frame)
    XCTAssertFalse(r2.ok)
    XCTAssertFalse(decoder.hasTerminalFailure)

    let r3 = decoder.decode(annexB: annexB, codec: .h264, chroma: .yuv420)
    XCTAssertNil(r3.frame)
    XCTAssertFalse(r3.ok)
    XCTAssertTrue(decoder.hasTerminalFailure, "3 consecutive keyframe makeSession failures must set hasTerminalFailure")

    // Reset clears failure counter; restoring hardware session decodes cleanly.
    decoder.reset()
    XCTAssertFalse(decoder.hasTerminalFailure)
    decoder.makeSessionOverride = nil
    let recovered = decoder.decode(annexB: annexB, codec: .h264, chroma: .yuv420)
    XCTAssertTrue(recovered.ok)
    XCTAssertEqual(recovered.frame?.width, 256)
    XCTAssertEqual(recovered.frame?.height, 144)
  }

  func testHighRes420SpeedFirstEncodes32BgraAndNv12TransitionCleanly() throws {
    let bgra = try makeTestPixelBuffer(width: 2560, height: 1440, format: kCVPixelFormatType_32BGRA)
    let nv12 = try makeTestPixelBuffer(
      width: 2560,
      height: 1440,
      format: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    )

    let configs: [(CMVideoCodecType, NativeVideoCodec, String)] = [
      (kCMVideoCodecType_HEVC, .hevc, "hevc"),
      (kCMVideoCodecType_H264, .h264, "h264"),
    ]

    for (cmCodec, decCodec, label) in configs {
      let compressor = try VideoCompressor(.init(
        width: 2560,
        height: 1440,
        fps: 60,
        bitrate: 16_000_000,
        ceiling: 24_000_000,
        profile: .high,
        lowLatency: true,
        longTermReferences: true,
        codec: cmCodec,
        chroma: .yuv420,
        speedFirst: true
      ))
      defer { compressor.finish() }
      XCTAssertEqual(compressor.actualChroma, .yuv420, label)

      // Frame 0 uses 32BGRA (simulating capture started in 4:4:4 before acceptAnswer downgraded to 4:2:0);
      // Frames 1 & 2 switch to native NV12 (simulating in-place ScreenCapturer.setChroma444(false)).
      let inputs = [bgra, nv12, nv12]
      var frames: [VideoCompressor.Frame] = []
      for (i, buf) in inputs.enumerated() {
        let exp = expectation(description: "encode-\(label)-\(i)")
        compressor.encode(buf, at: CMTime(value: Int64(i), timescale: 60), key: i == 0, refresh: false, acknowledged: []) { res in
          if case .success(let f?) = res { frames.append(f) }
          exp.fulfill()
        }
        wait(for: [exp], timeout: 5.0)
      }
      compressor.finish()
      XCTAssertEqual(frames.count, 3, "\(label) high-res 4:2:0 speedFirst must encode 32BGRA -> NV12 cleanly")
      XCTAssertTrue(frames[0].key, label)

      let decoder = NativeVideoDecoder()
      for (i, frame) in frames.enumerated() {
        let annexB = try XCTUnwrap(frame.accessUnit())
        let (pic, ok) = decoder.decode(annexB: annexB, codec: decCodec, chroma: .yuv420)
        XCTAssertTrue(ok, "\(label) frame \(i) decode failed")
        let decoded = try XCTUnwrap(pic, "\(label) frame \(i) missing picture")
        XCTAssertEqual(decoded.width, 2560)
        XCTAssertEqual(decoded.height, 1440)
      }
    }
  }

  func testNativeUdpSwiftAbiFragmented3848Pcm16AudioEndToEnd() throws {
    var senderCfg = NativeTransportConfig()
    senderCfg.bindAddr = "127.0.0.1:0"
    senderCfg.advertisedIPs = ["127.0.0.1"]
    var receiverCfg = NativeTransportConfig()
    receiverCfg.bindAddr = "127.0.0.1:0"

    let sender = try XCTUnwrap(NativeTransportSession(sender: true, config: senderCfg))
    let receiver = try XCTUnwrap(NativeTransportSession(sender: false, config: receiverCfg))
    defer {
      sender.close()
      receiver.close()
    }

    let connected = expectation(description: "connected")
    connected.expectedFulfillmentCount = 2
    var sOnce = false
    var rOnce = false
    sender.onStateChanged = { st, _, _ in
      if st == .connected && !sOnce { sOnce = true; connected.fulfill() }
    }
    receiver.onStateChanged = { st, _, _ in
      if st == .connected && !rOnce { rOnce = true; connected.fulfill() }
    }

    var pcmPayload = Data(count: ScreenAudioConstants.pcm16FrameBytes)
    for i in 0..<pcmPayload.count {
      pcmPayload[i] = UInt8((i * 29 + 3) & 0xff)
    }
    let expectedPacket = ScreenAudioPacket(codec: .pcm16, seq: 7, timestampMs: 140, payload: pcmPayload).encode()
    XCTAssertEqual(expectedPacket.count, 3848)

    let audioExp = expectation(description: "3848-pcm16-received")
    var gotAudio: Data?
    receiver.onAudioPacket = { isMic, data in
      if !isMic, gotAudio == nil {
        gotAudio = data
        audioExp.fulfill()
      }
    }

    let offer = try XCTUnwrap(sender.senderOfferJSON())
    let answer = try XCTUnwrap(receiver.receiverConnectOffer(json: offer))
    XCTAssertTrue(sender.senderAcceptAnswer(json: answer))
    wait(for: [connected], timeout: 3.0)

    sender.sendAudio(isMic: false, data: expectedPacket)
    wait(for: [audioExp], timeout: 3.0)
    XCTAssertEqual(gotAudio, expectedPacket)
  }

  /// Exercises REAL Apple Silicon hardware LTR-P recovery end-to-end:
  /// 1) Encode IDR with EnableLTR -> decode -> acknowledge LTR token.
  /// 2) Encode delta P-frame #2 and DROP it (never fed to decoder!).
  /// 3) Encode LTR refresh P-frame #3 (`key: false, refresh: true`) -> verify decoder decodes cleanly!
  func testHardwareLtrRefreshRecoversAfterDroppedDeltaFrame() throws {
    let supports444 = VideoCompressor.supportsHardware444()
    let codec: CMVideoCodecType = supports444 ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
    let chroma: VideoCompressor.ChromaMode = supports444 ? .yuv444 : .yuv420

    let compressor = try VideoCompressor(.init(
      width: 320,
      height: 180,
      fps: 60,
      bitrate: 4_000_000,
      ceiling: 6_000_000,
      lowLatency: true,
      longTermReferences: true,
      codec: codec,
      chroma: chroma
    ))
    defer { compressor.finish() }
    guard compressor.longTermReferences else {
      throw XCTSkip("Hardware VideoToolbox encoder does not support EnableLTR on this host")
    }

    let pixelFormat = supports444 ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    let buffer = try makeTestPixelBuffer(width: 320, height: 180, format: pixelFormat)
    let decoder = NativeVideoDecoder()
    let decCodec: NativeVideoCodec = supports444 ? .hevc : .h264
    let decChroma: NativeChromaMode = compressor.actualChroma == .yuv444 ? .yuv444 : .yuv420

    func encodeOne(idx: Int64, key: Bool, refresh: Bool, acked: [UInt64]) throws -> VideoCompressor.Frame {
      let exp = expectation(description: "ltr-encode-\(idx)")
      var out: VideoCompressor.Frame?
      compressor.encode(buffer, at: CMTime(value: idx, timescale: 60), key: key, refresh: refresh, acknowledged: acked) { result in
        if case .success(let f?) = result { out = f }
        exp.fulfill()
      }
      wait(for: [exp], timeout: 3.0)
      return try XCTUnwrap(out)
    }

    // Frame 0: IDR anchor with LTR token.
    let f0 = try encodeOne(idx: 0, key: true, refresh: false, acked: [])
    XCTAssertTrue(f0.key)
    let token0 = try XCTUnwrap(f0.referenceToken, "EnableLTR must emit a referenceToken on IDR")
    let (pic0, ok0) = decoder.decode(annexB: try XCTUnwrap(f0.accessUnit()), codec: decCodec, chroma: decChroma)
    XCTAssertTrue(ok0)
    XCTAssertNotNil(pic0)

    // Frame 1: P-frame acknowledging token0 -> DROPPED on the wire (never fed to decoder)!
    let f1 = try encodeOne(idx: 1, key: false, refresh: false, acked: [token0])
    XCTAssertFalse(f1.key)

    // Frame 2: LTR refresh P-frame (NOT a giant IDR!) referencing acknowledged token0.
    let f2 = try encodeOne(idx: 2, key: false, refresh: true, acked: [])
    XCTAssertFalse(f2.key, "Apple Silicon EnableLTR refresh must emit a small non-IDR P-frame, not a full IDR")
    XCTAssertTrue(f2.ltrRefresh, "verified LTR refresh frame must set ltrRefresh = true")
    let annex2 = try XCTUnwrap(f2.accessUnit())
    let (pic2, ok2) = decoder.decode(annexB: annex2, codec: decCodec, chroma: decChroma)
    XCTAssertTrue(ok2, "hardware decoder must cleanly decode LTR refresh frame even after dropped P-frame")
    let decoded2 = try XCTUnwrap(pic2)
    XCTAssertEqual(decoded2.width, 320)
    XCTAssertEqual(decoded2.height, 180)
  }

  private func makeTestPixelBuffer(width: Int, height: Int, format: OSType) throws -> CVPixelBuffer {
    var pb: CVPixelBuffer?
    let attrs: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
    let status = CVPixelBufferCreate(nil, width, height, format, attrs as CFDictionary, &pb)
    XCTAssertEqual(status, kCVReturnSuccess)
    let buffer = try XCTUnwrap(pb)
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    if format == kCVPixelFormatType_32BGRA, let base = CVPixelBufferGetBaseAddress(buffer) {
      let stride = CVPixelBufferGetBytesPerRow(buffer)
      let ptr = base.assumingMemoryBound(to: UInt8.self)
      for y in 0..<height {
        for x in 0..<width {
          let off = y * stride + x * 4
          ptr[off] = UInt8((x * 3) & 0xFF)
          ptr[off + 1] = UInt8((y * 5) & 0xFF)
          ptr[off + 2] = UInt8(((x + y) * 2) & 0xFF)
          ptr[off + 3] = 255
        }
      }
    }
    return buffer
  }
}
