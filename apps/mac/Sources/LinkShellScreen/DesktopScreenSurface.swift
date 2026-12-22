import AppKit
import CoreVideo
import ImageIO
import Metal
import QuartzCore

public enum DesktopScreenGeometry {
  public static func fittedRect(picture: CGSize, in bounds: CGRect) -> CGRect {
    guard picture.width.isFinite, picture.height.isFinite, bounds.origin.x.isFinite, bounds.origin.y.isFinite, bounds.width.isFinite, bounds.height.isFinite,
          picture.width > 0, picture.height > 0, bounds.width > 0, bounds.height > 0 else { return .zero }
    let scale = min(bounds.width / picture.width, bounds.height / picture.height)
    let size = CGSize(width: picture.width * scale, height: picture.height * scale)
    return CGRect(x: bounds.midX - size.width / 2, y: bounds.midY - size.height / 2, width: size.width, height: size.height)
  }

  public static let fullScreenTopSnapLimit: CGFloat = 96

  public static func normalizedPoint(_ point: CGPoint, picture: CGSize, bounds: CGRect, clamp: Bool = false) -> CGPoint? {
    let rect = fittedRect(picture: picture, in: bounds)
    guard rect.width > 0, rect.height > 0, point.x.isFinite, point.y.isFinite else { return nil }
    let x = (point.x - rect.minX) / rect.width, y = (point.y - rect.minY) / rect.height
    guard clamp || (0...1).contains(x) && (0...1).contains(y) else { return nil }
    return CGPoint(x: min(1, max(0, x)), y: min(1, max(0, y)))
  }

  /// Maps a stage point to remote display coordinates. In full screen (`topEdgeSnap`), when aspect
  /// letterboxing leaves a narrow black band above the picture (`<= 96pt`), slamming the pointer to
  /// the physical top bezel snaps `y` to `0` so Fitts's-law clicks reach the remote Mac's menu bar.
  public static func stagePoint(_ point: CGPoint, picture: CGSize, bounds: CGRect, clamp: Bool = false, topEdgeSnap: Bool = false) -> CGPoint? {
    if let exact = normalizedPoint(point, picture: picture, bounds: bounds, clamp: clamp) {
      return exact
    }
    guard topEdgeSnap else { return nil }
    let rect = fittedRect(picture: picture, in: bounds)
    let topBand = rect.minY - bounds.minY
    guard rect.width > 0, rect.height > 0, topBand > 0, topBand <= fullScreenTopSnapLimit,
          point.x.isFinite, point.y.isFinite,
          point.y >= bounds.minY, point.y <= rect.minY,
          (rect.minX...rect.maxX).contains(point.x) else { return nil }
    return CGPoint(x: min(1, max(0, (point.x - rect.minX) / rect.width)), y: 0)
  }
  /// Normalizes incoming cursor shape geometry (`w`, `h`, `hotX`, `hotY`, `scale`, `displayW`)
  /// into logical point units regardless of whether the sender pre-divided by `scale` (macOS
  /// `PointerShape`, Windows `screen_common.cpp`) or sent raw pixel dimensions with `scale > 1`.
  public static func resolveCursorShapeMetrics(
    reportedSize: CGSize,
    reportedHotspot: CGPoint,
    pixelSize: CGSize,
    scale: Double?,
    displayWidth: Double?
  ) -> (size: CGSize, hotspot: CGPoint, scale: CGFloat, displayWidth: CGFloat) {
    let clampedScale: CGFloat
    if let scale, scale.isFinite, scale > 0 {
      clampedScale = CGFloat(min(4.0, max(1.0, scale)))
    } else {
      clampedScale = 1.0
    }
    let rawDisplayW: CGFloat = {
      guard let displayWidth, displayWidth.isFinite, displayWidth > 0 else { return 0 }
      return CGFloat(displayWidth)
    }()
    // When `scale > 1` and the PNG pixel width matches `reportedSize.width` (not `reportedSize.width * scale`),
    // the sender reported unscaled physical pixels (e.g. Windows 150%/200% DPI) — divide by `scale`.
    let needsScaleDivisor = clampedScale > 1.01
      && pixelSize.width > 0
      && pixelSize.width <= reportedSize.width * 1.15
    let divisor: CGFloat = needsScaleDivisor ? clampedScale : 1.0
    let logicalW = max(1, reportedSize.width / divisor)
    let logicalH = max(1, reportedSize.height / divisor)
    let clampedHotX = min(logicalW, max(0, reportedHotspot.x / divisor))
    let clampedHotY = min(logicalH, max(0, reportedHotspot.y / divisor))
    let effectiveDisplayW = rawDisplayW > 0 ? (rawDisplayW / divisor) : 0
    return (
      size: CGSize(width: logicalW, height: logicalH),
      hotspot: CGPoint(x: clampedHotX, y: clampedHotY),
      scale: clampedScale,
      displayWidth: effectiveDisplayW
    )
  }

  /// Computes the proportional scale factor for the view-only `cursorView` overlay so the remote
  /// pointer tracks the video-to-stage fit ratio (never oversized on Windows HiDPI or tiny windows).
  public static func viewOnlyCursorScale(
    logicalSize: CGSize,
    displayWidth: CGFloat,
    pictureWidth: CGFloat,
    stageWidth: CGFloat,
    shapeScale: CGFloat
  ) -> CGFloat {
    guard stageWidth.isFinite, stageWidth > 0 else { return 1.0 }
    let rawRatio: CGFloat
    if displayWidth.isFinite, displayWidth > 0 {
      rawRatio = stageWidth / displayWidth
    } else if pictureWidth.isFinite, pictureWidth > 0 {
      let approxDisplayPts = pictureWidth / max(1.0, shapeScale)
      rawRatio = stageWidth / max(1.0, approxDisplayPts)
    } else {
      rawRatio = 1.0
    }
    let maxDim = max(1.0, max(logicalSize.width, logicalSize.height))
    let minReadable = min(1.0, 12.0 / maxDim)
    return min(2.0, max(minReadable, rawRatio))
  }
}

public enum DesktopScreenInput {
  /// Safe UTF-8 chunk limit staying well below `NativeCompactInput`'s 800-byte reliable text cap
  /// and WebRTC `InputEvent`'s 4000-UTF16 limit so long CJK/emoji pastes are never silently dropped.
  public static let maxTextChunkUTF8Bytes = 768

  private static let fixedKeys: [UInt16: String] = [
    36: "return", 76: "return", 48: "tab", 49: "space", 51: "backspace", 53: "escape",
    123: "left", 124: "right", 125: "down", 126: "up", 117: "delete", 115: "home", 119: "end", 116: "pageup", 121: "pagedown",
    122: "f1", 120: "f2", 99: "f3", 118: "f4", 96: "f5", 97: "f6", 98: "f7", 100: "f8", 101: "f9", 109: "f10", 103: "f11", 111: "f12",
  ]
  public static func key(code: UInt16, characters: String?) -> String? {
    if let fixed = fixedKeys[code] { return fixed }
    guard let characters, characters.count == 1, let scalar = characters.unicodeScalars.first,
          !CharacterSet.controlCharacters.contains(scalar) else { return nil }
    let key = characters.lowercased()
    return key.utf16.count <= 16 ? key : nil
  }
  public static func isNamedKey(_ code: UInt16) -> Bool { fixedKeys[code] != nil && code != 49 }
  public static func modifiers(_ flags: NSEvent.ModifierFlags) -> [String] {
    [(NSEvent.ModifierFlags.command, "cmd"), (.shift, "shift"), (.option, "alt"), (.control, "ctrl")].compactMap { flags.contains($0.0) ? $0.1 : nil }
  }
  public static func textCommands(_ text: String) -> [[String: Any]] {
    var result: [[String: Any]] = [], chunk = "", utf8Bytes = 0
    func flush() { if !chunk.isEmpty { result.append(["t": "text", "s": chunk]); chunk = ""; utf8Bytes = 0 } }
    for scalar in text.replacingOccurrences(of: "\r\n", with: "\n").unicodeScalars {
      if scalar == "\n" || scalar == "\r" || scalar == "\t" {
        flush(); result.append(["t": "key", "k": scalar == "\t" ? "tab" : "return"])
      } else {
        let byteLen = scalar.utf8.count
        if utf8Bytes + byteLen > maxTextChunkUTF8Bytes { flush() }
        chunk.unicodeScalars.append(scalar); utf8Bytes += byteLen
      }
    }
    flush()
    return result
  }
}

/// Thread-safe, non-AppKit frame receiver exposed by `DesktopScreenSurface` so background Mach/IPC
/// threads can deliver IOSurfaces without ever retaining an `NSView` off the main thread.
public protocol DesktopScreenFrameSink: AnyObject {
  func receive(_ picture: DesktopScreenFrame)
  func receiveImmediate(_ picture: DesktopScreenFrame)
}

/// The video never enters WebKit. VideoToolbox's pixel buffer is retained until Metal has
/// consumed it; incoming frames replace a single mailbox slot instead of building a FIFO.
public final class DesktopScreenSurface: NSView, NSTextInputClient {
  public var onInput: (([String: Any], Bool) -> Void)?
  /// Optional zero-allocation fast path for pointer moves (used by `NativeScreen`); falls back to `onInput` when nil.
  public var onMove: ((Double, Double, Bool) -> Void)?
  public var onFirstFrame: (() -> Void)?
  public var onFailure: ((String) -> Void)?
  public var onExitFullScreen: (() -> Void)?
  public var onFocusChanged: ((Bool) -> Void)?
  /// Fired with `NativeLiveBargeInReason.rawValue` (`0` mouse, `1` key, `2` double-Esc) when
  /// local human input interrupts an active Live Copilot session.
  public var onLiveBargeIn: ((UInt8) -> Void)?
  /// When true, mouse/scroll/key input on this surface immediately dims the Live overlay and emits `onLiveBargeIn`.
  public var liveCopilotActive = false
  public var hasControlFocus: Bool {
    !stopped && active && controlEnabled && window?.isKeyWindow == true && window?.firstResponder === self
  }
  public var controlEnabled = false {
    didSet {
      if !controlEnabled {
        releaseInput()
        if !fullScreen, window?.firstResponder === self { window?.makeFirstResponder(nil) }
      }
      updateCursorVisibility()
      notifyFocusChanged()
    }
  }
  /// The remote computer's helper accepts held keys and the middle button (`keys` capability).
  public var physicalKeys = false
  /// Enables Fitts's-law top-bezel snapping when a full-screen picture has a narrow top letterbox.
  public var fullScreen = false {
    didSet {
      if !fullScreen, !controlEnabled, window?.firstResponder === self {
        window?.makeFirstResponder(nil)
      }
    }
  }
  /// Fusion window mode: fills the surface bounds edge-to-edge without black letterbox bars during live resize.
  public var fillsBounds = false {
    didSet {
      renderer.setFillsBounds(fillsBounds)
      positionOverlays()
    }
  }
  /// Fusion window mode: decides whether a left-drag starting at `mouseDown` should invoke native `window.performDrag`.
  public var onLocalMouseDown: ((NSEvent) -> Bool)?
  public var shouldDragWindow: ((NSEvent) -> Bool)?
  public var onWindowDragStarted: (() -> Void)?
  public var onWindowDragEnded: (() -> Void)?
  /// Fusion only (nil elsewhere): a key chord this Mac keeps (hide, minimize, cycle windows).
  /// Returning true means it was handled here and is not sent to the remote computer.
  public var localKeyEquivalent: ((NSEvent) -> Bool)?
  /// Fusion only: any button pressed in the picture (a menu may follow).
  public var onPointerDown: (() -> Void)?
  /// Fusion popups only: hover reaches the remote while this window is not key (menus highlight
  /// the item under the pointer before any click).
  public var tracksPointerWhenInactive = false {
    didSet { updateTrackingAreas() }
  }
  /// Keys and modifier keys this remote-desktop view has pressed on the remote computer, so each is released.
  private var pressedKeys: Set<UInt16> = []
  private var pressedModifiers: Set<UInt16> = []
  public var receivedFrameCount: UInt64 { renderer.receivedFrameCount }
  public var presentedFrameCount: UInt64 { renderer.presentedFrameCount }
  public var hasRetainedFrame: Bool { renderer.hasRetainedFrame }
  public var viewOnlyCursorFrame: CGRect { cursorView.frame }
  public var localHardwareCursorSize: CGSize { localCursor.image.size }
  public var localHardwareCursorHotSpot: CGPoint { localCursor.hotSpot }
  /// Non-AppKit frame sink safe to retain and invoke from background Mach/decoder threads.
  public var frameSink: DesktopScreenFrameSink { renderer }
  private let metalView = DesktopScreenMetalView(frame: .zero)
  private var renderer: DesktopScreenMetalRenderer!
  private var pictureSize = CGSize.zero
  private var heldButtons: Set<String> = []
  private var downEvent: NSEvent?
  private var downPoint = CGPoint.zero
  private var pendingWindowDrag = false
  private var dragTakenOver = false
  private var dragMonitor: Any?
  private var dragReleaseTimer: Timer?
  private var presentationFrozen = false
  private var tracking: NSTrackingArea?
  private var windowObserver: NSObjectProtocol?
  private var windowBecomeKeyObserver: NSObjectProtocol?
  private var screenObserver: NSObjectProtocol?
  private var active = true
  private var stopped = false
  private var lastReportedFocus = false
  private var marked = NSAttributedString(string: "")
  private var markedSelection = NSRange(location: 0, length: 0)
  private let compositionLabel = DesktopScreenTextLabel(labelWithString: "")
  private let cursorView = DesktopScreenCursorView(frame: .zero)
  private let liveOverlayLayer = DesktopLiveOverlayLayer()
  private var lastLiveEscAt: CFTimeInterval = -10
  private struct CursorShapeEntry {
    let image: NSImage
    let size: CGSize
    let hotspot: CGPoint
    let scale: CGFloat
    let displayWidth: CGFloat
  }
  private var cursorPosition = CGPoint(x: 0.5, y: 0.5)
  private var cursorHotspot = CGPoint.zero
  private var cursorSize = CGSize(width: 18, height: 24)
  private var cursorShapeScale: CGFloat = 1.0
  private var cursorDisplayWidth: CGFloat = 0
  private var cursorShapes: [String: CursorShapeEntry] = [:]
  private var pointerInside = false
  private var localCursor = NSCursor.arrow
  private var lastScrollMovePoint = CGPoint(x: -1, y: -1)
  private var lastMoveSentAt: CFTimeInterval = 0
  private var lastButtonDownAt: CFTimeInterval = -10
  private var lastMoveWasReplaceable = false
  private var pendingMove: CGPoint?
  private var moveCoalesceTimer: DispatchSourceTimer?
  private var restConfirmTimer: DispatchSourceTimer?

