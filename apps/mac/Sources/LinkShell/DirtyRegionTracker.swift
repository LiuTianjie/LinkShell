import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit

/// Tracks per-frame changed desktop surface area from ScreenCaptureKit `dirtyRects` so the
/// native encoder and transport can adapt bitrate, pacing burst credit, and progressive still-text
/// crispness refinement to actual desktop workloads (typing vs scrolling vs full-screen video).
final class DirtyRegionTracker {
  enum MotionClass: String, Equatable {
    case still
    case localizedEdit
    case partialMotion
    case fullSceneChange
  }

  struct Decision: Equatable {
    /// Deduplicated fraction of frame pixels changed, in `0.0...1.0`.
    let dirtyRatio: Double
    /// Integer percentage `0...100` carried on the wire for congestion/FEC hints.
    let dirtyPct: UInt8
    let motionClass: MotionClass
    /// Multiplier applied to the congestion controller's target bitrate when pacing rate changes.
    let bitrateScale: Double
    /// True once after motion settles so a single sharp refinement frame can crisp up fine UI text.
    let shouldRefineStill: Bool
    /// True when consecutive completely identical frames can be skipped safely (after refinement).
    let shouldSkipDuplicate: Bool
  }

  private var consecutiveStill = 0
  private var needsRefinement = false
  private var refinedSinceMotion = false
  private var lastMotionAt: Double = 0

  func reset() {
    consecutiveStill = 0
    needsRefinement = false
    refinedSinceMotion = false
    lastMotionAt = 0
  }

  /// Parses `SCStreamFrameInfo.dirtyRects` from a `CMSampleBuffer`'s attachment dictionary.
  /// Returns `nil` when macOS omitted dirty-rect metadata (caller treats as full frame).
  static func extractDirtyRects(from attachments: [SCStreamFrameInfo: Any]?) -> [CGRect]? {
    guard let raw = attachments?[.dirtyRects] as? [Any] else { return nil }
    var rects: [CGRect] = []
    rects.reserveCapacity(raw.count)
    for item in raw {
      if let dict = item as? NSDictionary,
         let rect = CGRect(dictionaryRepresentation: dict as CFDictionary),
         !rect.isNull, !rect.isEmpty, rect.width > 0, rect.height > 0 {
        rects.append(rect)
      }
    }
    return rects
  }

  /// Exact union area of `rects` clipped to `frameBounds`, divided by `frameBounds` area (`0.0...1.0`).
  /// Uses an X sweep-line with Y interval merging so overlapping rects never inflate coverage above 1.0.
  static func unionRatio(rects: [CGRect], frameSize: CGSize) -> Double {
    let fw = Double(frameSize.width)
    let fh = Double(frameSize.height)
    guard fw > 0, fh > 0, !rects.isEmpty else { return 0 }
    let frameRect = CGRect(x: 0, y: 0, width: fw, height: fh)
    var clipped: [CGRect] = []
    clipped.reserveCapacity(rects.count)
    for r in rects {
      let inter = r.intersection(frameRect)
      if !inter.isNull, !inter.isEmpty, inter.width > 0, inter.height > 0 {
        clipped.append(inter)
      }
    }
    guard !clipped.isEmpty else { return 0 }
    if clipped.count == 1 {
      return min(1.0, max(0.0, Double(clipped[0].width * clipped[0].height) / (fw * fh)))
    }
    // Cap sweep complexity if an adversarial compositor produces hundreds of tiny strips.
    if clipped.count > 64 {
      var bbox = clipped[0]
      for r in clipped.dropFirst() { bbox = bbox.union(r) }
      return min(1.0, max(0.0, Double(bbox.width * bbox.height) / (fw * fh)))
    }

    var xs: [Double] = []
    xs.reserveCapacity(clipped.count * 2)
    for r in clipped {
      xs.append(Double(r.minX))
      xs.append(Double(r.maxX))
    }
    xs.sort()
    var uniqueXs: [Double] = []
    uniqueXs.reserveCapacity(xs.count)
    for x in xs {
      if uniqueXs.isEmpty || x - uniqueXs[uniqueXs.count - 1] > 1e-6 {
        uniqueXs.append(x)
      }
    }

    var unionArea = 0.0
    var intervals: [(Double, Double)] = []
    intervals.reserveCapacity(clipped.count)
    for i in 0..<(uniqueXs.count - 1) {
      let x0 = uniqueXs[i]
      let x1 = uniqueXs[i + 1]
      let dx = x1 - x0
      if dx <= 1e-6 { continue }
      intervals.removeAll(keepingCapacity: true)
      for r in clipped {
        if Double(r.minX) <= x0 + 1e-6 && Double(r.maxX) >= x1 - 1e-6 {
          intervals.append((Double(r.minY), Double(r.maxY)))
        }
      }
      if intervals.isEmpty { continue }
      intervals.sort { $0.0 < $1.0 }
      var coveredY = 0.0
      var curStart = intervals[0].0
      var curEnd = intervals[0].1
      for iv in intervals.dropFirst() {
        if iv.0 <= curEnd {
          curEnd = max(curEnd, iv.1)
        } else {
          coveredY += curEnd - curStart
          curStart = iv.0
          curEnd = iv.1
        }
      }
      coveredY += curEnd - curStart
      unionArea += dx * coveredY
    }
    return min(1.0, max(0.0, unionArea / (fw * fh)))
  }

