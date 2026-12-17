import Foundation

/// WebRTC reports cumulative seconds and frame counts. Reset both baselines together so a
/// missing report or a recreated stream cannot turn old work into a false latency spike.
struct ScreenCounterAverage {
  private var previous: (seconds: Double, count: Double)?

  mutating func milliseconds(seconds: Double?, count: Double?) -> Double? {
    guard let seconds, let count, seconds.isFinite, count.isFinite, seconds >= 0, count >= 0 else {
      previous = nil
      return nil
    }
    defer { self.previous = (seconds, count) }
    guard let previous, count > previous.count, seconds >= previous.seconds else { return nil }
    return (seconds - previous.seconds) / (count - previous.count) * 1000
  }
}

/// Only undecoded capture candidates or already-decoded output may use this mailbox.
/// Compressed reference frames must stay in the media engine's dependency-aware queue.
final class ScreenMailbox<Value> {
  private let lock = NSLock()
  private var value: Value?
  private var replaced = 0

  func put(_ next: Value) {
    lock.lock()
    defer { lock.unlock() }
    if value != nil { replaced += 1 }
    value = next
  }

  func take() -> Value? {
    lock.lock()
    defer { lock.unlock() }
    let result = value
    value = nil
    return result
  }

  func takeReplacements() -> Int {
    lock.lock()
    defer { lock.unlock() }
    defer { replaced = 0 }
    return replaced
  }
}

enum ScreenTiming {
  static func percentile(_ values: [Double], _ fraction: Double) -> Double? {
    guard !values.isEmpty else { return nil }
    let sorted = values.sorted()
    return sorted[min(sorted.count - 1, max(0, Int(ceil(Double(sorted.count) * fraction)) - 1))]
  }

  /// Enough room for the renderer's measured work, with a bounded safety margin. A slow GPU
  /// should reduce the offered work, not keep moving an old frame's deadline into the future.
  static func canSubmit(now: Double, deadline: Double, gpuSeconds: Double) -> Bool {
    deadline > now && deadline - now >= max(0.0005, gpuSeconds * 1.25)
  }

  /// Clamps single-frame GPU preemption outliers before EWMA smoothing so one hiccup cannot latch 120Hz submission.
  static func smoothedGpuSeconds(current: Double, sample: Double) -> Double {
    guard sample.isFinite, sample > 0 else { return current }
    return current * 0.8 + min(0.012, sample) * 0.2
  }

  /// Decays the GPU cost estimate on a deadline skip so 120Hz submission always recovers from spikes.
  static func decayedGpuSeconds(_ current: Double) -> Double {
    max(0.0005, current * 0.75)
  }

  /// Anti-starvation deadline gate: skips up to 2 consecutive tight VSyncs, then allows submission
  /// (still bounded by `inFlight`) so stale GPU estimates can never permanently freeze rendering.
  static func shouldSubmit(now: Double, deadline: Double, gpuSeconds: Double, consecutiveSkips: Int) -> Bool {
    consecutiveSkips >= 2 || canSubmit(now: now, deadline: deadline, gpuSeconds: gpuSeconds)
  }
}
