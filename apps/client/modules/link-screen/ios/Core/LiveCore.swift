import Foundation

/// Single-producer single-consumer lock-free Float32 ring buffer for real-time audio callbacks
/// (`AVAudioSinkNode` -> encoding queue) without heap allocations, locks, or Swift exclusivity
/// violations on the audio render thread.
final class LiveFloatSPSCRing {
  private let capacity: Int
  private let mask: Int
  private let storage: UnsafeMutablePointer<Float>
  // Heap-allocated atomic indices (`[0]` = readIndex, `[1]` = writeIndex) avoid concurrent `inout`
  // stored-property accesses across the CoreAudio render thread and encoding queue.
  private let indices: UnsafeMutablePointer<Int64>

  init(capacityPow2: Int = 16_384) {
    precondition(capacityPow2 >= 1024 && (capacityPow2 & (capacityPow2 - 1)) == 0, "capacity must be a power of 2")
    self.capacity = capacityPow2
    self.mask = capacityPow2 - 1
    self.storage = .allocate(capacity: capacityPow2)
    self.storage.initialize(repeating: 0, count: capacityPow2)
    self.indices = .allocate(capacity: 2)
    self.indices.initialize(repeating: 0, count: 2)
  }

  deinit {
    storage.deinitialize(count: capacity)
    storage.deallocate()
    indices.deinitialize(count: 2)
    indices.deallocate()
  }

  var availableToRead: Int {
    let w = atomicLoad(slot: 1)
    let r = atomicLoad(slot: 0)
    return max(0, w &- r)
  }

  /// Writes as many Float32 samples as fit; returns the count written (never blocks or allocates).
  @discardableResult
  func write(_ ptr: UnsafePointer<Float>, count: Int, stride: Int = 1) -> Int {
    guard count > 0, stride >= 1 else { return 0 }
    let w = atomicLoad(slot: 1)
    let r = atomicLoad(slot: 0)
    let free = capacity - (w &- r)
    let toWrite = min(count, max(0, free))
    guard toWrite > 0 else { return 0 }
    if stride == 1 {
      let start = w & mask
      let first = min(toWrite, capacity - start)
      storage.advanced(by: start).update(from: ptr, count: first)
      if toWrite > first {
        storage.update(from: ptr.advanced(by: first), count: toWrite - first)
      }
    } else {
      for i in 0..<toWrite {
        storage[(w &+ i) & mask] = ptr[i * stride]
      }
    }
    atomicStore(slot: 1, w &+ toWrite)
    return toWrite
  }

  /// Writes Int16 hardware mic samples normalized to `[-1, 1]` without allocating.
  @discardableResult
  func writeInt16(_ ptr: UnsafePointer<Int16>, count: Int, stride: Int = 1) -> Int {
    guard count > 0, stride >= 1 else { return 0 }
    let w = atomicLoad(slot: 1)
    let r = atomicLoad(slot: 0)
    let free = capacity - (w &- r)
    let toWrite = min(count, max(0, free))
    guard toWrite > 0 else { return 0 }
    let inv: Float = 1.0 / 32768.0
    for i in 0..<toWrite {
      storage[(w &+ i) & mask] = Float(ptr[i * stride]) * inv
    }
    atomicStore(slot: 1, w &+ toWrite)
    return toWrite
  }

  /// Writes Int32 hardware mic samples normalized to `[-1, 1]` without allocating.
  @discardableResult
  func writeInt32(_ ptr: UnsafePointer<Int32>, count: Int, stride: Int = 1) -> Int {
    guard count > 0, stride >= 1 else { return 0 }
    let w = atomicLoad(slot: 1)
    let r = atomicLoad(slot: 0)
    let free = capacity - (w &- r)
    let toWrite = min(count, max(0, free))
    guard toWrite > 0 else { return 0 }
    let inv: Float = 1.0 / 2_147_483_648.0
    for i in 0..<toWrite {
      storage[(w &+ i) & mask] = Float(ptr[i * stride]) * inv
    }
    atomicStore(slot: 1, w &+ toWrite)
    return toWrite
  }

