import AppKit
import CoreGraphics

/// One of this Mac's displays.
///
/// A `screen` number, wherever one is said (`open`, `rtc.open`, `stream.open`, `displays`, a
/// number on the command line), is a place in the system's list of active displays: 0 is the main
/// display (the one with the menu bar), whichever way the displays are arranged. Everything that
/// turns a number into a display does it here, so the picture and the pointer can't mean
/// different ones.
struct Display {
  let id: CGDirectDisplayID
  /// Where it is among the displays, in points, from the top left of the main one: the
  /// coordinates mouse events are posted in.
  let bounds: CGRect
  /// What it really has.
  let pixelWidth: Int
  let pixelHeight: Int

  init(id: CGDirectDisplayID) {
    self.id = id
    bounds = CGDisplayBounds(id)
    let mode = CGDisplayCopyDisplayMode(id)
    let pixels = Self.effectivePixelSize(
      bounds: bounds,
      modePixelWidth: mode?.pixelWidth,
      modePixelHeight: mode?.pixelHeight,
      rotation: CGDisplayRotation(id)
    )
    pixelWidth = pixels.width
    pixelHeight = pixels.height
  }

  init(id: CGDirectDisplayID, bounds: CGRect, pixelWidth: Int, pixelHeight: Int) {
    self.id = id
    self.bounds = bounds
    self.pixelWidth = max(pixelWidth, 1)
    self.pixelHeight = max(pixelHeight, 1)
  }

  /// Resolves effective pixel dimensions matching the active desktop orientation.
  /// `CGDisplayCopyDisplayMode` reports native unrotated panel dimensions on 90°/270° rotated
  /// displays, while `CGDisplayBounds` and ScreenCaptureKit operate in rotated coordinates.
  static func effectivePixelSize(
    bounds: CGRect,
    modePixelWidth: Int?,
    modePixelHeight: Int?,
    rotation: Double
  ) -> (width: Int, height: Int) {
    let fallbackWidth = max(1, Int(bounds.width.rounded()))
    let fallbackHeight = max(1, Int(bounds.height.rounded()))
    guard let rawWidth = modePixelWidth, let rawHeight = modePixelHeight, rawWidth > 0, rawHeight > 0 else {
      return (fallbackWidth, fallbackHeight)
    }
    guard rawWidth != rawHeight, bounds.width > 0, bounds.height > 0 else {
      return (rawWidth, rawHeight)
    }
    let normalizedRotation = ((Int(rotation.rounded()) % 360) + 360) % 360
    let isQuarterTurn = normalizedRotation == 90 || normalizedRotation == 270
    let boundsIsPortrait = bounds.height > bounds.width
    let modeIsPortrait = rawHeight > rawWidth
    guard boundsIsPortrait != modeIsPortrait else {
      return (rawWidth, rawHeight)
    }
    if isQuarterTurn {
      return (rawHeight, rawWidth)
    }
    let directSkew = abs((Double(rawWidth) / Double(bounds.width)) - (Double(rawHeight) / Double(bounds.height)))
    let swappedSkew = abs((Double(rawHeight) / Double(bounds.width)) - (Double(rawWidth) / Double(bounds.height)))
    return swappedSkew < directSkew ? (rawHeight, rawWidth) : (rawWidth, rawHeight)
  }

  static var main: Display { Display(id: CGMainDisplayID()) }

  /// In `screen` order.
  static var all: [Display] {
    var count: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetActiveDisplayList(count, &ids, &count)
    // A display made to match a viewer's resolution (`ScreenMatch`) stands in for the one that
    // mirrors it: the list, and every `screen` number, stays what it was before the viewer came.
    // Live virtual workspaces (`0x48xx`) always sort after physical displays so screen 0 stays stable.
    var seen = Set<CGDirectDisplayID>()
    let resolved = ids.prefix(Int(count)).compactMap { id -> CGDirectDisplayID? in
      ScreenMatch.isMatch(id) ? ScreenMatch.watched(by: id) : id
    }.filter { seen.insert($0).inserted }
    let physical = resolved.filter { !FusionProtocol.isLiveVirtualDisplay($0) }
    let liveVirtual = resolved.filter { FusionProtocol.isLiveVirtualDisplay($0) }
    return (physical + liveVirtual).map(Display.init(id:))
  }

  static func at(_ screen: Int) -> Display? {
    let displays = all
    return screen >= 0 && screen < displays.count ? displays[screen] : nil
  }

  /// Thread-safe snapshot of AppKit `NSScreen` metadata (`maximumFramesPerSecond`, `localizedName`)
  /// updated strictly on the main thread so background callers never touch `NSScreen.screens` off main.
  private final class ScreenInfoCache {
    static let shared = ScreenInfoCache()

