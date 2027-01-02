import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import LinkShellScreen

// MARK: - Testable Native Sender Control Primitives

/// Bounded in-flight encode gate with single-slot latest-frame coalescing (`maxPendingFrames = 2`).
///
/// Prevents raw `SCStream` IOSurfaces from building an unbounded FIFO on `encodeQueue` or inside
/// VideoToolbox when hardware encode momentarily slows down, keeping capture-to-encode latency
/// under ~1-2 frame intervals without exhausting `SCStream`'s `queueDepth` surface pool.
final class NativeEncodeGate<Frame> {
  let maxPendingFrames: Int
  private let lock = NSLock()
  private var pending = 0
  private var generation = 0
  private var coalesced: Frame?
  private var dropped = 0

  init(maxPendingFrames: Int = Tuning.encoderPendingFrames) {
    self.maxPendingFrames = max(1, maxPendingFrames)
  }

  var pendingCount: Int {
    lock.lock(); defer { lock.unlock() }
    return pending
  }

  var droppedCount: Int {
    lock.lock(); defer { lock.unlock() }
    return dropped
  }

  /// Admits `frame` immediately when `pending < maxPendingFrames`; otherwise overwrites the
  /// single coalesced slot so only the newest desktop picture waits for the next free VT slot.
  func submit(_ frame: Frame) -> (admitted: Frame?, generation: Int, replacedEarlier: Bool) {
    lock.lock()
    defer { lock.unlock() }
    if pending < maxPendingFrames {
      pending += 1
      return (frame, generation, false)
    }
    let replaced = coalesced != nil
    coalesced = frame
    if replaced { dropped += 1 }
    return (nil, generation, replaced)
  }

  /// Releases one in-flight slot for `generation`. Returns `valid == false` when `ticket` belongs
  /// to a superseded/reset stream (caller must discard stale VT output). When `drainCoalesced` is
  /// true and a newer frame arrived while saturated, atomically transfers the slot to that frame.
  func release(generation ticket: Int, drainCoalesced: Bool) -> (valid: Bool, next: Frame?, generation: Int) {
    lock.lock()
    defer { lock.unlock() }
    guard ticket == generation else { return (false, nil, generation) }
    if drainCoalesced, let latest = coalesced {
      coalesced = nil
      return (true, latest, generation)
    }
    if pending > 0 { pending -= 1 }
    if !drainCoalesced && pending == 0 {
      coalesced = nil
    }
    return (true, nil, generation)
  }

  /// If another frame is currently in flight (`pending > 1`), places `frame` into the coalesced
  /// slot (unless a newer frame is already waiting) and releases this slot so `frame` runs once
  /// the in-flight frame finishes (prevents P-frame N+1 from inheriting a held keyframe/refine QP).
  func deferWhileBusy(_ frame: Frame, generation ticket: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard ticket == generation, pending > 1 else { return false }
    if coalesced == nil {
      coalesced = frame
    }
    pending -= 1
    return true
  }

  /// Invalidates all prior in-flight callbacks (bumping `generation` and dropping `coalesced`)
  /// while atomically reserving 1 slot (`pending = 1`) for the caller's already-admitted frame
  /// during an in-place dynamic chroma switch.
  func resetAndClaimSlot() -> Int {
    lock.lock()
    defer { lock.unlock() }
    generation &+= 1
    pending = 1
    coalesced = nil
    return generation
  }

  /// Invalidates all in-flight callbacks (on compressor reset, pause, or close).
  func reset() {
    lock.lock()
    generation &+= 1
    pending = 0
    coalesced = nil
    lock.unlock()
  }
}

/// Single-flight recovery gate (`IDR` / `LTR refresh`) with cooldown and dropped-keyframe retry.
///
/// Eliminates the startup 4-5x consecutive 550 KB IDR bomb (caused by `advice.requestKeyframe`
/// remaining true while earlier async VT encodes are still in flight) and prevents 30 ms resend
/// storms from destroying in-flight keyframes inside the transport pacer.
final class NativeRecoveryGate {
  enum Action: Equatable {
    case none
    case keyframe
    case ltrRefresh
  }

  private let lock = NSLock()
  private var forceKey = true
  private var inFlight = false
  private var generation = 0
  private var lastRecoveryCompletedAt: Double = -.infinity
  private var lastResendTriggeredAt: Double = -.infinity

  static func cooldown(rttMs: Double) -> Double {
    let rttSec = max(0, rttMs) / 1000.0
    return max(0.12, min(0.50, rttSec * 1.25))
  }

  var isInFlight: Bool {
    lock.lock(); defer { lock.unlock() }
    return inFlight
  }

  var hasPendingKey: Bool {
    lock.lock(); defer { lock.unlock() }
    return forceKey
  }

  func requestInitialKeyframe() {
    lock.lock()
    forceKey = true
    lastRecoveryCompletedAt = -.infinity
    lastResendTriggeredAt = -.infinity
    lock.unlock()
  }

  func resetForNewStream() {
    lock.lock()
    generation &+= 1
    inFlight = false
    forceKey = true
    lastRecoveryCompletedAt = -.infinity
    lastResendTriggeredAt = -.infinity
    lock.unlock()
  }

  /// Single-flight admission for recovery frames. When returning `.keyframe` or `.ltrRefresh`,
  /// caller MUST balance with `complete(emitted:generation:now:)`.
  func decide(
    requestKeyframe: Bool,
    requestLtrRefresh: Bool,
    canLtrRefresh: Bool,
    now: Double,
    rttMs: Double
  ) -> (action: Action, generation: Int) {
    lock.lock()
    defer { lock.unlock() }
    if inFlight {
      return (.none, generation)
    }
    if forceKey {
      forceKey = false
      inFlight = true
      return (.keyframe, generation)
    }
    guard requestKeyframe || requestLtrRefresh else {
      return (.none, generation)
    }
    let cd = Self.cooldown(rttMs: rttMs)
    guard now - lastRecoveryCompletedAt >= cd else {
      return (.none, generation)
    }
    inFlight = true
    if requestKeyframe || !canLtrRefresh {
      return (.keyframe, generation)
    }
    return (.ltrRefresh, generation)
  }

  /// Completes an in-flight recovery frame. If VT dropped or failed the frame (`emitted == false`),
  /// restores `forceKey = true` without starting a cooldown so the next frame retries immediately.
  func complete(emitted: Bool, generation ticket: Int, now: Double) {
    lock.lock()
    defer { lock.unlock() }
    guard ticket == generation else { return }
    inFlight = false
    if emitted {
      lastRecoveryCompletedAt = now
    } else {
      forceKey = true
    }
  }

  /// Throttles `onEncoderAdvice` -> `capturer.resendLatest()` so still desktops recover promptly
  /// without firing overlapping resend storms while a recovery frame is already encoding or in flight.
  func shouldTriggerResend(now: Double, rttMs: Double) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard !inFlight else { return false }
    let cd = Self.cooldown(rttMs: rttMs)
    guard now - lastRecoveryCompletedAt >= cd, now - lastResendTriggeredAt >= cd else {
      return false
    }
    lastResendTriggeredAt = now
    return true
  }
}

/// Hardware + bandwidth budget policy for `chroma="auto"` with smooth dynamic 4:4:4 <-> 4:2:0 switching.
struct NativeChromaPolicy {
  static let downgradeBitrateBps = 8_000_000
  static let upgradeBitrateBps = 16_000_000
  static let wanUpgradeDeliveredBps = 14_000_000
  static let wanUpgradeMaxRttMs = 120.0
  static let wanUpgradeMaxLossRate: Float = 0.02
  static let initialMinBitrate444Bps = 10_000_000
  static let initialLan2kMinBitrate444Bps = 14_000_000
  static let downgradeHoldSeconds = 1.5
  static let upgradeHoldSeconds = 3.0
  static let switchCooldownSeconds = 3.0

  private var lowBandwidthSince: Double?
  private var highBandwidthSince: Double?
  private var highEncodeSince: Double?
  private var lastSwitchAt: Double = -.infinity
  private var encodeOverloadedProfile: (width: Int, height: Int, fps: Int)?
  private(set) var encodeMsEma: Double = 0

  mutating func reset() {
    lowBandwidthSince = nil
    highBandwidthSince = nil
    highEncodeSince = nil
    lastSwitchAt = -.infinity
    encodeOverloadedProfile = nil
    encodeMsEma = 0
  }

  mutating func recordEncodeDurationMs(_ ms: Double) {
    guard ms.isFinite, ms > 0 else { return }
    encodeMsEma = encodeMsEma == 0 ? ms : (encodeMsEma * 0.8 + ms * 0.2)
  }

  /// Auto mode keeps HEVC Main44410 (4:4:4) within real-time hardware headroom (`<= 2560w @ <= 60fps`)
  /// and selects ultra-fast NV12 HEVC Main (4:2:0) for `>= 2560w @ > 60fps` (e.g. 1440p120), `> 2560w` (4K60+),
  /// or `> 60fps` high-refresh streams.
  static func autoSupports444(width: Int, height: Int, fps: Int) -> Bool {
    guard width > 0, height > 0, fps > 0 else { return false }
    let maxDim = max(width, height)
    return maxDim <= 2560 && fps <= 60
  }

  static func initialChroma(
    preference: String,
    codec: NativeVideoCodec,
    localSupports444: Bool,
    peerSupports444: Bool,
    width: Int,
    height: Int,
    fps: Int,
    isLan: Bool = true,
    bitrateBps: Int = 20_000_000
  ) -> NativeChromaMode {
    guard codec == .hevc, localSupports444, peerSupports444 else { return .yuv420 }
    if preference == "420" { return .yuv420 }
    if preference == "444" { return .yuv444 }
    guard autoSupports444(width: width, height: height, fps: fps) else { return .yuv420 }
    // Under `auto`, require a confirmed LAN path to start in 4:4:4 (never trust speculative
    // initialBitrateBps = 20M on WAN); WAN starts in 4:2:0 and promotes only after measured delivery.
    guard isLan else { return .yuv420 }
    if max(width, height) > 1920 {
      return bitrateBps >= initialLan2kMinBitrate444Bps ? .yuv444 : .yuv420
    }
    return bitrateBps >= initialMinBitrate444Bps ? .yuv444 : .yuv420
  }

  mutating func evaluateDynamic(
    preference: String,
    codec: NativeVideoCodec,
    localSupports444: Bool,
    peerSupports444: Bool,
    current: NativeChromaMode,
    width: Int,
    height: Int,
    fps: Int,
    isLan: Bool,
    targetBitrateBps: Int,
    deliveredBitrateBps: Int = 0,
    rttMs: Double = 20.0,
    lossRate: Float = 0.0,
    now: Double
  ) -> NativeChromaMode {
    guard codec == .hevc, localSupports444, peerSupports444 else { return .yuv420 }
    if preference == "420" { return .yuv420 }
    if preference == "444" { return .yuv444 }
    guard Self.autoSupports444(width: width, height: height, fps: fps) else { return .yuv420 }

    let is2k = max(width, height) > 1920
    let frameBudgetMs = 1000.0 / Double(max(1, fps))

    if current == .yuv444 {
      highBandwidthSince = nil
      let bwTooLow = targetBitrateBps < Self.downgradeBitrateBps
        || (is2k && !isLan && targetBitrateBps < Self.initialLan2kMinBitrate444Bps)
      if bwTooLow {
        if lowBandwidthSince == nil { lowBandwidthSince = now }
      } else {
        lowBandwidthSince = nil
      }

      let encTooSlow = encodeMsEma > frameBudgetMs * 1.15
      if encTooSlow {
        if highEncodeSince == nil { highEncodeSince = now }
      } else {
        highEncodeSince = nil
      }

      let cooled = now - lastSwitchAt >= Self.switchCooldownSeconds
      if cooled, let since = highEncodeSince, now - since >= Self.downgradeHoldSeconds {
        encodeOverloadedProfile = (width, height, fps)
        highEncodeSince = nil
        lowBandwidthSince = nil
        lastSwitchAt = now
        return .yuv420
      }
      if cooled, let since = lowBandwidthSince, now - since >= Self.downgradeHoldSeconds {
        lowBandwidthSince = nil
        highEncodeSince = nil
        lastSwitchAt = now
        return .yuv420
      }
      return .yuv444
    } else {
      lowBandwidthSince = nil
      highEncodeSince = nil
      if let overloaded = encodeOverloadedProfile,
         overloaded.width == width && overloaded.height == height && overloaded.fps == fps {
        return .yuv420
      }
      let linkClean = rttMs.isFinite && rttMs <= Self.wanUpgradeMaxRttMs && lossRate <= Self.wanUpgradeMaxLossRate
      let bwHealthy: Bool
      if isLan {
        bwHealthy = targetBitrateBps >= Self.upgradeBitrateBps && lossRate <= Self.wanUpgradeMaxLossRate
      } else {
        // On WAN, require real measured delivery >= 14 Mbps alongside >= 16 Mbps target + healthy RTT/loss
        // so constrained WAN links never promote prematurely on speculative initial bitrate.
        bwHealthy = !is2k
          && targetBitrateBps >= Self.upgradeBitrateBps
          && deliveredBitrateBps >= Self.wanUpgradeDeliveredBps
          && linkClean
      }
      if bwHealthy {
        if highBandwidthSince == nil { highBandwidthSince = now }
      } else {
        highBandwidthSince = nil
      }
      if now - lastSwitchAt >= Self.switchCooldownSeconds,
         let since = highBandwidthSince, now - since >= Self.upgradeHoldSeconds {
        highBandwidthSince = nil
        lastSwitchAt = now
        return .yuv444
      }
      return .yuv420
    }
  }
}