  /// Reads up to `into.count` samples into `into`; returns actual samples read.
  func read(into: inout [Float], maxCount: Int? = nil) -> Int {
    let limit = min(into.count, maxCount ?? into.count)
    guard limit > 0 else { return 0 }
    let w = atomicLoad(slot: 1)
    let r = atomicLoad(slot: 0)
    let available = w &- r
    let toRead = min(limit, max(0, available))
    guard toRead > 0 else { return 0 }
    into.withUnsafeMutableBufferPointer { dst in
      guard let base = dst.baseAddress else { return }
      let start = r & mask
      let first = min(toRead, capacity - start)
      base.update(from: storage.advanced(by: start), count: first)
      if toRead > first {
        base.advanced(by: first).update(from: storage, count: toRead - first)
      }
    }
    atomicStore(slot: 0, r &+ toRead)
    return toRead
  }

  func clear() {
    let w = atomicLoad(slot: 1)
    atomicStore(slot: 0, w)
  }

  @inline(__always)
  private func atomicLoad(slot: Int) -> Int {
    Int(OSAtomicAdd64Barrier(0, indices.advanced(by: slot)))
  }

  @inline(__always)
  private func atomicStore(slot: Int, _ value: Int) {
    let ptr = indices.advanced(by: slot)
    let target = Int64(value)
    while true {
      let current = OSAtomicAdd64Barrier(0, ptr)
      if current == target || OSAtomicCompareAndSwap64Barrier(current, target, ptr) {
        return
      }
    }
  }
}

/// Pure jitter pre-roll decision gate for Live AI downlink playback.
/// Only buffers a short initial pre-roll (40 ms = 2 packets) at the start of a genuinely fresh
/// utterance (idle gap >= 350 ms or after flush), so brief mid-sentence pauses between words
/// or single-packet jitter NEVER re-trigger pre-roll or cause audible stuttering.
struct LiveAiPreRollGate {
  let preRollPackets: Int
  let freshUtteranceGapSeconds: Double
  private(set) var isPreRolling = false
  private(set) var lastPacketAt: Double = 0
  private(set) var buffered: [ScreenAudioPacket] = []

  enum Action: Equatable {
    case startPreRollTimer
    case bufferedWaiting
    case play([ScreenAudioPacket])
  }

  init(preRollPackets: Int = 2, freshUtteranceGapSeconds: Double = 0.35) {
    self.preRollPackets = max(1, preRollPackets)
    self.freshUtteranceGapSeconds = max(0.05, freshUtteranceGapSeconds)
  }

  mutating func reset() {
    isPreRolling = false
    lastPacketAt = 0
    buffered.removeAll(keepingCapacity: true)
  }

  mutating func enqueue(_ packet: ScreenAudioPacket, activeQueuedBuffers: Int, now: Double) -> Action {
    let isFreshUtterance = lastPacketAt == 0 || (now - lastPacketAt) >= freshUtteranceGapSeconds
    lastPacketAt = now

    if activeQueuedBuffers == 0 && !isPreRolling && isFreshUtterance && preRollPackets > 1 {
      isPreRolling = true
      buffered.append(packet)
      return .startPreRollTimer
    }
    if isPreRolling {
      buffered.append(packet)
      if buffered.count >= preRollPackets {
        return .play(flush())
      }
      return .bufferedWaiting
    }
    return .play([packet])
  }

  mutating func flush() -> [ScreenAudioPacket] {
    isPreRolling = false
    guard !buffered.isEmpty else { return [] }
    let out = buffered
    buffered.removeAll(keepingCapacity: true)
    return out
  }
}

/// 120 ms circular mono pre-roll buffer prepended when VAD flips from idle to speech so initial
/// consonants are never clipped at any hardware capture sample rate (16k/24k/44.1k/48k).
struct LiveMicPreRollBuffer {
  private(set) var maxSamples: Int
  private(set) var sampleRate: Double
  private var buffer: [Float] = []