  public override var isFlipped: Bool { true }
  public override var isOpaque: Bool { false }
  public override var acceptsFirstResponder: Bool { (controlEnabled || fullScreen) && active && !stopped }
  public override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  public override convenience init(frame: NSRect) {
    self.init(frame: frame, smooth: true)
  }

  public init(frame: NSRect, smooth: Bool) {
    super.init(frame: frame)
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor
    metalView.autoresizingMask = [.width, .height]
    metalView.frame = bounds
    addSubview(metalView)
    renderer = DesktopScreenMetalRenderer(layer: metalView.metalLayer,
      smooth: smooth,
      picture: { [weak self] size in self?.pictureSize = size; self?.positionOverlays() },
      firstFrame: { [weak self] in self?.onFirstFrame?() },
      failure: { [weak self] message in self?.onFailure?(message) })
    metalView.onDrawableSize = { [weak self] size, scale in
      self?.renderer.setDrawableTarget(size: size, scale: scale)
    }
    cursorView.image = NSCursor.arrow.image
    cursorView.imageScaling = .scaleAxesIndependently
    cursorSize = NSCursor.arrow.image.size
    cursorHotspot = NSCursor.arrow.hotSpot
    addSubview(cursorView)
    layer?.addSublayer(liveOverlayLayer)
    compositionLabel.isHidden = true
    compositionLabel.isSelectable = false
    compositionLabel.drawsBackground = true
    compositionLabel.backgroundColor = .textBackgroundColor
    compositionLabel.textColor = .textColor
    compositionLabel.font = .systemFont(ofSize: 16)
    compositionLabel.wantsLayer = true
    compositionLabel.layer?.cornerRadius = 4
    compositionLabel.layer?.masksToBounds = true
    addSubview(compositionLabel)
    setAccessibilityLabel(DesktopFullScreenText.surface())
    setAccessibilityHelp(DesktopFullScreenText.surfaceHelp())
  }
  public required init?(coder: NSCoder) { nil }
  deinit {
    moveCoalesceTimer?.cancel()
    restConfirmTimer?.cancel()
    if let dragMonitor { NSEvent.removeMonitor(dragMonitor) }
    dragReleaseTimer?.invalidate()
    if let windowObserver { NotificationCenter.default.removeObserver(windowObserver) }
    if let windowBecomeKeyObserver { NotificationCenter.default.removeObserver(windowBecomeKeyObserver) }
    if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
  }