/// Smooth adaptive frame-rate policy (`120 -> 90 -> 60 fps`) for `NativeScreenSender`.
///
/// Prevents two real-world macOS hardware-encode cliffs observed at `2560x1440@120fps`:
/// 1. Hardware HEVC encode time (`9.4–10.5 ms`) exceeding the `8.33 ms` 120 fps budget, causing
///    continuous `NativeEncodeGate` backpressure drops (`bpDrops`). Stepping to `90 fps` (`11.1 ms`
///    budget) gives rock-steady zero-drop pacing.
/// 2. VideoToolbox LLRC VBV starvation (`vtDrops`) when CC target bitrate dips at high pixel rates
///    (e.g. `< 10 Mbps` at `>= 1440p` leaves only ~2–10 KB/frame at 120 fps). Stepping down to
///    `60 fps` immediately doubles the per-frame LLRC bit budget via `ExpectedFrameRate`.
/// Steps back up only after sustained clean headroom (`>= 5 s`) so frame rate never oscillates.
struct NativeFpsPolicy {
  static let overloadHoldSeconds: Double = 0.7
  static let lowBitrateHoldSeconds: Double = 1.5
  static let vtDropWindowSeconds: Double = 1.5
  static let vtDropTriggerCount: UInt64 = 2
  static let downshiftCooldownSeconds: Double = 1.5
  static let upshiftHoldSeconds: Double = 5.0
  static let referencePixels1440p: Double = 2560.0 * 1440.0

  /// Chooses a drop-free starting frame rate within `ceilingFps`.
  /// At `>= 2560x1440`, base Apple silicon HEVC encoders average 9.4–10.5 ms/frame (> 8.33 ms
  /// 120 fps budget), so starting at `90 fps` (11.1 ms budget) eliminates cold-start `bpDrops`;
  /// faster Max/Ultra chips automatically step up `90 -> 120 fps` once sustained `<= 6.25 ms`
  /// headroom is observed.
  static func initialFps(ceilingFps: Int, width: Int, height: Int) -> Int {
    let clamped = max(1, ceilingFps)
    let pixels = max(1, width) * max(1, height)
    if clamped > 90 && pixels >= Int(referencePixels1440p) {
      return 90
    }
    return clamped
  }

  private(set) var ceilingFps: Int = 60
  private(set) var currentFps: Int = 60
  private(set) var encodeMsEma: Double = 0
  private var encodeSamples: Int = 0
  private var lastBpDrops: Int = 0
  private var lastVtDrops: UInt64 = 0
  private var vtDropWindowCount: UInt64 = 0
  private var vtDropWindowStart: Double = -.infinity
  private var encodeOverloadSince: Double?
  private var lowBitrateSince: Double?
  private var cleanHeadroomSince: Double?
  private var lastSwitchAt: Double = -.infinity

  private static func ladder(for ceiling: Int) -> [Int] {
    guard ceiling > 60 else { return [max(1, ceiling)] }
    if ceiling > 90 { return [60, 90, ceiling] }
    return [60, ceiling]
  }

  /// Bitrate below which 120->90 or 120/90->60 step-down should trigger (scaled to pixel count,
  /// anchored at 14 Mbps / 10 Mbps for 2560x1440).
  static func downBitrateThresholdBps(pixels: Int, toFps: Int) -> Int {
    let scale = max(0.5, min(2.0, Double(max(1, pixels)) / referencePixels1440p))
    let base1440p: Double = toFps <= 60 ? 10_000_000.0 : 14_000_000.0
    return Int((base1440p * scale).rounded())
  }

  /// Bitrate required (with hysteresis) to step back up to `nextFps`.
  static func upBitrateThresholdBps(pixels: Int, toFps: Int) -> Int {
    let scale = max(0.5, min(2.0, Double(max(1, pixels)) / referencePixels1440p))
    let base1440p: Double = toFps >= 120 ? 20_000_000.0 : 14_000_000.0
    return Int((base1440p * scale).rounded())
  }

  mutating func configure(ceilingFps: Int, initialFps: Int? = nil, bpDrops: Int = 0, vtDrops: UInt64 = 0) {
    let clamped = max(1, ceilingFps)
    self.ceilingFps = clamped
    self.currentFps = min(clamped, max(1, initialFps ?? clamped))
    self.encodeMsEma = 0
    self.encodeSamples = 0
    self.lastBpDrops = bpDrops
    self.lastVtDrops = vtDrops
    self.vtDropWindowCount = 0
    self.vtDropWindowStart = -.infinity
    self.encodeOverloadSince = nil
    self.lowBitrateSince = nil
    self.cleanHeadroomSince = nil
    self.lastSwitchAt = -.infinity
  }

  mutating func recordEncodeDurationMs(_ ms: Double) {
    guard ms.isFinite, ms > 0 else { return }
    encodeSamples += 1
    if encodeMsEma <= 0 {
      encodeMsEma = ms
    } else {
      encodeMsEma = encodeMsEma * 0.75 + ms * 0.25
    }
  }

  /// Evaluates current encode time, `bpDrops`, `vtDrops`, and CC `targetBitrateBps`.
  /// Returns the new target FPS only when a step-down or step-up should be applied.
  mutating func evaluate(
    width: Int,
    height: Int,
    targetBitrateBps: Int,
    bpDrops: Int,
    vtDrops: UInt64,
    now: Double
  ) -> Int? {
    let rungs = Self.ladder(for: ceilingFps)
    guard rungs.count > 1, let currentIdx = rungs.firstIndex(of: currentFps) else {
      lastBpDrops = bpDrops
      lastVtDrops = vtDrops
      return nil
    }

    let bpDelta = max(0, bpDrops - lastBpDrops)
    let vtDelta = vtDrops >= lastVtDrops ? (vtDrops - lastVtDrops) : 0
    lastBpDrops = bpDrops
    lastVtDrops = vtDrops

    if vtDelta > 0 {
      if now - vtDropWindowStart > Self.vtDropWindowSeconds {
        vtDropWindowStart = now
        vtDropWindowCount = vtDelta
      } else {
        vtDropWindowCount &+= vtDelta
      }
    } else if now - vtDropWindowStart > Self.vtDropWindowSeconds {
      vtDropWindowCount = 0
    }

    let pixels = max(1, width * height)
    let budgetMs = 1000.0 / Double(currentFps)
    let encodeSaturated = encodeSamples >= 6 && encodeMsEma > budgetMs * 0.95
    let severeLowBitrate = targetBitrateBps < Self.downBitrateThresholdBps(pixels: pixels, toFps: 60)
    let mildLowBitrate = currentFps > 90 && targetBitrateBps < Self.downBitrateThresholdBps(pixels: pixels, toFps: 90)

    // Track encode saturation (with real backpressure drops) and bitrate stress.
    if encodeSaturated && (bpDelta > 0 || encodeOverloadSince != nil) {
      if encodeOverloadSince == nil { encodeOverloadSince = now }
    } else if !encodeSaturated {
      encodeOverloadSince = nil
    }

    if severeLowBitrate || mildLowBitrate {
      if lowBitrateSince == nil { lowBitrateSince = now }
    } else {
      lowBitrateSince = nil
    }

    // 1. Step DOWN when overloaded, starved, or dropping frames inside VT LLRC.
    if currentIdx > 0, now - lastSwitchAt >= Self.downshiftCooldownSeconds {
      let vtTrigger = vtDropWindowCount >= Self.vtDropTriggerCount
      let encodeTrigger = encodeOverloadSince.map { now - $0 >= Self.overloadHoldSeconds } ?? false
      let bitrateTrigger = lowBitrateSince.map { now - $0 >= Self.lowBitrateHoldSeconds } ?? false
      if vtTrigger || encodeTrigger || bitrateTrigger {
        let nextFps: Int
        if (vtTrigger || bitrateTrigger) && severeLowBitrate {
          nextFps = rungs[0]
        } else {
          nextFps = rungs[currentIdx - 1]
        }
        currentFps = nextFps
        lastSwitchAt = now
        encodeOverloadSince = nil
        lowBitrateSince = nil
        cleanHeadroomSince = nil
        vtDropWindowCount = 0
        return nextFps
      }
    }

    // 2. Step UP only after sustained clean headroom across encode time, bitrate, and zero drops.
    //    Use 0.85x budget for <= 90 fps so M4 hardware (~9.4 ms @ 1440p, 11.1 ms budget) recovers
    //    cleanly 60 -> 90 fps, while keeping 0.75x (6.25 ms) for 120 fps to prevent 90 <-> 120 flap.
    if currentIdx + 1 < rungs.count {
      let nextFps = rungs[currentIdx + 1]
      let nextBudgetMs = 1000.0 / Double(nextFps)
      let encodeHeadroomFactor = nextFps <= 90 ? 0.85 : 0.75
      let encodeHasHeadroom = encodeSamples >= 6 && encodeMsEma <= nextBudgetMs * encodeHeadroomFactor
      let bitrateHasHeadroom = targetBitrateBps >= Self.upBitrateThresholdBps(pixels: pixels, toFps: nextFps)
      let dropsClean = bpDelta == 0 && vtDelta == 0 && vtDropWindowCount == 0
      if encodeHasHeadroom && bitrateHasHeadroom && dropsClean {
        if cleanHeadroomSince == nil { cleanHeadroomSince = now }
        if now - lastSwitchAt >= Self.upshiftHoldSeconds,
           let since = cleanHeadroomSince, now - since >= Self.upshiftHoldSeconds {
          currentFps = nextFps
          lastSwitchAt = now
          cleanHeadroomSince = nil
          return nextFps
        }
      } else {
        cleanHeadroomSince = nil
      }
    }

    return nil
  }
}

/// Decodes extended compact native input payloads without breaking legacy 3-byte receivers/senders.
enum NativeSenderInput {
  static let mouseDownKind: UInt8 = 1
  static let mouseUpKind: UInt8 = 2
  static let pointerFlagHasScroll: UInt8 = 1 << 1

  struct DecodedReliableEvent {
    /// Atomic normalized `(x, y)` embedded in 7-byte click payloads; applied BEFORE posting the click.
    let movePoint: (x: Double, y: Double)?
    let command: [String: Any]
  }

  /// Accepts both legacy 3-byte `[button, clicks, mods]` and 7-byte
  /// `[button, clicks, mods, x_hi, x_lo, y_hi, y_lo]` mouse down/up payloads.
  static func unpackReliable(_ event: NativeReliableInputEvent) -> DecodedReliableEvent? {
    let bytes = [UInt8](event.payload)
    if event.kind == mouseDownKind || event.kind == mouseUpKind {
      guard bytes.count >= 3, let btn = NativeCompactInput.buttonName(bytes[0]) else { return nil }
      var cmd: [String: Any] = [
        "t": event.kind == mouseDownKind ? "down" : "up",
        "b": btn,
        "n": Int(max(1, min(3, bytes[1]))),
        "i": Int(event.seq),
        "screenGeneration": Int(event.generation),
      ]
      let mods = NativeCompactInput.decodeModifiers(bytes[2])
      if !mods.isEmpty { cmd["m"] = mods }
      var point: (Double, Double)? = nil
      if bytes.count >= 7 {
        let xRaw = (UInt16(bytes[3]) << 8) | UInt16(bytes[4])
        let yRaw = (UInt16(bytes[5]) << 8) | UInt16(bytes[6])
        point = (NativeCompactInput.decodeNormalized(xRaw), NativeCompactInput.decodeNormalized(yRaw))
      }
      return DecodedReliableEvent(movePoint: point, command: cmd)
    }
    guard let cmd = NativeCompactInput.unpack(event: event) else { return nil }
    return DecodedReliableEvent(movePoint: nil, command: cmd)
  }

  /// Extracts continuous mid-stream scroll carried in `CompactPointerState` (`0.1 px` fixed-point units).
  static func pointerScrollCommand(_ event: NativePointerEvent) -> [String: Any]? {
    let hasScroll = (event.flags & pointerFlagHasScroll) != 0 || event.scrollDx != 0 || event.scrollDy != 0
    guard hasScroll, event.scrollDx != 0 || event.scrollDy != 0 else { return nil }
    var cmd: [String: Any] = [
      "t": "scroll",
      "dx": Double(event.scrollDx) / 10.0,
      "dy": Double(event.scrollDy) / 10.0,
      "c": true,
    ]
    let mods = NativeCompactInput.decodeModifiers(event.modsMask)
    if !mods.isEmpty { cmd["m"] = mods }
    return cmd
  }
}

