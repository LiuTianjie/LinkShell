import AppKit
import CoreGraphics
import Foundation
import QuartzCore
import WebKit

/// Manages interactive, draggable, live-updatable floating desktop widgets (`scoreboard`, `card`,
/// `timer`, `sticker`) for LinkShell Dive's `desktop_canvas` tool.
///
/// Each widget lives in its own snug `.nonactivatingPanel` `NSPanel` floating above normal/fullscreen
/// apps (`popUpMenu + 1`, strictly below `ScreenPrivacy`'s `.screenSaver`), keeping everywhere
/// outside the widget 100% click-through while letting the user drag, toggle checkboxes, pause timers,
/// or dismiss individual cards from Mac or Remote Desktop.
final class LiveCanvasWidgetManager {
  static let maxConcurrentWidgets = 6

  struct ChecklistItem {
    let label: String
    let value: String?
    var checked: Bool?
  }

  struct WidgetSpec {
    let id: String
    let widget: String // "scoreboard" | "card" | "timer" | "sticker"
    let title: String
    let subtitle: String?
    let badge: String?
    let body: String?
    let items: [ChecklistItem]
    let home: String?
    let homeScore: String?
    let away: String?
    let awayScore: String?
    let clock: String?
    let seconds: Int?
    let svg: String?
    let accent: String
    let anchor: String?
    let x: Double?
    let y: Double?
    let width: Double?