  public override func layout() { super.layout(); positionOverlays() }
  public override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    if let windowObserver { NotificationCenter.default.removeObserver(windowObserver); self.windowObserver = nil }
    if let windowBecomeKeyObserver { NotificationCenter.default.removeObserver(windowBecomeKeyObserver); self.windowBecomeKeyObserver = nil }
    if let screenObserver { NotificationCenter.default.removeObserver(screenObserver); self.screenObserver = nil }
    if let window {
      window.acceptsMouseMovedEvents = true
      // Dragged between a 60 Hz display and a 120 Hz one, the picture follows the new display's rate.
      screenObserver = NotificationCenter.default.addObserver(forName: NSWindow.didChangeScreenNotification, object: window, queue: .main) { [weak self] _ in
        self?.updateRunning()
      }
      windowObserver = NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: window, queue: .main) { [weak self] _ in
        self?.releaseInput()
        self?.updateCursorVisibility()
        self?.notifyFocusChanged()
      }
      windowBecomeKeyObserver = NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification, object: window, queue: .main) { [weak self] _ in
        self?.updateCursorVisibility()
        self?.notifyFocusChanged()
      }
    } else { releaseInput() }
    updateRunning()
    notifyFocusChanged()
  }
  public override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let tracking { removeTrackingArea(tracking) }
    let activity: NSTrackingArea.Options = tracksPointerWhenInactive ? .activeAlways : .activeInKeyWindow
    let tracking = NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .cursorUpdate, activity, .inVisibleRect], owner: self)
    addTrackingArea(tracking); self.tracking = tracking
  }
  private func surfaceRect() -> CGRect {
    if fillsBounds {
      return bounds.width > 0 && bounds.height > 0 && pictureSize.width > 0 && pictureSize.height > 0 ? bounds : .zero
    }
    return DesktopScreenGeometry.fittedRect(picture: pictureSize, in: bounds)
  }
  private func surfacePoint(_ point: CGPoint, clamp: Bool = false) -> CGPoint? {
    if fillsBounds {
      guard bounds.width > 0, bounds.height > 0, pictureSize.width > 0, pictureSize.height > 0,
            point.x.isFinite, point.y.isFinite else { return nil }
      let x = (point.x - bounds.minX) / bounds.width, y = (point.y - bounds.minY) / bounds.height
      guard clamp || ((0...1).contains(x) && (0...1).contains(y)) else { return nil }
      return CGPoint(x: min(1, max(0, x)), y: min(1, max(0, y)))
    }
    return DesktopScreenGeometry.stagePoint(point, picture: pictureSize, bounds: bounds, clamp: clamp, topEdgeSnap: fullScreen)
  }
  public override func resetCursorRects() {
    let rect = surfaceRect()
    if !rect.isEmpty { addCursorRect(rect, cursor: controlEnabled ? localCursor : .arrow) }
  }
  public override func cursorUpdate(with event: NSEvent) {
    let inPicture = surfacePoint(convert(event.locationInWindow, from: nil)) != nil
    (canControl && inPicture ? localCursor : .arrow).set()
  }
  public override func mouseEntered(with event: NSEvent) { pointerInside = true; updateCursorVisibility() }
  public override func mouseExited(with event: NSEvent) { pointerInside = false; updateCursorVisibility() }
  public override func becomeFirstResponder() -> Bool {
    let accepted = super.becomeFirstResponder()
    notifyFocusChanged()
    return accepted
  }
  public override func resignFirstResponder() -> Bool {
    let resigned = super.resignFirstResponder()
    releaseInput()
    notifyFocusChanged()
    return resigned
  }

  public func setActive(_ value: Bool) {
    guard active != value else { return }
    active = value
    // Retain the current frame and `pictureSize` across transient hide/show transitions (such as
    // native `<select>` pickers sending a zero rect) so static remote desktops redraw immediately
    // on `setActive(true)` instead of turning black. Use `resetPresentation()` for full clears.
    if !value { releaseInput() }
    renderer.setActive(value && !stopped)
    updateRunning()
    updateCursorVisibility()
    notifyFocusChanged()
  }
  /// Updates pacing preference while keeping ProMotion `CAMetalDisplayLink` active on macOS 14+.
  public func setSmooth(_ smooth: Bool) {
    renderer.setSmooth(smooth)
  }
  public func stop() {
    cancelWindowDragReleaseTracking()
    pendingWindowDrag = false
    downEvent = nil
    downPoint = .zero
    dragTakenOver = false
    releaseInput()
    stopped = true; active = false
    metalView.onDrawableSize = nil
    renderer.stop()
    cursorShapes.removeAll(); cursorView.isHidden = true
    liveOverlayLayer.clear()
    notifyFocusChanged()
    onInput = nil
    onFirstFrame = nil
    onFailure = nil
    onExitFullScreen = nil
    onFocusChanged = nil
    onLiveBargeIn = nil
  }

  /// Updates the native 120 Hz Live vector overlay directly (zero WebView/JSBridge hop).
  public func updateLiveOverlay(_ message: [String: Any]) {
    guard !stopped else { return }
    liveOverlayLayer.frame = bounds
    liveOverlayLayer.contentsScale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
    liveOverlayLayer.setStageRect(surfaceRect())
    liveOverlayLayer.apply(message)
  }

  public func clearLiveOverlay() {
    liveOverlayLayer.clear()
  }

  private func triggerOptimisticLiveBargeIn(reason: UInt8) {
    guard liveCopilotActive else { return }
    liveOverlayLayer.optimisticBargeIn()
    onLiveBargeIn?(reason)
  }
  private func notifyFocusChanged() {
    let focused = hasControlFocus
    guard focused != lastReportedFocus else { return }
    lastReportedFocus = focused
    onFocusChanged?(focused)
  }
  public func resetPresentation() {
    releaseInput(); pictureSize = .zero
    renderer.resetPresentation()
    updateCursorVisibility()
  }
  public func receive(_ picture: DesktopScreenFrame) { renderer.receive(picture) }
  /// Low-latency steady-state path: may be called from any thread (e.g. Mach frame receiver) to
  /// enqueue into the single-slot mailbox and immediately submit a Metal draw when the GPU is free.
  public func receiveImmediate(_ picture: DesktopScreenFrame) { renderer.receiveImmediate(picture) }

  /// Freezes Metal drawable presentation and `CAMetalLayer.drawableSize` while the user holds the
  /// mouse button during a local window drag or resize, then flushes the final frame atomically on release.
  public func setPresentationFrozen(_ frozen: Bool, flushPicture: DesktopScreenFrame? = nil) {
    if frozen {
      guard !presentationFrozen else { return }
      presentationFrozen = true
      metalView.drawableSizeFrozen = true
      renderer.setFrozen(true)
    } else {
      let wasFrozen = presentationFrozen
      presentationFrozen = false
      metalView.drawableSizeFrozen = false
      if let flushPicture { renderer.receive(flushPicture) }
      renderer.setFrozen(false)
      let resizedDrawable = metalView.syncDrawableSizeNow()
      if (wasFrozen || flushPicture != nil) && !resizedDrawable {
        renderer.drawNow()
      }
      if wasFrozen { updateRunning() }
    }
  }

  /// Cursor messages are tiny metadata, independent of the decoded video frames.
  public func updateCursor(_ message: [String: Any]) {
    guard !stopped else { return }
    if message["t"] as? String == "cursor", let x = message["x"] as? Double, let y = message["y"] as? Double,
       x.isFinite, y.isFinite, (0...1).contains(x), (0...1).contains(y) {
      cursorPosition = CGPoint(x: x, y: y)
      // Position updates arrive many times a second: move the image only, on the main thread.
      return placeCursor()
    } else if message["t"] as? String == "shape", let id = message["id"] as? String {
      let msgDisplayW = (message["displayW"] as? NSNumber)?.doubleValue
      if let png = message["png"] as? String, png.utf8.count <= 1_400_000,
         let w = (message["w"] as? NSNumber)?.doubleValue,
         let h = (message["h"] as? NSNumber)?.doubleValue,
         let x = (message["hotX"] as? NSNumber)?.doubleValue,
         let y = (message["hotY"] as? NSNumber)?.doubleValue,
         w.isFinite, h.isFinite, x.isFinite, y.isFinite, w > 0, h > 0, w <= 512, h <= 512,
         let data = Data(base64Encoded: png), let decoded = Self.cursorImage(data) {
        let msgScale = (message["scale"] as? NSNumber)?.doubleValue
        let metrics = DesktopScreenGeometry.resolveCursorShapeMetrics(
          reportedSize: CGSize(width: w, height: h),
          reportedHotspot: CGPoint(x: x, y: y),
          pixelSize: decoded.pixelSize,
          scale: msgScale,
          displayWidth: msgDisplayW
        )
        if cursorShapes.count >= 64 { cursorShapes.removeAll() }
        cursorShapes[id] = CursorShapeEntry(
          image: decoded.image,
          size: metrics.size,
          hotspot: metrics.hotspot,
          scale: metrics.scale,
          displayWidth: metrics.displayWidth
        )
      }
      let entry = cursorShapes[id] ?? CursorShapeEntry(
        image: NSCursor.arrow.image,
        size: NSCursor.arrow.image.size,
        hotspot: NSCursor.arrow.hotSpot,
        scale: 1.0,
        displayWidth: cursorDisplayWidth
      )
      cursorSize = entry.size
      cursorHotspot = entry.hotspot
      cursorShapeScale = entry.scale
      if entry.displayWidth > 0 {
        cursorDisplayWidth = entry.displayWidth
      } else if let msgDisplayW, msgDisplayW.isFinite, msgDisplayW > 0 {
        cursorDisplayWidth = CGFloat(msgDisplayW)
      }
      // Compute logical size for the hardware `NSCursor`: already divided by `scale` above, and if
      // a sender emitted an unscaled oversized HiDPI cursor (e.g. 64px Windows 200% with scale=1),
      // fit it proportionally to the stage so it never renders giant on macOS Retina.
      let rect = surfaceRect()
      let stageW = rect.width > 0 ? rect.width : bounds.width
      var localScale: CGFloat = 1.0
      if entry.scale <= 1.01,
         cursorDisplayWidth > 0,
         stageW > 0,
         stageW < cursorDisplayWidth,
         max(entry.size.width, entry.size.height) > 36 {
        localScale = max(0.5, min(1.0, stageW / cursorDisplayWidth))
      }
      let localSize = CGSize(width: entry.size.width * localScale, height: entry.size.height * localScale)
      let localHotspot = CGPoint(x: entry.hotspot.x * localScale, y: entry.hotspot.y * localScale)
      let cursorImageCopy = (entry.image.copy() as? NSImage) ?? entry.image
      cursorImageCopy.size = localSize
      cursorView.image = entry.image
      localCursor = NSCursor(image: cursorImageCopy, hotSpot: localHotspot)
      if canControl, pointerInside { localCursor.set() }
      updateCursorVisibility()
      window?.invalidateCursorRects(for: self)
      if !cursorView.isHidden || !compositionLabel.isHidden {
        placeCursor()
      }
      return
    }
    positionOverlays()
  }
  private static func cursorImage(_ data: Data) -> (image: NSImage, pixelSize: CGSize)? {
    // Declared cursor dimensions do not bound PNG decompression. Check the actual header
    // before asking AppKit to allocate or draw a peer-supplied image.
    guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
          CGImageSourceGetType(source) as String? == "public.png",
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
          let width = properties[kCGImagePropertyPixelWidth as String] as? Int,
          let height = properties[kCGImagePropertyPixelHeight as String] as? Int,
          width > 0, height > 0, width <= 2048, height <= 2048, width * height <= 1_048_576,
          let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
    return (NSImage(cgImage: image, size: .zero), CGSize(width: width, height: height))
  }
  /// The display link draws only while the picture is on screen, synced to the screen the window is on.
  private func updateRunning() {
    guard !presentationFrozen else { return }
    let screen = window?.screen
    let number = screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
    let refreshRate = max(30, min(240, screen?.maximumFramesPerSecond ?? 60))
    renderer.setRunning(window != nil && active && !stopped, display: number.map { CGDirectDisplayID($0.uint32Value) }, refreshRate: refreshRate)
  }
  private func cursorPoint() -> CGPoint {
    let rect = surfaceRect()
    return CGPoint(x: rect.minX + cursorPosition.x * rect.width, y: rect.minY + cursorPosition.y * rect.height)
  }
  private func renderedCursorGeometry() -> (size: CGSize, hotspot: CGPoint) {
    let rect = surfaceRect()
    let scale = DesktopScreenGeometry.viewOnlyCursorScale(
      logicalSize: cursorSize,
      displayWidth: cursorDisplayWidth,
      pictureWidth: pictureSize.width,
      stageWidth: rect.width,
      shapeScale: cursorShapeScale
    )
    return (
      size: CGSize(width: cursorSize.width * scale, height: cursorSize.height * scale),
      hotspot: CGPoint(x: cursorHotspot.x * scale, y: cursorHotspot.y * scale)
    )
  }
  private func placeCursor() {
    guard !cursorView.isHidden || !compositionLabel.isHidden else { return }
    let point = cursorPoint()
    if !cursorView.isHidden {
      let geom = renderedCursorGeometry()
      cursorView.frame = CGRect(
        origin: CGPoint(x: point.x - geom.hotspot.x, y: point.y - geom.hotspot.y),
        size: geom.size
      )
    }
    if !compositionLabel.isHidden { positionOverlays() }
  }
  private func positionOverlays() {
    let point = cursorPoint()
    let geom = renderedCursorGeometry()
    liveOverlayLayer.frame = bounds
    liveOverlayLayer.contentsScale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
    liveOverlayLayer.setStageRect(surfaceRect())
    cursorView.frame = CGRect(
      origin: CGPoint(x: point.x - geom.hotspot.x, y: point.y - geom.hotspot.y),
      size: geom.size
    )
    compositionLabel.sizeToFit()
    let width = min(max(24, compositionLabel.frame.width + 10), max(24, bounds.width - 16))
    compositionLabel.frame = CGRect(x: max(8, min(point.x, bounds.maxX - width - 8)), y: max(8, min(point.y + geom.size.height + 6, bounds.maxY - 32)), width: width, height: 26)
    updateCursorVisibility()
    inputContext?.invalidateCharacterCoordinates()
    window?.invalidateCursorRects(for: self)
  }
  private func updateCursorVisibility() { cursorView.isHidden = fillsBounds || !active || stopped || pictureSize == .zero || (canControl && pointerInside) }
  private var canControl: Bool { controlEnabled && active && !stopped && (window?.isKeyWindow == true || fillsBounds) }
  private func activateWindowIfNeeded() {
    guard fillsBounds, controlEnabled, active, !stopped, let window else { return }
    if !NSApp.isActive { NSApp.activate(ignoringOtherApps: true) }
    if !window.isKeyWindow { window.makeKeyAndOrderFront(nil) }
    if window.firstResponder !== self { window.makeFirstResponder(self) }
  }
  private func cancelPendingMove() {
    pendingMove = nil
    moveCoalesceTimer?.cancel()
    moveCoalesceTimer = nil
    restConfirmTimer?.cancel()
    restConfirmTimer = nil
  }
  /// Confirms the final resting pointer/drag coordinate on the reliable `"input"` lane once motion
  /// pauses for 80 ms so a dropped final lossy `"pointer"` packet never leaves a drag or hover short.
  private func scheduleRestConfirm(delay: TimeInterval = 0.08) {
    guard restConfirmTimer == nil else { return }
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + delay)
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      self.restConfirmTimer?.cancel()
      self.restConfirmTimer = nil
      guard self.canControl, self.lastMoveWasReplaceable else { return }
      let elapsed = CACurrentMediaTime() - self.lastMoveSentAt
      if elapsed < 0.075 {
        self.scheduleRestConfirm(delay: max(0.005, 0.08 - elapsed))
        return
      }
      self.lastMoveWasReplaceable = false
      self.deliverMove(self.cursorPosition, replaceable: false)
    }
    timer.resume()
    restConfirmTimer = timer
  }
  private func deliverMove(_ point: CGPoint, replaceable: Bool) {
    renderer.noteInteraction()
    lastMoveWasReplaceable = replaceable
    if replaceable {
      scheduleRestConfirm()
    } else {
      restConfirmTimer?.cancel()
      restConfirmTimer = nil
    }
    if let onMove {
      onMove(Double(point.x), Double(point.y), replaceable)
    } else {
      onInput?(["t": "move", "x": Double(point.x), "y": Double(point.y)], replaceable)
    }
  }
  private func emitMove(_ point: CGPoint, replaceable: Bool) {
    cursorPosition = point
    let now = CACurrentMediaTime()
    // Initial 40 ms after mouseDown stays on reliable `input` so click placement never races `down`;
    // sustained drags (>= 40 ms) route intermediate moves to lossy `pointer` to avoid SCTP HoL stalls.
    let sustainedDrag = !heldButtons.isEmpty && (now - lastButtonDownAt >= 0.04)
    let laneReplaceable = replaceable && (heldButtons.isEmpty || sustainedDrag)
    if !replaceable {
      // Explicit placement move before a button press/release: bypass coalescer to preserve strict ordering.
      cancelPendingMove()
      lastMoveSentAt = now
      deliverMove(point, replaceable: false)
      return
    }
    // Leading-edge immediate send + 2 ms coalescing (~500 Hz cap) for BOTH hover (`pointer`) and
    // drag (`input`/`pointer`) prevents high-DPI/1000 Hz mice from flooding Electron's main thread
    // while cutting sustained drag/hover midpoint latency in half with 0 ms first-pixel latency.
    if now - lastMoveSentAt >= 0.002 {
      cancelPendingMove()
      lastMoveSentAt = now
      deliverMove(point, replaceable: laneReplaceable)
      return
    }
    pendingMove = point
    if moveCoalesceTimer == nil {
      let remaining = max(0.0005, 0.002 - (now - lastMoveSentAt))
      let timer = DispatchSource.makeTimerSource(queue: .main)
      timer.schedule(deadline: .now() + remaining)
      timer.setEventHandler { [weak self] in
        guard let self else { return }
        self.moveCoalesceTimer?.cancel()
        self.moveCoalesceTimer = nil
        guard self.canControl, let latest = self.pendingMove else {
          self.pendingMove = nil
          return
        }
        self.pendingMove = nil
        let firedAt = CACurrentMediaTime()
        self.lastMoveSentAt = firedAt
        let sustained = !self.heldButtons.isEmpty && (firedAt - self.lastButtonDownAt >= 0.04)
        self.deliverMove(latest, replaceable: self.heldButtons.isEmpty || sustained)
      }
      timer.resume()
      moveCoalesceTimer = timer
    }
  }
  private func move(_ event: NSEvent, clamp: Bool = false, replaceable: Bool = true) -> Bool {
    guard canControl, let point = surfacePoint(convert(event.locationInWindow, from: nil), clamp: clamp) else { return false }
    emitMove(point, replaceable: replaceable)
    return true
  }
  public override func mouseMoved(with event: NSEvent) {
    let local = convert(event.locationInWindow, from: nil)
    let exactPoint = surfacePoint(local, clamp: false)
    let inPicture = exactPoint != nil
    let shouldClamp = bounds.contains(local) || pointerInside
    pointerInside = inPicture
    updateCursorVisibility()
    guard window?.isKeyWindow == true || tracksPointerWhenInactive else { return }
    guard canControl else { return }
    guard let point = exactPoint ?? (shouldClamp ? surfacePoint(local, clamp: true) : nil) else { return }
    emitMove(point, replaceable: true)
  }
  public override func mouseDragged(with event: NSEvent) {
    if pendingWindowDrag, let savedDown = downEvent {
      let local = convert(event.locationInWindow, from: nil)
      if hypot(local.x - downPoint.x, local.y - downPoint.y) >= 2.0 {
        pendingWindowDrag = false
        dragTakenOver = true
        downEvent = nil
        // `NSWindow.performDrag(with:)` hands window movement to WindowServer (`SkyLight`) and
        // returns immediately while the mouse button is STILL held down! Track real mouse-button
        // release so `onWindowDragEnded` never fires until the user actually lets go.
        beginWindowDragReleaseTracking()
        onWindowDragStarted?()
        window?.performDrag(with: savedDown)
      }
      return
    }
    guard heldButtons.contains("left") else { return }
    _ = move(event, clamp: true)
  }

  private func beginWindowDragReleaseTracking() {
    cancelWindowDragReleaseTracking()
    dragMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseUp]) { [weak self] ev in
      self?.finishWindowDragIfActive()
      return ev
    }
    let timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
      guard let self else { return }
      if NSEvent.pressedMouseButtons & 1 == 0 {
        self.finishWindowDragIfActive()
      }
    }
    RunLoop.main.add(timer, forMode: .common)
    dragReleaseTimer = timer
  }

  private func finishWindowDragIfActive() {
    let wasDragging = dragTakenOver || dragReleaseTimer != nil || dragMonitor != nil
    cancelWindowDragReleaseTracking()
    dragTakenOver = false
    if wasDragging {
      onWindowDragEnded?()
    }
  }

  private func cancelWindowDragReleaseTracking() {
    if let dragMonitor {
      NSEvent.removeMonitor(dragMonitor)
      self.dragMonitor = nil
    }
    dragReleaseTimer?.invalidate()
    dragReleaseTimer = nil
  }
  public override func rightMouseDragged(with event: NSEvent) { if heldButtons.contains("right") { _ = move(event, clamp: true) } }
  private func button(_ name: String, down: Bool, event: NSEvent) {
    renderer.noteInteraction()
    if down {
      activateWindowIfNeeded()
      // Placement must share the reliable lane with the click. Separate data channels have
      // no cross-channel ordering, even when this callback sends the move first.
      guard move(event, replaceable: false) else { return }
      window?.makeFirstResponder(self)
      heldButtons.insert(name)
      lastButtonDownAt = CACurrentMediaTime()
    } else {
      guard heldButtons.remove(name) != nil else { return }
      _ = move(event, clamp: true, replaceable: false)
    }
    onInput?([
      "t": down ? "down" : "up",
      "b": name,
      "n": min(3, max(1, event.clickCount)),
      "m": DesktopScreenInput.modifiers(event.modifierFlags),
      "x": Double(cursorPosition.x),
      "y": Double(cursorPosition.y),
    ], false)
  }
  public override func mouseDown(with event: NSEvent) {
    onPointerDown?()
    triggerOptimisticLiveBargeIn(reason: NativeLiveBargeInReason.touchOrMouse.rawValue)
    activateWindowIfNeeded()
    if onLocalMouseDown?(event) == true {
      pendingWindowDrag = false
      downEvent = nil
      dragTakenOver = false
      return
    }
    downEvent = event
    downPoint = convert(event.locationInWindow, from: nil)
    dragTakenOver = false
    if event.clickCount == 1, shouldDragWindow?(event) == true {
      pendingWindowDrag = true
      return
    }
    pendingWindowDrag = false
    if fullScreen, !controlEnabled, active, !stopped {
      window?.makeFirstResponder(self)
      return
    }
    button("left", down: true, event: event)
  }
  public override func mouseUp(with event: NSEvent) {
    if pendingWindowDrag, let savedDown = downEvent {
      pendingWindowDrag = false
      downEvent = nil
      downPoint = .zero
      dragTakenOver = false
      button("left", down: true, event: savedDown)
      button("left", down: false, event: event)
      return
    }
    let wasTakenOver = dragTakenOver
    pendingWindowDrag = false
    downEvent = nil
    downPoint = .zero
    if wasTakenOver {
      finishWindowDragIfActive()
      return
    }
    button("left", down: false, event: event)
  }
  public override func rightMouseDown(with event: NSEvent) {
    onPointerDown?()
    triggerOptimisticLiveBargeIn(reason: NativeLiveBargeInReason.touchOrMouse.rawValue)
    activateWindowIfNeeded()
    button("right", down: true, event: event)
  }
  public override func rightMouseUp(with event: NSEvent) { button("right", down: false, event: event) }
  // The middle button only for a helper that knows it: an older one reads any other name as the left.
  public override func otherMouseDown(with event: NSEvent) { if physicalKeys, event.buttonNumber == 2 { activateWindowIfNeeded(); button("middle", down: true, event: event) } }
  public override func otherMouseUp(with event: NSEvent) { if event.buttonNumber == 2 { button("middle", down: false, event: event) } }
  public override func otherMouseDragged(with event: NSEvent) { if heldButtons.contains("middle") { _ = move(event, clamp: true) } }
  public override func scrollWheel(with event: NSEvent) {
    guard canControl, let point = surfacePoint(convert(event.locationInWindow, from: nil), clamp: true) else { return }
    if liveCopilotActive, abs(event.scrollingDeltaX) >= 2 || abs(event.scrollingDeltaY) >= 2 {
      triggerOptimisticLiveBargeIn(reason: NativeLiveBargeInReason.touchOrMouse.rawValue)
    }
    let continuous = event.hasPreciseScrollingDeltas
    let cg = event.cgEvent
    let phase: Int = cg.map { Int($0.getIntegerValueField(.scrollWheelEventScrollPhase)) } ?? {
      if event.phase.contains(.began) { return 1 }
      if event.phase.contains(.changed) { return 2 }
      if event.phase.contains(.ended) { return 4 }
      if event.phase.contains(.cancelled) { return 8 }
      if event.phase.contains(.mayBegin) { return 128 }
      return 0
    }()
    let momentum: Int = cg.map { Int($0.getIntegerValueField(.scrollWheelEventMomentumPhase)) } ?? {
      if event.momentumPhase.contains(.began) { return 1 }
      if event.momentumPhase.contains(.changed) { return 2 }
      if event.momentumPhase.contains(.ended) || event.momentumPhase.contains(.cancelled) { return 3 }
      return 0
    }()
    let isMidStream = continuous && ((event.phase == .changed && event.momentumPhase.isEmpty) || (event.phase.isEmpty && event.momentumPhase == .changed))
    if hypot(point.x - lastScrollMovePoint.x, point.y - lastScrollMovePoint.y) > 0.0004 || !isMidStream {
      cancelPendingMove()
      lastScrollMovePoint = point
      cursorPosition = point
      lastMoveSentAt = CACurrentMediaTime()
      deliverMove(point, replaceable: isMidStream && heldButtons.isEmpty)
    }
    let scale = continuous ? 1.0 : 12.0
    let dx = Double(event.scrollingDeltaX) * scale
    let dy = Double(event.scrollingDeltaY) * scale
    if abs(dx) < 0.0001 && abs(dy) < 0.0001 && phase == 0 && momentum == 0 { return }
    renderer.noteInteraction()
    onInput?([
      "t": "scroll",
      "dx": dx,
      "dy": dy,
      "x": Double(point.x),
      "y": Double(point.y),
      "c": continuous,
      "p": phase,
      "mp": momentum,
      "m": DesktopScreenInput.modifiers(event.modifierFlags),
    ], isMidStream)
  }
  public func releaseHeldInputs() {
    releaseInput()
  }
  private func releaseInput() {
    cancelPendingMove()
    lastScrollMovePoint = CGPoint(x: -1, y: -1)
    pendingWindowDrag = false
    downEvent = nil
    downPoint = .zero
    if dragTakenOver || dragReleaseTimer != nil || dragMonitor != nil {
      finishWindowDragIfActive()
    }
    for button in heldButtons.sorted() { onInput?(["t": "up", "b": button, "n": 1, "m": [String]()], false) }
    heldButtons.removeAll()
    for key in pressedKeys.union(pressedModifiers).sorted() {
      if let code = PhysicalKeys.codes[key] { onInput?(["t": "keyup", "c": code], false) }
    }
    pressedKeys.removeAll(); pressedModifiers.removeAll()
    inputContext?.discardMarkedText(); unmarkText()
  }
  private static func isFullScreenShortcut(_ event: NSEvent) -> Bool {
    let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
    return flags.contains([.command, .control])
      && !flags.contains(.option)
      && (event.keyCode == 3 || event.charactersIgnoringModifiers?.lowercased() == "f")
  }
  private func sendKey(_ event: NSEvent) -> Bool {
    renderer.noteInteraction()
    if physicalKeys { return sendHeldKey(event, releaseNow: false) }
    guard canControl, let key = DesktopScreenInput.key(code: event.keyCode, characters: event.charactersIgnoringModifiers) else { return false }
    onInput?(["t": "key", "k": key, "m": DesktopScreenInput.modifiers(event.modifierFlags)], false)
    return true
  }
  public override func performKeyEquivalent(with event: NSEvent) -> Bool {
    if let localKeyEquivalent, window?.firstResponder === self, localKeyEquivalent(event) { return true }
    // ⌃⌘F stays with this Mac so full screen can always be left even while remote keys are captured.
    if Self.isFullScreenShortcut(event) {
      releaseInput()
      if let onExitFullScreen, fullScreen || window == nil || window?.styleMask.contains(.fullScreen) == true {
        onExitFullScreen()
        return true
      }
      return super.performKeyEquivalent(with: event)
    }
    if fullScreen, !controlEnabled, event.keyCode == 53, let onExitFullScreen {
      onExitFullScreen()
      return true
    }
    if window?.firstResponder === self, canControl, !hasMarkedText(),
       event.modifierFlags.contains(.command) || event.modifierFlags.contains(.control) || (physicalKeys && event.modifierFlags.contains(.option)) {
      let releaseNow = event.modifierFlags.contains(.command) || event.modifierFlags.contains(.control)
      return physicalKeys ? sendHeldKey(event, releaseNow: releaseNow) : sendKey(event)
    }
    return super.performKeyEquivalent(with: event)
  }
  public override func keyDown(with event: NSEvent) {
    if liveCopilotActive {
      if event.keyCode == 53 && !event.isARepeat {
        let now = CACurrentMediaTime()
        let isDoubleEsc = (now - lastLiveEscAt) <= 0.35
        lastLiveEscAt = now
        triggerOptimisticLiveBargeIn(reason: isDoubleEsc ? NativeLiveBargeInReason.emergencyStop.rawValue : NativeLiveBargeInReason.keyboard.rawValue)
      } else {
        triggerOptimisticLiveBargeIn(reason: NativeLiveBargeInReason.keyboard.rawValue)
      }
    }
    if Self.isFullScreenShortcut(event) {
      releaseInput()
      if let onExitFullScreen, fullScreen || window == nil || window?.styleMask.contains(.fullScreen) == true {
        onExitFullScreen()
      }
      return
    }
    if fullScreen, !controlEnabled, event.keyCode == 53 {
      onExitFullScreen?()
      return
    }
    guard canControl else { return }
    if !hasMarkedText(),
       DesktopScreenInput.isNamedKey(event.keyCode)
        || event.modifierFlags.contains(.command)
        || event.modifierFlags.contains(.control)
        || (physicalKeys && (event.modifierFlags.contains(.option) || event.keyCode == 49)) {
      if sendKey(event) { return }
    }
    interpretKeyEvents([event])
  }
  public override func cancelOperation(_ sender: Any?) {
    if fullScreen, !controlEnabled {
      onExitFullScreen?()
      return
    }
    super.cancelOperation(sender)
  }
  /// Ensures any active OS modifier flags (e.g. Command held before focus or ahead of AppKit's
  /// queued `flagsChanged` during a `CGEventTap` shortcut) are pressed on the remote host BEFORE
  /// the chorded key goes down.
  public func syncPhysicalModifiers(_ flags: CGEventFlags) {
    guard physicalKeys, canControl else { return }
    let current = PhysicalKeys.flags(of: pressedModifiers)
    let pairs: [(CGEventFlags, UInt16)] = [
      (.maskCommand, 55),
      (.maskControl, 59),
      (.maskAlternate, 58),
      (.maskShift, 56),
    ]
    for (flag, defaultKeyCode) in pairs where flags.contains(flag) && !current.contains(flag) {
      guard let code = PhysicalKeys.codes[defaultKeyCode] else { continue }
      pressedModifiers.insert(defaultKeyCode)
      onInput?(["t": "keydown", "c": code], false)
    }
  }
  private static func companionModifierKey(_ keyCode: UInt16) -> UInt16? {
    switch keyCode {
    case 55: return 54
    case 54: return 55
    case 56: return 60
    case 60: return 56
    case 58: return 61
    case 61: return 58
    case 59: return 62
    case 62: return 59
    default: return nil
    }
  }
  /// A key held down on the remote computer by its position (W3C code), until its keyUp here.
  /// `releaseNow`: AppKit may send no keyUp for a ⌘ or ⌃ shortcut, so that key goes down and up at
  /// once; the modifier itself stays held as a modifier key (`flagsChanged`).
  private func sendHeldKey(_ event: NSEvent, releaseNow: Bool) -> Bool {
    guard canControl, let code = PhysicalKeys.codes[event.keyCode], PhysicalKeys.modifier(event.keyCode) == nil else { return false }
    syncPhysicalModifiers(CGEventFlags(rawValue: UInt64(event.modifierFlags.rawValue)))
    onInput?(["t": "keydown", "c": code, "r": event.isARepeat], false)
    if releaseNow { onInput?(["t": "keyup", "c": code], false) } else { pressedKeys.insert(event.keyCode) }
    return true
  }
  public override func flagsChanged(with event: NSEvent) {
    guard physicalKeys, canControl, let code = PhysicalKeys.codes[event.keyCode], let flag = PhysicalKeys.modifier(event.keyCode) else {
      return super.flagsChanged(with: event)
    }
    let stillSet = CGEventFlags(rawValue: UInt64(event.modifierFlags.rawValue)).contains(flag)
    if !stillSet {
      // Flag is fully cleared by OS: release both left/right keys matching this flag if tracked.
      let matching = pressedModifiers.filter { PhysicalKeys.modifier($0) == flag }.sorted()
      guard !matching.isEmpty else { return }
      for modKey in matching {
        pressedModifiers.remove(modKey)
        if let modCode = PhysicalKeys.codes[modKey] {
          onInput?(["t": "keyup", "c": modCode], false)
        }
      }
      return
    }
    if !pressedModifiers.contains(event.keyCode) {
      pressedModifiers.insert(event.keyCode)
      onInput?(["t": "keydown", "c": code], false)
      return
    }
    // Flag is still set while `event.keyCode` is already tracked: it is a keyup ONLY if the
    // opposite-side modifier key is holding the flag; otherwise it's a duplicate/pre-synced down.
    if let other = Self.companionModifierKey(event.keyCode), pressedModifiers.contains(other) {
      pressedModifiers.remove(event.keyCode)
      onInput?(["t": "keyup", "c": code], false)
    }
  }
  public override func keyUp(with event: NSEvent) {
    guard pressedKeys.remove(event.keyCode) != nil, let code = PhysicalKeys.codes[event.keyCode] else { return }
    onInput?(["t": "keyup", "c": code], false)
  }
  public func insertText(_ string: Any, replacementRange: NSRange) {
    guard canControl else { return }
    let text = (string as? NSAttributedString)?.string ?? (string as? String) ?? ""
    unmarkText()
    for command in DesktopScreenInput.textCommands(text) { onInput?(command, false) }
  }
  public func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
    guard canControl else { return }
    marked = (string as? NSAttributedString) ?? NSAttributedString(string: (string as? String) ?? "")
    markedSelection = NSIntersectionRange(selectedRange, NSRange(location: 0, length: marked.length))
    compositionLabel.attributedStringValue = marked
    compositionLabel.isHidden = marked.length == 0
    positionOverlays()
  }
  public func unmarkText() { marked = NSAttributedString(string: ""); markedSelection = NSRange(location: 0, length: 0); compositionLabel.isHidden = true }
  public func selectedRange() -> NSRange { markedSelection }
  public func markedRange() -> NSRange { marked.length == 0 ? NSRange(location: NSNotFound, length: 0) : NSRange(location: 0, length: marked.length) }
  public func hasMarkedText() -> Bool { marked.length > 0 }
  public func validAttributesForMarkedText() -> [NSAttributedString.Key] { [.underlineStyle, .markedClauseSegment, .languageIdentifier] }
  public func attributedSubstring(forProposedRange range: NSRange, actualRange: NSRangePointer?) -> NSAttributedString? {
    guard range.location != NSNotFound, marked.length > 0 else { return nil }
    let overlap = NSIntersectionRange(range, NSRange(location: 0, length: marked.length))
    actualRange?.pointee = overlap
    return marked.attributedSubstring(from: overlap)
  }
  public func characterIndex(for point: NSPoint) -> Int { markedSelection.location }
  public func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
    actualRange?.pointee = markedRange()
    guard let window else { return .zero }
    return window.convertToScreen(convert(compositionLabel.frame, to: nil))
  }
  public override func doCommand(by selector: Selector) {
    guard canControl else { return }
    let names: [String: String] = ["insertNewline:": "return", "insertTab:": "tab", "insertBacktab:": "tab", "deleteBackward:": "backspace", "deleteForward:": "delete", "cancelOperation:": "escape", "moveLeft:": "left", "moveRight:": "right", "moveUp:": "up", "moveDown:": "down", "moveToBeginningOfDocument:": "home", "moveToEndOfDocument:": "end", "pageUp:": "pageup", "pageDown:": "pagedown"]
    guard let key = names[NSStringFromSelector(selector)] else { return }
    onInput?(["t": "key", "k": key, "m": NSStringFromSelector(selector) == "insertBacktab:" ? ["shift"] : []], false)
  }
}