  /// Evaluates a captured frame's dirty rectangles (`nil` means unknown/full-frame).
  func evaluate(dirtyRects: [CGRect]?, frameSize: CGSize, nowSeconds: Double, isRepeat: Bool = false) -> Decision {
    let ratio: Double
    if isRepeat {
      ratio = 0.0
    } else if let dirtyRects {
      ratio = Self.unionRatio(rects: dirtyRects, frameSize: frameSize)
    } else {
      ratio = 1.0
    }

    let motionClass: MotionClass
    if ratio < 0.002 {
      motionClass = .still
    } else if ratio < 0.12 {
      motionClass = .localizedEdit
    } else if ratio < 0.55 {
      motionClass = .partialMotion
    } else {
      motionClass = .fullSceneChange
    }

    var shouldRefine = false
    var shouldSkip = false
    let bitrateScale: Double

    switch motionClass {
    case .still:
      consecutiveStill += 1
      let elapsed = nowSeconds - lastMotionAt
      if needsRefinement && !refinedSinceMotion && ((isRepeat && elapsed >= 0.12) || elapsed >= 0.15 || consecutiveStill >= 2) {
        shouldRefine = true
        needsRefinement = false
        refinedSinceMotion = true
      } else if isRepeat && refinedSinceMotion {
        // After emitting the single crisp refinement frame, stay at 0 fps until the next real dirty frame.
        shouldSkip = true
      }
      // Keep VT AverageBitRate steady instead of slashing to 0.55x on stillness (which starved the
      // first scrolling frames after idle and thrashed VBV).
      bitrateScale = 1.0
    case .localizedEdit:
      consecutiveStill = 0
      needsRefinement = true
      refinedSinceMotion = false
      lastMotionAt = nowSeconds
      bitrateScale = 1.0
    case .partialMotion:
      consecutiveStill = 0
      needsRefinement = true
      refinedSinceMotion = false
      lastMotionAt = nowSeconds
      bitrateScale = 1.0
    case .fullSceneChange:
      consecutiveStill = 0
      needsRefinement = true
      refinedSinceMotion = false
      lastMotionAt = nowSeconds
      bitrateScale = 1.0
    }

    let dirtyPct = UInt8(min(100, max(0, Int((ratio * 100.0).rounded()))))
    return Decision(
      dirtyRatio: ratio,
      dirtyPct: dirtyPct,
      motionClass: motionClass,
      bitrateScale: bitrateScale,
      shouldRefineStill: shouldRefine,
      shouldSkipDuplicate: shouldSkip
    )
  }
}
