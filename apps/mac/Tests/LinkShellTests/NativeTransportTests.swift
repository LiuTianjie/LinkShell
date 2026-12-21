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
    // Only overwritten coalesced slots count as drops (`f3` and `f4` were overwritten; `f5` will drain).
    XCTAssertEqual(gate.droppedCount, 2)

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

    // Recovers above 16 Mbps on WAN ONLY with measured delivery >= 14 Mbps + healthy RTT/loss.
    chroma = policy.evaluateDynamic(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, current: chroma, width: 1920, height: 1080, fps: 60, isLan: false, targetBitrateBps: 18_000_000, deliveredBitrateBps: 15_000_000, rttMs: 35.0, lossRate: 0.005, now: 12.0)
    XCTAssertEqual(chroma, .yuv420)
    chroma = policy.evaluateDynamic(preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true, current: chroma, width: 1920, height: 1080, fps: 60, isLan: false, targetBitrateBps: 18_000_000, deliveredBitrateBps: 15_000_000, rttMs: 35.0, lossRate: 0.005, now: 15.1)
    XCTAssertEqual(chroma, .yuv444, "sustained >= 16 Mbps target + >= 14 Mbps delivered must switch auto chroma back up to 4:4:4")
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

  func testHevcKeyPlanFloorOnlyAvoidsLanBloatShrinksWanAndPreservesLtr() throws {
    guard VideoCompressor.supportsHardware444() else {
      throw XCTSkip("Hardware HEVC 4:4:4 not supported on this host")
    }
    // Render a crisp 1080p high-contrast grid/text-like test frame (realistic desktop density).
    let w = 1920, h = 1080
    let bgra = try makeDesktopTextPixelBuffer(width: w, height: h, bgra: true)
    let nv12 = try makeDesktopTextPixelBuffer(width: w, height: h, bgra: false)

    func encodeSync(_ comp: VideoCompressor, _ buf: CVPixelBuffer, idx: Int64, key: Bool, acked: [UInt64] = [], label: String) throws -> VideoCompressor.Frame {
      let exp = expectation(description: "enc-\(label)")
      var resOut: Result<VideoCompressor.Frame?, VideoCompressor.Failure>?
      var holdActiveInCallback = true
      comp.encode(buf, at: CMTime(value: idx, timescale: 60), key: key, refresh: false, acknowledged: acked) { res in
        holdActiveInCallback = comp.hasActiveQpHold
        resOut = res
        exp.fulfill()
      }
      wait(for: [exp], timeout: 5.0)
      XCTAssertFalse(holdActiveInCallback, "\(label): hasActiveQpHold must already be false before done() runs")
      switch resOut {
      case .success(let f?):
        return f
      case .success(nil):
        XCTFail("\(label): VT dropped frame")
        throw XCTSkip("unreachable")
      case .failure(let err):
        XCTFail("\(label): VT encode error \(err)")
        throw err
      case nil:
        XCTFail("\(label): callback never fired")
        throw XCTSkip("unreachable")
      }
    }

    // 1. LAN 4:4:4 (`budget = 512 KB`, `finest = nil`): keyframe #2 must NOT bloat above keyframe #1
    // (previously `finestHeldKey=24` without +12 10-bit offset forced avgQp=12 and +63..219% bloat!).
    // These are independent cold sessions; do not keep earlier hardware encoders allocated.
    do {
      let lan444 = try VideoCompressor(.init(
        width: w, height: h, fps: 60, bitrate: 20_000_000, ceiling: nil,
        lowLatency: true, longTermReferences: true,
        codec: kCMVideoCodecType_HEVC, chroma: .yuv444, speedFirst: true, srgbTransfer: true
      ))
      defer { lan444.finish() }
      lan444.keyPlan = .init(budget: 512_000, finest: nil)
      let lanK1 = try encodeSync(lan444, bgra, idx: 0, key: true, label: "lan444-K1")
      let lanK1Bytes = try XCTUnwrap(lanK1.accessUnit()).count
      let tok1 = try XCTUnwrap(lanK1.referenceToken, "LAN HEVC 4:4:4 IDR must emit LTR token")
      _ = try encodeSync(lan444, bgra, idx: 10, key: false, acked: [tok1], label: "lan444-P1")
      let lanK2 = try encodeSync(lan444, bgra, idx: 20, key: true, label: "lan444-K2")
      let lanK2Bytes = try XCTUnwrap(lanK2.accessUnit()).count
      XCTAssertNotNil(lanK2.referenceToken, "Subsequent LAN HEVC 4:4:4 IDR after ACK must preserve LTR token")
      XCTAssertLessThanOrEqual(
        lanK2Bytes, Int(Double(lanK1Bytes) * 1.15),
        "Floor-only HEVC KeyPlan(finest: nil) must never bloat LAN keyframes (\(lanK1Bytes) -> \(lanK2Bytes))"
      )
    }

    // 2. Constrained 5.5M WAN 10-bit HEVC 4:4:4 (`budget = 64 KB`): cold session seeds initial floor
    // with +12 10-bit QpBdOffset so keyframes genuinely shrink below 120 KB instead of stalling at 467 KB!
    do {
      let wan444 = try VideoCompressor(.init(
        width: w, height: h, fps: 60, bitrate: 3_000_000, ceiling: nil,
        lowLatency: true, longTermReferences: true,
        codec: kCMVideoCodecType_HEVC, chroma: .yuv444, speedFirst: true, srgbTransfer: true
      ))
      defer { wan444.finish() }
      wan444.keyPlan = .init(budget: 64_000, finest: nil)
      let wanK1 = try encodeSync(wan444, bgra, idx: 0, key: true, label: "wan444-K1")
      let wanK1Bytes = try XCTUnwrap(wanK1.accessUnit()).count
      let wanTok1 = try XCTUnwrap(wanK1.referenceToken, "Floor-held WAN HEVC 4:4:4 IDR must preserve LTR token")
      XCTAssertGreaterThanOrEqual(wanK1.quantizer ?? 0, 42, "10-bit HEVC 4:4:4 WAN keyframe must honor 8-bit-equivalent QP floor (+12 VT offset)")
      XCTAssertLessThan(wanK1Bytes, 120_000, "Constrained WAN 10-bit 4:4:4 IDR must shrink well below 120 KB (got \(wanK1Bytes))")
      // At 3 Mbps / 60 fps LLRC may VBV-drop an immediate odd frame; retry just like `NativeRecoveryGate`.
      func encodeWithVbvRetry(_ comp: VideoCompressor, _ buf: CVPixelBuffer, startIdx: Int64, key: Bool, acked: [UInt64] = [], label: String) throws -> (VideoCompressor.Frame, Int64) {
        for offset in Int64(0)..<4 {
          let idx = startIdx + offset
          let exp = expectation(description: "\(label)-\(idx)")
          var resOut: Result<VideoCompressor.Frame?, VideoCompressor.Failure>?
          comp.encode(buf, at: CMTime(value: idx, timescale: 60), key: key, refresh: false, acknowledged: acked) { res in
            resOut = res
            exp.fulfill()
          }
          wait(for: [exp], timeout: 5.0)
          switch resOut {
          case .success(let f?):
            return (f, idx)
          case .success(nil):
            continue
          case .failure(let err):
            XCTFail("\(label): VT encode error \(err)")
            throw err
          case nil:
            XCTFail("\(label): callback never fired")
            throw XCTSkip("unreachable")
          }
        }
        XCTFail("\(label): VT dropped 4 consecutive frames")
        throw XCTSkip("unreachable")
      }
      let (_, ackIdx) = try encodeWithVbvRetry(wan444, bgra, startIdx: 1, key: false, acked: [wanTok1], label: "wan444-P")
      let (wanK2, _) = try encodeWithVbvRetry(wan444, bgra, startIdx: ackIdx + 1, key: true, label: "wan444-K2")
      let wanK2Bytes = try XCTUnwrap(wanK2.accessUnit()).count
      XCTAssertNotNil(wanK2.referenceToken, "Subsequent floor-held WAN HEVC 4:4:4 IDR must preserve LTR token")
      XCTAssertLessThan(wanK2Bytes, 120_000, "Repeated WAN 10-bit 4:4:4 IDR must stay bounded (got \(wanK2Bytes))")
    }

    // 3. Constrained WAN 8-bit HEVC 4:2:0 (`budget = 64 KB`, `srgbTransfer: false`): shrinks cleanly,
    // preserves LTR token, and tags ITU_R_709_2 (not IEC_sRGB) to match ScreenCaptureKit 420v!
    let wan420 = try VideoCompressor(.init(
      width: w, height: h, fps: 60, bitrate: 3_000_000, ceiling: nil,
      lowLatency: true, longTermReferences: true,
      codec: kCMVideoCodecType_HEVC, chroma: .yuv420, speedFirst: false, srgbTransfer: false
    ))
    defer { wan420.finish() }
    XCTAssertFalse(wan420.srgbTransfer)
    wan420.keyPlan = .init(budget: 64_000, finest: nil)
    let wan420K1 = try encodeSync(wan420, nv12, idx: 0, key: true, label: "wan420-K1")
    let wan420Data = try XCTUnwrap(wan420K1.accessUnit())
    XCTAssertNotNil(wan420K1.referenceToken, "Floor-held WAN HEVC 4:2:0 IDR must preserve LTR token")
    XCTAssertGreaterThanOrEqual(wan420K1.quantizer ?? 0, 40)
    XCTAssertLessThan(wan420Data.count, 110_000, "Constrained WAN HEVC 4:2:0 IDR must shrink below 110 KB (got \(wan420Data.count))")
    let dec = NativeVideoDecoder()
    let (decoded420, ok420) = dec.decode(annexB: wan420Data, codec: .hevc, chroma: .yuv420)
    XCTAssertTrue(ok420)
    let buf420 = try XCTUnwrap(decoded420?.buffer)
    let tf420 = CVBufferCopyAttachment(buf420, kCVImageBufferTransferFunctionKey, nil) as? String
    XCTAssertEqual(tf420, kCVImageBufferTransferFunction_ITU_R_709_2 as String)
  }

  func testNativeChromaPolicyRequiresLanToStart444AndMeasuredDeliveryOnWan() {
    // Under `auto`, WAN (`isLan: false`) must ALWAYS start in 4:2:0 even with speculative 20 Mbps initial bitrate.
    XCTAssertEqual(
      NativeChromaPolicy.initialChroma(
        preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true,
        width: 1920, height: 1080, fps: 60, isLan: false, bitrateBps: 20_000_000
      ),
      .yuv420
    )
    // Explicit `chroma="444"` on WAN is still honored when peer + hardware support it.
    XCTAssertEqual(
      NativeChromaPolicy.initialChroma(
        preference: "444", codec: .hevc, localSupports444: true, peerSupports444: true,
        width: 1920, height: 1080, fps: 60, isLan: false, bitrateBps: 20_000_000
      ),
      .yuv444
    )

    // Dynamic WAN upgrade requires real measured delivery >= 14 Mbps + healthy RTT/loss (never speculative target).
    var policy = NativeChromaPolicy()
    var chroma: NativeChromaMode = .yuv420
    chroma = policy.evaluateDynamic(
      preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true,
      current: chroma, width: 1920, height: 1080, fps: 60, isLan: false,
      targetBitrateBps: 20_000_000, deliveredBitrateBps: 5_500_000, rttMs: 40.0, lossRate: 0.0, now: 1.0
    )
    chroma = policy.evaluateDynamic(
      preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true,
      current: chroma, width: 1920, height: 1080, fps: 60, isLan: false,
      targetBitrateBps: 20_000_000, deliveredBitrateBps: 5_500_000, rttMs: 40.0, lossRate: 0.0, now: 6.0
    )
    XCTAssertEqual(chroma, .yuv420, "5.5M delivered WAN must never promote to 4:4:4 even if target is 20M")

    // High loss or high RTT blocks WAN 4:4:4 promotion even with >= 14 Mbps delivered.
    chroma = policy.evaluateDynamic(
      preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true,
      current: chroma, width: 1920, height: 1080, fps: 60, isLan: false,
      targetBitrateBps: 20_000_000, deliveredBitrateBps: 16_000_000, rttMs: 40.0, lossRate: 0.05, now: 7.0
    )
    chroma = policy.evaluateDynamic(
      preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true,
      current: chroma, width: 1920, height: 1080, fps: 60, isLan: false,
      targetBitrateBps: 20_000_000, deliveredBitrateBps: 16_000_000, rttMs: 40.0, lossRate: 0.05, now: 11.0
    )
    XCTAssertEqual(chroma, .yuv420, "lossy WAN must not promote to 4:4:4")

    // Healthy >= 14 Mbps delivered + >= 16 Mbps target + low RTT/loss for >= 3 s promotes WAN to 4:4:4.
    chroma = policy.evaluateDynamic(
      preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true,
      current: chroma, width: 1920, height: 1080, fps: 60, isLan: false,
      targetBitrateBps: 20_000_000, deliveredBitrateBps: 16_000_000, rttMs: 35.0, lossRate: 0.005, now: 12.0
    )
    XCTAssertEqual(chroma, .yuv420)
    chroma = policy.evaluateDynamic(
      preference: "auto", codec: .hevc, localSupports444: true, peerSupports444: true,
      current: chroma, width: 1920, height: 1080, fps: 60, isLan: false,
      targetBitrateBps: 20_000_000, deliveredBitrateBps: 16_000_000, rttMs: 35.0, lossRate: 0.005, now: 15.1
    )
    XCTAssertEqual(chroma, .yuv444)

    // Single coalesced frame drained without overwrite records 0 drops.
    let gate = NativeEncodeGate<Int>(maxPendingFrames: 2)
    let a = gate.submit(1)
    _ = gate.submit(2)
    let c = gate.submit(3)
    XCTAssertNil(c.admitted)
    XCTAssertFalse(c.replacedEarlier)
    XCTAssertEqual(gate.droppedCount, 0)
    XCTAssertEqual(gate.release(generation: a.generation, drainCoalesced: true).next, 3)
    XCTAssertEqual(gate.droppedCount, 0)
  }

  func testHevcLtrRefreshRespectsFloorOnlyKeyPlanBudgetAndPreservesKeyEstimate() throws {
    guard VideoCompressor.supportsHardware444() else {
      throw XCTSkip("Hardware HEVC 4:4:4 not supported on this host")
    }
    let w = 1920, h = 1080
    let sceneA = try makeDesktopTextPixelBuffer(width: w, height: h, bgra: true)
    // Distinct full-screen Scene B (inverted palette + shifted grid) to trigger intra coding on refresh.
    let sceneB = try makeDesktopTextPixelBuffer(width: w, height: h, bgra: true, variant: 1)

    let comp = try VideoCompressor(.init(
      width: w, height: h, fps: 60, bitrate: 14_000_000, ceiling: nil,
      lowLatency: true, longTermReferences: true,
      codec: kCMVideoCodecType_HEVC, chroma: .yuv444, speedFirst: true, srgbTransfer: true
    ))
    defer { comp.finish() }
    guard comp.longTermReferences else {
      throw XCTSkip("Hardware VideoToolbox encoder does not support EnableLTR on this host")
    }

    let decoder = NativeVideoDecoder()
    func encodeOne(_ buf: CVPixelBuffer, idx: Int64, key: Bool, refresh: Bool, acked: [UInt64], label: String) throws -> VideoCompressor.Frame {
      let exp = expectation(description: "ltr-budget-\(label)")
      var resOut: Result<VideoCompressor.Frame?, VideoCompressor.Failure>?
      var holdActiveInCallback = true
      comp.encode(buf, at: CMTime(value: idx, timescale: 60), key: key, refresh: refresh, acknowledged: acked) { res in
        holdActiveInCallback = comp.hasActiveQpHold
        resOut = res
        exp.fulfill()
      }
      wait(for: [exp], timeout: 5.0)
      XCTAssertFalse(holdActiveInCallback, "\(label): hasActiveQpHold must be false before done() runs")
      switch resOut {
      case .success(let f?): return f
      default:
        XCTFail("\(label): expected encoded frame, got \(String(describing: resOut))")
        throw XCTSkip("unreachable")
      }
    }

    // 1. Encode IDR on Scene A at 14M (`budget = 140 KB`), decode, and ACK LTR token.
    comp.keyPlan = .init(budget: 140_000, finest: nil)
    let k0 = try encodeOne(sceneA, idx: 0, key: true, refresh: false, acked: [], label: "k0")
    let tok0 = try XCTUnwrap(k0.referenceToken, "IDR must emit LTR token")
    let (_, ok0) = decoder.decode(annexB: try XCTUnwrap(k0.accessUnit()), codec: .hevc, chroma: .yuv444)
    XCTAssertTrue(ok0)

    // 2. Feed several quiet Scene A P-frames so LLRC's P-frame QP drops low (~16–20),
    // and run a small incremental LTR refresh on Scene A (must NOT poison `lastKey`!).
    _ = try encodeOne(sceneA, idx: 1, key: false, refresh: false, acked: [tok0], label: "p1-ack")
    for i in Int64(2)...6 {
      _ = try encodeOne(sceneA, idx: i, key: false, refresh: false, acked: [], label: "p-quiet-\(i)")
    }
    let smallRefresh = try encodeOne(sceneA, idx: 7, key: false, refresh: true, acked: [], label: "small-refresh")
    XCTAssertTrue(smallRefresh.ltrRefresh)
    let smallBytes = try XCTUnwrap(smallRefresh.accessUnit()).count
    XCTAssertLessThan(smallBytes, 140_000)

    // 3. Tighten budget to constrained WAN (`64 KB`), drop a Scene B delta, then force a full-screen
    // Scene B LTR refresh:
    // - Because `smallRefresh` did NOT poison `lastKey`, `burstRefresh1` immediately enforces a
    //   budget-derived floor (`avgQp >= 35`, never unconstrained QP 16!) AND records the overshoot.
    // - Because `recordKey(..., isRefresh: true)` learned from `burstRefresh1 > budget`, `burstRefresh2`
    //   converges straight down to `< 120 KB` (`avgQp >= 44`) while preserving `ltrRefresh` & `referenceToken`!
    comp.keyPlan = .init(budget: 64_000, finest: nil)
    _ = try encodeOne(sceneB, idx: 8, key: false, refresh: false, acked: [], label: "dropped-sceneB")
    let burstRefresh1 = try encodeOne(sceneB, idx: 9, key: false, refresh: true, acked: [], label: "burst-refresh-1")
    XCTAssertFalse(burstRefresh1.key, "LTR refresh must stay non-IDR P-frame")
    XCTAssertTrue(burstRefresh1.ltrRefresh, "LTR refresh flag must remain set")
    let refreshTok1 = try XCTUnwrap(burstRefresh1.referenceToken, "Floor-held LTR refresh must preserve LTR token")
    XCTAssertGreaterThanOrEqual(burstRefresh1.quantizer ?? 0, 35, "smallRefresh must not poison lastKey; burstRefresh1 must enforce floor QP >= 35 (never QP 16)")
    let burstAnnex1 = try XCTUnwrap(burstRefresh1.accessUnit())
    let (decoded1, ok1) = decoder.decode(annexB: burstAnnex1, codec: .hevc, chroma: .yuv444)
    XCTAssertTrue(ok1, "Hardware decoder must cleanly decode floor-held LTR refresh #1 after dropped delta")
    XCTAssertEqual(decoded1?.width, w)
    XCTAssertEqual(decoded1?.height, h)

    // ACK `refreshTok1`, drop another Scene B delta, and verify `burstRefresh2` converges under 120 KB!
    _ = try encodeOne(sceneA, idx: 10, key: false, refresh: false, acked: [refreshTok1], label: "p10-ack")
    let burstRefresh2 = try encodeOne(sceneB, idx: 11, key: false, refresh: true, acked: [], label: "burst-refresh-2")
    XCTAssertFalse(burstRefresh2.key)
    XCTAssertTrue(burstRefresh2.ltrRefresh)
    XCTAssertNotNil(burstRefresh2.referenceToken)
    XCTAssertGreaterThanOrEqual(burstRefresh2.quantizer ?? 0, 44, "Over-budget refresh #1 must steer refresh #2 to floor QP >= 44")
    let burstAnnex2 = try XCTUnwrap(burstRefresh2.accessUnit())
    XCTAssertLessThan(burstAnnex2.count, 120_000, "Converged constrained-WAN LTR refresh must stay under 120 KB (got \(burstAnnex2.count) bytes)")
    let (decoded2, ok2) = decoder.decode(annexB: burstAnnex2, codec: .hevc, chroma: .yuv444)
    XCTAssertTrue(ok2)
    XCTAssertEqual(decoded2?.width, w)
    XCTAssertEqual(decoded2?.height, h)
  }

  func testNativeTransportNotifyFrameDiscontinuityBridge() throws {
    var senderCfg = NativeTransportConfig()
    senderCfg.bindAddr = "127.0.0.1:0"
    senderCfg.advertisedIPs = ["127.0.0.1"]
    var receiverCfg = NativeTransportConfig()
    receiverCfg.bindAddr = "127.0.0.1:0"
    let sender = try XCTUnwrap(NativeTransportSession(sender: true, config: senderCfg))
    let receiver = try XCTUnwrap(NativeTransportSession(sender: false, config: receiverCfg))
    defer { sender.close(); receiver.close() }
    let offer = try XCTUnwrap(sender.senderOfferJSON())
    let answer = try XCTUnwrap(receiver.receiverConnectOffer(json: offer))
    XCTAssertTrue(sender.senderAcceptAnswer(json: answer))
    // Exercises the Swift -> C FFI bridge for `decode_ok == 2` soft discontinuity.
    receiver.notifyFrameDiscontinuity(frameId: 5, ltrToken: 0)
  }

  func testNativeSenderTurnConfigCandidateQueueAndPathRelayTracker() throws {
    // 1. Parse `turnServers` array of ICE dicts + `relayKbps` from `native.open`:
    //    detects usable UDP TURN relay (`hasTurnRelay == true`, 6000ms timeout) AND extracts
    //    ordered deduplicated `stun:` servers (Gateway China STUN first).
    let parsedArray = NativeSenderTurnConfig.parse(command: [
      "turnServers": [
        [
          "urls": [
            "stun:turn.itool.tech:3478",
            "turn:turn.itool.tech:3478?transport=udp",
            "turn:turn.itool.tech:3478?transport=tcp",
            "turns:turn.itool.tech:5349",
          ],
          "username": "1734400000:machine1",
          "credential": "secret-hmac",
        ],
        [
          "urls": ["stun:turn.itool.tech:3478", "stun:stun.cloudflare.com:3478"],
        ],
      ],
      "relayKbps": 4500,
    ])
    XCTAssertTrue(parsedArray.hasTurnRelay)
    XCTAssertEqual(parsedArray.handshakeTimeoutMs, 6000)
    XCTAssertEqual(parsedArray.stunServersCsv, "stun:turn.itool.tech:3478,stun:stun.cloudflare.com:3478")
    let jsonStr = try XCTUnwrap(parsedArray.turnServersJson)
    let jsonObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(jsonStr.utf8)) as? [[String: Any]])
    XCTAssertEqual(jsonObj.count, 2)
    XCTAssertEqual(jsonObj[0]["username"] as? String, "1734400000:machine1")
    XCTAssertEqual(parsedArray.turnMaxKbps, 4500)

    // STUN-only `turnServers` (Host `turn=0` shape): `hasTurnRelay == false`, keeps fast 2000ms timeout,
    // nil `turnServersJson`, and still propagates `stunServersCsv`.
    let parsedStunOnly = NativeSenderTurnConfig.parse(command: [
      "turnServers": [
        ["urls": ["stun:stun.cloudflare.com:3478"]],
      ],
    ])
    XCTAssertFalse(parsedStunOnly.hasTurnRelay)
    XCTAssertEqual(parsedStunOnly.handshakeTimeoutMs, 2000)
    XCTAssertNil(parsedStunOnly.turnServersJson)
    XCTAssertEqual(parsedStunOnly.stunServersCsv, "stun:stun.cloudflare.com:3478")

    // TCP-only / TLS-only / credential-less TURN entries must NOT set `hasTurnRelay = true`.
    let parsedNonUdpTurn = NativeSenderTurnConfig.parse(command: [
      "turnServers": [
        ["urls": ["turn:5.6.7.8:3478?transport=tcp", "turns:5.6.7.8:5349"], "username": "u", "credential": "p"],
        ["urls": ["turn:5.6.7.8:3478?transport=udp"], "username": "", "credential": "p"],
      ],
      "relayKbps": true,
    ])
    XCTAssertFalse(parsedNonUdpTurn.hasTurnRelay)
    XCTAssertEqual(parsedNonUdpTurn.handshakeTimeoutMs, 2000)
    XCTAssertNil(parsedNonUdpTurn.turnServersJson)
    XCTAssertNil(parsedNonUdpTurn.stunServersCsv)
    XCTAssertEqual(parsedNonUdpTurn.turnMaxKbps, 0)

    // Pre-serialized JSON string with valid UDP TURN credentials parses cleanly too.
    let parsedString = NativeSenderTurnConfig.parse(command: [
      "turnServers": " [{\"urls\":[\"stun:5.6.7.8:3478\",\"turn:5.6.7.8:3478\"],\"username\":\"u\",\"credential\":\"p\"}] ",
    ])
    XCTAssertTrue(parsedString.hasTurnRelay)
    XCTAssertEqual(parsedString.handshakeTimeoutMs, 6000)
    XCTAssertEqual(parsedString.stunServersCsv, "stun:5.6.7.8:3478")
    XCTAssertEqual(parsedString.turnServersJson, "[{\"urls\":[\"stun:5.6.7.8:3478\",\"turn:5.6.7.8:3478\"],\"username\":\"u\",\"credential\":\"p\"}]")

    let parsedEmpty = NativeSenderTurnConfig.parse(command: ["turnServers": [], "relayKbps": -100])
    XCTAssertFalse(parsedEmpty.hasTurnRelay)
    XCTAssertEqual(parsedEmpty.handshakeTimeoutMs, 2000)
    XCTAssertNil(parsedEmpty.turnServersJson)
    XCTAssertNil(parsedEmpty.stunServersCsv)
    XCTAssertEqual(parsedEmpty.turnMaxKbps, 0)

    // 2. Bounded FIFO early remote candidate queue.
    var queue = NativeRemoteCandidateQueue()
    queue.enqueue("")
    XCTAssertEqual(queue.count, 0)
    queue.enqueue("{\"ip\":\"1.1.1.1\",\"port\":1000,\"relayed\":false}")
    queue.enqueue("{\"ip\":\"2.2.2.2\",\"port\":2000,\"relayed\":true}")
    XCTAssertEqual(queue.drain(), [
      "{\"ip\":\"1.1.1.1\",\"port\":1000,\"relayed\":false}",
      "{\"ip\":\"2.2.2.2\",\"port\":2000,\"relayed\":true}",
    ])
    XCTAssertTrue(queue.drain().isEmpty)
    for i in 0..<(NativeRemoteCandidateQueue.maxEntries + 5) {
      queue.enqueue("{\"ip\":\"10.0.0.1\",\"port\":\(1000 + i),\"relayed\":false}")
    }
    XCTAssertEqual(queue.count, NativeRemoteCandidateQueue.maxEntries)
    let bounded = queue.drain()
    XCTAssertEqual(bounded.first, "{\"ip\":\"10.0.0.1\",\"port\":1005,\"relayed\":false}")
    XCTAssertEqual(bounded.last, "{\"ip\":\"10.0.0.1\",\"port\":\(1000 + NativeRemoteCandidateQueue.maxEntries + 4),\"relayed\":false}")
    queue.enqueue("{\"ip\":\"3.3.3.3\",\"port\":3000,\"relayed\":false}")
    queue.clear()
    XCTAssertEqual(queue.count, 0)

    // 3. Deduplicated `native.path` (`isRelayed`) transition tracker.
    var tracker = NativePathRelayTracker()
    XCTAssertTrue(tracker.update(false), "first path observation emits once")
    XCTAssertFalse(tracker.update(false), "repeated direct path is deduplicated")
    XCTAssertTrue(tracker.update(true), "direct -> TURN emits once")
    XCTAssertFalse(tracker.update(true), "repeated TURN path is deduplicated")
    XCTAssertTrue(tracker.update(false), "TURN -> direct roam-up emits once")
    tracker.reset()
    XCTAssertNil(tracker.lastReported)
    XCTAssertTrue(tracker.update(false), "after close/reset, first state emits again")
  }

  func testNativeTransportTurnBridgeTrickleCandidateConnectsAndReportsDirectStats() throws {
    // Advertise an unreachable dummy endpoint in the offer so connection ONLY succeeds via
    // `addRemoteCandidateJson` trickling the sender's real bound loopback port!
    var senderCfg = NativeTransportConfig()
    senderCfg.bindAddr = "127.0.0.1:0"
    senderCfg.advertisedIPs = ["192.0.2.1"]
    senderCfg.stunServers = "off"
    senderCfg.turnServersJson = nil
    senderCfg.turnMaxKbps = 4500

    var receiverCfg = NativeTransportConfig()
    receiverCfg.bindAddr = "127.0.0.1:0"
    receiverCfg.advertisedIPs = ["127.0.0.1"]
    receiverCfg.stunServers = "off"
    receiverCfg.turnServersJson = nil
    receiverCfg.turnMaxKbps = 4500

    let sender = try XCTUnwrap(NativeTransportSession(sender: true, config: senderCfg))
    let receiver = try XCTUnwrap(NativeTransportSession(sender: false, config: receiverCfg))
    defer { sender.close(); receiver.close() }

    var localCandidates: [String] = []
    sender.onLocalCandidate = { localCandidates.append($0) }
    receiver.onLocalCandidate = { localCandidates.append($0) }

    let connected = expectation(description: "trickle-connected")
    connected.expectedFulfillmentCount = 2
    var sOnce = false
    var rOnce = false
    sender.onStateChanged = { st, _, _ in
      if st == .connected && !sOnce { sOnce = true; connected.fulfill() }
    }
    receiver.onStateChanged = { st, _, _ in
      if st == .connected && !rOnce { rOnce = true; connected.fulfill() }
    }

    let offer = try XCTUnwrap(sender.senderOfferJSON())
    let answer = try XCTUnwrap(receiver.receiverConnectOffer(json: offer))
    XCTAssertTrue(sender.senderAcceptAnswer(json: answer))

    // Invalid candidate JSON must return false safely.
    XCTAssertFalse(receiver.addRemoteCandidateJson("not-json"))
    XCTAssertFalse(receiver.addRemoteCandidateJson(""))

    // Trickle the sender's actual loopback port into the receiver via C FFI.
    let senderPort = sender.localPort
    XCTAssertGreaterThan(senderPort, 0)
    let trickle = "{\"ip\":\"127.0.0.1\",\"port\":\(senderPort),\"relayed\":false}"
    XCTAssertTrue(receiver.addRemoteCandidateJson(trickle))

    wait(for: [connected], timeout: 3.0)
    let sStats = try XCTUnwrap(sender.stats())
    let rStats = try XCTUnwrap(receiver.stats())
    XCTAssertEqual(sStats.state, .connected)
    XCTAssertEqual(rStats.state, .connected)
    XCTAssertFalse(sStats.isRelayed, "direct loopback connection must report isRelayed == false")
    XCTAssertFalse(rStats.isRelayed, "direct loopback connection must report isRelayed == false")
    XCTAssertNotNil(sender.activePeerAddr())
    XCTAssertNotNil(receiver.activePeerAddr())
    _ = localCandidates
  }

  private func makeDesktopTextPixelBuffer(width: Int, height: Int, bgra: Bool, variant: Int = 0) throws -> CVPixelBuffer {
    var pb: CVPixelBuffer?
    let fmt = bgra ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    let status = CVPixelBufferCreate(
      nil, width, height, fmt,
      [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary,
      &pb
    )
    XCTAssertEqual(status, kCVReturnSuccess)
    let buf = try XCTUnwrap(pb)
    CVPixelBufferLockBaseAddress(buf, [])
    defer { CVPixelBufferUnlockBaseAddress(buf, []) }
    if bgra, let base = CVPixelBufferGetBaseAddress(buf) {
      let ptr = base.assumingMemoryBound(to: UInt8.self)
      let bpr = CVPixelBufferGetBytesPerRow(buf)
      for y in 0..<height {
        let row = ptr + y * bpr
        let bandPeriod = variant == 0 ? 22 : 18
        let textBand = ((y + variant * 7) % bandPeriod) < 10
        for x in 0..<width {
          if variant == 0 {
            if textBand && x >= 120 && x < width - 120 && ((x % 12) < 5) && (((x / 12 + y / 22) % 3) != 0) {
              row[x * 4] = 225; row[x * 4 + 1] = 215; row[x * 4 + 2] = 235; row[x * 4 + 3] = 255
            } else {
              row[x * 4] = 28; row[x * 4 + 1] = 28; row[x * 4 + 2] = 32; row[x * 4 + 3] = 255
            }
          } else {
            if textBand && x >= 80 && x < width - 80 && (((x + 5) % 10) < 6) && (((x / 10 + y / 18) % 2) == 0) {
              row[x * 4] = 36; row[x * 4 + 1] = 52; row[x * 4 + 2] = 190; row[x * 4 + 3] = 255
            } else {
              row[x * 4] = 236; row[x * 4 + 1] = 238; row[x * 4 + 2] = 242; row[x * 4 + 3] = 255
            }
          }
        }
      }
    } else if !bgra,
              let yBase = CVPixelBufferGetBaseAddressOfPlane(buf, 0),
              let uvBase = CVPixelBufferGetBaseAddressOfPlane(buf, 1) {
      let yPtr = yBase.assumingMemoryBound(to: UInt8.self)
      let yBpr = CVPixelBufferGetBytesPerRowOfPlane(buf, 0)
      for y in 0..<height {
        let row = yPtr + y * yBpr
        let textBand = (y % 22) < 10
        for x in 0..<width {
          row[x] = (textBand && x >= 120 && x < width - 120 && ((x % 12) < 5) && (((x / 12 + y / 22) % 3) != 0)) ? 215 : 32
        }
      }
      let uvPtr = uvBase.assumingMemoryBound(to: UInt8.self)
      let uvBpr = CVPixelBufferGetBytesPerRowOfPlane(buf, 1)
      for y in 0..<(height / 2) {
        let row = uvPtr + y * uvBpr
        for x in 0..<width { row[x] = 128 }
      }
    }
    return buf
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

  func testNativeFpsPolicyStepsDownOnEncodeSaturationVtDropsAndRecoversWithHeadroom() {
    // 0. 1440p+ starts cleanly at 90 fps to eliminate cold-start M4 backpressure drops, while
    //    <= 1080p/1200p starts directly at 120 fps.
    XCTAssertEqual(NativeFpsPolicy.initialFps(ceilingFps: 120, width: 2560, height: 1440), 90)
    XCTAssertEqual(NativeFpsPolicy.initialFps(ceilingFps: 120, width: 3200, height: 1800), 90)
    XCTAssertEqual(NativeFpsPolicy.initialFps(ceilingFps: 120, width: 1920, height: 1200), 120)
    XCTAssertEqual(NativeFpsPolicy.initialFps(ceilingFps: 60, width: 2560, height: 1440), 60)

    var policy = NativeFpsPolicy()
    policy.configure(ceilingFps: 120)

    // 1. 1440p@120fps (~9.5 ms > 8.33 ms budget) with bpDrops -> steps 120 -> 90 after 0.7s
    //    (encodeSamples reaches 6 at i=5 / t=10.5, so 0.7s hold completes at t >= 11.2).
    var bp = 0
    for i in 0..<12 {
      policy.recordEncodeDurationMs(9.5)
      bp += 2
      let step = policy.evaluate(
        width: 2560, height: 1440, targetBitrateBps: 30_000_000,
        bpDrops: bp, vtDrops: 0, now: 10.0 + Double(i) * 0.1
      )
      XCTAssertNil(step, "Must hold overload for 0.7s before stepping down (t=\(10.0 + Double(i) * 0.1))")
    }
    let to90 = policy.evaluate(
      width: 2560, height: 1440, targetBitrateBps: 30_000_000,
      bpDrops: bp + 2, vtDrops: 0, now: 11.3
    )
    XCTAssertEqual(to90, 90)
    XCTAssertEqual(policy.currentFps, 90)

    // 2. Sudden VT LLRC drops + low bitrate (< 10 Mbps at 1440p) -> steps immediately to 60 fps.
    let to60 = policy.evaluate(
      width: 2560, height: 1440, targetBitrateBps: 5_000_000,
      bpDrops: bp + 2, vtDrops: 3, now: 13.5
    )
    XCTAssertEqual(to60, 60)
    XCTAssertEqual(policy.currentFps, 60)

    // 3. M4-class 1440p encode (~9.3 ms, within 0.85 * 11.11 ms = 9.44 ms) recovers 60 -> 90 fps
    //    after >=5s clean headroom WITHOUT flapping up to 120 fps (needs <= 6.25 ms).
    for _ in 0..<20 { policy.recordEncodeDurationMs(9.3) }
    XCTAssertNil(policy.evaluate(
      width: 2560, height: 1440, targetBitrateBps: 25_000_000,
      bpDrops: bp + 2, vtDrops: 3, now: 15.0
    ))
    XCTAssertNil(policy.evaluate(
      width: 2560, height: 1440, targetBitrateBps: 25_000_000,
      bpDrops: bp + 2, vtDrops: 3, now: 19.5
    ), "Must wait full 5s clean headroom before stepping back up")
    XCTAssertEqual(policy.evaluate(
      width: 2560, height: 1440, targetBitrateBps: 25_000_000,
      bpDrops: bp + 2, vtDrops: 3, now: 20.1
    ), 90)
    // Staying at 9.3 ms must NOT flap up to 120 fps even after 10s!
    XCTAssertNil(policy.evaluate(
      width: 2560, height: 1440, targetBitrateBps: 25_000_000,
      bpDrops: bp + 2, vtDrops: 3, now: 30.5
    ))

    // 4. Faster 5.0 ms encode recovers all the way to 120 fps after >=5s clean headroom.
    for _ in 0..<20 { policy.recordEncodeDurationMs(5.0) }
    XCTAssertNil(policy.evaluate(
      width: 2560, height: 1440, targetBitrateBps: 25_000_000,
      bpDrops: bp + 2, vtDrops: 3, now: 31.0
    ))
    XCTAssertEqual(policy.evaluate(
      width: 2560, height: 1440, targetBitrateBps: 25_000_000,
      bpDrops: bp + 2, vtDrops: 3, now: 36.2
    ), 120)

    // 5. 60 fps ceiling stays pinned at 60 fps (never drops below 60).
    var policy60 = NativeFpsPolicy()
    policy60.configure(ceilingFps: 60)
    for _ in 0..<10 { policy60.recordEncodeDurationMs(18.0) }
    XCTAssertNil(policy60.evaluate(
      width: 2560, height: 1440, targetBitrateBps: 2_000_000,
      bpDrops: 50, vtDrops: 10, now: 30.0
    ))
    XCTAssertEqual(policy60.currentFps, 60)
  }
}