    private let lock = NSLock()
    private var info: [CGDirectDisplayID: (hz: Int, name: String)] = [:]
    private var initialized = false
    private var observerInstalled = false
    private var refreshScheduled = false

    func refreshOnMain() {
      guard Thread.isMainThread else {
        scheduleRefresh()
        return
      }
      var shouldInstallObserver = false
      lock.lock()
      if !observerInstalled {
        observerInstalled = true
        shouldInstallObserver = true
      }
      refreshScheduled = false
      lock.unlock()

      if shouldInstallObserver {
        NotificationCenter.default.addObserver(
          forName: NSApplication.didChangeScreenParametersNotification,
          object: nil,
          queue: .main
        ) { [weak self] _ in
          self?.refreshOnMain()
        }
      }

      var snapshot: [CGDirectDisplayID: (hz: Int, name: String)] = [:]
      for s in NSScreen.screens {
        if let num = s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber {
          snapshot[num.uint32Value] = (s.maximumFramesPerSecond, s.localizedName)
        }
      }
      lock.lock()
      info = snapshot
      initialized = true
      lock.unlock()
    }

    func lookup(_ id: CGDirectDisplayID) -> (hz: Int, name: String)? {
      if Thread.isMainThread {
        refreshOnMain()
        lock.lock()
        defer { lock.unlock() }
        return info[id]
      }
      lock.lock()
      let result = info[id]
      let needsRefresh = !initialized && !refreshScheduled
      if needsRefresh { refreshScheduled = true }
      lock.unlock()
      if needsRefresh {
        DispatchQueue.main.async { [weak self] in
          self?.refreshOnMain()
        }
      }
      return result
    }

    private func scheduleRefresh() {
      lock.lock()
      let shouldSchedule = !refreshScheduled
      if shouldSchedule { refreshScheduled = true }
      lock.unlock()
      if shouldSchedule {
        DispatchQueue.main.async { [weak self] in
          self?.refreshOnMain()
        }
      }
    }
  }

  /// Main-thread-only `NSScreen` lookup (returns `nil` off-main to avoid AppKit thread violations).
  var screen: NSScreen? {
    guard Thread.isMainThread else { return nil }
    ScreenInfoCache.shared.refreshOnMain()
    return NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id }
  }

  /// Display refresh rate in Hz. Safe on any thread: combines cached main-thread `NSScreen`
  /// ProMotion metadata with `CGDisplayCopyDisplayMode` (virtual displays before `NSScreen` refreshes),
  /// falling back to 60.
  var refreshRate: Int {
    let screenHz = ScreenInfoCache.shared.lookup(id)?.hz ?? 0
    let modeHz = Int((CGDisplayCopyDisplayMode(id)?.refreshRate ?? 0).rounded())
    return Self.resolveRefreshRate(screenHz: screenHz, modeHz: modeHz)
  }

  static func resolveRefreshRate(screenHz: Int, modeHz: Int, overrideHz: Int = 0) -> Int {
    let best = max(screenHz, max(modeHz, overrideHz))
    return best > 0 ? best : 60
  }

  /// Pixels to a point.
  var scale: Double {
    bounds.width > 0 ? Double(pixelWidth) / Double(bounds.width) : 1
  }

  /// The picture sent for it: no wider than asked, never larger than the display, the same
  /// shape, and even both ways (4:2:0).
  func pictureSize(maxWidth: Int) -> (width: Int, height: Int) {
    guard pixelWidth > 0, pixelHeight > 0 else { return (2, 2) }
    let width = max(min(maxWidth, pixelWidth), 2) & ~1
    let height = Int((Double(width) * Double(pixelHeight) / Double(pixelWidth) / 2).rounded()) * 2
    return (width, max(height, 2))
  }

  /// The answer to `displays`: `w` and `h` in pixels, `name` as System Settings shows it.
  static func list() -> [[String: Any]] {
    let main = CGMainDisplayID()
    if Thread.isMainThread {
      ScreenInfoCache.shared.refreshOnMain()
    }
    return all.enumerated().map { screen, display in
      // AppKit can have no name for an active headless display or while its cache refreshes.
      let name = ScreenInfoCache.shared.lookup(display.id)?.name.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      var entry: [String: Any] = [
        "screen": screen,
        "id": Int(display.id),
        "name": name.isEmpty ? "显示器 \(screen + 1)" : name,
        "w": display.pixelWidth,
        "h": display.pixelHeight,
        "scale": display.scale,
        "main": display.id == main,
      ]
      if FusionProtocol.isLiveVirtualDisplay(display.id) {
        entry["virtual"] = true
        entry["kind"] = "live"
      }
      return entry
    }
  }
}