/// Layer-backed so the renderer can draw into its CAMetalLayer from the display link's thread.
private final class DesktopScreenMetalView: NSView {
  let metalLayer = CAMetalLayer()
  var drawableSizeFrozen = false
  var onDrawableSize: ((CGSize, CGFloat) -> Void)?
  private var lastReportedSize = CGSize.zero
  private var lastReportedScale: CGFloat = 0
  override init(frame: NSRect) { super.init(frame: frame); wantsLayer = true }
  required init?(coder: NSCoder) { nil }
  override func makeBackingLayer() -> CALayer { metalLayer }
  override var isOpaque: Bool { metalLayer.isOpaque }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
  override func layout() { super.layout(); _ = updateDrawableSize() }
  override func setFrameSize(_ newSize: NSSize) { super.setFrameSize(newSize); _ = updateDrawableSize() }
  override func viewDidChangeBackingProperties() { super.viewDidChangeBackingProperties(); _ = updateDrawableSize() }
  @discardableResult
  func syncDrawableSizeNow() -> Bool { updateDrawableSize() }
  @discardableResult
  private func updateDrawableSize() -> Bool {
    guard !drawableSizeFrozen else { return false }
    let rawScale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
    let scale = rawScale.isFinite && rawScale > 0 ? min(4, max(1, rawScale)) : 2
    let rawW = bounds.width.isFinite ? (bounds.width * scale).rounded() : 1
    let rawH = bounds.height.isFinite ? (bounds.height * scale).rounded() : 1
    let size = CGSize(width: min(16384, max(1, rawW)), height: min(16384, max(1, rawH)))
    guard lastReportedSize != size || lastReportedScale != scale else { return false }
    lastReportedSize = size
    lastReportedScale = scale
    onDrawableSize?(size, scale)
    return true
  }
}
private final class DesktopScreenCursorView: NSImageView {
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}
private final class DesktopScreenTextLabel: NSTextField {
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// Bounded micro-jitter playout queue.
///
/// Interactive and low-latency modes use strict depth 1 (newest-frame mailbox, identical to iOS
/// `ScreenMetalView`) so mouse drags, scrolling, and typing never sit behind stale queued frames.
/// Passive `smooth` mode caps at 2 frames (`<= 24 ms`) to absorb minor VSync drift without lag.
internal struct DesktopPlayoutQueue<Frame> {
  static var latestMaxDepth: Int { 1 }
  static var interactiveMaxDepth: Int { 1 }
  static var passiveMaxDepth: Int { 2 }
  static var maxFrameAgeSeconds: Double { 0.024 }