  init(maxFrames: Int = 6, frameSamples: Int = ScreenAudioConstants.frameSamples, sampleRate: Double = Double(ScreenAudioConstants.sampleRate)) {
    self.maxSamples = max(frameSamples, maxFrames * frameSamples)
    self.sampleRate = sampleRate
    self.buffer.reserveCapacity(self.maxSamples)
  }

  mutating func reconfigure(sampleRate: Double, durationSeconds: Double = 0.12) {
    guard sampleRate > 0, abs(sampleRate - self.sampleRate) > 1.0 else { return }
    self.sampleRate = sampleRate
    self.maxSamples = max(256, Int((sampleRate * durationSeconds).rounded()))
    self.buffer.removeAll(keepingCapacity: true)
    self.buffer.reserveCapacity(self.maxSamples)
  }

  mutating func push(_ samples: [Float]) {
    guard !samples.isEmpty else { return }
    if samples.count >= maxSamples {
      buffer = Array(samples.suffix(maxSamples))
      return
    }
    buffer.append(contentsOf: samples)
    let overflow = buffer.count - maxSamples
    if overflow > 0 {
      buffer.removeFirst(overflow)
    }
  }

  mutating func drain() -> [Float] {
    guard !buffer.isEmpty else { return [] }
    let out = buffer
    buffer.removeAll(keepingCapacity: true)
    return out
  }

  mutating func clear() {
    buffer.removeAll(keepingCapacity: true)
  }
}

/// Critically-damped 2D spring state (`omega = 28 rad/s`) for silky 60–120 Hz AI cursor motion.
struct LiveSpring2D: Equatable {
  static let defaultOmega: Double = 28.0
  static let settleEpsilon: Double = 0.0005

  var x: Double = 0.5
  var y: Double = 0.5
  var vx: Double = 0
  var vy: Double = 0
  var targetX: Double = 0.5
  var targetY: Double = 0.5
  var initialized: Bool = false

  mutating func setTarget(x: Double, y: Double, snapIfUninit: Bool = true) {
    let cx = min(1, max(0, x))
    let cy = min(1, max(0, y))
    targetX = cx
    targetY = cy
    if !initialized && snapIfUninit {
      self.x = cx
      self.y = cy
      self.vx = 0
      self.vy = 0
      initialized = true
    }
  }

  /// Advances spring by `dt` seconds; returns `true` when still animating.
  @discardableResult
  mutating func step(dt: Double, omega: Double = defaultOmega) -> Bool {
    guard initialized else { return false }
    let clampedDt = min(max(dt, 0.0), 0.05)
    let dx = x - targetX
    let dy = y - targetY
    let expTerm = exp(-omega * clampedDt)

    let tx = (vx + omega * dx) * clampedDt
    x = targetX + (dx + tx) * expTerm
    vx = (vx - omega * tx) * expTerm

    let ty = (vy + omega * dy) * clampedDt
    y = targetY + (dy + ty) * expTerm
    vy = (vy - omega * ty) * expTerm

    let distSq = (x - targetX) * (x - targetX) + (y - targetY) * (y - targetY)
    let velSq = vx * vx + vy * vy
    if distSq < Self.settleEpsilon * Self.settleEpsilon && velSq < 0.001 * 0.001 {
      x = targetX
      y = targetY
      vx = 0
      vy = 0
      return false
    }
    return true
  }
}

enum LiveOverlayColor: String {
  case accent
  case warn
  case ok
  case danger
}

struct LiveOverlayBox: Equatable {
  let id: String
  let x: Double
  let y: Double
  let w: Double
  let h: Double
  let color: LiveOverlayColor
  let label: String?
  let expiresAt: Double?
}

struct LiveOverlayArrow: Equatable {
  let id: String
  let fromX: Double
  let fromY: Double
  let toX: Double
  let toY: Double
  let color: LiveOverlayColor
  let label: String?
  let expiresAt: Double?
}

struct LiveOverlayRipple: Equatable {
  let id: String
  let x: Double
  let y: Double
  let color: LiveOverlayColor
  let createdAt: Double
  let duration: Double
}