/// Parses optional `turnServers` (ICE server dict array or JSON string) and `relayKbps`
/// (`turn_max_kbps`) from `native.open` IPC payloads.
///
/// Host packs both Gateway/Host `stun:` URLs and optional `turn:` relay credentials into
/// `turnServers` (even when `turn=0`, `turnServers` may contain STUN-only entries). Separating
/// `hasTurnRelay` from `stunServersCsv` ensures:
/// 1. `handshakeTimeoutMs` stretches to `6000 ms` ONLY when a usable UDP TURN relay exists
///    (avoiding premature 2s abort on real cellular/symmetric-NAT TURN handshakes without slowing
///    STUN-only `turn=0` failures).
/// 2. Gateway/Host China-reachable `stun:` servers propagate into `cfg.stunServers` in order.
enum NativeSenderTurnConfig {
  static let directHandshakeTimeoutMs: UInt32 = 2000
  static let turnHandshakeTimeoutMs: UInt32 = 6000

  struct Parsed: Equatable {
    let turnServersJson: String?
    let stunServersCsv: String?
    let hasTurnRelay: Bool
    let turnMaxKbps: UInt32

    var handshakeTimeoutMs: UInt32 {
      hasTurnRelay ? NativeSenderTurnConfig.turnHandshakeTimeoutMs : NativeSenderTurnConfig.directHandshakeTimeoutMs
    }
  }

  static func parse(command: [String: Any]) -> Parsed {
    var rawJson: String? = nil
    var entries: [[String: Any]] = []

    if let raw = command["turnServers"] as? String {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty {
        rawJson = trimmed
        if let data = trimmed.data(using: .utf8),
           let decoded = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] {
          entries = decoded
        }
      }
    } else if let list = command["turnServers"] as? [[String: Any]], !list.isEmpty {
      entries = list
      if let data = try? JSONSerialization.data(withJSONObject: list),
         let str = String(data: data, encoding: .utf8), !str.isEmpty {
        rawJson = str
      }
    } else if let list = command["turnServers"] as? [Any], !list.isEmpty,
              JSONSerialization.isValidJSONObject(list) {
      entries = list.compactMap { $0 as? [String: Any] }
      if let data = try? JSONSerialization.data(withJSONObject: list),
         let str = String(data: data, encoding: .utf8), !str.isEmpty {
        rawJson = str
      }
    }

    var hasTurnRelay = false
    var stunUrls: [String] = []
    var seenStun: Set<String> = []