  enum DepthMode {
    case latest
    case interactive
    case passive

    var limit: Int {
      switch self {
      case .latest: return DesktopPlayoutQueue.latestMaxDepth
      case .interactive: return DesktopPlayoutQueue.interactiveMaxDepth
      case .passive: return DesktopPlayoutQueue.passiveMaxDepth
      }
    }
  }

  private var items: [(frame: Frame, enqueuedAt: Double)] = []
  private(set) var droppedCount: UInt64 = 0

  var count: Int { items.count }
  var isEmpty: Bool { items.isEmpty }

  /// Appends `frame`, pruning expired queued entries and evicting oldest frames past the active
  /// depth cap (`latest = 1` when low-latency/immediate, `interactive = 2`, `passive = 3`).
  /// Returns evicted frames so the caller can release buffers outside any lock.
  mutating func enqueue(_ frame: Frame, at now: Double, mode: DepthMode) -> [Frame] {
    var evicted: [Frame] = []
    let limit = mode.limit
    while let first = items.first, now - first.enqueuedAt > Self.maxFrameAgeSeconds {
      evicted.append(items.removeFirst().frame)
      droppedCount &+= 1
    }
    items.append((frame: frame, enqueuedAt: now))
    while items.count > limit {
      evicted.append(items.removeFirst().frame)
      droppedCount &+= 1
    }
    return evicted
  }

  /// Pops the oldest non-expired frame (always preserving the sole newest frame even if aged).
  /// Returns evicted expired frames for lock-free release.
  mutating func dequeueNext(at now: Double) -> (frame: Frame?, evicted: [Frame]) {
    var evicted: [Frame] = []
    while items.count > 1, let first = items.first, now - first.enqueuedAt > Self.maxFrameAgeSeconds {
      evicted.append(items.removeFirst().frame)
      droppedCount &+= 1
    }
    guard !items.isEmpty else { return (nil, evicted) }
    return (items.removeFirst().frame, evicted)
  }

  mutating func drainAll() -> [Frame] {
    guard !items.isEmpty else { return [] }
    let all = items.map(\.frame)
    items.removeAll(keepingCapacity: true)
    return all
  }
}

/// Tracks smoothed incoming video cadence and maps it onto a stable `CAMetalDisplayLink`
/// preferred refresh rate so a 144 Hz VRR display locks cleanly to `120 Hz` (eliminating the
/// 144:120 6:5 polling beat while remaining an exact 2:1 integer multiple of 60 fps).
///
/// Never down-locks `>= 120 Hz` displays to `60 Hz` based on event-driven VFR ScreenCaptureKit
/// arrival intervals (typing, cursor blinks, or slow UI updates would otherwise trap ProMotion
/// at 60 Hz when fast 120 fps scrolling resumes). Only unlocks `> 120 Hz` (e.g. 144 Hz) when
/// sustained `> 125 fps` arrivals are observed for `dwellSeconds`.
internal struct DesktopDisplayCadenceTracker {
  static let dwellSeconds: Double = 1.5
  private var lastArrivalAt: Double = 0
  private var ewmaInterval: Double = 0
  private var sampleCount: Int = 0
  private var candidateHz: Float = 0
  private var candidateSince: Double = 0
  private(set) var lockedHz: Float = 0

  static func initialPreferredHz(forDisplayRefreshRate refreshRate: Int) -> Float {
    let maxHz = Float(max(30, min(240, refreshRate)))
    // Remote streams cap at 120 fps unless >125 fps is observed; start at <=120 Hz so 144 Hz VRR
    // displays lock cleanly to 120 Hz from frame 1 (exact 2:1 for 60 fps, 1:1 for 120 fps).
    return min(120, maxHz)
  }

  static func targetPreferredHz(forSourceFps fps: Double, displayRefreshRate: Int) -> Float {
    let maxHz = Float(max(30, min(240, displayRefreshRate)))
    if fps > 125 {
      return maxHz
    }
    return min(120, maxHz)
  }

  mutating func reset() {
    lastArrivalAt = 0
    ewmaInterval = 0
    sampleCount = 0
    candidateHz = 0
    candidateSince = 0
    lockedHz = 0
  }

  /// Records a decoded frame arrival timestamp and returns a new preferred Hz only when the
  /// measured cadence tier has remained stable for `dwellSeconds` and differs from `lockedHz`.
  mutating func recordArrival(at now: Double, displayRefreshRate: Int) -> Float? {
    defer { lastArrivalAt = now }
    guard lastArrivalAt > 0 else { return nil }
    let dt = now - lastArrivalAt
    // Ignore sub-millisecond burst back-to-backs and >50 ms still-desktop gaps so EWMA tracks true stream cadence.
    guard dt >= 0.004 && dt <= 0.050 else { return nil }
    if ewmaInterval == 0 {
      ewmaInterval = dt
    } else {
      ewmaInterval = ewmaInterval * 0.90 + dt * 0.10
    }
    sampleCount += 1
    guard sampleCount >= 12, ewmaInterval > 0 else { return nil }
    let desired = Self.targetPreferredHz(forSourceFps: 1.0 / ewmaInterval, displayRefreshRate: displayRefreshRate)
    let active = lockedHz > 0 ? lockedHz : Self.initialPreferredHz(forDisplayRefreshRate: displayRefreshRate)
    if desired == active {
      candidateHz = 0
      candidateSince = 0
      if lockedHz == 0 { lockedHz = active }
      return nil
    }
    if candidateHz != desired {
      candidateHz = desired
      candidateSince = now
      return nil
    }
    guard now - candidateSince >= Self.dwellSeconds else { return nil }
    lockedHz = desired
    candidateHz = 0
    candidateSince = 0
    return desired
  }
}

/// Draws on the display link's own thread, as the phone does: a busy main thread (the page,
/// cursor and status updates) can no longer hold back the next frame. Incoming frames flow through
/// a bounded adaptive micro-jitter FIFO; the pixel buffer is retained until the GPU has finished with it.
private final class DesktopScreenMetalRenderer: DesktopScreenFrameSink {
  private typealias Picture = DesktopScreenFrame
  private let layer: CAMetalLayer
  private var onPicture: ((CGSize) -> Void)?
  private var onFirstFrame: (() -> Void)?
  private var onFailure: ((String) -> Void)?
  /// Guards everything below it up to `failureReported`: the decoder, the main thread, the
  /// display link and the GPU's completion handlers all touch it.
  private let lock = NSLock()
  /// Serializes `CVMetalTextureCache` creation and flush between `draw()` and `stop()`.
  private let cacheLock = NSLock()
  private var playoutQueue = DesktopPlayoutQueue<Picture>()
  private var cadenceTracker = DesktopDisplayCadenceTracker()
  private var appliedPreferredHz: Float = 0
  private var lastInteractionAt: CFTimeInterval = -10
  private var current: Picture?
  private var surfaceActive = true
  private var stopped = false
  private var running = false
  private var received: UInt64 = 0
  private var presentedCount: UInt64 = 0
  private var generation: UInt64 = 0
  private var changes: UInt64 = 0
  private var drawn: UInt64 = 0
  private var clearRequested = false
  private var reportedSize = CGSize.zero
  private var reportedFirst = false
  private var failureReported = false
  private var fillsBounds = false
  private var frozen = false
  private var targetDrawableSize = CGSize(width: 1, height: 1)
  private var targetContentsScale: CGFloat = 2
  private var framesSinceCacheFlush = 0
  private var skippedDeadlines = 0
  private let timingLock = NSLock()
  private var gpuSeconds = 0.0005
  // Triple-buffered swapchain (`maximumDrawableCount = 3`) paired with 2 in-flight GPU slots
  // (matching iOS `ScreenMetalView`) prevents drawable starvation while capping GPU pipeline depth.
  private let inFlight = DispatchSemaphore(value: 2)
  private var link: CVDisplayLink?
  private var legacyLinkStopped = false
  private var metalLinkStorage: AnyObject?
  private var metalDriverStorage: AnyObject?
  private var renderThreadStorage: AnyObject?
  private var metalLinkStopped = false
  private var metalLinkPaused = true
  private var lastMetalDrawAt: CFTimeInterval = 0
  private static let metalIdlePauseSeconds: CFTimeInterval = 4.0
  private var metalLinkEnabled = false
  private var smoothMode = false
  private var lastRefreshRate = 120
  private var queue: MTLCommandQueue?
  private var pipeline: MTLRenderPipelineState?
  private var pipelineBGRA: MTLRenderPipelineState?
  private var cache: CVMetalTextureCache?
  var receivedFrameCount: UInt64 { lock.lock(); defer { lock.unlock() }; return received }
  var presentedFrameCount: UInt64 { lock.lock(); defer { lock.unlock() }; return presentedCount }
  var hasRetainedFrame: Bool { lock.lock(); defer { lock.unlock() }; return current != nil || !playoutQueue.isEmpty }

