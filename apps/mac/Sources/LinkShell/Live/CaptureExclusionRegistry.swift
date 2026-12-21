import CoreGraphics
import Foundation

/// Unified multi-bucket registry of local macOS window IDs excluded from ScreenCaptureKit
/// (`SCContentFilter(display:excludingWindows:)`). Prevents `ScreenPrivacy` black curtains and
/// `LiveOverlayWindow` annotations from overwriting each other's exclusions.
final class CaptureExclusionRegistry {
  static let shared = CaptureExclusionRegistry()

  static let privacyCurtainBucket = "privacyCurtain"
  static let liveOverlayBucket = "liveOverlay"
  static let clockStripBucket = "clockStrip"

  /// Posted whenever the union of excluded window IDs changes across any bucket.
  static let didChangeNotification = Notification.Name("com.bd.linkshell.capture.exclusionsDidChange")
  /// Posted after an `SCStream` finishes `updateContentFilter`, carrying `"windowIDs": Set<CGWindowID>`.
  static let filterAppliedNotification = Notification.Name("com.bd.linkshell.capture.exclusionsFilterApplied")
  static let appliedWindowIDsUserInfoKey = "windowIDs"

  private let lock = NSLock()
  private var buckets: [String: Set<CGWindowID>] = [:]
  private let center: NotificationCenter

  init(notificationCenter: NotificationCenter = .default) {
    self.center = notificationCenter
  }

  func set(_ windowIDs: Set<CGWindowID>, for bucket: String) {
    let changed: Bool
    lock.lock()
    let prev = buckets[bucket] ?? []
    if prev == windowIDs {
      changed = false
    } else {
      if windowIDs.isEmpty {
        buckets.removeValue(forKey: bucket)
      } else {
        buckets[bucket] = windowIDs
      }
      changed = true
    }
    lock.unlock()

    if changed {
      center.post(name: Self.didChangeNotification, object: self)
    }
  }

  func clear(bucket: String) {
    set([], for: bucket)
  }

  func windowIDs(for bucket: String) -> Set<CGWindowID> {
    lock.lock()
    defer { lock.unlock() }
    return buckets[bucket] ?? []
  }

  func allWindowIDs() -> Set<CGWindowID> {
    lock.lock()
    defer { lock.unlock() }
    var union = Set<CGWindowID>()
    for ids in buckets.values {
      union.formUnion(ids)
    }
    return union
  }

  /// Notifies observers (e.g. `LiveOverlayWindow`) which window IDs are now excluded by an active
  /// `SCContentFilter` so transparent overlays only become visible after exclusion takes effect.
  func noteFilterApplied(_ windowIDs: Set<CGWindowID>) {
    center.post(
      name: Self.filterAppliedNotification,
      object: self,
      userInfo: [Self.appliedWindowIDsUserInfoKey: windowIDs]
    )
  }
}