    static func parse(_ dict: [String: Any]) -> WidgetSpec? {
      let rawId = (dict["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      guard !rawId.isEmpty else { return nil }
      let id = String(rawId.prefix(48))
      let widget = ((dict["widget"] as? String) ?? "card").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let title = String(((dict["title"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
      let subtitle = (dict["subtitle"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80).description
      let badge = (dict["badge"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(32).description
      let body = (dict["body"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(420).description
      let accent = ((dict["accent"] as? String) ?? "accent").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let home = (dict["home"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(32).description
      let away = (dict["away"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(32).description
      let homeScore = Self.stringOrNumber(dict["homeScore"])
      let awayScore = Self.stringOrNumber(dict["awayScore"])
      let clock = (dict["clock"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(32).description
      let seconds = (dict["seconds"] as? NSNumber)?.intValue
      let svg = dict["svg"] as? String
      let rawAnchor = ((dict["anchor"] as? String) ?? (dict["position"] as? String))?
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let anchor = (rawAnchor?.isEmpty == false) ? rawAnchor : nil
      let anchorCoords = LiveCanvasWidgetManager.resolveAnchor(anchor)
      let explicitX = (dict["x"] as? NSNumber)?.doubleValue
      let explicitY = (dict["y"] as? NSNumber)?.doubleValue
      // Semantic `anchor`/`position` takes priority over raw `x`/`y` to prevent top/bottom inversion.
      let x = anchorCoords?.x ?? explicitX
      let y = anchorCoords?.y ?? explicitY
      let width = (dict["width"] as? NSNumber)?.doubleValue

      var parsedItems: [ChecklistItem] = []
      if let rawItems = dict["items"] as? [[String: Any]] {
        for raw in rawItems.prefix(8) {
          let label = String(((raw["label"] as? String) ?? (raw["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
          guard !label.isEmpty else { continue }
          let val = Self.stringOrNumber(raw["value"])
          let checked = raw["checked"] as? Bool
          parsedItems.append(ChecklistItem(label: label, value: val, checked: checked))
        }
      }

      return WidgetSpec(
        id: id,
        widget: ["scoreboard", "card", "timer", "sticker"].contains(widget) ? widget : "card",
        title: title,
        subtitle: subtitle?.isEmpty == true ? nil : subtitle,
        badge: badge?.isEmpty == true ? nil : badge,
        body: body?.isEmpty == true ? nil : body,
        items: parsedItems,
        home: home?.isEmpty == true ? nil : home,
        homeScore: homeScore,
        away: away?.isEmpty == true ? nil : away,
        awayScore: awayScore,
        clock: clock?.isEmpty == true ? nil : clock,
        seconds: seconds,
        svg: svg,
        accent: accent,
        anchor: anchor,
        x: x,
        y: y,
        width: width
      )
    }

    private static func stringOrNumber(_ raw: Any?) -> String? {
      if let s = raw as? String {
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : String(trimmed.prefix(24))
      }
      if let n = raw as? NSNumber {
        return n.stringValue
      }
      return nil
    }
  }

  private final class ManagedWidget {
    let id: String
    let panel: NSPanel
    let contentView: CanvasWidgetContentView
    var userDragged = false

    init(id: String, panel: NSPanel, contentView: CanvasWidgetContentView) {
      self.id = id
      self.panel = panel
      self.contentView = contentView
    }
  }

  private var displayID: CGDirectDisplayID
  private var widgets: [String: ManagedWidget] = [:]
  private var order: [String] = []
  var onDismiss: ((String) -> Void)?

  init(displayID: CGDirectDisplayID) {
    self.displayID = displayID
  }

  deinit {
    let toClose = widgets.values.map(\.panel)
    widgets.removeAll()
    order.removeAll()
    if Thread.isMainThread {
      for p in toClose { p.orderOut(nil); p.close() }
    } else {
      DispatchQueue.main.async {
        for p in toClose { p.orderOut(nil); p.close() }
      }
    }
  }

  /// Maps semantic spatial anchors (English & Chinese aliases) into top-left normalized `[0, 1]`
  /// center coordinates (`y = 0.14` near top below menu bar, `y = 0.84` near bottom above Dock).
  static func resolveAnchor(_ raw: String?) -> (x: Double, y: Double)? {
    guard let raw else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !trimmed.isEmpty else { return nil }
    let normalized = trimmed
      .replacingOccurrences(of: #"[\s_]+"#, with: "-", options: .regularExpression)
    switch normalized {
    case "top-left", "topleft", "upper-left", "upperleft", "左上角", "左上":
      return (0.15, 0.14)
    case "top-right", "topright", "upper-right", "upperright", "右上角", "右上":
      return (0.85, 0.14)
    case "bottom-left", "bottomleft", "lower-left", "lowerleft", "左下角", "左下":
      return (0.15, 0.84)
    case "bottom-right", "bottomright", "lower-right", "lowerright", "右下角", "右下":
      return (0.85, 0.84)
    case "top-center", "topcenter", "top", "upper-center", "上方", "顶部", "中上", "正上方":
      return (0.50, 0.14)
    case "bottom-center", "bottomcenter", "bottom", "lower-center", "下方", "底部", "中下", "正下方":
      return (0.50, 0.84)
    case "center-left", "centerleft", "middle-left", "left", "左边", "左侧", "左中":
      return (0.15, 0.50)
    case "center-right", "centerright", "middle-right", "right", "右边", "右侧", "右中":
      return (0.85, 0.50)
    case "center", "middle", "中间", "居中", "正中", "中央":
      return (0.50, 0.50)
    default:
      return nil
    }
  }

  /// Pure layout helper computing AppKit panel origin for normalized top-left `(nx, ny)` inside `screenFrame`.
  /// `normalizedY = 0.14` lands cleanly near the TOP (below menu bar), and `normalizedY = 0.84` lands
  /// cleanly near the BOTTOM (above Dock), on both main and non-zero-origin secondary displays.
  static func panelOrigin(
    normalizedX: Double,
    normalizedY: Double,
    size: CGSize,
    in screenFrame: CGRect
  ) -> CGPoint {
    let margin: CGFloat = 16
    let topInset: CGFloat = min(38, max(margin, screenFrame.height * 0.035))
    let bottomInset: CGFloat = min(56, max(margin, screenFrame.height * 0.05))
    let nx = CGFloat(min(1.0, max(0.0, normalizedX)))
    let ny = CGFloat(min(1.0, max(0.0, normalizedY)))
    let cx = screenFrame.minX + nx * screenFrame.width
    let cyTopDown = ny * screenFrame.height
    let cyAppKit = screenFrame.maxY - cyTopDown
    let rawX = cx - size.width * 0.5
    let rawY = cyAppKit - size.height * 0.5
    let minX = screenFrame.minX + margin
    let maxX = max(minX, screenFrame.maxX - size.width - margin)
    let minY = screenFrame.minY + bottomInset
    let maxY = max(minY, screenFrame.maxY - size.height - topInset)
    return CGPoint(
      x: min(maxX, max(minX, rawX)).rounded(),
      y: min(maxY, max(minY, rawY)).rounded()
    )
  }

  /// Pure anti-overlap layout helper (AppKit coordinates, Y grows upward): if placing `size` at
  /// `desired` intersects any existing card frame (with `gap` pt breathing room), cascades cleanly
  /// below (or above / horizontally if constrained by screen edges) so two cards never stack on top
  /// of each other even when both request the same semantic anchor (e.g. `top-left`).
  static func resolveNonOverlappingOrigin(
    desired: CGPoint,
    size: CGSize,
    existingFrames: [CGRect],
    in visibleFrame: CGRect,
    gap: CGFloat = 14
  ) -> CGPoint {
    guard !existingFrames.isEmpty else { return desired }
    let minX = visibleFrame.minX + 12
    let maxX = max(minX, visibleFrame.maxX - size.width - 12)
    let minY = visibleFrame.minY + 12
    let maxY = max(minY, visibleFrame.maxY - size.height - 12)

    func clamp(_ pt: CGPoint) -> CGPoint {
      CGPoint(
        x: min(maxX, max(minX, pt.x)).rounded(),
        y: min(maxY, max(minY, pt.y)).rounded()
      )
    }

    func overlaps(_ origin: CGPoint) -> CGRect? {
      let candidate = CGRect(origin: origin, size: size)
      for frame in existingFrames {
        if candidate.intersects(frame.insetBy(dx: -gap * 0.5, dy: -gap * 0.5)) {
          return frame
        }
      }
      return nil
    }

    let start = clamp(desired)
    if overlaps(start) == nil { return start }

    // Try cascading cleanly downward (in AppKit, lower Y = further down on screen), then upward.
    var cursor = start
    for _ in 0..<8 {
      guard let blocker = overlaps(cursor) else { return cursor }
      let belowY = blocker.minY - gap - size.height
      if belowY >= minY {
        cursor = clamp(CGPoint(x: cursor.x, y: belowY))
      } else {
        break
      }
    }
    if overlaps(cursor) == nil { return cursor }

    cursor = start
    for _ in 0..<8 {
      guard let blocker = overlaps(cursor) else { return cursor }
      let aboveY = blocker.maxY + gap
      if aboveY <= maxY {
        cursor = clamp(CGPoint(x: cursor.x, y: aboveY))
      } else {
        break
      }
    }
    if overlaps(cursor) == nil { return cursor }

    // Last resort: step horizontally toward the interior of the screen.
    let stepRight = start.x < visibleFrame.midX
    cursor = start
    for _ in 0..<6 {
      guard let blocker = overlaps(cursor) else { return cursor }
      let nextX = stepRight ? (blocker.maxX + gap) : (blocker.minX - gap - size.width)
      let next = clamp(CGPoint(x: nextX, y: start.y))
      if abs(next.x - cursor.x) < 1 { break }
      cursor = next
    }
    return cursor
  }

  private static func panelOrigin(
    normalizedX: Double,
    normalizedY: Double,
    size: CGSize,
    on screen: NSScreen
  ) -> CGPoint {
    let base = panelOrigin(normalizedX: normalizedX, normalizedY: normalizedY, size: size, in: screen.frame)
    let visible = screen.visibleFrame
    guard visible.width >= size.width + 24, visible.height >= size.height + 24 else {
      return base
    }
    let minX = visible.minX + 12
    let maxX = max(minX, visible.maxX - size.width - 12)
    let minY = visible.minY + 12
    let maxY = max(minY, visible.maxY - size.height - 12)
    return CGPoint(
      x: min(maxX, max(minX, base.x)).rounded(),
      y: min(maxY, max(minY, base.y)).rounded()
    )
  }

  func setDisplay(_ nextDisplayID: CGDirectDisplayID) {
    onMain { [weak self] in
      guard let self else { return }
      self.displayID = nextDisplayID
      guard let screen = self.screenForDisplay(nextDisplayID) ?? NSScreen.main else { return }
      for (idx, id) in self.order.enumerated() {
        guard let item = self.widgets[id] else { continue }
        let size = item.panel.frame.size
        let origin = Self.panelOrigin(
          normalizedX: 0.85,
          normalizedY: min(0.84, 0.14 + Double(idx) * 0.18),
          size: size,
          on: screen
        )
        item.panel.setFrameOrigin(origin)
        item.panel.orderFrontRegardless()
      }
    }
  }

  /// Converts an AppKit panel frame (bottom-left Y-up) into normalized top-down `[x, y, w, h]` in `[0, 1]`.
  static func normalizedRect(for panelFrame: CGRect, in screenFrame: CGRect) -> [Double] {
    let sw = max(1.0, Double(screenFrame.width))
    let sh = max(1.0, Double(screenFrame.height))
    let nx = min(1.0, max(0.0, Double(panelFrame.minX - screenFrame.minX) / sw))
    let ny = min(1.0, max(0.0, Double(screenFrame.maxY - panelFrame.maxY) / sh))
    let nw = min(1.0 - nx, max(0.01, Double(panelFrame.width) / sw))
    let nh = min(1.0 - ny, max(0.01, Double(panelFrame.height) / sh))
    func round4(_ v: Double) -> Double { (v * 10_000.0).rounded() / 10_000.0 }
    return [round4(nx), round4(ny), round4(nw), round4(nh)]
  }

  func upsert(_ spec: WidgetSpec) {
    onMain { [weak self] in
      _ = self?.upsertLocked(spec)
    }
  }

  func upsertReturningRect(_ spec: WidgetSpec) -> [Double]? {
    var rect: [Double]?
    let run = { [weak self] in
      rect = self?.upsertLocked(spec)
    }
    if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
    return rect
  }

  func move(id: String, x: Double, y: Double) -> Bool {
    moveReturningRect(id: id, x: x, y: y).moved
  }

  func moveReturningRect(id: String, x: Double, y: Double) -> (moved: Bool, rect: [Double]?) {
    var moved = false
    var resultingRect: [Double]?
    let run = { [weak self] in
      guard let self else { return }
      let targetId = (id.isEmpty && self.order.count == 1) ? self.order[0] : id
      guard let managed = self.widgets[targetId],
            let screen = self.screenForDisplay(self.displayID) ?? NSScreen.main else { return }
      let rawOrigin = Self.panelOrigin(normalizedX: x, normalizedY: y, size: managed.panel.frame.size, on: screen)
      let otherFrames = self.widgets.values.filter { $0.id != targetId }.map { $0.panel.frame }
      let origin = Self.resolveNonOverlappingOrigin(
        desired: rawOrigin,
        size: managed.panel.frame.size,
        existingFrames: otherFrames,
        in: screen.visibleFrame
      )
      managed.userDragged = false
      let finalFrame = NSRect(origin: origin, size: managed.panel.frame.size)
      resultingRect = Self.normalizedRect(for: finalFrame, in: screen.frame)
      NSAnimationContext.runAnimationGroup { ctx in
        ctx.duration = 0.22
        ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
        managed.panel.animator().setFrameOrigin(origin)
      }
      managed.panel.orderFrontRegardless()
      moved = true
    }
    if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
    return (moved, resultingRect)
  }

  func remove(id: String) -> Bool {
    var removed = false
    let run = { [weak self] in
      guard let self, let managed = self.widgets.removeValue(forKey: id) else { return }
      self.order.removeAll { $0 == id }
      managed.contentView.stopTimer()
      managed.panel.orderOut(nil)
      managed.panel.close()
      removed = true
    }
    if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
    return removed
  }

  func clear() {
    onMain { [weak self] in
      guard let self else { return }
      for managed in self.widgets.values {
        managed.contentView.stopTimer()
        managed.panel.orderOut(nil)
        managed.panel.close()
      }
      self.widgets.removeAll()
      self.order.removeAll()
    }
  }

  func activeIds() -> [String] {
    if Thread.isMainThread { return order }
    var out: [String] = []
    DispatchQueue.main.sync { out = self.order }
    return out
  }

  // MARK: - Main-Thread Panel Management

  @discardableResult
  private func upsertLocked(_ spec: WidgetSpec) -> [Double]? {
    guard let screen = screenForDisplay(displayID) ?? NSScreen.main else { return nil }

    if let existing = widgets[spec.id] {
      let newSize = existing.contentView.apply(spec: spec, isUpdate: true)
      let currentFrame = existing.panel.frame
      let nextOrigin: CGPoint
      if spec.x != nil || spec.y != nil {
        // Explicit `x`/`y` or `anchor` intentionally repositions the card and clears any prior drag lock.
        let screenFrame = screen.frame
        let fallbackX = Double((currentFrame.midX - screenFrame.minX) / max(1.0, screenFrame.width))
        let fallbackY = Double((screenFrame.maxY - currentFrame.midY) / max(1.0, screenFrame.height))
        let nx = spec.x ?? fallbackX
        let ny = spec.y ?? fallbackY
        existing.userDragged = false
        nextOrigin = Self.panelOrigin(normalizedX: nx, normalizedY: ny, size: newSize, on: screen)
      } else {
        // Pure content update without explicit coordinates: preserve current top-left anchor while resizing height.
        nextOrigin = CGPoint(x: currentFrame.minX, y: currentFrame.maxY - newSize.height)
      }
      let nextFrame = NSRect(origin: nextOrigin, size: newSize)
      existing.panel.setFrame(nextFrame, display: true, animate: false)
      existing.panel.orderFrontRegardless()
      return Self.normalizedRect(for: nextFrame, in: screen.frame)
    }

    // Evict oldest widget cleanly if cap reached.
    while order.count >= Self.maxConcurrentWidgets, let oldest = order.first {
      _ = remove(id: oldest)
    }

    let content = CanvasWidgetContentView(id: spec.id)
    let size = content.apply(spec: spec, isUpdate: false)
    let defaultX = spec.x ?? 0.85
    let defaultY = spec.y ?? min(0.84, 0.14 + Double(order.count) * 0.18)
    let rawOrigin = Self.panelOrigin(normalizedX: defaultX, normalizedY: defaultY, size: size, on: screen)
    let existingFrames = widgets.values.map { $0.panel.frame }
    let origin = Self.resolveNonOverlappingOrigin(
      desired: rawOrigin,
      size: size,
      existingFrames: existingFrames,
      in: screen.visibleFrame
    )

    let panelFrame = NSRect(origin: origin, size: size)
    let panel = NSPanel(
      contentRect: panelFrame,
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.isReleasedWhenClosed = false
    panel.hidesOnDeactivate = false
    panel.isFloatingPanel = true
    panel.becomesKeyOnlyIfNeeded = true
    panel.canBecomeVisibleWithoutLogin = true
    panel.backgroundColor = .clear
    panel.isOpaque = false
    panel.hasShadow = true
    panel.ignoresMouseEvents = false
    panel.isMovableByWindowBackground = false
    panel.sharingType = .readOnly
    panel.level = NSWindow.Level(rawValue: NSWindow.Level.popUpMenu.rawValue + 1)
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.contentView = content

    let managed = ManagedWidget(id: spec.id, panel: panel, contentView: content)
    content.onDismiss = { [weak self] widgetId in
      guard let self else { return }
      _ = self.remove(id: widgetId)
      self.onDismiss?(widgetId)
    }
    content.onDragged = { [weak managed] in
      managed?.userDragged = true
    }

    widgets[spec.id] = managed
    order.append(spec.id)

    panel.alphaValue = 0.0
    panel.orderFrontRegardless()
    NSAnimationContext.runAnimationGroup { ctx in
      ctx.duration = 0.18
      ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
      panel.animator().alphaValue = 1.0
    }
    return Self.normalizedRect(for: panelFrame, in: screen.frame)
  }

  private func screenForDisplay(_ id: CGDirectDisplayID) -> NSScreen? {
    NSScreen.screens.first {
      ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
    }
  }

  private func onMain(_ block: @escaping () -> Void) {
    if Thread.isMainThread { block() } else { DispatchQueue.main.async(execute: block) }
  }
}

/// The words a canvas widget shows when the agent gives none, and the timer's button, in the system language.
enum CanvasWidgetText {
  enum Phrase: CaseIterable { case scoreboard, timer, card, home, away, pause, resume, done }

  static func text(_ phrase: Phrase, _ language: NativeLanguage = .preferred()) -> String {
    switch phrase {
    case .scoreboard: return language.pick(zh: "实时比分", en: "Live Score", ja: "ライブスコア")
    case .timer: return language.pick(zh: "计时器", en: "Timer", ja: "タイマー")
    case .card: return language.pick(zh: "Dive 卡片", en: "Dive Card", ja: "Dive カード")
    case .home: return language.pick(zh: "主队", en: "Home", ja: "ホーム")
    case .away: return language.pick(zh: "客队", en: "Away", ja: "アウェイ")
    case .pause: return language.pick(zh: "暂停", en: "Pause", ja: "一時停止")
    case .resume: return language.pick(zh: "继续", en: "Resume", ja: "再開")
    case .done: return language.pick(zh: "完成", en: "Done", ja: "完了")
    }
  }

  static func defaultTitle(widget: String, _ language: NativeLanguage = .preferred()) -> String {
    widget == "scoreboard" ? text(.scoreboard, language) : widget == "timer" ? text(.timer, language) : text(.card, language)
  }
}

// MARK: - Interactive Apple-Glass Card Content View

private final class CanvasWidgetContentView: NSView {
  let widgetId: String
  var onDismiss: ((String) -> Void)?
  var onDragged: (() -> Void)?

  private let cardView = NSView()
  private let accentStrip = NSView()
  private let closeButton = NSButton()
  private let stackView = NSStackView()
  private var stickerWebView: WKWebView?
  private var stickerNavDelegate = WidgetSvgNavDelegate()
  private var timerSource: DispatchSourceTimer?
  private var timerRemainingSec = 0
  private var timerRunning = false
  private weak var timerLabel: NSTextField?
  private weak var timerToggleBtn: NSButton?
  private var dragStartMouse: NSPoint?
  private var dragStartOrigin: NSPoint?

  init(id: String) {
    self.widgetId = id
    super.init(frame: NSRect(x: 0, y: 0, width: 272, height: 120))
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor
    setupChrome()
  }

  required init?(coder: NSCoder) { nil }

  deinit {
    stopTimer()
  }

  func stopTimer() {
    timerSource?.cancel()
    timerSource = nil
    timerRunning = false
  }

  private func setupChrome() {
    cardView.wantsLayer = true
    cardView.layer?.cornerRadius = 14
    cardView.layer?.cornerCurve = .continuous
    cardView.layer?.backgroundColor = NSColor(srgbRed: 0.075, green: 0.085, blue: 0.125, alpha: 0.90).cgColor
    cardView.layer?.borderWidth = 1.0
    cardView.layer?.borderColor = NSColor(white: 1.0, alpha: 0.16).cgColor
    cardView.translatesAutoresizingMaskIntoConstraints = false
    addSubview(cardView)

    accentStrip.wantsLayer = true
    accentStrip.layer?.cornerRadius = 2
    accentStrip.translatesAutoresizingMaskIntoConstraints = false
    cardView.addSubview(accentStrip)

    closeButton.title = "✕"
    closeButton.isBordered = false
    closeButton.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
    closeButton.contentTintColor = NSColor(white: 1.0, alpha: 0.65)
    closeButton.wantsLayer = true
    closeButton.layer?.cornerRadius = 10
    closeButton.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.09).cgColor
    closeButton.target = self
    closeButton.action = #selector(handleCloseClicked)
    closeButton.translatesAutoresizingMaskIntoConstraints = false
    cardView.addSubview(closeButton)

    stackView.orientation = .vertical
    stackView.alignment = .leading
    stackView.spacing = 6
    stackView.translatesAutoresizingMaskIntoConstraints = false
    cardView.addSubview(stackView)

    NSLayoutConstraint.activate([
      cardView.leadingAnchor.constraint(equalTo: leadingAnchor),
      cardView.trailingAnchor.constraint(equalTo: trailingAnchor),
      cardView.topAnchor.constraint(equalTo: topAnchor),
      cardView.bottomAnchor.constraint(equalTo: bottomAnchor),

      accentStrip.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 12),
      accentStrip.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 12),
      accentStrip.widthAnchor.constraint(equalToConstant: 4),
      accentStrip.heightAnchor.constraint(equalToConstant: 16),

      closeButton.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -8),
      closeButton.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 8),
      closeButton.widthAnchor.constraint(equalToConstant: 20),
      closeButton.heightAnchor.constraint(equalToConstant: 20),

      stackView.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 14),
      stackView.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -14),
      stackView.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 12),
      stackView.bottomAnchor.constraint(lessThanOrEqualTo: cardView.bottomAnchor, constant: -12),
    ])
  }

  @objc private func handleCloseClicked() {
    stopTimer()
    onDismiss?(widgetId)
  }

  private static func accentNSColor(_ token: String) -> NSColor {
    switch token {
    case "ok", "green", "mint":
      return NSColor(srgbRed: 0.298, green: 0.765, blue: 0.541, alpha: 1.0)
    case "warn", "orange", "amber", "yellow":
      return NSColor(srgbRed: 0.961, green: 0.620, blue: 0.043, alpha: 1.0)
    case "danger", "red", "coral", "pink":
      return NSColor(srgbRed: 1.0, green: 0.482, blue: 0.447, alpha: 1.0)
    default:
      return NSColor(srgbRed: 0.553, green: 0.608, blue: 1.0, alpha: 1.0)
    }
  }

  func apply(spec: LiveCanvasWidgetManager.WidgetSpec, isUpdate: Bool) -> CGSize {
    stopTimer()
    for view in stackView.arrangedSubviews {
      stackView.removeArrangedSubview(view)
      view.removeFromSuperview()
    }
    stickerWebView?.removeFromSuperview()
    stickerWebView = nil

    let accent = Self.accentNSColor(spec.accent)
    accentStrip.layer?.backgroundColor = accent.cgColor
    cardView.layer?.borderColor = accent.withAlphaComponent(0.38).cgColor

    let targetWidth = CGFloat(min(420, max(210, spec.width ?? (spec.widget == "scoreboard" ? 296 : spec.widget == "sticker" ? 220 : 276))))

    // Header row (indented slightly past accentStrip, leaves room for close button on right).
    let headerRow = NSStackView()
    headerRow.orientation = .horizontal
    headerRow.alignment = .centerY
    headerRow.spacing = 6
    let titleStr = spec.title.isEmpty ? CanvasWidgetText.defaultTitle(widget: spec.widget) : spec.title
    let titleField = makeLabel(titleStr, size: 13, weight: .semibold, color: NSColor(white: 1.0, alpha: 0.96))
    titleField.lineBreakMode = .byTruncatingTail
    let spacer = NSView()
    spacer.translatesAutoresizingMaskIntoConstraints = false
    spacer.widthAnchor.constraint(equalToConstant: 8).isActive = true
    headerRow.addArrangedSubview(spacer)
    headerRow.addArrangedSubview(titleField)
    if let badge = spec.badge, !badge.isEmpty {
      let badgeView = makeBadgePill(badge, accent: accent)
      headerRow.addArrangedSubview(badgeView)
    }
    stackView.addArrangedSubview(headerRow)
    headerRow.widthAnchor.constraint(equalTo: stackView.widthAnchor, constant: -24).isActive = true

    if let sub = spec.subtitle, !sub.isEmpty {
      let subLabel = makeLabel(sub, size: 11, weight: .regular, color: NSColor(white: 1.0, alpha: 0.58))
      subLabel.lineBreakMode = .byTruncatingTail
      stackView.addArrangedSubview(subLabel)
    }

    var estimatedHeight: CGFloat = 50 + (spec.subtitle != nil ? 18 : 0)

    switch spec.widget {
    case "scoreboard":
      let board = NSStackView()
      board.orientation = .horizontal
      board.alignment = .centerY
      board.distribution = .fillEqually
      board.spacing = 8
      board.wantsLayer = true
      board.layer?.cornerRadius = 10
      board.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.06).cgColor
      board.edgeInsets = NSEdgeInsets(top: 10, left: 10, bottom: 10, right: 10)

      let homeCol = makeTeamColumn(name: spec.home ?? CanvasWidgetText.text(.home), score: spec.homeScore ?? "0", accent: accent)
      let vsLabel = makeLabel(":", size: 22, weight: .bold, color: NSColor(white: 1.0, alpha: 0.45))
      vsLabel.alignment = .center
      let awayCol = makeTeamColumn(name: spec.away ?? CanvasWidgetText.text(.away), score: spec.awayScore ?? "0", accent: NSColor(white: 1.0, alpha: 0.96))
      board.addArrangedSubview(homeCol)
      board.addArrangedSubview(vsLabel)
      board.addArrangedSubview(awayCol)
      stackView.addArrangedSubview(board)
      board.widthAnchor.constraint(equalTo: stackView.widthAnchor).isActive = true
      estimatedHeight += 76

      if let clock = spec.clock, !clock.isEmpty {
        let clockLabel = makeLabel(clock, size: 11, weight: .medium, color: accent)
        stackView.addArrangedSubview(clockLabel)
        estimatedHeight += 20
      }

    case "timer":
      timerRemainingSec = max(0, spec.seconds ?? 300)
      timerRunning = true
      let row = NSStackView()
      row.orientation = .horizontal
      row.alignment = .centerY
      row.spacing = 10
      let lbl = makeLabel(Self.formatSeconds(timerRemainingSec), size: 30, weight: .bold, color: NSColor(white: 1.0, alpha: 0.98))
      lbl.font = NSFont.monospacedDigitSystemFont(ofSize: 30, weight: .bold)
      self.timerLabel = lbl

      let btn = NSButton(title: CanvasWidgetText.text(.pause), target: self, action: #selector(handleTimerToggle))
      btn.isBordered = false
      btn.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
      btn.contentTintColor = accent
      btn.wantsLayer = true
      btn.layer?.cornerRadius = 8
      btn.layer?.backgroundColor = accent.withAlphaComponent(0.18).cgColor
      btn.translatesAutoresizingMaskIntoConstraints = false
      // At least the old width; "一時停止" and "Resume" need more than Chinese does.
      btn.widthAnchor.constraint(greaterThanOrEqualToConstant: 46).isActive = true
      btn.heightAnchor.constraint(equalToConstant: 24).isActive = true
      self.timerToggleBtn = btn

      row.addArrangedSubview(lbl)
      row.addArrangedSubview(btn)
      stackView.addArrangedSubview(row)
      startCountdownTimer()
      estimatedHeight += 52

    case "sticker":
      if let rawSvg = spec.svg, let cleanSvg = LiveSvgSanitizer.sanitize(rawSvg) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let wv = NonInteractiveStickerWebView(frame: NSRect(x: 0, y: 0, width: targetWidth - 28, height: 170), configuration: config)
        wv.setValue(false, forKey: "drawsBackground")
        wv.underPageBackgroundColor = .clear
        wv.navigationDelegate = stickerNavDelegate
        wv.translatesAutoresizingMaskIntoConstraints = false
        wv.widthAnchor.constraint(equalToConstant: targetWidth - 28).isActive = true
        wv.heightAnchor.constraint(equalToConstant: 170).isActive = true
        let html = LiveSvgSanitizer.buildHTML(items: [
          LiveSvgSanitizer.RenderItem(id: spec.id, sanitizedSvg: cleanSvg, rect: CGRect(x: 0, y: 0, width: 1, height: 1), ttlMs: 3_600_000, isNew: !isUpdate)
        ])
        wv.loadHTMLString(html, baseURL: nil)
        stackView.addArrangedSubview(wv)
        self.stickerWebView = wv
        estimatedHeight += 180
      }

    default:
      if let body = spec.body, !body.isEmpty {
        let bodyField = makeWrappingLabel(body, size: 12.5, color: NSColor(white: 1.0, alpha: 0.86), maxWidth: targetWidth - 28)
        stackView.addArrangedSubview(bodyField)
        let lines = max(1, Int(ceil(Double(body.count) / 20.0)))
        estimatedHeight += CGFloat(min(120, lines * 18 + 6))
      }
      for item in spec.items {
        let row = makeItemRow(item, accent: accent)
        stackView.addArrangedSubview(row)
        row.widthAnchor.constraint(equalTo: stackView.widthAnchor).isActive = true
        estimatedHeight += 24
      }
    }

    if isUpdate {
      flashUpdateBorder(accent: accent)
    }

    let finalSize = CGSize(width: targetWidth, height: max(84, min(360, estimatedHeight)))
    frame = NSRect(origin: .zero, size: finalSize)
    return finalSize
  }

  private func flashUpdateBorder(accent: NSColor) {
    let anim = CABasicAnimation(keyPath: "borderColor")
    anim.fromValue = accent.withAlphaComponent(0.95).cgColor
    anim.toValue = accent.withAlphaComponent(0.38).cgColor
    anim.duration = 0.45
    cardView.layer?.add(anim, forKey: "pulseBorder")
  }

  private func startCountdownTimer() {
    let t = DispatchSource.makeTimerSource(queue: .main)
    t.schedule(deadline: .now() + 1.0, repeating: 1.0)
    t.setEventHandler { [weak self] in
      guard let self, self.timerRunning else { return }
      if self.timerRemainingSec > 0 {
        self.timerRemainingSec -= 1
      }
      self.timerLabel?.stringValue = Self.formatSeconds(self.timerRemainingSec)
      if self.timerRemainingSec == 0 {
        self.timerRunning = false
        self.timerLabel?.textColor = NSColor(srgbRed: 1.0, green: 0.482, blue: 0.447, alpha: 1.0)
        self.timerToggleBtn?.title = CanvasWidgetText.text(.done)
        self.timerSource?.cancel()
        self.timerSource = nil
      }
    }
    t.resume()
    timerSource = t
  }

  @objc private func handleTimerToggle() {
    guard timerRemainingSec > 0 else { return }
    timerRunning.toggle()
    timerToggleBtn?.title = timerRunning ? CanvasWidgetText.text(.pause) : CanvasWidgetText.text(.resume)
  }

  private static func formatSeconds(_ total: Int) -> String {
    let clamped = max(0, total)
    let m = clamped / 60
    let s = clamped % 60
    return String(format: "%02d:%02d", m, s)
  }

  private func makeLabel(_ text: String, size: CGFloat, weight: NSFont.Weight, color: NSColor) -> NSTextField {
    let f = NSTextField(labelWithString: text)
    f.font = NSFont.systemFont(ofSize: size, weight: weight)
    f.textColor = color
    f.backgroundColor = .clear
    f.isBezeled = false
    f.isEditable = false
    f.isSelectable = false
    return f
  }

  private func makeWrappingLabel(_ text: String, size: CGFloat, color: NSColor, maxWidth: CGFloat) -> NSTextField {
    let f = NSTextField(wrappingLabelWithString: text)
    f.font = NSFont.systemFont(ofSize: size, weight: .regular)
    f.textColor = color
    f.preferredMaxLayoutWidth = maxWidth
    return f
  }

  private func makeBadgePill(_ text: String, accent: NSColor) -> NSView {
    let container = NSView()
    container.wantsLayer = true
    container.layer?.cornerRadius = 6
    container.layer?.backgroundColor = accent.withAlphaComponent(0.22).cgColor
    let lbl = makeLabel(text, size: 10, weight: .semibold, color: accent)
    lbl.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(lbl)
    NSLayoutConstraint.activate([
      lbl.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 6),
      lbl.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -6),
      lbl.topAnchor.constraint(equalTo: container.topAnchor, constant: 2),
      lbl.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -2),
    ])
    return container
  }

  private func makeTeamColumn(name: String, score: String, accent: NSColor) -> NSStackView {
    let col = NSStackView()
    col.orientation = .vertical
    col.alignment = .centerX
    col.spacing = 2
    let nameLbl = makeLabel(name, size: 11, weight: .medium, color: NSColor(white: 1.0, alpha: 0.72))
    nameLbl.lineBreakMode = .byTruncatingTail
    let scoreLbl = makeLabel(score, size: 26, weight: .bold, color: accent)
    scoreLbl.font = NSFont.monospacedDigitSystemFont(ofSize: 26, weight: .bold)
    col.addArrangedSubview(nameLbl)
    col.addArrangedSubview(scoreLbl)
    return col
  }

  private func makeItemRow(_ item: LiveCanvasWidgetManager.ChecklistItem, accent: NSColor) -> NSView {
    let row = NSStackView()
    row.orientation = .horizontal
    row.alignment = .centerY
    row.spacing = 6

    if let checked = item.checked {
      let cb = NSButton(checkboxWithTitle: item.label, target: self, action: #selector(handleCheckboxToggle(_:)))
      cb.state = checked ? .on : .off
      cb.font = NSFont.systemFont(ofSize: 12, weight: .regular)
      cb.contentTintColor = accent
      let attr = NSAttributedString(
        string: item.label,
        attributes: [
          .foregroundColor: NSColor(white: 1.0, alpha: checked ? 0.50 : 0.90),
          .font: NSFont.systemFont(ofSize: 12, weight: .regular),
        ]
      )
      cb.attributedTitle = attr
      row.addArrangedSubview(cb)
    } else {
      let lbl = makeLabel(item.label, size: 12, weight: .regular, color: NSColor(white: 1.0, alpha: 0.76))
      lbl.lineBreakMode = .byTruncatingTail
      row.addArrangedSubview(lbl)
    }

    if let val = item.value, !val.isEmpty {
      let spacer = NSView()
      spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
      row.addArrangedSubview(spacer)
      let valLbl = makeLabel(val, size: 12, weight: .semibold, color: accent)
      row.addArrangedSubview(valLbl)
    }
    return row
  }

  @objc private func handleCheckboxToggle(_ sender: NSButton) {
    let checked = sender.state == .on
    sender.attributedTitle = NSAttributedString(
      string: sender.title,
      attributes: [
        .foregroundColor: NSColor(white: 1.0, alpha: checked ? 0.50 : 0.90),
        .font: NSFont.systemFont(ofSize: 12, weight: .regular),
      ]
    )
  }

  // MARK: - Smooth Card Dragging (Works on Local Trackpad + iPhone Remote Desktop)

  override func mouseDown(with event: NSEvent) {
    let local = convert(event.locationInWindow, from: nil)
    if closeButton.frame.insetBy(dx: -4, dy: -4).contains(local) {
      return super.mouseDown(with: event)
    }
    dragStartMouse = NSEvent.mouseLocation
    dragStartOrigin = window?.frame.origin
  }

  override func mouseDragged(with event: NSEvent) {
    guard let startMouse = dragStartMouse, let startOrigin = dragStartOrigin, let win = window else { return }
    let cur = NSEvent.mouseLocation
    let next = NSPoint(x: startOrigin.x + (cur.x - startMouse.x), y: startOrigin.y + (cur.y - startMouse.y))
    win.setFrameOrigin(next)
    onDragged?()
  }

  override func mouseUp(with event: NSEvent) {
    dragStartMouse = nil
    dragStartOrigin = nil
  }
}

private final class NonInteractiveStickerWebView: WKWebView {
  override var isOpaque: Bool { false }
  override var acceptsFirstResponder: Bool { false }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

private final class WidgetSvgNavDelegate: NSObject, WKNavigationDelegate {
  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    let url = navigationAction.request.url?.absoluteString ?? ""
    if navigationAction.navigationType == .other && (url.isEmpty || url == "about:blank") {
      decisionHandler(.allow)
    } else {
      decisionHandler(.cancel)
    }
  }
}