  init(layer: CAMetalLayer, smooth: Bool = true, picture: @escaping (CGSize) -> Void, firstFrame: @escaping () -> Void, failure: @escaping (String) -> Void) {
    self.layer = layer; onPicture = picture; onFirstFrame = firstFrame; onFailure = failure
    self.smoothMode = smooth
    layer.device = MTLCreateSystemDefaultDevice()
    layer.pixelFormat = .bgra8Unorm
    layer.framebufferOnly = true
    // Triple-buffered swapchain prevents drawable starvation during 120/144 Hz ProMotion bursts.
    layer.maximumDrawableCount = 3
    layer.presentsWithTransaction = false
    layer.colorspace = CGColorSpace(name: CGColorSpace.sRGB)
    layer.isOpaque = false
    layer.backgroundColor = NSColor.clear.cgColor
    guard let device = layer.device, let queue = device.makeCommandQueue() else { fail("这台 Mac 无法使用 Metal 显示远程桌面"); return }
    self.queue = queue
    guard CVMetalTextureCacheCreate(nil, nil, device, nil, &cache) == kCVReturnSuccess else { fail("原生屏幕纹理缓存初始化失败"); return }
    do {
      let library = try device.makeLibrary(source: Self.shader, options: nil)
      let descriptor = MTLRenderPipelineDescriptor()
      descriptor.vertexFunction = library.makeFunction(name: "desktopScreenVertex")
      descriptor.fragmentFunction = library.makeFunction(name: "desktopScreenYUV")
      descriptor.colorAttachments[0].pixelFormat = .bgra8Unorm
      pipeline = try device.makeRenderPipelineState(descriptor: descriptor)
      let bgraDesc = MTLRenderPipelineDescriptor()
      bgraDesc.vertexFunction = library.makeFunction(name: "desktopScreenVertex")
      bgraDesc.fragmentFunction = library.makeFunction(name: "desktopScreenBGRA")
      bgraDesc.colorAttachments[0].pixelFormat = .bgra8Unorm
      pipelineBGRA = try device.makeRenderPipelineState(descriptor: bgraDesc)
    } catch { fail("原生屏幕渲染初始化失败") }
    let initialHz = max(60, min(240, NSScreen.main?.maximumFramesPerSecond ?? 120))
    lastRefreshRate = initialHz
    if #available(macOS 14.0, *) {
      // ALWAYS drive presentation with `CAMetalDisplayLink` on macOS 14+ (even in low-latency mode)
      // so ProMotion 120/144 Hz VRR locks cleanly with zero WindowServer beat-frequency judder
      // and zero 4 ms `nextDrawable()` polling.
      layer.displaySyncEnabled = true
      let thread = DesktopRenderThread()
      renderThreadStorage = thread
      let driver = DesktopMetalDisplayLinkDriver(renderer: self)
      let metalLink = CAMetalDisplayLink(metalLayer: layer)
      let maxHz = Float(initialHz)
      let minHz = min(60, maxHz)
      let preferredHz = DesktopDisplayCadenceTracker.initialPreferredHz(forDisplayRefreshRate: initialHz)
      appliedPreferredHz = preferredHz
      metalLink.delegate = driver
      metalLink.preferredFrameLatency = 1
      metalLink.preferredFrameRateRange = CAFrameRateRange(minimum: minHz, maximum: maxHz, preferred: preferredHz)
      metalLink.isPaused = true
      metalDriverStorage = driver
      metalLinkStorage = metalLink
      metalLinkEnabled = true
      thread.perform {
        layer.displaySyncEnabled = true
        metalLink.add(to: .current, forMode: .common)
      }
    } else {
      layer.displaySyncEnabled = true
      var made: CVDisplayLink?
      guard CVDisplayLinkCreateWithActiveCGDisplays(&made) == kCVReturnSuccess, let made else { fail("无法与显示器刷新同步，请重新连接"); return }
      CVDisplayLinkSetOutputHandler(made) { [weak self] _, _, _, _, _ in self?.draw(); return kCVReturnSuccess }
      link = made
    }
  }
  deinit {
    teardownDisplayLinks()
  }