    for entry in entries {
      let urls: [String]
      if let list = entry["urls"] as? [String] {
        urls = list
      } else if let list = entry["urls"] as? [Any] {
        urls = list.compactMap { $0 as? String }
      } else if let single = entry["urls"] as? String {
        urls = [single]
      } else {
        urls = []
      }

      let user = (entry["username"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let cred = (entry["credential"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let hasCreds = !user.isEmpty && !cred.isEmpty

      for url in urls {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { continue }
        let lower = trimmed.lowercased()
        let isTcp = lower.contains("transport=tcp")
        if lower.hasPrefix("stun:"), !isTcp {
          if seenStun.insert(lower).inserted {
            stunUrls.append(trimmed)
          }
        } else if lower.hasPrefix("turn:"), !isTcp, hasCreds {
          hasTurnRelay = true
        }
      }
    }

    var maxKbps: UInt32 = 0
    if let num = command["relayKbps"] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() {
      let v = num.intValue
      if v > 0 { maxKbps = UInt32(min(v, Int(UInt32.max))) }
    }

    return Parsed(
      turnServersJson: hasTurnRelay ? rawJson : nil,
      stunServersCsv: stunUrls.isEmpty ? nil : stunUrls.joined(separator: ","),
      hasTurnRelay: hasTurnRelay,
      turnMaxKbps: maxKbps
    )
  }
}

/// Bounded FIFO buffer for early trickled remote candidates arriving before `transport` exists.
struct NativeRemoteCandidateQueue {
  static let maxEntries = 64
  private var items: [String] = []

  var count: Int { items.count }

  mutating func enqueue(_ candidateJson: String) {
    guard !candidateJson.isEmpty else { return }
    if items.count >= Self.maxEntries {
      items.removeFirst()
    }
    items.append(candidateJson)
  }

  mutating func drain() -> [String] {
    guard !items.isEmpty else { return [] }
    let out = items
    items.removeAll(keepingCapacity: false)
    return out
  }

  mutating func clear() {
    items.removeAll(keepingCapacity: false)
  }
}

/// Deduplicates `native.path` (`relayed: Bool`) emissions across state-change and 1 Hz stats polls.
struct NativePathRelayTracker {
  private(set) var lastReported: Bool?

  mutating func update(_ relayed: Bool) -> Bool {
    guard lastReported != relayed else { return false }
    lastReported = relayed
    return true
  }

  mutating func reset() {
    lastReported = nil
  }
}

// MARK: - Native UDP Screen Sender

/// Direct UDP native screen sender backed by the Rust `linkshell_transport` core:
///   ScreenCaptureKit (BGRA 4:4:4 or NV12 4:2:0 + dirtyRects, single settle repeat)
///   -> NativeEncodeGate (`maxPendingFrames = 2` + latest-frame coalescing)
///   -> DirtyRegionTracker + NativeRecoveryGate + NativeChromaPolicy
///   -> VideoCompressor (low-latency hardware HEVC Main44410 / HEVC Main / H.264 + EnableLTR + sRGB)
///   -> NativeTransportSession (0-RTT XChaCha20-Poly1305 UDP + Cauchy RS-FEC + Desktop CC + LTR ACK)
///   <- Direct compact binary pointer/scroll + 7-byte atomic clicks + virtual mic uplink
///
/// Zero WebRTC involvement on the media/control path; WebRTC remains untouched for fallback.
final class NativeScreenSender {
  private struct CapturedFrame {
    let pixelBuffer: CVPixelBuffer
    let stampNs: Int64
    let displayedSec: Double
    let dirtyRects: [CGRect]?
    let isRepeat: Bool
  }

  let viewer: String
  var onClose: ((NativeScreenSender) -> Void)?
  // LinkShell Live hooks (set while a `LiveSession` is attached).
  var onCapturerChanged: (() -> Void)?
  var onLiveTransportConnected: (() -> Void)?
  private let liveHookLock = NSLock()
  private var _onLiveBargeIn: ((NativeLiveBargeInReason) -> Void)?
  private var _onLiveMicPacket: ((Data) -> Void)?
  var onLiveBargeIn: ((NativeLiveBargeInReason) -> Void)? {
    get { liveHookLock.lock(); defer { liveHookLock.unlock() }; return _onLiveBargeIn }
    set { liveHookLock.lock(); _onLiveBargeIn = newValue; liveHookLock.unlock() }
  }
  var onLiveMicPacket: ((Data) -> Void)? {
    get { liveHookLock.lock(); defer { liveHookLock.unlock() }; return _onLiveMicPacket }
    set { liveHookLock.lock(); _onLiveMicPacket = newValue; liveHookLock.unlock() }
  }
  var activeCapturer: ScreenCapturer? { capturer }
  var activeDisplayID: CGDirectDisplayID { display.id }

  func sendLiveAiAudio(_ packet: Data) {
    transport?.sendAudio(channel: NativeAudioChannel.liveAi, data: packet)
  }

  func sendLiveControl(_ message: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(message),
          let data = try? JSONSerialization.data(withJSONObject: message) else { return }
    transport?.sendControl(data)
  }

  private static let inputQueueKey = DispatchSpecificKey<UInt8>()

  private let link: Link
  private let initialScreen: Int
  private let initialMaxWidth: Int
  private let initialMaxFps: Int
  private let initialCodec: String
  private let initialChromaPref: String
  private let initialTurnConfig: NativeSenderTurnConfig.Parsed
  private let initialFastRelay: Bool
  private let matchWanted: ScreenMatch.Wanted?
  private var audioEnabled: Bool
  private var excludesCurrentProcessAudio: Bool

  private let encodeQueue = DispatchQueue(label: "linkshell.native.encode", qos: .userInteractive)
  private let inputQueue = DispatchQueue(label: "linkshell.native.input", qos: .userInteractive)

  private let transportLock = NSLock()
  private var _transport: NativeTransportSession?
  private var transport: NativeTransportSession? {
    get {
      transportLock.lock()
      defer { transportLock.unlock() }
      return _transport
    }
    set {
      transportLock.lock()
      _transport = newValue
      transportLock.unlock()
    }
  }
  private var capturer: ScreenCapturer?
  private var display = Display.main
  private var match: ScreenMatch?
  private var matching = false
  private var startTries = 0
  private var awake: Awake?
  private var audioEncoder: ScreenAudioEncoder?
  private let micLock = NSLock()
  private var _micReceiverLocked: ScreenMicReceiver?
  private var micReceiver: ScreenMicReceiver?
  private var micAutoSwitch = true

  // Encode-queue owned state
  private var compressor: VideoCompressor?
  private let dirtyTracker = DirtyRegionTracker()
  private let encodeGate = NativeEncodeGate<CapturedFrame>(maxPendingFrames: Tuning.encoderPendingFrames)
  private let recoveryGate = NativeRecoveryGate()
  private var chromaPolicy = NativeChromaPolicy()
  private var fpsPolicy = NativeFpsPolicy()
  private var targetWidth = 0
  private var targetHeight = 0
  private var targetFps = 60
  private var encodeCaptureGeneration = 0
  private var activeCodec: NativeVideoCodec = .hevc
  private var activeChroma: NativeChromaMode = .yuv420
  private var pendingChromaSwitch: NativeChromaMode?
  private var chromaSwitchGeneration = 0
  private var chroma444CaptureUnsupported = false
  private var lastChromaSwitchAt: Double = -.infinity
  private var lastBitrateBps: Int = 20_000_000
  private var lastRateUpdateAt: Double = -.infinity
  private var lastKeyBudgetBytes: Int = 0
  private var transportConnected = false
  private var encodePaused = false
  private let frameIdLock = NSLock()
  private var nextFrameId: UInt32 = 1
  private var lastEmittedFrameId: UInt32 = 0
  private let ltrLock = NSLock()
  private var ltrTokenMap: [UInt32: UInt64] = [:]
  private var ltrTokenOrder: [UInt32] = []
  private var lastAckedLtrToken: UInt32 = 0
  private var encodePeerSupportsLtr = true
  private var encodePeerSupports444 = false
  private var encodeLocalSupports444 = false
  private var initialChromaResolvedForConnection = false
  private var lastStatsSampleAt: Double = -.infinity
  private var cachedDeliveredBitrateBps: Int = 0
  private var cachedLossRate: Float = 0
  private let telemetryLock = NSLock()
  private var latestRttMs: Double = 20.0
  private var latestIsLan: Bool = false
  private var latestTargetBitrateBps: Int = 20_000_000
  private var vtDroppedFrames: UInt64 = 0
  private var statsLogTick: Int = 0

  // Input-queue owned state
  private var control: Control?
  private var inputClosed = false
  private var inputGate = ScreenInputGate()
  private var cachedBounds: (id: CGDirectDisplayID, rect: CGRect, at: TimeInterval) = (0, .zero, 0)
  private var cursorSeq: UInt32 = 1
  private var cursorTimer: DispatchSourceTimer?
  private var lastActivityEmitAt: TimeInterval = 0

  // Main-queue owned state
  private var closed = false
  private var answerReceived = false
  private var peerSupportsHevc = true
  private var peerSupportsYuv444 = false
  private var peerSupportsLtr = true
  private var pendingRemoteCandidates = NativeRemoteCandidateQueue()
  private var pathRelayTracker = NativePathRelayTracker()
  private var lastConnectedState: (peer: String?, isLan: Bool, relayed: Bool)?
  private var configurations = ScreenConfigurationQueue()
  private var appliedConfiguration: ScreenConfiguration?
  private var heldConfiguration: [String: Any]?
  private var captureGeneration = 0
  private var shapeTimer: DispatchSourceTimer?
  private var statsTimer: DispatchSourceTimer?
  private var shapesSent: Set<String> = []
  private var shapeShown: String?

  init(viewer: String, command: [String: Any], link: Link) {
    self.viewer = viewer
    self.link = link
    self.initialScreen = (command["screen"] as? Int) ?? 0
    self.initialMaxWidth = min(max((command["maxWidth"] as? Int) ?? Tuning.defaultMaxWidth, Tuning.narrowestPicture), Tuning.widestPicture)
    let ceiling = (command["maxFps"] as? Int) ?? Tuning.fullFps
    self.initialMaxFps = [30, 60, 120].contains(ceiling) ? ceiling : Tuning.fullFps
    self.initialCodec = (command["codec"] as? String) == "h264" ? "h264" : "hevc"
    let rawChroma = (command["chroma"] as? String)?.lowercased() ?? "auto"
    self.initialChromaPref = ["444", "420", "auto"].contains(rawChroma) ? rawChroma : "auto"
    self.initialTurnConfig = NativeSenderTurnConfig.parse(command: command)
    self.initialFastRelay = (command["fastRelay"] as? NSNumber).map {
      CFGetTypeID($0) == CFBooleanGetTypeID() ? $0.boolValue : false
    } ?? false
    self.matchWanted = ScreenMatch.Wanted(command["match"])
    self.audioEnabled = (command["audio"] as? Bool) ?? false
    self.excludesCurrentProcessAudio = (command["excludesCurrentProcessAudio"] as? Bool) ?? false
    self.targetFps = self.initialMaxFps
    self.fpsPolicy.configure(ceilingFps: self.initialMaxFps)
    self.inputQueue.setSpecific(key: Self.inputQueueKey, value: 1)
  }

  private func takeTransport() -> NativeTransportSession? {
    transportLock.lock()
    let current = _transport
    _transport = nil
    transportLock.unlock()
    return current
  }

  private func allocateEmittedFrameIds(isIndependent: Bool) -> (frameId: UInt32, refFrameId: UInt32) {
    frameIdLock.lock()
    defer { frameIdLock.unlock() }
    let fid = nextFrameId
    nextFrameId = (nextFrameId == UInt32.max) ? 1 : (nextFrameId &+ 1)
    let refId: UInt32 = isIndependent ? 0 : lastEmittedFrameId
    lastEmittedFrameId = fid
    return (fid, refId)
  }

  private func resetEmittedFrameRef() {
    frameIdLock.lock()
    lastEmittedFrameId = 0
    frameIdLock.unlock()
  }

  func start() {
    guard !closed else { return }
    if !Launch.dryRun, !Permissions.recording() {
      link.log("native UDP sender denied: missing Screen Recording permission")
      emit(["t": "native.state", "state": "failed", "reason": Permissions.notRecording])
      close()
      return
    }
    let localHardware444 = VideoCompressor.supportsHardware444()
    encodeLocalSupports444 = localHardware444
    let offer444 = initialCodec != "h264" && initialChromaPref != "420" && localHardware444
    let ips = Networks.localCandidateIPs(includeLoopback: Launch.has("--loopback") || Launch.dryRun)
    let advertised = ips.isEmpty ? ["127.0.0.1"] : ips

    var cfg = NativeTransportConfig()
    cfg.bindAddr = "0.0.0.0:0"
    cfg.advertisedIPs = advertised
    cfg.initialBitrateBps = 20_000_000
    cfg.minBitrateBps = 350_000
    cfg.maxBitrateBps = 65_000_000
    cfg.handshakeTimeoutMs = initialTurnConfig.handshakeTimeoutMs
    cfg.frameDeadlineMs = 400
    cfg.supportsHevc = initialCodec != "h264"
    cfg.supportsYuv444 = offer444
    cfg.supportsLtr = true
    cfg.stunServers = initialTurnConfig.stunServersCsv
    cfg.turnServersJson = initialTurnConfig.turnServersJson
    cfg.turnMaxKbps = initialTurnConfig.turnMaxKbps

    // Initialize and lock-publish `micReceiver` BEFORE creating `NativeTransportSession` / wiring
    // callbacks so the Rust I/O thread never races with main-thread mic setup.
    let receiver = ScreenMicReceiver(manager: .shared, outputEnabled: !Launch.dryRun, log: { [weak self] msg in
      self?.link.log(msg)
    })
    receiver.onStatusChanged = { [weak self] status in
      guard let self, !self.closed else { return }
      self.emitMicStatus(status)
    }
    micReceiver = receiver
    micLock.lock()
    _micReceiverLocked = receiver
    micLock.unlock()

    guard let session = NativeTransportSession(sender: true, config: cfg, configure: { [weak self] session in
      // Wire all Rust FFI callbacks strictly BEFORE the Rust I/O thread starts.
      self?.wireTransportCallbacks(session)
    }) else {
      link.log("native UDP sender init failed")
      emit(["t": "native.state", "state": "failed", "reason": "native_udp_init_failed"])
      close()
      return
    }
    transport = session
    if initialFastRelay {
      _ = session.enableRelayFastStart()
    }
    guard let offerJson = session.senderOfferJSON() else {
      link.log("native UDP sender offer generation failed")
      emit(["t": "native.state", "state": "failed", "reason": "native_udp_init_failed"])
      close()
      return
    }
    emitMicStatus(receiver.currentStatus())

    link.log("native UDP sender offer: ips=\(advertised.joined(separator: ",")) maxWidth=\(initialMaxWidth) maxFps=\(initialMaxFps) codec=\(initialCodec) chromaPref=\(initialChromaPref) hw444=\(localHardware444) turn=\(initialTurnConfig.hasTurnRelay) hsMs=\(initialTurnConfig.handshakeTimeoutMs) relayKbps=\(initialTurnConfig.turnMaxKbps) stun=\(initialTurnConfig.stunServersCsv ?? "default")")

    // Emit offer immediately before ScreenCaptureKit finishes warming up (saves 40-150 ms).
    emit([
      "t": "native.offer",
      "offer": offerJson,
      "codec": cfg.supportsHevc ? "hevc" : "h264",
      "chroma": offer444 ? "444" : "420",
      "ltr": true,
    ])

    // Flush any early remote trickle candidates received before `transport` existed.
    for candidateJson in pendingRemoteCandidates.drain() {
      _ = session.addRemoteCandidateJson(candidateJson)
    }

    awake = Awake()
    resolveInitialDisplay()
  }

  func acceptAnswer(_ answerJson: String) {
    guard !closed, let transport else { return }
    if let data = answerJson.data(using: .utf8),
       let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
      let peerHevc = (obj["hevc"] as? Bool) ?? false
      let peer444 = (obj["yuv444"] as? Bool) ?? false
      let peerLtr = (obj["ltr"] as? Bool) ?? false
      self.answerReceived = true
      self.peerSupportsHevc = peerHevc
      self.peerSupportsYuv444 = peer444
      self.peerSupportsLtr = peerLtr

      let local444 = VideoCompressor.supportsHardware444()
      let chosenCodec: NativeVideoCodec = (initialCodec != "h264" && peerHevc) ? .hevc : .h264
      let pixels = display.pictureSize(maxWidth: appliedConfiguration?.maxWidth ?? initialMaxWidth)
      let effectiveFps = Tuning.fullRate(
        viewer: appliedConfiguration?.maxFps ?? initialMaxFps,
        display: displayRefreshRate(for: display)
      )
      let chosenChroma: NativeChromaMode = onCapturerChanged != nil
        ? .yuv420
        : NativeChromaPolicy.initialChroma(
            preference: initialChromaPref,
            codec: chosenCodec,
            localSupports444: local444,
            peerSupports444: peer444,
            width: pixels.width,
            height: pixels.height,
            fps: effectiveFps,
            isLan: currentIsLan(),
            bitrateBps: currentTargetBitrateBps()
          )
      link.log("native UDP answer accepted: codec=\(chosenCodec.label) chroma=\(chosenChroma.label) (pref=\(initialChromaPref) peer444=\(peer444)) ltr=\(peerLtr) target=\(pixels.width)x\(pixels.height)@\(effectiveFps)fps")

      encodeQueue.async { [weak self] in
        guard let self else { return }
        self.encodeLocalSupports444 = local444
        self.encodePeerSupportsLtr = peerLtr
        self.encodePeerSupports444 = peer444
        let hasLiveCompressor = self.compressor != nil
        let codecChanged = self.activeCodec != chosenCodec
        let chromaIncompatible = !peer444 && self.activeChroma == .yuv444
        // If 0-RTT already started a healthy compressor with a peer-compatible `(codec, chroma)`,
        // do NOT tear down `compressor` or wipe `encodeGate`/`ltrTokens` when `native.answer` arrives
        // late; let `chromaPolicy.evaluateDynamic(...)` smoothly upgrade 4:2:0 -> 4:4:4 if warranted.
        let needsRebuild: Bool
        let nextChroma: NativeChromaMode
        if hasLiveCompressor && !codecChanged && !chromaIncompatible {
          needsRebuild = false
          nextChroma = self.activeChroma
        } else {
          nextChroma = chosenChroma
          needsRebuild = codecChanged || self.activeChroma != chosenChroma
        }
        self.activeCodec = chosenCodec
        if needsRebuild {
          if nextChroma == self.activeChroma || chromaIncompatible {
            // Codec changed or peer cannot decode 4:4:4: drop the incompatible encoder immediately
            // so we never emit frames the peer cannot decode, and align capture format in parallel.
            self.activeChroma = nextChroma
            self.pendingChromaSwitch = nil
            self.chromaSwitchGeneration &+= 1
            self.compressor = nil
            self.lastKeyBudgetBytes = 0
            self.resetEmittedFrameRef()
            self.encodeGate.reset()
            self.recoveryGate.resetForNewStream()
            self.chromaPolicy.reset()
            self.clearLtrTokens()
            self.lastAckedLtrToken = 0
            if chromaIncompatible {
              let gen = self.encodeCaptureGeneration
              DispatchQueue.main.async { [weak self] in
                guard let self, !self.closed, self.captureGeneration == gen else { return }
                self.capturer?.setChroma444(false)
              }
            }
          } else {
            // Switch capture pixel format first, then recreate the compressor once SCStream confirms.
            if codecChanged {
              self.compressor = nil
              self.lastKeyBudgetBytes = 0
              self.resetEmittedFrameRef()
              self.encodeGate.reset()
              self.recoveryGate.resetForNewStream()
              self.clearLtrTokens()
              self.lastAckedLtrToken = 0
            }
            self.chromaPolicy.reset()
            self.requestChromaSwitch(to: nextChroma, captureGen: self.encodeCaptureGeneration, reason: "answer")
          }
        }
      }
    }

    if !transport.senderAcceptAnswer(json: answerJson) {
      link.log("native UDP sender rejected invalid answer")
      emit(["t": "native.state", "state": "failed", "reason": "invalid_native_answer"])
      close()
    }
  }

  /// Forwards a trickled remote candidate (`{"ip":"...","port":...,"relayed":...}`) into the Rust
  /// transport, buffering FIFO if it arrives before `transport` is created.
  func addRemoteCandidate(_ candidateJson: String) {
    guard !closed, !candidateJson.isEmpty else { return }
    if let transport {
      _ = transport.addRemoteCandidateJson(candidateJson)
    } else {
      pendingRemoteCandidates.enqueue(candidateJson)
    }
  }

  func reprobeDirect() {
    guard !closed, let transport else { return }
    _ = transport.reprobeDirect()
  }

  func configure(_ message: [String: Any]) {
    guard !closed else { return }
    if matching {
      heldConfiguration = message
      return
    }
    guard let config = ScreenConfiguration(message, defaultMaxFps: appliedConfiguration?.maxFps ?? initialMaxFps) else {
      emit([
        "t": "native.configure.error",
        "requestId": message["requestId"] ?? NSNull(),
        "message": "屏幕配置无效，请重试",
      ])
      return
    }
    if !config.paused, Display.at(config.screen) == nil {
      emit([
        "t": "native.configure.error",
        "requestId": config.requestId,
        "message": "所选显示器已断开",
      ])
      return
    }
    // Suspend input immediately before async capture transition completes.
    inputQueue.async { [weak self] in
      guard let self, !self.inputClosed else { return }
      self.inputGate.suspended = true
      self.control?.releaseAll()
    }
    if config.paused {
      micReceiver?.setEnabled(false)
    }
    configurations.enqueue(config)
    drainConfigurationQueue()
  }

  func setAudio(_ enabled: Bool, excludesCurrentProcessAudio: Bool? = nil) {
    guard !closed else { return }
    audioEnabled = enabled
    if let excludesCurrentProcessAudio {
      self.excludesCurrentProcessAudio = excludesCurrentProcessAudio
    }
    if enabled {
      let encoder = ensureAudioEncoder()
      capturer?.onAudio = { [weak encoder] sample in
        encoder?.append(sampleBuffer: sample)
      }
    } else {
      capturer?.onAudio = nil
      audioEncoder?.reset()
    }
    capturer?.setAudio(enabled, excludesCurrentProcessAudio: excludesCurrentProcessAudio)
  }

  /// Enables or disables virtual microphone passthrough for this native UDP session.
  func setMic(_ enabled: Bool, autoSwitch: Bool? = nil) {
    guard !closed else { return }
    if let autoSwitch { micAutoSwitch = autoSwitch }
    micReceiver?.setEnabled(enabled, autoSwitch: micAutoSwitch)
  }

  /// Pushes fresh virtual microphone driver/routing status (e.g. after driver installation completes).
  func broadcastMicStatus(error: String? = nil) {
    guard !closed else { return }
    var status = micReceiver?.currentStatus() ?? VirtualMicManager.shared.statusDictionary(active: false, autoSwitch: micAutoSwitch)
    if let error, !error.isEmpty { status["error"] = error }
    emitMicStatus(status)
  }

  private func emitMicStatus(_ status: [String: Any]) {
    var payload = status
    payload["t"] = "mic.status"
    payload["v"] = viewer
    link.emit(payload)
  }

  func close(drainInput: Bool = false) {
    guard !closed else { return }
    closed = true
    let closeCallback = onClose
    onClose = nil
    lastConnectedState = nil
    pendingRemoteCandidates.clear()
    pathRelayTracker.reset()
    configurations.cancel()
    shapeTimer?.cancel()
    shapeTimer = nil
    statsTimer?.cancel()
    statsTimer = nil

    let cap = capturer
    capturer = nil
    onCapturerChanged?()
    cap?.onDirtyFrame = nil
    cap?.onAudio = nil
    cap?.onStop = nil
    cap?.stop()

    micLock.lock()
    _micReceiverLocked = nil
    micLock.unlock()

    let tr = takeTransport()
    tr?.close()

    micReceiver?.onStatusChanged = nil
    micReceiver?.stop()
    micReceiver = nil

    let cleanupInput = { [self] in
      self.inputClosed = true
      self.inputGate.suspended = true
      self.cursorTimer?.cancel()
      self.cursorTimer = nil
      self.control?.releaseAll()
      self.control = nil
    }
    if drainInput {
      if DispatchQueue.getSpecific(key: Self.inputQueueKey) != nil {
        cleanupInput()
      } else {
        inputQueue.sync(execute: cleanupInput)
      }
    } else {
      inputQueue.async { [weak self] in
        guard let self else { return }
        self.inputClosed = true
        self.inputGate.suspended = true
        self.cursorTimer?.cancel()
        self.cursorTimer = nil
        self.control?.releaseAll()
        self.control = nil
      }
    }

    encodeQueue.async { [weak self] in
      guard let self else { return }
      self.pendingChromaSwitch = nil
      self.chromaSwitchGeneration &+= 1
      self.encodeGate.reset()
      self.recoveryGate.resetForNewStream()
      self.compressor = nil
      self.resetEmittedFrameRef()
      self.clearLtrTokens()
    }

    match?.end()
    match = nil
    if matching { ScreenMatch.current?.end() }
    awake = nil
    audioEncoder = nil
    closeCallback?(self)
  }

  // MARK: - Transport Callbacks

  private func wireTransportCallbacks(_ session: NativeTransportSession) {
    session.onStateChanged = { [weak self] state, rttUs, isLan in
      guard let self else { return }
      let stateStr: String
      switch state {
      case .connecting: stateStr = "connecting"
      case .connected: stateStr = "connected"
      case .disconnected: stateStr = "disconnected"
      case .failed: stateStr = "failed"
      case .idle: stateStr = "idle"
      }
      let rttMs = Double(rttUs) / 1000.0
      if state == .connected {
        self.updateTelemetry(rttMs: rttMs > 0 ? rttMs : 20.0, isLan: isLan)
      }
      self.encodeQueue.async { [weak self] in
        guard let self else { return }
        let wasConnected = self.transportConnected
        self.transportConnected = (state == .connected)
        if state == .connected && !wasConnected {
          self.initialChromaResolvedForConnection = false
          self.lastStatsSampleAt = -.infinity
          self.cachedDeliveredBitrateBps = 0
          self.cachedLossRate = 0
          self.recoveryGate.requestInitialKeyframe()
          self.dirtyTracker.reset()
        }
      }
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed else { return }
        let peer = self.transport?.activePeerAddr()
        let relayed = self.transport?.stats()?.isRelayed ?? false
        if state == .connected {
          let wasAlreadyConnected = self.lastConnectedState != nil
          if let prev = self.lastConnectedState,
             prev.peer == peer && prev.isLan == isLan && prev.relayed == relayed {
            // Suppress duplicate identical `.connected` notifications (no log/IPC/resendLatest spam).
            return
          }
          self.lastConnectedState = (peer, isLan, relayed)
          let pathLabel = relayed ? "TURN" : (isLan ? "LAN" : "WAN")
          self.link.log(String(format: "native UDP state=%@ path=%@ peer=%@ rtt=%.1fms", stateStr, pathLabel, peer ?? "-", rttMs))
          var stateMsg: [String: Any] = [
            "t": "native.state",
            "state": stateStr,
            "rttMs": rttMs,
            "isLan": isLan,
            "relayed": relayed,
          ]
          if let peer { stateMsg["peer"] = peer }
          self.emit(stateMsg)
          self.reportPathIfChanged(relayed: relayed)
          if !wasAlreadyConnected {
            self.capturer?.resendLatest()
            self.onLiveTransportConnected?()
          }
          self.startCursorAndShapeTimers()
          self.startStatsTimer()
          return
        }
        self.lastConnectedState = nil
        let pathLabel = relayed ? "TURN" : (isLan ? "LAN" : "WAN")
        self.link.log(String(format: "native UDP state=%@ path=%@ peer=%@ rtt=%.1fms", stateStr, pathLabel, peer ?? "-", rttMs))
        var stateMsg: [String: Any] = [
          "t": "native.state",
          "state": stateStr,
          "rttMs": rttMs,
          "isLan": isLan,
          "relayed": relayed,
        ]
        if let peer { stateMsg["peer"] = peer }
        self.emit(stateMsg)
        if state == .failed || state == .disconnected {
          self.close()
        }
      }
    }

    session.onLocalCandidate = { [weak self] candidateJson in
      guard !candidateJson.isEmpty else { return }
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed else { return }
        self.emit(["t": "native.candidate", "candidate": candidateJson])
      }
    }

    session.onEncoderAdvice = { [weak self] advice in
      guard let self, advice.requestKeyframe || advice.requestLtrRefresh else { return }
      let now = CACurrentMediaTime()
      guard self.recoveryGate.shouldTriggerResend(now: now, rttMs: self.currentRttMs()) else { return }
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed else { return }
        self.capturer?.resendLatest()
      }
    }