struct LiveOverlayPath: Equatable {
  let id: String
  let points: [CGPoint]
  let color: LiveOverlayColor
  let hex: String?
  let closed: Bool
  let fill: Bool
  let fillOpacity: Double?
  let width: Double
  let label: String?
  let expiresAt: Double?
}

extension LiveOverlayPath {
  static func validatedHex(_ raw: String?) -> String? {
    guard let raw, raw.count == 7, raw.first == "#" else { return nil }
    let hexDigits = raw.dropFirst()
    guard hexDigits.allSatisfy({ ("0"..."9").contains($0) || ("a"..."f").contains($0) || ("A"..."F").contains($0) }) else {
      return nil
    }
    return raw
  }
}

struct LiveOverlayCursor: Equatable {
  let x: Double
  let y: Double
  let state: String
  let label: String?
}

/// Pure-Swift overlay state with strict `epoch` + `seq` stale-packet filtering and TTL expiry.
struct LiveOverlayModel {
  private(set) var epoch: Int = 0
  private(set) var seq: Int = -1
  private(set) var dimmed: Bool = false
  private(set) var cursor: LiveOverlayCursor?
  private(set) var boxes: [LiveOverlayBox] = []
  private(set) var arrows: [LiveOverlayArrow] = []
  private(set) var ripples: [LiveOverlayRipple] = []
  private(set) var paths: [LiveOverlayPath] = []

  mutating func setMinimumEpoch(_ minEpoch: Int) {
    if minEpoch > epoch {
      epoch = minEpoch
      seq = -1
      clearItems()
    }
  }

  /// Immediately dims and clears active AI primitives on human touch / barge-in (0 ms feedback).
  mutating func optimisticDim() {
    epoch += 1
    seq = -1
    dimmed = true
    clearItems()
  }

  mutating func clearItems() {
    cursor = nil
    boxes.removeAll(keepingCapacity: true)
    arrows.removeAll(keepingCapacity: true)
    ripples.removeAll(keepingCapacity: true)
    paths.removeAll(keepingCapacity: true)
  }