  private func teardownDisplayLinks() {
    lock.lock()
    let legacyLink = legacyLinkStopped ? nil : link
    legacyLinkStopped = true
    link = nil
    lock.unlock()
    if let legacyLink { CVDisplayLinkStop(legacyLink) }
    if #available(macOS 14.0, *) {
      lock.lock()
      let alreadyStopped = metalLinkStopped
      metalLinkStopped = true
      metalLinkEnabled = false
      let metalLink = metalLinkStorage as? CAMetalDisplayLink
      let thread = renderThreadStorage as? DesktopRenderThread
      metalLinkStorage = nil
      metalDriverStorage = nil
      renderThreadStorage = nil
      lock.unlock()
      guard !alreadyStopped else { return }
      if let thread {
        if let metalLink {
          thread.performSync {
            metalLink.isPaused = true
            metalLink.invalidate()
          }
        }
        thread.shutdown()
      }
    }
  }

  /// Updates the user pacing preference while keeping `CAMetalDisplayLink` (`preferredFrameLatency = 1`,
  /// `displaySyncEnabled = true`) continuously active on macOS 14+ without teardown or polling.
  func setSmooth(_ smooth: Bool) {
    lock.lock()
    smoothMode = smooth
    lock.unlock()
    if #available(macOS 14.0, *) {
      wakeMetalLinkIfNeeded()
    } else {
      layer.displaySyncEnabled = true
    }
  }

  /// Wakes `CAMetalDisplayLink` on its dedicated render thread only when actually paused,
  /// eliminating 120 Hz CFRunLoopPerformBlock / CFRunLoopWakeUp churn during active video playback.
  private func wakeMetalLinkIfNeeded() {
    guard #available(macOS 14.0, *) else { return }
    lock.lock()
    guard !stopped, !frozen, !metalLinkStopped, metalLinkEnabled, metalLinkPaused,
          ((surfaceActive && running) || (clearRequested && current == nil)) else {
      lock.unlock()
      return
    }
    metalLinkPaused = false
    lastMetalDrawAt = CACurrentMediaTime()
    let metalLink = metalLinkStorage as? CAMetalDisplayLink
    let thread = renderThreadStorage as? DesktopRenderThread
    lock.unlock()
    if let metalLink, let thread {
      thread.perform { [weak self] in
        guard let self else { return }
        self.lock.lock()
        let paused = self.metalLinkStopped || self.metalLinkPaused
        self.lock.unlock()
        metalLink.isPaused = paused
      }
    }
  }

  func noteInteraction() {
    lock.lock()
    lastInteractionAt = CACurrentMediaTime()
    lock.unlock()
  }

  private func syncMetalLinkFrameRateRangeOnRenderThread(updatePaused: Bool = false) {
    guard #available(macOS 14.0, *) else { return }
    lock.lock()
    guard !metalLinkStopped,
          let metalLink = metalLinkStorage as? CAMetalDisplayLink,
          let thread = renderThreadStorage as? DesktopRenderThread else {
      lock.unlock()
      return
    }
    lock.unlock()
    thread.perform { [weak self] in
      guard let self else { return }
      self.lock.lock()
      let stopped = self.metalLinkStopped
      let paused = self.metalLinkStopped || self.metalLinkPaused
      let maxHz = Float(max(30, min(240, self.lastRefreshRate)))
      let minHz = min(60, maxHz)
      let preferred = self.appliedPreferredHz > 0
        ? min(max(self.appliedPreferredHz, minHz), maxHz)
        : DesktopDisplayCadenceTracker.initialPreferredHz(forDisplayRefreshRate: self.lastRefreshRate)
      self.lock.unlock()
      guard !stopped else { return }
      metalLink.preferredFrameRateRange = CAFrameRateRange(
        minimum: minHz,
        maximum: maxHz,
        preferred: preferred
      )
      if updatePaused {
        metalLink.isPaused = paused
      }
    }
  }

  private func applyPreferredFrameRateRangeIfNeeded(preferredHz: Float, maxRefreshRate: Int) {
    guard #available(macOS 14.0, *) else { return }
    let maxHz = Float(max(30, min(240, maxRefreshRate)))
    let minHz = min(60, maxHz)
    let clampedPreferred = min(max(preferredHz, minHz), maxHz)
    lock.lock()
    guard !metalLinkStopped, appliedPreferredHz != clampedPreferred else {
      lock.unlock()
      return
    }
    appliedPreferredHz = clampedPreferred
    lock.unlock()
    syncMetalLinkFrameRateRangeOnRenderThread()
  }

  func receive(_ picture: DesktopScreenFrame) {
    enqueueIncoming(picture, immediate: false)
  }
  func receiveImmediate(_ picture: DesktopScreenFrame) {
    enqueueIncoming(picture, immediate: true)
  }
  private func enqueueIncoming(_ picture: DesktopScreenFrame, immediate: Bool) {
    var dropped: [Picture] = []
    let now = CACurrentMediaTime()
    var nextPreferredHz: Float?
    var refreshHz = 120
    lock.lock()
    let useMetalLink = metalLinkEnabled
    let shouldWake = !stopped && surfaceActive && running && !frozen
    if !stopped {
      let depthMode: DesktopPlayoutQueue<Picture>.DepthMode
      if immediate || !smoothMode {
        depthMode = .latest
      } else if (now - lastInteractionAt) < 1.0 {
        depthMode = .interactive
      } else {
        depthMode = .passive
      }
      dropped = playoutQueue.enqueue(picture, at: now, mode: depthMode)
      received &+= 1
      refreshHz = lastRefreshRate
      if useMetalLink {
        nextPreferredHz = cadenceTracker.recordArrival(at: now, displayRefreshRate: refreshHz)
      }
    }
    lock.unlock()
    _ = dropped
    if let nextPreferredHz {
      applyPreferredFrameRateRangeIfNeeded(preferredHz: nextPreferredHz, maxRefreshRate: refreshHz)
    }
    guard shouldWake else { return }
    if useMetalLink {
      wakeMetalLinkIfNeeded()
    } else if immediate {
      draw()
    }
  }
  /// Draws only while the surface is on screen; `display` and `refreshRate` follow the window's screen.
  func setRunning(_ value: Bool, display: CGDirectDisplayID?, refreshRate: Int = 60) {
    lock.lock()
    let was = running
    running = value && !stopped
    lastRefreshRate = refreshRate
    let now = running
    let needsClear = !stopped && !frozen && clearRequested && current == nil
    if now && !was { changes &+= 1 }
    let keepUnpaused = (now && surfaceActive) || needsClear
    if #available(macOS 14.0, *), !metalLinkStopped, metalLinkStorage is CAMetalDisplayLink {
      metalLinkPaused = !keepUnpaused
      if keepUnpaused { lastMetalDrawAt = CACurrentMediaTime() }
      let maxHz = Float(max(30, min(240, refreshRate)))
      let minHz = min(60, maxHz)
      let desiredPreferred = cadenceTracker.lockedHz > 0
        ? min(max(cadenceTracker.lockedHz, minHz), maxHz)
        : DesktopDisplayCadenceTracker.initialPreferredHz(forDisplayRefreshRate: refreshRate)
      appliedPreferredHz = desiredPreferred
      lock.unlock()
      syncMetalLinkFrameRateRangeOnRenderThread(updatePaused: true)
      return
    }
    let legacyLink = link
    lock.unlock()
    guard let legacyLink else { return }
    if let display { CVDisplayLinkSetCurrentCGDisplay(legacyLink, display) }
    if now && !was { CVDisplayLinkStart(legacyLink) } else if !now && was { CVDisplayLinkStop(legacyLink) }
  }
  func setDrawableTarget(size: CGSize, scale: CGFloat) {
    lock.lock()
    targetDrawableSize = size
    targetContentsScale = scale
    changes &+= 1
    let useMetalLink = metalLinkEnabled
    lock.unlock()
    if useMetalLink {
      wakeMetalLinkIfNeeded()
    } else {
      if layer.contentsScale != scale { layer.contentsScale = scale }
      if layer.drawableSize != size { layer.drawableSize = size }
      drawNow()
    }
  }
  func setFillsBounds(_ value: Bool) {
    lock.lock()
    fillsBounds = value
    changes &+= 1
    lock.unlock()
    wakeMetalLinkIfNeeded()
  }
  func setFrozen(_ value: Bool) {
    lock.lock()
    let was = frozen
    frozen = value
    if !value && was { changes &+= 1 }
    lock.unlock()
    if !value && was {
      wakeMetalLinkIfNeeded()
    }
  }
  func drawNow() {
    lock.lock()
    let useMetalLink = metalLinkEnabled
    lock.unlock()
    if useMetalLink {
      wakeMetalLinkIfNeeded()
      return
    }
    draw(waitTimeout: .now() + .milliseconds(8))
  }
  func setActive(_ value: Bool) {
    lock.lock()
    let wasActive = surfaceActive
    surfaceActive = value && !stopped
    let hasRetained = current != nil || !playoutQueue.isEmpty
    if surfaceActive && !wasActive && hasRetained {
      // Force an immediate redraw of the retained frame once visible again (static desktop fix).
      changes &+= 1
    }
    let shouldWake = surfaceActive && running && !frozen && hasRetained
    lock.unlock()
    if shouldWake {
      wakeMetalLinkIfNeeded()
    }
  }
  func resetPresentation() {
    var droppedPending: [Picture] = []
    var droppedCurrent: Picture?
    lock.lock()
    droppedPending = playoutQueue.drainAll()
    cadenceTracker.reset()
    let resetPreferred = DesktopDisplayCadenceTracker.initialPreferredHz(forDisplayRefreshRate: lastRefreshRate)
    let preferredChanged = appliedPreferredHz != resetPreferred
    appliedPreferredHz = resetPreferred
    droppedCurrent = current; current = nil
    generation &+= 1; clearRequested = true; changes &+= 1
    reportedSize = .zero; reportedFirst = false
    let hasDrawableTarget = targetDrawableSize.width >= 1 && targetDrawableSize.height >= 1
    lock.unlock()
    _ = droppedPending
    _ = droppedCurrent
    layer.isOpaque = false
    if preferredChanged { syncMetalLinkFrameRateRangeOnRenderThread() }
    if hasDrawableTarget { drawNow() }
  }
  func stop() {
    var droppedPending: [Picture] = []
    var droppedCurrent: Picture?
    lock.lock()
    stopped = true
    surfaceActive = false
    droppedPending = playoutQueue.drainAll()
    cadenceTracker.reset()
    droppedCurrent = current; current = nil
    generation &+= 1
    onPicture = nil
    onFirstFrame = nil
    onFailure = nil
    lock.unlock()
    _ = droppedPending
    _ = droppedCurrent
    setRunning(false, display: nil)
    teardownDisplayLinks()
    cacheLock.lock()
    if let cache { CVMetalTextureCacheFlush(cache, 0) }
    cacheLock.unlock()
  }

  fileprivate func draw(
    drawableProvider: (() -> CAMetalDrawable?)? = nil,
    waitTimeout: DispatchTime = .now(),
    deadline: Double? = nil
  ) {
    var superseded: Picture?
    var evicted: [Picture] = []
    let nowForDraw = CACurrentMediaTime()
    lock.lock()
    let useMetalLink = metalLinkEnabled
    if useMetalLink, drawableProvider == nil {
      lock.unlock()
      wakeMetalLinkIfNeeded()
      return
    }
    if stopped || frozen { lock.unlock(); return }
    // Allow clearing a stale drawable even after the surface becomes inactive or pauses its display link.
    let clearOnly = clearRequested && current == nil && (!surfaceActive || !running)
    guard clearOnly || (surfaceActive && running) else { lock.unlock(); return }
    let desiredSize = targetDrawableSize
    let desiredScale = targetContentsScale
    if surfaceActive {
      let popped = playoutQueue.dequeueNext(at: nowForDraw)
      evicted = popped.evicted
      if let next = popped.frame {
        superseded = current
        current = next
        changes &+= 1
      }
    }
    let picture = current, mark = changes, ticket = generation, stretch = fillsBounds
    let clear = clearRequested && picture == nil
    let alreadyPresentedFirst = reportedFirst
    let needed = clear || (surfaceActive && running && picture != nil && mark != drawn)
    let canSkipLate = skippedDeadlines < 2
    var pauseIdleLink: AnyObject?
    if needed {
      lastMetalDrawAt = nowForDraw
    } else if useMetalLink && !metalLinkStopped && !metalLinkPaused && playoutQueue.isEmpty && !clearRequested {
      // Keep ProMotion locked at 120/144 Hz across short interactive pauses (reading, mouse stops);
      // only pause the display link after 2 seconds of true desktop stillness to save power.
      if lastMetalDrawAt > 0, nowForDraw - lastMetalDrawAt >= Self.metalIdlePauseSeconds {
        metalLinkPaused = true
        pauseIdleLink = metalLinkStorage
      }
    }
    lock.unlock()
    // Release any superseded/evicted frames outside `lock` so cross-process pipe token release never blocks callers.
    _ = superseded
    _ = evicted
    guard needed else {
      if #available(macOS 14.0, *), let link = pauseIdleLink as? CAMetalDisplayLink {
        lock.lock()
        let stillPaused = metalLinkPaused && !metalLinkStopped && playoutQueue.isEmpty && !clearRequested
        lock.unlock()
        if stillPaused { link.isPaused = true }
      }
      return
    }

    // Synchronize CAMetalLayer size on the render thread before acquiring the drawable.
    // `layer.isOpaque` stays strictly main-thread-owned (`presented()`, `resetPresentation()`).
    if layer.contentsScale != desiredScale { layer.contentsScale = desiredScale }
    if layer.drawableSize != desiredSize { layer.drawableSize = desiredSize }

    // Gate submission against `update.targetTimestamp` (the actual GPU commit deadline), NEVER
    // `targetPresentationTimestamp`, so late frames defer cleanly to the next VSync instead of
    // holding a drawable past scanout. Cap consecutive skips so skewed clocks never starve.
    if !clear, alreadyPresentedFirst, canSkipLate, let targetDeadline = deadline {
      timingLock.lock(); let cost = gpuSeconds; timingLock.unlock()
      let now = CACurrentMediaTime()
      if targetDeadline > 0, targetDeadline <= now || (targetDeadline - now) < max(0.0005, cost * 1.25) {
        lock.lock()
        skippedDeadlines += 1
        lock.unlock()
        timingLock.lock()
        gpuSeconds = max(0.0005, gpuSeconds * 0.85)
        timingLock.unlock()
        return
      }
    }

    guard inFlight.wait(timeout: waitTimeout) == .success else { return }
    var committed = false
    defer { if !committed { inFlight.signal() } }
    // Lazily acquire CAMetalDisplayLink's drawable only after confirming we actually need to draw.
    let drawable: CAMetalDrawable? = useMetalLink ? drawableProvider?() : (drawableProvider?() ?? layer.nextDrawable())
    guard let drawable else { return }
    if !clear,
       (drawable.texture.width != Int(desiredSize.width) || drawable.texture.height != Int(desiredSize.height)) {
      return
    }
    guard let queue, let command = queue.makeCommandBuffer() else { return }
    let pass = MTLRenderPassDescriptor()
    pass.colorAttachments[0].texture = drawable.texture
    pass.colorAttachments[0].loadAction = .clear
    pass.colorAttachments[0].storeAction = .store
    if clear {
      pass.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0)
      guard let encoder = command.makeRenderCommandEncoder(descriptor: pass) else { return }
      encoder.endEncoding()
      command.addCompletedHandler { [inFlight] _ in
        inFlight.signal()
      }
      command.present(drawable); command.commit(); committed = true
      lock.lock()
      drawn = mark
      skippedDeadlines = 0
      clearRequested = false
      let pauseAfterClear = !running || !surfaceActive || stopped
      if pauseAfterClear && playoutQueue.isEmpty { metalLinkPaused = true }
      let metalLink = (pauseAfterClear && playoutQueue.isEmpty) ? metalLinkStorage : nil
      lock.unlock()
      if #available(macOS 14.0, *), let link = metalLink as? CAMetalDisplayLink {
        lock.lock()
        let stillPaused = metalLinkPaused && !metalLinkStopped && playoutQueue.isEmpty && !clearRequested
        lock.unlock()
        if stillPaused { link.isPaused = true }
      }
      return
    }
    guard let picture, let cache, let pipeline else { return }
    let buffer = picture.buffer
    pass.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 1)
    let format = CVPixelBufferGetPixelFormatType(buffer)
    let isBGRA = format == kCVPixelFormatType_32BGRA
    let is10Bit444 = format == kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange || format == kCVPixelFormatType_444YpCbCr10BiPlanarFullRange
    let is8BitBiPlanar = format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
      || format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
      || format == kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange
      || format == kCVPixelFormatType_444YpCbCr8BiPlanarFullRange
    guard isBGRA || is10Bit444 || is8BitBiPlanar else { return fail("原生屏幕收到不支持的硬件像素格式") }
    var heldTextures: [CVMetalTexture] = []
    func texture(_ plane: Int, _ mtlFormat: MTLPixelFormat) -> MTLTexture? {
      var cv: CVMetalTexture?
      let w = isBGRA ? CVPixelBufferGetWidth(buffer) : CVPixelBufferGetWidthOfPlane(buffer, plane)
      let h = isBGRA ? CVPixelBufferGetHeight(buffer) : CVPixelBufferGetHeightOfPlane(buffer, plane)
      let status: CVReturn = cacheLock.withLock {
        CVMetalTextureCacheCreateTextureFromImage(nil, cache, buffer, nil, mtlFormat, w, h, plane, &cv)
      }
      guard status == kCVReturnSuccess,
            let cv, let texture = CVMetalTextureGetTexture(cv) else { return nil }
      heldTextures.append(cv); return texture
    }
    let rotation = Int(picture.rotation)
    let turned = rotation == 90 || rotation == 270
    let size = CGSize(width: Int(turned ? picture.height : picture.width), height: Int(turned ? picture.width : picture.height))
    let drawableRect = CGRect(x: 0, y: 0, width: drawable.texture.width, height: drawable.texture.height)
    let rect = stretch ? drawableRect : DesktopScreenGeometry.fittedRect(picture: size, in: drawableRect)
    let srcW = CGFloat(turned ? picture.cropHeight : picture.cropWidth)
    let srcH = CGFloat(turned ? picture.cropWidth : picture.cropHeight)
    let exactPixelMatch = abs(rect.width - srcW) < 0.5 && abs(rect.height - srcH) < 0.5
    let maxDownscale = max(srcW / max(1.0, rect.width), srcH / max(1.0, rect.height))
    let yMode: Float = exactPixelMatch ? 0.0 : (maxDownscale > 2.2 ? 2.0 : 1.0)
    let sharpenStrength: Float = (yMode == 1.0) ? 0.16 : 0.0
    var crop = SIMD4<Float>(Float(picture.cropX) / Float(CVPixelBufferGetWidth(buffer)), Float(picture.cropY) / Float(CVPixelBufferGetHeight(buffer)), Float(picture.cropWidth) / Float(CVPixelBufferGetWidth(buffer)), Float(picture.cropHeight) / Float(CVPixelBufferGetHeight(buffer)))
    var turn = Int32(rotation / 90)
    guard let encoder = command.makeRenderCommandEncoder(descriptor: pass) else { return fail("原生屏幕纹理创建失败") }
    encoder.setViewport(MTLViewport(originX: rect.minX, originY: rect.minY, width: rect.width, height: rect.height, znear: 0, zfar: 1))
    if isBGRA {
      guard let bgraPipeline = pipelineBGRA, let bgra = texture(0, .bgra8Unorm) else {
        encoder.endEncoding()
        return fail("原生屏幕纹理创建失败")
      }
      encoder.setRenderPipelineState(bgraPipeline)
      encoder.setFragmentTexture(bgra, index: 0)
      var filterParams = SIMD4<Float>(yMode, 0.0, sharpenStrength, 0.0)
      encoder.setFragmentBytes(&filterParams, length: MemoryLayout<SIMD4<Float>>.size, index: 0)
    } else {
      let yFmt: MTLPixelFormat = is10Bit444 ? .r16Unorm : .r8Unorm
      let uvFmt: MTLPixelFormat = is10Bit444 ? .rg16Unorm : .rg8Unorm
      guard let y = texture(0, yFmt), let uv = texture(1, uvFmt) else {
        encoder.endEncoding()
        return fail("原生屏幕纹理创建失败")
      }
      encoder.setRenderPipelineState(pipeline)
      encoder.setFragmentTexture(y, index: 0); encoder.setFragmentTexture(uv, index: 1)
      let full = format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        || format == kCVPixelFormatType_444YpCbCr8BiPlanarFullRange
        || format == kCVPixelFormatType_444YpCbCr10BiPlanarFullRange
      let yScale: Float
      let yOffset: Float
      let uvScale: Float
      let uvBias: Float
      if is10Bit444 {
        // CoreVideo 10-bit biplanar (`x444`/`xf44`) stores 10-bit samples MSB-aligned in 16-bit
        // (`val10 << 6`, low 6 bits zero); Metal `.r16Unorm`/`.rg16Unorm` divides by 65535.0.
        yScale = full ? (65535.0 / 65472.0) : (65535.0 / 56064.0)
        yOffset = full ? 0.0 : (4096.0 / 65535.0)
        uvScale = full ? (65535.0 / 65472.0) : (65535.0 / 57344.0)
        uvBias = 32768.0 / 65535.0
      } else {
        yScale = full ? 1.0 : (255.0 / 219.0)
        yOffset = full ? 0.0 : (16.0 / 255.0)
        uvScale = full ? 1.0 : (255.0 / 224.0)
        uvBias = 128.0 / 255.0
      }
      var range = SIMD4<Float>(yScale, yOffset, uvScale, uvBias)
      encoder.setFragmentBytes(&range, length: MemoryLayout<SIMD4<Float>>.size, index: 0)
      let matrix = CVBufferCopyAttachment(buffer, kCVImageBufferYCbCrMatrixKey, nil) as? String
      var coefficients: SIMD4<Float>
      if matrix == kCVImageBufferYCbCrMatrix_ITU_R_601_4 as String { coefficients = SIMD4(1.402, -0.344136, -0.714136, 1.772) }
      else if matrix == kCVImageBufferYCbCrMatrix_ITU_R_2020 as String { coefficients = SIMD4(1.4746, -0.164553, -0.571353, 1.8814) }
      else { coefficients = SIMD4(1.5748, -0.187324, -0.468124, 1.8556) }
      encoder.setFragmentBytes(&coefficients, length: MemoryLayout<SIMD4<Float>>.size, index: 1)
      let uvSubsampled = CVPixelBufferGetWidthOfPlane(buffer, 1) < CVPixelBufferGetWidthOfPlane(buffer, 0)
        || CVPixelBufferGetHeightOfPlane(buffer, 1) < CVPixelBufferGetHeightOfPlane(buffer, 0)
      // At exact 1:1 on 4:4:4 use point sampling on both Y and UV; on 1:1 4:2:0 keep Y 1:1 point
      // while upsampling half-res UV smoothly with Catmull-Rom bicubic.
      let uvMode: Float = (exactPixelMatch && !uvSubsampled) ? 0.0 : (maxDownscale > 2.2 ? 2.0 : 1.0)
      var filterParams = SIMD4<Float>(yMode, uvMode, sharpenStrength, 0.0)
      encoder.setFragmentBytes(&filterParams, length: MemoryLayout<SIMD4<Float>>.size, index: 2)
    }
    encoder.setVertexBytes(&crop, length: MemoryLayout<SIMD4<Float>>.size, index: 0)
    encoder.setVertexBytes(&turn, length: MemoryLayout<Int32>.size, index: 1)
    encoder.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
    encoder.endEncoding()
    command.addCompletedHandler { [weak self, heldTextures, inFlight] buffer in
      _ = heldTextures; _ = picture
      if let self, buffer.gpuEndTime > buffer.gpuStartTime {
        let sample = min(0.012, buffer.gpuEndTime - buffer.gpuStartTime)
        self.timingLock.lock()
        self.gpuSeconds = self.gpuSeconds * 0.8 + sample * 0.2
        self.timingLock.unlock()
      }
      inFlight.signal()
      self?.presented(ticket: ticket, size: size, failed: buffer.status == .error)
    }
    command.present(drawable); command.commit(); committed = true
    lock.lock()
    drawn = mark; skippedDeadlines = 0; clearRequested = false
    framesSinceCacheFlush += 1
    let shouldFlush = framesSinceCacheFlush >= 120
    if shouldFlush { framesSinceCacheFlush = 0 }
    lock.unlock()
    if shouldFlush {
      cacheLock.lock()
      CVMetalTextureCacheFlush(cache, 0)
      cacheLock.unlock()
    }
  }

  /// Runs on Metal's completion thread; the main thread hears only about a new size or the first frame.
  private func presented(ticket: UInt64, size: CGSize, failed: Bool) {
    lock.lock()
    guard generation == ticket, !stopped else { lock.unlock(); return }
    let newSize = reportedSize != size, first = !reportedFirst
    if !failed {
      presentedCount &+= 1
      reportedSize = size
      reportedFirst = true
    }
    lock.unlock()
    if failed { return fail("远程桌面渲染失败，请重新连接") }
    guard newSize || first else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.lock.lock()
      let live = self.generation == ticket && !self.stopped
      let pictureCb = live ? self.onPicture : nil
      let firstCb = live ? self.onFirstFrame : nil
      self.lock.unlock()
      guard live else { return }
      if newSize { pictureCb?(size) }
      // With a picture every pixel is drawn opaque (black beside it): the window server can then
      // skip blending this layer with the page beneath it on every frame.
      if first { self.layer.isOpaque = true; firstCb?() }
    }
  }
  private func fail(_ message: String) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.lock.lock()
      let report = !self.stopped && !self.failureReported
      self.failureReported = true
      let failureCb = report ? self.onFailure : nil
      self.lock.unlock()
      if report { failureCb?(message) }
    }
  }
  private static let shader = """
  #include <metal_stdlib>
  using namespace metal;
  struct DesktopVertex { float4 position [[position]]; float2 uv; };
  vertex DesktopVertex desktopScreenVertex(uint i [[vertex_id]], constant float4& crop [[buffer(0)]], constant int& turn [[buffer(1)]]) {
    const float2 p[4] = {float2(-1,1),float2(-1,-1),float2(1,1),float2(1,-1)};
    const float2 coords[4] = {float2(0,0),float2(0,1),float2(1,0),float2(1,1)};
    float2 uv = coords[i];
    if (turn == 1) uv = float2(uv.y, 1-uv.x);
    else if (turn == 2) uv = 1-uv;
    else if (turn == 3) uv = float2(1-uv.y, uv.x);
    return {float4(p[i],0,1),crop.xy + uv*crop.zw};
  }
  // Exact 9-tap bilinear-assisted Catmull-Rom bicubic (mathematically identical to 16-tap 4x4 Catmull-Rom).
  static inline float4 sampleCatmullRom(texture2d<float> tex, float2 uv) {
    constexpr sampler lin(filter::linear, address::clamp_to_edge);
    float2 texSize = float2(tex.get_width(), tex.get_height());
    float2 invSize = 1.0 / texSize;
    float2 samplePos = uv * texSize;
    float2 texPos1 = floor(samplePos - 0.5) + 0.5;
    float2 f = samplePos - texPos1;
    float2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
    float2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    float2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    float2 w3 = f * f * (-0.5 + 0.5 * f);
    float2 w12 = w1 + w2;
    float2 offset12 = w2 / max(w12, float2(1e-5));
    float2 tc0 = (texPos1 - 1.0) * invSize;
    float2 tc12 = (texPos1 + offset12) * invSize;
    float2 tc3 = (texPos1 + 2.0) * invSize;
    return
      tex.sample(lin, float2(tc0.x,  tc0.y))  * (w0.x  * w0.y)  +
      tex.sample(lin, float2(tc12.x, tc0.y))  * (w12.x * w0.y)  +
      tex.sample(lin, float2(tc3.x,  tc0.y))  * (w3.x  * w0.y)  +
      tex.sample(lin, float2(tc0.x,  tc12.y)) * (w0.x  * w12.y) +
      tex.sample(lin, float2(tc12.x, tc12.y)) * (w12.x * w12.y) +
      tex.sample(lin, float2(tc3.x,  tc12.y)) * (w3.x  * w12.y) +
      tex.sample(lin, float2(tc0.x,  tc3.y))  * (w0.x  * w3.y)  +
      tex.sample(lin, float2(tc12.x, tc3.y))  * (w12.x * w3.y)  +
      tex.sample(lin, float2(tc3.x,  tc3.y))  * (w3.x  * w3.y);
  }
  // 4-tap supersampled bilinear for heavy downscaling (>2.2x) to prevent thin-text moire.
  static inline float4 sampleSupersampled(texture2d<float> tex, float2 uv) {
    constexpr sampler lin(filter::linear, address::clamp_to_edge);
    float2 dx = dfdx(uv) * 0.25;
    float2 dy = dfdy(uv) * 0.25;
    return 0.25 * (
      tex.sample(lin, uv - dx - dy) +
      tex.sample(lin, uv + dx - dy) +
      tex.sample(lin, uv - dx + dy) +
      tex.sample(lin, uv + dx + dy)
    );
  }
  static inline float4 sampleAdaptive(texture2d<float> tex, float2 uv, float mode) {
    if (mode < 0.5) {
      constexpr sampler pt(filter::nearest, address::clamp_to_edge);
      return tex.sample(pt, uv);
    }
    if (mode > 1.5) {
      return sampleSupersampled(tex, uv);
    }
    return sampleCatmullRom(tex, uv);
  }
  // Subtle halo-clamped contrast-adaptive sharpening (AMD CAS-inspired) applied only when scaling.
  static inline float applyAdaptiveSharpenLuma(texture2d<float> yTex, float2 uv, float centerY, float strength) {
    constexpr sampler lin(filter::linear, address::clamp_to_edge);
    float2 invSize = 1.0 / float2(yTex.get_width(), yTex.get_height());
    float n = yTex.sample(lin, uv + float2(0.0, -invSize.y)).r;
    float s = yTex.sample(lin, uv + float2(0.0,  invSize.y)).r;
    float w = yTex.sample(lin, uv + float2(-invSize.x, 0.0)).r;
    float e = yTex.sample(lin, uv + float2( invSize.x, 0.0)).r;
    float mn = min(centerY, min(min(n, s), min(w, e)));
    float mx = max(centerY, max(max(n, s), max(w, e)));
    float amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, 1e-4), 0.0, 1.0));
    float weight = -amp * (strength * 0.25);
    float outY = (centerY + (n + s + w + e) * weight) / max(1.0 + 4.0 * weight, 1e-4);
    return clamp(outY, mn, mx);
  }
  static inline float3 applyAdaptiveSharpenRGB(texture2d<float> tex, float2 uv, float3 center, float strength) {
    constexpr sampler lin(filter::linear, address::clamp_to_edge);
    float2 invSize = 1.0 / float2(tex.get_width(), tex.get_height());
    float3 n = tex.sample(lin, uv + float2(0.0, -invSize.y)).rgb;
    float3 s = tex.sample(lin, uv + float2(0.0,  invSize.y)).rgb;
    float3 w = tex.sample(lin, uv + float2(-invSize.x, 0.0)).rgb;
    float3 e = tex.sample(lin, uv + float2( invSize.x, 0.0)).rgb;
    float3 mn = min(center, min(min(n, s), min(w, e)));
    float3 mx = max(center, max(max(n, s), max(w, e)));
    float3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, float3(1e-4)), 0.0, 1.0));
    float3 weight = -amp * (strength * 0.25);
    float3 outRGB = (center + (n + s + w + e) * weight) / max(1.0 + 4.0 * weight, float3(1e-4));
    return clamp(outRGB, mn, mx);
  }
  fragment float4 desktopScreenYUV(
    DesktopVertex v [[stage_in]],
    texture2d<float> y [[texture(0)]],
    texture2d<float> uv [[texture(1)]],
    constant float4& r [[buffer(0)]],
    constant float4& c [[buffer(1)]],
    constant float4& filterParams [[buffer(2)]]
  ) {
    float rawY = sampleAdaptive(y, v.uv, filterParams.x).r;
    if (filterParams.z > 0.001) {
      rawY = applyAdaptiveSharpenLuma(y, v.uv, rawY, filterParams.z);
    }
    float2 rawUV = sampleAdaptive(uv, v.uv, filterParams.y).rg;
    float l = (rawY - r.y) * r.x;
    float2 chroma = (rawUV - float2(r.w)) * r.z;
    float3 rgb = saturate(float3(
      l + c.x * chroma.y,
      l + c.y * chroma.x + c.z * chroma.y,
      l + c.w * chroma.x
    ));
    return float4(rgb, 1.0);
  }
  fragment float4 desktopScreenBGRA(
    DesktopVertex v [[stage_in]],
    texture2d<float> tex [[texture(0)]],
    constant float4& filterParams [[buffer(0)]]
  ) {
    float3 rgb = sampleAdaptive(tex, v.uv, filterParams.x).rgb;
    if (filterParams.z > 0.001) {
      rgb = applyAdaptiveSharpenRGB(tex, v.uv, rgb, filterParams.z);
    }
    return float4(saturate(rgb), 1.0);
  }
  """
}