    session.onPointerEvent = { [weak self] event in
      guard let self else { return }
      if event.buttonsMask != 0 {
        self.onLiveBargeIn?(.touchOrMouse)
      }
      self.inputQueue.async { [weak self] in
        guard let self, !self.inputClosed, !self.inputGate.suspended else { return }
        if let expectedGen = self.inputGate.generation, Int(event.generation) != expectedGen {
          return
        }
        self.control?.handleMove(x: event.x, y: event.y)
        if let scrollCmd = NativeSenderInput.pointerScrollCommand(event) {
          self.control?.handle(scrollCmd)
        }
        self.noteInputActivity()
      }
    }

    session.onInputEvent = { [weak self] event in
      guard let self else { return }
      // Handle `LIVE_BARGE_IN` (kind = 10) synchronously on the Rust I/O thread BEFORE `inputGate`
      // or `expectedGen` filtering so remote emergency stop can never be blocked during reconfigure.
      if event.kind == NativeCompactInput.liveBargeInKind {
        if let reason = NativeCompactInput.unpackLiveBargeIn(event: event) {
          self.onLiveBargeIn?(reason)
        }
        return
      }
      if let reason = Self.liveBargeInReason(forKind: event.kind) {
        self.onLiveBargeIn?(reason)
      }
      self.inputQueue.async { [weak self] in
        guard let self, !self.inputClosed, !self.inputGate.suspended else { return }
        if let expectedGen = self.inputGate.generation, Int(event.generation) != expectedGen {
          return
        }
        guard let decoded = NativeSenderInput.unpackReliable(event) else { return }
        if decoded.command["t"] as? String == "releaseAll" {
          self.control?.releaseAll()
          return
        }
        if let point = decoded.movePoint {
          self.control?.handleMove(x: point.x, y: point.y)
        }
        self.control?.handle(decoded.command)
        self.noteInputActivity()
      }
    }