  /// Applies a decoded `live.overlay` control message; returns `false` if stale or malformed.
  @discardableResult
  mutating func apply(message: [String: Any], now: Double) -> Bool {
    guard let msgEpoch = (message["epoch"] as? NSNumber)?.intValue,
          let msgSeq = (message["seq"] as? NSNumber)?.intValue,
          let rawItems = message["items"] as? [[String: Any]] else {
      return false
    }
    if msgEpoch < epoch { return false }
    if msgEpoch == epoch && msgSeq <= seq { return false }

    epoch = msgEpoch
    seq = msgSeq
    dimmed = false

    var nextCursor: LiveOverlayCursor?
    var nextBoxes: [LiveOverlayBox] = []
    var nextArrows: [LiveOverlayArrow] = []
    var nextRipples: [LiveOverlayRipple] = []
    var nextPaths: [LiveOverlayPath] = []

    for item in rawItems {
      guard let kind = item["k"] as? String else { continue }
      let color = (item["c"] as? String).flatMap(LiveOverlayColor.init(rawValue:)) ?? .accent
      let label = item["label"] as? String
      let ttlSec = (item["ttl"] as? NSNumber).map { max(0.2, min(30.0, $0.doubleValue / 1000.0)) }
      let id = (item["id"] as? String) ?? kind

      switch kind {
      case "cursor":
        if let x = (item["x"] as? NSNumber)?.doubleValue,
           let y = (item["y"] as? NSNumber)?.doubleValue,
           x.isFinite, y.isFinite {
          nextCursor = LiveOverlayCursor(
            x: min(1, max(0, x)),
            y: min(1, max(0, y)),
            state: (item["s"] as? String) ?? "move",
            label: label
          )
        }
      case "box":
        if let r = item["r"] as? [NSNumber], r.count == 4 {
          let bx = min(1, max(0, r[0].doubleValue))
          let by = min(1, max(0, r[1].doubleValue))
          let bw = min(1, max(0, r[2].doubleValue))
          let bh = min(1, max(0, r[3].doubleValue))
          nextBoxes.append(LiveOverlayBox(
            id: id, x: bx, y: by, w: bw, h: bh,
            color: color, label: label,
            expiresAt: ttlSec.map { now + $0 }
          ))
        }
      case "arrow":
        if let from = item["from"] as? [NSNumber], from.count == 2,
           let to = item["to"] as? [NSNumber], to.count == 2 {
          nextArrows.append(LiveOverlayArrow(
            id: id,
            fromX: min(1, max(0, from[0].doubleValue)),
            fromY: min(1, max(0, from[1].doubleValue)),
            toX: min(1, max(0, to[0].doubleValue)),
            toY: min(1, max(0, to[1].doubleValue)),
            color: color, label: label,
            expiresAt: ttlSec.map { now + $0 }
          ))
        }
      case "ripple":
        if let x = (item["x"] as? NSNumber)?.doubleValue,
           let y = (item["y"] as? NSNumber)?.doubleValue,
           x.isFinite, y.isFinite {
          nextRipples.append(LiveOverlayRipple(
            id: id,
            x: min(1, max(0, x)),
            y: min(1, max(0, y)),
            color: color,
            createdAt: now,
            duration: ttlSec ?? 0.65
          ))
        }
      case "path":
        if let rawPts = item["pts"] as? [[NSNumber]], rawPts.count >= 2 {
          var pts: [CGPoint] = []
          pts.reserveCapacity(min(160, rawPts.count))
          for pt in rawPts.prefix(160) where pt.count >= 2 {
            let px = pt[0].doubleValue
            let py = pt[1].doubleValue
            if px.isFinite && py.isFinite {
              pts.append(CGPoint(x: min(1, max(0, px)), y: min(1, max(0, py))))
            }
          }
          if pts.count >= 2 {
            let closed = (item["closed"] as? Bool) ?? false
            let fill = (item["fill"] as? Bool) ?? false
            let hex = LiveOverlayPath.validatedHex(item["hex"] as? String)
            let fillOpacity = (item["fillOpacity"] as? NSNumber).map { min(1.0, max(0.0, $0.doubleValue)) }
            let width = max(1.5, min(16.0, (item["w"] as? NSNumber)?.doubleValue ?? 3.0))
            nextPaths.append(LiveOverlayPath(
              id: id,
              points: pts,
              color: color,
              hex: hex,
              closed: closed,
              fill: fill,
              fillOpacity: fillOpacity,
              width: width,
              label: label,
              expiresAt: (ttlSec ?? 15.0) > 0 ? now + (ttlSec ?? 15.0) : nil
            ))
          }
        }
      default:
        break
      }
    }

    cursor = nextCursor
    boxes = nextBoxes
    arrows = nextArrows
    paths = nextPaths
    if !nextRipples.isEmpty {
      ripples.append(contentsOf: nextRipples)
      if ripples.count > 12 {
        ripples.removeFirst(ripples.count - 12)
      }
    }
    return true
  }

  /// Drops expired boxes, arrows, and finished ripples; returns `true` if anything expired.
  @discardableResult
  mutating func pruneExpired(now: Double) -> Bool {
    let oldBoxes = boxes.count
    let oldArrows = arrows.count
    let oldRipples = ripples.count
    let oldPaths = paths.count
    boxes.removeAll { ($0.expiresAt ?? .infinity) <= now }
    arrows.removeAll { ($0.expiresAt ?? .infinity) <= now }
    paths.removeAll { ($0.expiresAt ?? .infinity) <= now }
    ripples.removeAll { (now - $0.createdAt) >= $0.duration }
    return oldBoxes != boxes.count || oldArrows != arrows.count || oldRipples != ripples.count || oldPaths != paths.count
  }

  var hasActiveAnimations: Bool {
    !ripples.isEmpty
  }

  var hasAnyItems: Bool {
    cursor != nil || !boxes.isEmpty || !arrows.isEmpty || !ripples.isEmpty || !paths.isEmpty
  }
}