@available(macOS 14.0, *)
private final class DesktopMetalDisplayLinkDriver: NSObject, CAMetalDisplayLinkDelegate {
  weak var renderer: DesktopScreenMetalRenderer?
  init(renderer: DesktopScreenMetalRenderer) { self.renderer = renderer }
  func metalDisplayLink(_ link: CAMetalDisplayLink, needsUpdate update: CAMetalDisplayLink.Update) {
    autoreleasepool {
      renderer?.draw(
        drawableProvider: { update.drawable },
        waitTimeout: .now() + .microseconds(1500),
        deadline: update.targetTimestamp
      )
    }
  }
}

@available(macOS 14.0, *)
private final class DesktopRenderThread: Thread {
  private let ready = DispatchSemaphore(value: 0)
  private let lock = NSLock()
  private var loop: RunLoop?
  private var keepAlive: Port?
  private var loopExited = false

  override init() {
    super.init()
    name = "linkshell.desktop.metal"
    qualityOfService = .userInteractive
    start()
    ready.wait()
  }

  override func main() {
    let current = RunLoop.current
    let port = Port()
    current.add(port, forMode: .common)
    lock.lock()
    loop = current
    keepAlive = port
    lock.unlock()
    ready.signal()
    while !isCancelled {
      autoreleasepool {
        _ = current.run(mode: .default, before: Date(timeIntervalSinceNow: 1))
      }
    }
    lock.lock()
    if let keepAlive { current.remove(keepAlive, forMode: .common) }
    keepAlive = nil
    loop = nil
    loopExited = true
    lock.unlock()
  }

  func perform(_ work: @escaping () -> Void) {
    lock.lock()
    let target = loop
    let done = loopExited
    lock.unlock()
    guard !done, let target else { return }
    CFRunLoopPerformBlock(target.getCFRunLoop(), CFRunLoopMode.commonModes.rawValue, work)
    CFRunLoopWakeUp(target.getCFRunLoop())
  }

  func performSync(_ work: @escaping () -> Void) {
    if Thread.current === self { work(); return }
    let done = DispatchSemaphore(value: 0)
    lock.lock()
    let target = loop
    let isDone = loopExited
    lock.unlock()
    guard !isDone, let target else { return }
    CFRunLoopPerformBlock(target.getCFRunLoop(), CFRunLoopMode.commonModes.rawValue) {
      work()
      done.signal()
    }
    CFRunLoopWakeUp(target.getCFRunLoop())
    _ = done.wait(timeout: .now() + .seconds(1))
  }

  func shutdown() {
    cancel()
    lock.lock()
    let target = loop
    let done = loopExited
    lock.unlock()
    if !done, let target {
      let cfLoop = target.getCFRunLoop()
      CFRunLoopPerformBlock(cfLoop, CFRunLoopMode.commonModes.rawValue) {
        CFRunLoopStop(cfLoop)
      }
      CFRunLoopWakeUp(cfLoop)
    }
  }
}