    session.onAudioChannelPacket = { [weak self] channel, data in
      guard let self else { return }
      guard data.count >= ScreenAudioConstants.headerBytes,
            data.count <= ScreenAudioConstants.maxPacketBytes else { return }
      if channel == NativeAudioChannel.liveMic {
        self.onLiveMicPacket?(data)
        return
      }
      guard channel == NativeAudioChannel.virtualMic else { return }
      self.micLock.lock()
      let receiver = self._micReceiverLocked
      self.micLock.unlock()
      receiver?.enqueue(data)
    }
  }

  private static func liveBargeInReason(forKind kind: UInt8) -> NativeLiveBargeInReason? {
    // Reliable pointer button/scroll kinds (1=down, 2=up, 3=scroll) vs keyboard/text (4..7).
    switch kind {
    case 1, 2, 3: return .touchOrMouse
    case 4, 5, 6, 7: return .keyboard
    default: return nil
    }
  }

  // MARK: - Display Resolution & Capture Lifecycle

  private func shown(_ display: Display) -> Display {
    guard let match, match.physical == display.id, match.displayID != 0 else { return display }
    return Display(id: match.displayID)
  }

  private func displayRefreshRate(for display: Display) -> Int {
    let overrideHz = (match?.displayID == display.id) ? (match?.refreshRate ?? 0) : 0
    return max(display.refreshRate, overrideHz)
  }

  private func resolveInitialDisplay() {
    guard let chosen = Display.at(initialScreen) else {
      // Headless Mac where the previous session's virtual display is still tearing down:
      // retry up to 20 times (3 seconds) before falling back to Display.main.
      if initialScreen == 0, startTries < 20 {
        startTries += 1
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
          guard let self, !self.closed else { return }
          self.resolveInitialDisplay()
        }
        return
      }
      link.log("native UDP sender: display \(initialScreen) unavailable after \(startTries) tries, using Display.main")
      beginWithDisplay(Display.main)
      return
    }
    beginWithDisplay(chosen)
  }

  private func beginWithDisplay(_ chosen: Display) {
    display = chosen
    let defaultConfig = ScreenConfiguration(
      requestId: 0,
      screen: initialScreen,
      maxWidth: initialMaxWidth,
      maxFps: initialMaxFps,
      paused: false,
      inputGeneration: nil
    )

    if !Launch.dryRun, let wanted = matchWanted,
       let size = ScreenMatch.size(for: wanted, watching: chosen.bounds.size) {
      matching = true
      let log = self.link
      ScreenMatch.begin(watching: chosen.id, size: size, hz: Double(initialMaxFps), log: { log.log($0) }) { [weak self] created in
        guard let self, !self.closed else { created?.end(); return }
        self.matching = false
        if let created {
          self.match = created
          self.display = Display(id: created.displayID)
        } else if let refreshed = Display.at(self.initialScreen) {
          self.display = refreshed
        }
        self.setupControlForCurrentDisplay()
        if let held = self.heldConfiguration {
          self.heldConfiguration = nil
          self.configure(held)
        } else {
          self.applyCaptureConfiguration(defaultConfig, work: nil)
        }
      }
    } else {
      setupControlForCurrentDisplay()
      applyCaptureConfiguration(defaultConfig, work: nil)
    }
  }

  private func setupControlForCurrentDisplay() {
    let displayID = display.id
    let fallbackBounds = display.bounds
    Keys.warmLayout()
    inputQueue.async { [weak self] in
      guard let self, !self.inputClosed else { return }
      self.cachedBounds = (displayID, fallbackBounds, CACurrentMediaTime())
      self.control = Control(
        id: nil,
        link: self.link,
        bounds: { [weak self] in
          guard let self else { return fallbackBounds }
          let now = CACurrentMediaTime()
          if self.cachedBounds.id == displayID && now - self.cachedBounds.at < 0.25 {
            return self.cachedBounds.rect
          }
          let rect = CGDisplayBounds(displayID)
          let resolved = (rect.width > 1 && rect.height > 1) ? rect : fallbackBounds
          self.cachedBounds = (displayID, resolved, now)
          return resolved
        },
        everyPosition: { [weak self] x, y in
          guard let self, !self.inputClosed, let transport = self.transport else { return }
          let seq = self.cursorSeq
          self.cursorSeq &+= 1
          transport.sendCursor(seq: seq, x: x, y: y)
        }
      )
      self.control?.reportAfresh()
    }
  }

  private func drainConfigurationQueue() {
    guard let work = configurations.begin() else { return }
    let config = work.configuration
    if let applied = appliedConfiguration, applied.sameCapture(as: config) {
      finishConfiguration(work, ok: true, error: nil)
      return
    }
    if let applied = appliedConfiguration, applied.sameStream(as: config), !config.paused, let capturer {
      let ceilingFps = Tuning.fullRate(viewer: config.maxFps, display: displayRefreshRate(for: display))
      let pixels = display.pictureSize(maxWidth: config.maxWidth)
      let nextFps = NativeFpsPolicy.initialFps(ceilingFps: ceilingFps, width: pixels.width, height: pixels.height)
      let local444 = VideoCompressor.supportsHardware444()
      let chosenCodec: NativeVideoCodec = (initialCodec != "h264" && peerSupportsHevc) ? .hevc : .h264
      let nextChroma = NativeChromaPolicy.initialChroma(
        preference: initialChromaPref,
        codec: chosenCodec,
        localSupports444: local444,
        peerSupports444: answerReceived ? peerSupportsYuv444 : true,
        width: pixels.width,
        height: pixels.height,
        fps: nextFps,
        isLan: currentIsLan(),
        bitrateBps: currentTargetBitrateBps()
      )
      captureGeneration += 1
      let gen = captureGeneration
      encodeQueue.async { [weak self] in
        guard let self else { return }
        self.encodeCaptureGeneration = gen
        self.targetFps = nextFps
        self.fpsPolicy.configure(
          ceilingFps: ceilingFps,
          initialFps: nextFps,
          bpDrops: self.encodeGate.droppedCount,
          vtDrops: self.snapshotVtDrops()
        )
        if self.activeChroma != nextChroma {
          self.chromaPolicy.reset()
          self.requestChromaSwitch(to: nextChroma, captureGen: gen, reason: "configure")
        } else if let compressor = self.compressor {
          // Never set DataRateLimits on LLRC (`ceiling: nil`).
          compressor.setRates(bitrate: self.lastBitrateBps, ceiling: nil, fps: nextFps)
        }
      }
      capturer.setRate(nextFps) { [weak self] err in
        DispatchQueue.main.async {
          guard let self, !self.closed else { return }
          if err == nil { self.appliedConfiguration = config }
          self.finishConfiguration(work, ok: err == nil, error: err)
        }
      }
      return
    }
    applyCaptureConfiguration(config, work: work)
  }

  private func applyCaptureConfiguration(_ config: ScreenConfiguration, work: ScreenConfigurationQueue.Work?) {
    captureGeneration += 1
    let gen = captureGeneration
    let previous = capturer
    capturer = nil
    previous?.onDirtyFrame = nil
    previous?.onAudio = nil
    previous?.onStop = nil

    let proceed = { [weak self] in
      guard let self, !self.closed, self.captureGeneration == gen else { return }
      if config.paused {
        self.awake = nil
        self.stopCursorAndShapeTimers()
        self.encodeQueue.async { [weak self] in
          guard let self else { return }
          self.encodePaused = true
          self.pendingChromaSwitch = nil
          self.chromaSwitchGeneration &+= 1
          self.compressor = nil
          self.lastKeyBudgetBytes = 0
          self.resetEmittedFrameRef()
          self.clearLtrTokens()
          self.encodeGate.reset()
          self.recoveryGate.resetForNewStream()
          self.transport?.resetRecovery()
        }
        self.appliedConfiguration = config
        if let work { self.finishConfiguration(work, ok: true, error: nil) }
        return
      }

      if !Launch.dryRun, !Permissions.recording() {
        self.awake = nil
        self.stopCursorAndShapeTimers()
        if let work {
          self.finishConfiguration(work, ok: false, error: Permissions.notRecording)
        } else {
          self.emit(["t": "native.state", "state": "failed", "reason": Permissions.notRecording])
          self.close()
        }
        return
      }

      if let nextDisplay = Display.at(config.screen).map(self.shown) {
        if nextDisplay.id != self.display.id {
          self.display = nextDisplay
          self.setupControlForCurrentDisplay()
        }
      } else if work != nil {
        self.awake = nil
        self.stopCursorAndShapeTimers()
        self.link.log("native UDP sender: display \(config.screen) unavailable during configure")
        self.finishConfiguration(work!, ok: false, error: "所选显示器已断开")
        return
      }

      if self.awake == nil {
        self.awake = Awake()
      }

      let pixels = self.display.pictureSize(maxWidth: config.maxWidth)
      let displayHz = self.displayRefreshRate(for: self.display)
      let ceilingFps = Tuning.fullRate(viewer: config.maxFps, display: displayHz)
      let effectiveFps = NativeFpsPolicy.initialFps(ceilingFps: ceilingFps, width: pixels.width, height: pixels.height)
      let local444 = VideoCompressor.supportsHardware444()
      let chosenCodec: NativeVideoCodec = (self.initialCodec != "h264" && self.peerSupportsHevc) ? .hevc : .h264
      let chosenChroma = NativeChromaPolicy.initialChroma(
        preference: self.initialChromaPref,
        codec: chosenCodec,
        localSupports444: local444,
        peerSupports444: self.answerReceived ? self.peerSupportsYuv444 : true,
        width: pixels.width,
        height: pixels.height,
        fps: effectiveFps,
        isLan: self.currentIsLan(),
        bitrateBps: 20_000_000
      )
      let want444Capture = chosenChroma == .yuv444

      self.encodeQueue.async { [weak self] in
        guard let self else { return }
        self.encodeCaptureGeneration = gen
        self.encodePaused = false
        self.targetWidth = pixels.width
        self.targetHeight = pixels.height
        self.targetFps = effectiveFps
        self.fpsPolicy.configure(
          ceilingFps: ceilingFps,
          initialFps: effectiveFps,
          bpDrops: self.encodeGate.droppedCount,
          vtDrops: self.snapshotVtDrops()
        )
        self.activeCodec = chosenCodec
        self.activeChroma = chosenChroma
        self.pendingChromaSwitch = nil
        self.chromaSwitchGeneration &+= 1
        self.chroma444CaptureUnsupported = false
        self.lastChromaSwitchAt = -.infinity
        self.encodeLocalSupports444 = local444
        self.compressor = nil
        self.lastKeyBudgetBytes = 0
        self.resetEmittedFrameRef()
        self.initialChromaResolvedForConnection = false
        self.dirtyTracker.reset()
        self.chromaPolicy.reset()
        self.clearLtrTokens()
        self.lastAckedLtrToken = 0
        // Reset gates & transport recovery strictly inside `encodeQueue` alongside `compressor = nil`
        // so no in-flight `encodeAdmittedFrame` can consume the new stream's initial keyframe.
        self.encodeGate.reset()
        self.recoveryGate.resetForNewStream()
        self.transport?.resetRecovery()
      }

      let newCapturer = ScreenCapturer()
      newCapturer.onStop = { [weak self] reason in
        DispatchQueue.main.async {
          guard let self, !self.closed, self.capturer === newCapturer else { return }
          self.link.log("native UDP capture stopped: \(reason)")
          self.emit(["t": "native.state", "state": "failed", "reason": reason])
          self.close()
        }
      }
      newCapturer.onDirtyFrame = { [weak self] pixelBuffer, stampNs, displayedSec, dirtyRects, isRepeat in
        self?.handleCapturedFrame(pixelBuffer: pixelBuffer, stampNs: stampNs, displayedSec: displayedSec, dirtyRects: dirtyRects, isRepeat: isRepeat)
      }
      if self.audioEnabled {
        let encoder = self.ensureAudioEncoder()
        newCapturer.onAudio = { [weak encoder] sample in
          encoder?.append(sampleBuffer: sample)
        }
      }
      self.capturer = newCapturer
      self.onCapturerChanged?()
      self.link.log("native UDP capturing display \(self.display.id) (\(self.display.pixelWidth)x\(self.display.pixelHeight)@\(displayHz)Hz) as \(pixels.width)x\(pixels.height)@\(effectiveFps)fps \(chosenCodec.label) \(chosenChroma.label)")
      newCapturer.start(
        display: self.display,
        width: pixels.width,
        height: pixels.height,
        fps: effectiveFps,
        audio: self.audioEnabled,
        excludesCurrentProcessAudio: self.excludesCurrentProcessAudio,
        allowCachedContent: true,
        chroma444: want444Capture,
        singleSettleRepeat: true
      ) { [weak self] error in
        DispatchQueue.main.async {
          guard let self, !self.closed, self.captureGeneration == gen else { return }
          if let error {
            self.link.log("native UDP capture start failed: \(error)")
            if let work {
              self.finishConfiguration(work, ok: false, error: error)
            } else {
              self.emit(["t": "native.state", "state": "failed", "reason": error])
              self.close()
            }
            return
          }
          self.appliedConfiguration = config
          if self.lastConnectedState != nil {
            self.startCursorAndShapeTimers()
          }
          if let work {
            self.finishConfiguration(work, ok: true, error: nil)
          }
        }
      }
    }

    if let previous {
      previous.stop { _ in
        DispatchQueue.main.async { proceed() }
      }
    } else {
      proceed()
    }
  }

  private func finishConfiguration(_ work: ScreenConfigurationQueue.Work, ok: Bool, error: String?) {
    let config = work.configuration
    let isLatest = configurations.isCurrent(work)
    configurations.finish(work)
    if ok && isLatest {
      inputQueue.async { [weak self] in
        guard let self, !self.inputClosed else { return }
        self.inputGate.apply(config)
      }
      if let gen = config.inputGeneration {
        transport?.setInputGeneration(UInt32(gen), enabled: !config.paused)
      }
      shapesSent.removeAll()
      shapeShown = nil
    }
    if !ok {
      emit([
        "t": "native.configure.error",
        "requestId": config.requestId,
        "message": error ?? "屏幕设置未能应用，请重试",
      ])
    } else {
      let pixels = display.pictureSize(maxWidth: config.maxWidth)
      let effectiveFps = Tuning.fullRate(viewer: config.maxFps, display: displayRefreshRate(for: display))
      var reply: [String: Any] = [
        "t": "native.configured",
        "requestId": config.requestId,
        "ok": true,
        "paused": config.paused,
        "screen": config.screen,
        "width": pixels.width,
        "height": pixels.height,
        "maxFps": effectiveFps,
      ]
      if let gen = config.inputGeneration { reply["generation"] = gen }
      emit(reply)
    }
    drainConfigurationQueue()
  }

  @discardableResult
  private func ensureAudioEncoder() -> ScreenAudioEncoder {
    if let existing = audioEncoder { return existing }
    let created = ScreenAudioEncoder(preferOpus: true) { [weak self] packet in
      self?.transport?.sendAudio(isMic: false, data: packet)
    }
    audioEncoder = created
    return created
  }

  // MARK: - Hardware Encode + Bounded Backpressure + Single-Flight Recovery

  private func handleCapturedFrame(
    pixelBuffer: CVPixelBuffer,
    stampNs: Int64,
    displayedSec: Double,
    dirtyRects: [CGRect]?,
    isRepeat: Bool
  ) {
    let frame = CapturedFrame(
      pixelBuffer: pixelBuffer,
      stampNs: stampNs,
      displayedSec: displayedSec,
      dirtyRects: dirtyRects,
      isRepeat: isRepeat
    )
    // Enforce strict in-flight backpressure BEFORE queueing onto `encodeQueue` so raw IOSurfaces
    // never pile up into multi-hundred-millisecond encoder queues.
    let admitted = encodeGate.submit(frame)
    guard let toEncode = admitted.admitted else { return }
    dispatchEncode(toEncode, gateGeneration: admitted.generation)
  }

  private func dispatchEncode(_ frame: CapturedFrame, gateGeneration: Int) {
    encodeQueue.async { [weak self] in
      guard let self else { return }
      self.encodeAdmittedFrame(frame, gateGeneration: gateGeneration)
    }
  }

  private func releaseAndDrain(generation ticket: Int) {
    let nextWork = encodeGate.release(generation: ticket, drainCoalesced: true)
    if let coalesced = nextWork.next {
      dispatchEncode(coalesced, gateGeneration: nextWork.generation)
    }
  }

  private func encodeAdmittedFrame(_ frame: CapturedFrame, gateGeneration: Int) {
    let activeGateGen = gateGeneration
    guard !encodePaused, transportConnected, let transport = self.transport else {
      _ = encodeGate.release(generation: activeGateGen, drainCoalesced: false)
      return
    }
    let width = CVPixelBufferGetWidth(frame.pixelBuffer)
    let height = CVPixelBufferGetHeight(frame.pixelBuffer)
    guard width > 0, height > 0 else {
      _ = encodeGate.release(generation: activeGateGen, drainCoalesced: false)
      return
    }

    let decision = dirtyTracker.evaluate(
      dirtyRects: frame.dirtyRects,
      frameSize: CGSize(width: width, height: height),
      nowSeconds: frame.displayedSec,
      isRepeat: frame.isRepeat
    )
    guard let advice = transport.queryEncoderAdvice(dirtyPct: decision.dirtyPct) else {
      _ = encodeGate.release(generation: activeGateGen, drainCoalesced: false)
      return
    }

    let now = CACurrentMediaTime()
    let targetBps = max(350_000, min(65_000_000, Int(advice.targetBitrateBps)))
    updateTargetBitrate(targetBps)
    if !initialChromaResolvedForConnection || (now - lastStatsSampleAt >= 0.25) {
      lastStatsSampleAt = now
      if let stats = transport.stats() {
        let sampledRtt = Double(stats.rttUs) / 1000.0
        updateTelemetry(rttMs: sampledRtt > 0 ? sampledRtt : currentRttMs(), isLan: stats.isLan)
        cachedDeliveredBitrateBps = Int(stats.deliveredBitrateBps)
        cachedLossRate = max(stats.randomLossRate, stats.congestionLossRate)
      }
    }
    let isLan = currentIsLan()
    let rttMs = currentRttMs()

    // Resolve initial chroma once the real connected path (`LAN` vs `WAN`) is known — before
    // frame #1 creates a VideoToolbox session — so `auto` starts WAN in 4:2:0 and LAN in 4:4:4.
    // While LinkShell Live shares SCStream IOSurfaces for JPEG/OCR taps, stay on rock-solid 4:2:0
    // so Apple's `VCPRealtimeEncoder` never deadlocks on concurrent 4:4:4 BGRA XPC encodes.
    if !initialChromaResolvedForConnection {
      initialChromaResolvedForConnection = true
      let liveAttached = onCapturerChanged != nil
      let resolvedInitial = liveAttached
        ? .yuv420
        : NativeChromaPolicy.initialChroma(
            preference: initialChromaPref,
            codec: activeCodec,
            localSupports444: encodeLocalSupports444 && !chroma444CaptureUnsupported,
            peerSupports444: encodePeerSupports444,
            width: width,
            height: height,
            fps: targetFps,
            isLan: isLan,
            bitrateBps: targetBps
          )
      if resolvedInitial != activeChroma {
        chromaPolicy.reset()
        requestChromaSwitch(to: resolvedInitial, captureGen: encodeCaptureGeneration, reason: "initial")
      }
    }

    // Smooth adaptive FPS step-down / step-up (e.g. 120 -> 90 -> 60 fps) when hardware encode
    // exceeds the frame budget (`bpDrops`), VT LLRC drops frames (`vtDrops`), or CC bitrate dips
    // below high-FPS pixel-rate thresholds. Updates `ExpectedFrameRate` and `SCStream` in place.
    let currentBpDrops = encodeGate.droppedCount
    let currentVtDrops = snapshotVtDrops()
    if let adaptedFps = fpsPolicy.evaluate(
      width: width,
      height: height,
      targetBitrateBps: targetBps,
      bpDrops: currentBpDrops,
      vtDrops: currentVtDrops,
      now: now
    ) {
      let prevFps = targetFps
      targetFps = adaptedFps
      lastBitrateBps = targetBps
      lastRateUpdateAt = now
      compressor?.setRates(bitrate: targetBps, ceiling: nil, fps: adaptedFps)
      let capturedGen = encodeCaptureGeneration
      link.log(String(format: "native UDP adaptive fps: %d -> %d (encEma=%.1fms target=%d kbps bpDrops=%d vtDrops=%llu)",
                      prevFps, adaptedFps, fpsPolicy.encodeMsEma, targetBps / 1000, currentBpDrops, currentVtDrops))
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed, self.captureGeneration == capturedGen else { return }
        self.capturer?.setRate(adaptedFps) { _ in }
      }
    }

    // Smooth dynamic 4:4:4 <-> 4:2:0 adaptation when `chroma="auto"`.
    // Pass `fpsPolicy.ceilingFps` (NOT transiently throttled `targetFps`) so a brief 120 -> 60 fps
    // dip never tricks `chromaPolicy` into upgrading 1440p to 4:4:4 mid-recovery.
    if pendingChromaSwitch == nil && onCapturerChanged == nil {
      let desiredChroma = chromaPolicy.evaluateDynamic(
        preference: initialChromaPref,
        codec: activeCodec,
        localSupports444: encodeLocalSupports444 && !chroma444CaptureUnsupported,
        peerSupports444: encodePeerSupports444,
        current: activeChroma,
        width: width,
        height: height,
        fps: fpsPolicy.ceilingFps,
        isLan: isLan,
        targetBitrateBps: targetBps,
        deliveredBitrateBps: cachedDeliveredBitrateBps,
        rttMs: rttMs,
        lossRate: cachedLossRate,
        now: now
      )
      if desiredChroma != activeChroma {
        let prev = activeChroma
        link.log(String(format: "native UDP dynamic chroma switch requested: %@ -> %@ (target=%d kbps, delivered=%d kbps, encEma=%.1fms, path=%@)",
                        prev.label, desiredChroma.label, targetBps / 1000, cachedDeliveredBitrateBps / 1000, chromaPolicy.encodeMsEma, isLan ? "LAN" : "WAN"))
        requestChromaSwitch(to: desiredChroma, captureGen: encodeCaptureGeneration, reason: "dynamic")
      }
    }

    // Never feed a non-32BGRA (e.g. stale `420v` NV12) buffer into an HEVC Main44410 compressor,
    // which can wedge `VCPRealtimeEncoder` inside `VTEncoderXPCService`.
    let bufferPixelFormat = CVPixelBufferGetPixelFormatType(frame.pixelBuffer)
    if activeChroma == .yuv444, bufferPixelFormat != kCVPixelFormatType_32BGRA {
      releaseAndDrain(generation: activeGateGen)
      return
    }

    // Gate still-text refinement on CC admission & >= 4 Mbps so a congested WAN link never bursts
    // a ~200+ KB low-QP refinement frame into a full pacer.
    let canRefineOnLink = decision.shouldRefineStill && advice.admitFrame && targetBps >= 4_000_000

    // Fast skip for duplicate idle repeats when no recovery or refinement is due.
    let recoveryWanted = recoveryGate.hasPendingKey || advice.requestKeyframe || advice.requestLtrRefresh
    if decision.shouldSkipDuplicate && !recoveryWanted && !canRefineOnLink {
      releaseAndDrain(generation: activeGateGen)
      return
    }
    if !advice.admitFrame && !recoveryWanted {
      releaseAndDrain(generation: activeGateGen)
      return
    }

    guard let compressor = ensureCompressor(width: width, height: height, advice: advice) else {
      _ = encodeGate.release(generation: activeGateGen, drainCoalesced: false)
      return
    }

    // Smooth VT bitrate updates: >= 15% CC change, max 4 Hz, and NEVER DataRateLimits (`ceiling: nil`).
    let bitrateDeltaPct = abs(targetBps - lastBitrateBps) * 100
    if bitrateDeltaPct >= max(1, lastBitrateBps) * 15 && (now - lastRateUpdateAt >= 0.25) {
      lastBitrateBps = targetBps
      lastRateUpdateAt = now
      compressor.setRates(bitrate: targetBps, ceiling: nil, fps: targetFps)
    }

    let keyBudget = Int(advice.keyframeBudgetBytes)
    if keyBudget > 0 && (lastKeyBudgetBytes == 0 || abs(keyBudget - lastKeyBudgetBytes) * 10 >= lastKeyBudgetBytes) {
      lastKeyBudgetBytes = keyBudget
      compressor.keyPlan = VideoCompressor.KeyPlan(budget: keyBudget, finest: nil)
    }

    // Keep pending LTR ack local until all skip/defer gates pass so skipped frames never drop an ACK.
    var pendingAckToken32: UInt32? = nil
    var ackedTokens: [UInt64] = []
    if compressor.longTermReferences, advice.hasAckedLtr, advice.ackedLtrToken != 0,
       advice.ackedLtrToken != lastAckedLtrToken {
      pendingAckToken32 = advice.ackedLtrToken
      let fullToken = lookupLtrToken(advice.ackedLtrToken) ?? UInt64(advice.ackedLtrToken)
      ackedTokens.append(fullToken)
    }

    let canLtr = encodePeerSupportsLtr && compressor.canLtrRefresh(with: ackedTokens)
    let recoveryDecision = recoveryGate.decide(
      requestKeyframe: advice.requestKeyframe,
      requestLtrRefresh: advice.requestLtrRefresh && encodePeerSupportsLtr,
      canLtrRefresh: canLtr,
      now: now,
      rttMs: rttMs
    )
    let wantKey = recoveryDecision.action == .keyframe
    let wantRefresh = recoveryDecision.action == .ltrRefresh
    let isRecoveryFrame = wantKey || wantRefresh
    let wantRefine = canRefineOnLink && !isRecoveryFrame

    // Re-check admission after single-flight recovery gate (a suppressed duplicate recovery on a
    // repeat frame or CC-skipped frame should not emit a redundant P-frame).
    if !isRecoveryFrame {
      if decision.shouldSkipDuplicate && !wantRefine {
        releaseAndDrain(generation: activeGateGen)
        return
      }
      if !advice.admitFrame {
        releaseAndDrain(generation: activeGateGen)
        return
      }
      // If a held-QP keyframe or refinement frame is currently inside VT, coalesce this P-frame
      // until the held frame's callback finishes so P-frame N+1 never inherits clamped QP bounds.
      if compressor.hasActiveQpHold, encodeGate.deferWhileBusy(frame, generation: activeGateGen) {
        return
      }
    }

    // Commit LTR ACK latch only now that this frame is guaranteed to enter `compressor.encode(...)`.
    let committedAck32: UInt32? = !wantKey ? pendingAckToken32 : nil
    if let ack32 = committedAck32 {
      lastAckedLtrToken = ack32
    }

    let pts = CMTime(value: frame.stampNs, timescale: 1_000_000_000)
    let capturedUs = UInt64(max(0, frame.stampNs / 1000))
    let activeCodec = self.activeCodec
    let activeChroma = compressor.actualChroma == .yuv444 ? NativeChromaMode.yuv444 : NativeChromaMode.yuv420
    let dirtyPct: UInt8 = wantKey ? 100 : decision.dirtyPct
    let encodeStart = now
    let recoveryGen = recoveryDecision.generation
    let currentKeyBudget = self.lastKeyBudgetBytes
    let submittedGateGen = activeGateGen

    compressor.encode(
      frame.pixelBuffer,
      at: pts,
      key: wantKey,
      refresh: wantRefresh,
      acknowledged: ackedTokens,
      refine: wantRefine
    ) { [weak self] result in
      guard let self else { return }
      let finishedAt = CACurrentMediaTime()
      let encodeMs = (finishedAt - encodeStart) * 1000.0

      let nextWork = self.encodeGate.release(generation: submittedGateGen, drainCoalesced: true)
      if let coalesced = nextWork.next {
        self.dispatchEncode(coalesced, gateGeneration: nextWork.generation)
      }
      // Never inject stale frames from a destroyed/switched compressor into the active stream.
      guard nextWork.valid else { return }

      guard case .success(let encoded?) = result,
            let annexB = encoded.accessUnit(), !annexB.isEmpty else {
        if let ack32 = committedAck32 {
          self.encodeQueue.async { [weak self] in
            if self?.lastAckedLtrToken == ack32 { self?.lastAckedLtrToken = 0 }
          }
        }
        if isRecoveryFrame {
          self.recoveryGate.complete(emitted: false, generation: recoveryGen, now: finishedAt)
        }
        self.recordVtDrop()
        return
      }

      if isRecoveryFrame {
        self.recoveryGate.complete(emitted: true, generation: recoveryGen, now: finishedAt)
      }

      self.encodeQueue.async { [weak self] in
        self?.chromaPolicy.recordEncodeDurationMs(encodeMs)
        self?.fpsPolicy.recordEncodeDurationMs(encodeMs)
      }

      var flags: UInt8 = 0
      if encoded.key { flags |= NativeFrameFlags.key }
      if encoded.ltrRefresh && !encoded.key { flags |= NativeFrameFlags.ltrRefresh }
      if activeChroma == .yuv444 { flags |= NativeFrameFlags.yuv444 }

      var ltrToken32: UInt32 = 0
      if let token64 = encoded.referenceToken {
        ltrToken32 = UInt32(truncatingIfNeeded: token64)
        if ltrToken32 == 0 { ltrToken32 = 1 }
        flags |= NativeFrameFlags.ltrMark
        // Record synchronously BEFORE sending over UDP so a fast LAN ACK can never race ahead!
        self.recordLtrToken(token32: ltrToken32, token64: token64)
      }

      if encoded.key {
        let qpStr = encoded.quantizer.map { " qp=\($0)" } ?? ""
        self.link.log(String(format: "native key frame: %d KB (budget %d KB%@) %@ %@ enc=%.1fms",
                             annexB.count / 1024, currentKeyBudget / 1024, qpStr,
                             activeCodec.label, activeChroma.label, encodeMs))
      }

      // Allocate contiguous `frameId` + `refFrameId` ONLY once VideoToolbox actually emits an
      // encoded frame so dropped/failed frames never open gaps or trigger false discontinuity storms.
      let ids = self.allocateEmittedFrameIds(isIndependent: encoded.key || encoded.ltrRefresh)
      let meta = NativeFrameMeta(
        frameId: ids.frameId,
        refFrameId: ids.refFrameId,
        ltrToken: ltrToken32,
        capturedUs: capturedUs,
        width: UInt16(min(width, Int(UInt16.max))),
        height: UInt16(min(height, Int(UInt16.max))),
        codec: activeCodec,
        chroma: activeChroma,
        flags: flags,
        dirtyPct: dirtyPct
      )
      guard let currentTransport = self.transport, currentTransport === transport else { return }
      currentTransport.sendVideoFrame(meta: meta, data: annexB)
    }
  }

  /// Synchronizes `SCStream` pixel format (`32BGRA` <-> `420v`) BEFORE recreating the VideoToolbox
  /// compressor so 4:4:4 never encodes pre-switch NV12 buffers and failed updates roll back cleanly.
  private func requestChromaSwitch(to target: NativeChromaMode, captureGen: Int, reason: String) {
    if target == .yuv444, chroma444CaptureUnsupported { return }
    guard pendingChromaSwitch != target else { return }
    pendingChromaSwitch = target
    chromaSwitchGeneration &+= 1
    let switchGen = chromaSwitchGeneration
    let want444 = target == .yuv444

    DispatchQueue.main.async { [weak self] in
      guard let self, !self.closed, self.captureGeneration == captureGen, let capturer = self.capturer else {
        self?.encodeQueue.async { [weak self] in
          guard let self, self.chromaSwitchGeneration == switchGen else { return }
          self.pendingChromaSwitch = nil
        }
        return
      }
      capturer.setChroma444(want444) { [weak self] error in
        self?.encodeQueue.async { [weak self] in
          guard let self, self.encodeCaptureGeneration == captureGen, self.chromaSwitchGeneration == switchGen else { return }
          self.pendingChromaSwitch = nil
          if let error {
            self.link.log("native UDP chroma capture switch (\(reason)) to \(target.label) failed: \(error)")
            if want444 {
              self.chroma444CaptureUnsupported = true
            }
            return
          }
          guard self.activeChroma != target else { return }
          let prev = self.activeChroma
          self.activeChroma = target
          self.lastChromaSwitchAt = CACurrentMediaTime()
          let oldCompressor = self.compressor
          self.compressor = nil
          oldCompressor?.finish()
          self.lastKeyBudgetBytes = 0
          self.resetEmittedFrameRef()
          self.clearLtrTokens()
          self.lastAckedLtrToken = 0
          self.encodeGate.reset()
          self.recoveryGate.resetForNewStream()
          self.transport?.resetRecovery()
          self.link.log("native UDP chroma switched (\(reason)): \(prev.label) -> \(target.label)")
          DispatchQueue.main.async { [weak self] in
            guard let self, !self.closed, self.captureGeneration == captureGen else { return }
            self.capturer?.resendLatest()
          }
        }
      }
    }
  }

  private func updateTelemetry(rttMs: Double, isLan: Bool) {
    telemetryLock.lock()
    if rttMs.isFinite, rttMs >= 0 { latestRttMs = rttMs }
    latestIsLan = isLan
    telemetryLock.unlock()
  }

  private func currentRttMs() -> Double {
    telemetryLock.lock(); defer { telemetryLock.unlock() }
    return latestRttMs
  }

  private func currentIsLan() -> Bool {
    telemetryLock.lock(); defer { telemetryLock.unlock() }
    return latestIsLan
  }

  private func updateTargetBitrate(_ bps: Int) {
    telemetryLock.lock()
    latestTargetBitrateBps = bps
    telemetryLock.unlock()
  }

  private func currentTargetBitrateBps() -> Int {
    telemetryLock.lock(); defer { telemetryLock.unlock() }
    return latestTargetBitrateBps
  }

  private func recordVtDrop() {
    telemetryLock.lock()
    vtDroppedFrames &+= 1
    telemetryLock.unlock()
  }

  private func snapshotVtDrops() -> UInt64 {
    telemetryLock.lock(); defer { telemetryLock.unlock() }
    return vtDroppedFrames
  }

  private func recordLtrToken(token32: UInt32, token64: UInt64) {
    ltrLock.lock()
    defer { ltrLock.unlock() }
    if ltrTokenMap[token32] == nil {
      ltrTokenOrder.append(token32)
    }
    ltrTokenMap[token32] = token64
    while ltrTokenOrder.count > 64 {
      let oldest = ltrTokenOrder.removeFirst()
      ltrTokenMap.removeValue(forKey: oldest)
    }
  }

  private func lookupLtrToken(_ token32: UInt32) -> UInt64? {
    ltrLock.lock()
    defer { ltrLock.unlock() }
    return ltrTokenMap[token32]
  }

  private func clearLtrTokens() {
    ltrLock.lock()
    ltrTokenMap.removeAll(keepingCapacity: true)
    ltrTokenOrder.removeAll(keepingCapacity: true)
    ltrLock.unlock()
  }

  private func ensureCompressor(width: Int, height: Int, advice: NativeEncoderAdvice) -> VideoCompressor? {
    if let existing = compressor, existing.width == width, existing.height == height {
      return existing
    }
    let earlier = compressor
    let bitrate = max(500_000, Int(advice.targetBitrateBps))
    let codecType: CMVideoCodecType = activeCodec == .hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
    let chromaMode: VideoCompressor.ChromaMode = (activeCodec == .hevc && activeChroma == .yuv444) ? .yuv444 : .yuv420
    // Enable `PrioritizeEncodingSpeedOverQuality` on HEVC 4:4:4 (accepted on Apple Silicon),
    // keep false on HEVC 4:2:0 (returns -12900) and H.264 (preserves crisp text quality).
    var setup = VideoCompressor.Setup(
      width: width,
      height: height,
      fps: targetFps,
      bitrate: bitrate,
      ceiling: nil,
      profile: .high,
      lowLatency: true,
      longTermReferences: encodePeerSupportsLtr,
      codec: codecType,
      chroma: chromaMode,
      speedFirst: chromaMode == .yuv444,
      srgbTransfer: chromaMode == .yuv444
    )
    if let created = try? VideoCompressor(setup) {
      if let earlier { created.learn(from: earlier) }
      compressor = created
      activeChroma = created.actualChroma == .yuv444 ? .yuv444 : .yuv420
      lastBitrateBps = bitrate
      lastRateUpdateAt = CACurrentMediaTime()
      let budget = Int(advice.keyframeBudgetBytes)
      lastKeyBudgetBytes = budget > 0 ? budget : 0
      if budget > 0 { created.keyPlan = VideoCompressor.KeyPlan(budget: budget, finest: nil) }
      link.log("native encoder ready: \(activeCodec.label) \(activeChroma.label) \(width)x\(height)@\(targetFps)fps mode=\(created.mode) ltr=\(created.longTermReferences) srgb=\(created.srgbTransfer)")
      return created
    }
    // Fallback to H.264 4:2:0 if HEVC initialization failed on this Mac.
    setup.codec = kCMVideoCodecType_H264
    setup.chroma = .yuv420
    setup.speedFirst = false
    setup.srgbTransfer = false
    if let fallback = try? VideoCompressor(setup) {
      if let earlier { fallback.learn(from: earlier) }
      compressor = fallback
      activeCodec = .h264
      activeChroma = .yuv420
      lastBitrateBps = bitrate
      lastRateUpdateAt = CACurrentMediaTime()
      let budget = Int(advice.keyframeBudgetBytes)
      lastKeyBudgetBytes = budget > 0 ? budget : 0
      if budget > 0 { fallback.keyPlan = VideoCompressor.KeyPlan(budget: budget, finest: nil) }
      link.log("native encoder fallback: H264 4:2:0 \(width)x\(height)@\(targetFps)fps mode=\(fallback.mode) ltr=\(fallback.longTermReferences)")
      return fallback
    }
    return nil
  }

  // MARK: - Cursor, Shape, and Telemetry Timers

  private func startCursorAndShapeTimers() {
    guard !closed, appliedConfiguration?.paused != true else { return }
    inputQueue.async { [weak self] in
      guard let self, !self.inputClosed, self.cursorTimer == nil else { return }
      let timer = DispatchSource.makeTimerSource(queue: self.inputQueue)
      timer.schedule(deadline: .now(), repeating: .milliseconds(8), leeway: .milliseconds(2))
      timer.setEventHandler { [weak self] in
        guard let self, !self.inputClosed, !self.inputGate.suspended else { return }
        self.control?.report()
      }
      timer.resume()
      self.cursorTimer = timer
    }

    if shapeTimer == nil {
      let timer = DispatchSource.makeTimerSource(queue: .main)
      // 30 Hz change-detected cursor shape polling (backed by ~10 ns cursor seed check in PointerShape).
      timer.schedule(deadline: .now(), repeating: .milliseconds(33), leeway: .milliseconds(8))
      timer.setEventHandler { [weak self] in
        self?.pollCursorShape()
      }
      timer.resume()
      shapeTimer = timer
    }
  }

  private func stopCursorAndShapeTimers() {
    shapeTimer?.cancel()
    shapeTimer = nil
    inputQueue.async { [weak self] in
      self?.cursorTimer?.cancel()
      self?.cursorTimer = nil
    }
  }

  private func pollCursorShape() {
    guard !closed, appliedConfiguration?.paused != true, let transport, let shape = PointerShape.current() else { return }
    guard shape.id != shapeShown else { return }
    shapeShown = shape.id
    let rawBounds = CGDisplayBounds(display.id)
    let bounds = (rawBounds.width > 1 && rawBounds.height > 1) ? rawBounds : display.bounds
    let payload: [String: Any]
    if shapesSent.insert(shape.id).inserted {
      payload = [
        "t": "shape",
        "id": shape.id,
        "png": shape.png.base64EncodedString(),
        "w": shape.width,
        "h": shape.height,
        "hotX": shape.hotX,
        "hotY": shape.hotY,
        "scale": shape.scale,
        "displayW": Double(bounds.width),
        "displayH": Double(bounds.height),
      ]
    } else {
      payload = ["t": "shape", "id": shape.id]
    }
    if let data = try? JSONSerialization.data(withJSONObject: payload) {
      transport.sendControl(data)
    }
  }

  private func startStatsTimer() {
    guard statsTimer == nil else { return }
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(100))
    timer.setEventHandler { [weak self] in
      guard let self, !self.closed, let stats = self.transport?.stats() else { return }
      let rttMs = Double(stats.rttUs) / 1000.0
      self.updateTelemetry(rttMs: rttMs, isLan: stats.isLan)
      self.reportPathIfChanged(relayed: stats.isRelayed)
      self.statsLogTick += 1
      let peer = self.transport?.activePeerAddr()
      let pathLabel = stats.isRelayed ? "TURN" : (stats.isLan ? "LAN" : "WAN")
      if self.statsLogTick == 1 || self.statsLogTick % 10 == 0 {
        self.link.log(String(
          format: "native stats: path=%@ peer=%@ rtt=%.1fms owd=%.1fms target=%dkbps delivered=%dkbps fec=%d%% frames=%llu bpDrops=%d vtDrops=%llu ltrRec=%llu keyRec=%llu nack=%llu",
          pathLabel,
          peer ?? "-",
          rttMs,
          Double(stats.owdExcessUs) / 1000.0,
          Int(stats.targetBitrateBps / 1000),
          Int(stats.deliveredBitrateBps / 1000),
          Int(stats.fecOverheadPct),
          stats.framesSent,
          self.encodeGate.droppedCount,
          self.snapshotVtDrops(),
          stats.ltrRecoveries,
          stats.keyframeRecoveries,
          stats.nackRetransmits
        ))
      }
      var statsMsg: [String: Any] = [
        "t": "native.stats",
        "rttMs": rttMs,
        "owdExcessMs": Double(stats.owdExcessUs) / 1000.0,
        "targetKbps": Int(stats.targetBitrateBps / 1000),
        "deliveredKbps": Int(stats.deliveredBitrateBps / 1000),
        "fecPct": Int(stats.fecOverheadPct),
        "randomLoss": Double(stats.randomLossRate),
        "congestionLoss": Double(stats.congestionLossRate),
        "ltrRecoveries": Int(stats.ltrRecoveries),
        "keyframeRecoveries": Int(stats.keyframeRecoveries),
        "nackRetransmits": Int(stats.nackRetransmits),
        "fecRecovered": Int(stats.fecRecoveredShards),
        "framesSent": Int(stats.framesSent),
        "isLan": stats.isLan,
        "relayed": stats.isRelayed,
      ]
      if let peer { statsMsg["peer"] = peer }
      self.emit(statsMsg)
    }
    timer.resume()
    statsTimer = timer
  }

  /// Main-queue deduplicated relay-path emitter so Host updates the TURN idle timer only on transitions.
  private func reportPathIfChanged(relayed: Bool) {
    guard !closed, pathRelayTracker.update(relayed) else { return }
    emit(["t": "native.path", "relayed": relayed])
  }

  /// Input-queue throttled activity heartbeat (at most once every 15s) so TURN-relayed sessions
  /// stay alive while the viewer actively sends pointer/keyboard input over UDP.
  private func noteInputActivity() {
    let now = ProcessInfo.processInfo.systemUptime
    guard now - lastActivityEmitAt >= 15 else { return }
    lastActivityEmitAt = now
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.closed else { return }
      self.emit(["t": "native.activity"])
    }
  }

  private func emit(_ payload: [String: Any]) {
    var msg = payload
    msg["v"] = viewer
    link.emit(msg)
  }
}
