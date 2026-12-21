import UIKit

/// Native CALayer-based 60–120 Hz vector overlay for LinkShell Live.
/// Driven directly from `PKT_CONTROL` (`live.overlay`) on the native thread — completely bypassing
/// WebView JSBridge / `evaluateJavaScript`. `CADisplayLink` runs only while cursor springs or
/// ripples are animating and pauses automatically once settled.
final class LiveOverlayView: UIView {
  private let rootLayer = CALayer()
  private let boxesLayer = CALayer()
  private let arrowsLayer = CALayer()
  private let ripplesLayer = CALayer()
  private let cursorHaloLayer = CAShapeLayer()
  private let cursorPointerLayer = CAShapeLayer()
  private let cursorLabelLayer = CATextLayer()

  private var model = LiveOverlayModel()
  private var spring = LiveSpring2D()
  private var displayLink: CADisplayLink?
  private var lastTick: CFTimeInterval = 0
  private var videoRect: CGRect?

  private var activeRippleLayers: [(id: String, layer: CAShapeLayer)] = []
  private var expiryTimer: Timer?

  override init(frame: CGRect) {
    super.init(frame: frame)
    setup()
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
    setup()
  }

  deinit {
    stopDisplayLink()
    expiryTimer?.invalidate()
  }

  private func setup() {
    isUserInteractionEnabled = false
    backgroundColor = .clear
    clipsToBounds = true

    rootLayer.actions = ["opacity": NSNull()]
    boxesLayer.actions = ["sublayers": NSNull()]
    arrowsLayer.actions = ["sublayers": NSNull()]
    ripplesLayer.actions = ["sublayers": NSNull()]

    layer.addSublayer(rootLayer)
    rootLayer.addSublayer(boxesLayer)
    rootLayer.addSublayer(arrowsLayer)
    rootLayer.addSublayer(ripplesLayer)

    // Soft AI cursor halo + crisp minimalist pointer dot
    let haloPath = UIBezierPath(ovalIn: CGRect(x: -16, y: -16, width: 32, height: 32))
    cursorHaloLayer.path = haloPath.cgPath
    cursorHaloLayer.lineWidth = 0
    cursorHaloLayer.opacity = 0
    cursorHaloLayer.actions = ["position": NSNull(), "opacity": NSNull(), "fillColor": NSNull(), "transform": NSNull()]

    let arrowPath = UIBezierPath()
    arrowPath.move(to: CGPoint(x: 0, y: 0))
    arrowPath.addLine(to: CGPoint(x: 0, y: 18))
    arrowPath.addLine(to: CGPoint(x: 5, y: 13.5))
    arrowPath.addLine(to: CGPoint(x: 11.5, y: 13.5))
    arrowPath.close()
    cursorPointerLayer.path = arrowPath.cgPath
    cursorPointerLayer.lineWidth = 1.5
    cursorPointerLayer.strokeColor = UIColor.white.withAlphaComponent(0.95).cgColor
    cursorPointerLayer.shadowColor = UIColor.black.cgColor
    cursorPointerLayer.shadowOpacity = 0.35
    cursorPointerLayer.shadowRadius = 4
    cursorPointerLayer.shadowOffset = CGSize(width: 0, height: 1)
    cursorPointerLayer.opacity = 0
    cursorPointerLayer.actions = ["position": NSNull(), "opacity": NSNull(), "fillColor": NSNull()]

    cursorLabelLayer.fontSize = 11
    cursorLabelLayer.contentsScale = UIScreen.main.scale
    cursorLabelLayer.alignmentMode = .center
    cursorLabelLayer.cornerRadius = 9
    cursorLabelLayer.masksToBounds = true
    cursorLabelLayer.foregroundColor = UIColor.white.cgColor
    cursorLabelLayer.opacity = 0
    cursorLabelLayer.actions = ["position": NSNull(), "opacity": NSNull(), "bounds": NSNull(), "string": NSNull(), "backgroundColor": NSNull()]

    rootLayer.addSublayer(cursorHaloLayer)
    rootLayer.addSublayer(cursorPointerLayer)
    rootLayer.addSublayer(cursorLabelLayer)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    rootLayer.frame = bounds
    boxesLayer.frame = bounds
    arrowsLayer.frame = bounds
    ripplesLayer.frame = bounds
    CATransaction.commit()
    renderStaticLayers()
    renderCursor()
  }

  func setVideoRect(_ rect: CGRect?) {
    let next = rect.flatMap { $0.width > 1 && $0.height > 1 ? $0 : nil }
    guard next != videoRect else { return }
    videoRect = next
    renderStaticLayers()
    renderCursor()
  }

  func setMinimumEpoch(_ minEpoch: Int) {
    model.setMinimumEpoch(minEpoch)
    if !model.hasAnyItems {
      clearVisuals()
    }
  }

  /// 0 ms optimistic visual dim & clear on human touch or barge-in.
  func optimisticDim() {
    model.optimisticDim()
    clearVisuals()
  }

  func reset() {
    model.clearItems()
    spring.initialized = false
    clearVisuals()
  }

  func applyOverlayMessage(_ message: [String: Any]) {
    let now = CACurrentMediaTime()
    guard model.apply(message: message, now: now) else { return }

    if let cursor = model.cursor {
      let snap = !spring.initialized
      spring.setTarget(x: cursor.x, y: cursor.y, snapIfUninit: true)
      if snap {
        renderCursor()
      }
    } else {
      spring.initialized = false
    }

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    rootLayer.opacity = model.dimmed ? 0.25 : 1.0
    CATransaction.commit()

    renderStaticLayers()
    renderCursor()
    scheduleExpiryCheck()
    startDisplayLinkIfNeeded()
  }

  private func clearVisuals() {
    stopDisplayLink()
    expiryTimer?.invalidate()
    expiryTimer = nil
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    boxesLayer.sublayers = nil
    arrowsLayer.sublayers = nil
    ripplesLayer.sublayers = nil
    activeRippleLayers.removeAll()
    cursorHaloLayer.opacity = 0
    cursorPointerLayer.opacity = 0
    cursorLabelLayer.opacity = 0
    CATransaction.commit()
  }

  private func effectiveProjectionRect() -> CGRect {
    if let videoRect, videoRect.width > 1, videoRect.height > 1 {
      return videoRect
    }
    return bounds
  }

  private func project(nx: Double, ny: Double) -> CGPoint {
    let rect = effectiveProjectionRect()
    return CGPoint(
      x: rect.origin.x + CGFloat(nx) * rect.width,
      y: rect.origin.y + CGFloat(ny) * rect.height
    )
  }

  /// Semantic colors sourced strictly from `apps/client/src/theme/brand-colors.json`.
  private func uiColor(for token: LiveOverlayColor) -> UIColor {
    let isDark = traitCollection.userInterfaceStyle != .light
    switch token {
    case .accent:
      return isDark ? UIColor(red: 0x8d/255.0, green: 0x9b/255.0, blue: 0xff/255.0, alpha: 1)
                    : UIColor(red: 0x4c/255.0, green: 0x5f/255.0, blue: 0xd5/255.0, alpha: 1)
    case .ok:
      return isDark ? UIColor(red: 0x4c/255.0, green: 0xc3/255.0, blue: 0x8a/255.0, alpha: 1)
                    : UIColor(red: 0x18/255.0, green: 0x7a/255.0, blue: 0x4a/255.0, alpha: 1)
    case .warn:
      return isDark ? UIColor(red: 0xff/255.0, green: 0xad/255.0, blue: 0x5c/255.0, alpha: 1)
                    : UIColor(red: 0xad/255.0, green: 0x52/255.0, blue: 0x00/255.0, alpha: 1)
    case .danger:
      return isDark ? UIColor(red: 0xff/255.0, green: 0x7b/255.0, blue: 0x72/255.0, alpha: 1)
                    : UIColor(red: 0xc8/255.0, green: 0x32/255.0, blue: 0x2f/255.0, alpha: 1)
    }
  }

  private func uiColor(hex: String?, fallback: LiveOverlayColor) -> UIColor {
    if let hex, hex.count == 7, hex.first == "#",
       let rgb = UInt32(hex.dropFirst(), radix: 16) {
      let r = CGFloat((rgb >> 16) & 0xFF) / 255.0
      let g = CGFloat((rgb >> 8) & 0xFF) / 255.0
      let b = CGFloat(rgb & 0xFF) / 255.0
      return UIColor(red: r, green: g, blue: b, alpha: 1)
    }
    return uiColor(for: fallback)
  }

  private func renderStaticLayers() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)

    boxesLayer.sublayers = nil
    let proj = effectiveProjectionRect()
    for box in model.boxes {
      let rect = CGRect(
        x: proj.origin.x + CGFloat(box.x) * proj.width,
        y: proj.origin.y + CGFloat(box.y) * proj.height,
        width: max(2, CGFloat(box.w) * proj.width),
        height: max(2, CGFloat(box.h) * proj.height)
      )
      let color = uiColor(for: box.color)
      let shape = CAShapeLayer()
      shape.path = UIBezierPath(roundedRect: rect, cornerRadius: 8).cgPath
      shape.fillColor = color.withAlphaComponent(0.12).cgColor
      shape.strokeColor = color.withAlphaComponent(0.92).cgColor
      shape.lineWidth = 2
      boxesLayer.addSublayer(shape)

      if let label = box.label, !label.isEmpty {
        let badge = makeLabelLayer(text: label, color: color)
        let size = badge.bounds.size
        badge.position = CGPoint(x: rect.minX + size.width * 0.5, y: max(size.height * 0.5 + 2, rect.minY - size.height * 0.5 - 4))
        boxesLayer.addSublayer(badge)
      }
    }

    arrowsLayer.sublayers = nil
    for arrow in model.arrows {
      let from = project(nx: arrow.fromX, ny: arrow.fromY)
      let to = project(nx: arrow.toX, ny: arrow.toY)
      let color = uiColor(for: arrow.color)
      let path = UIBezierPath()
      path.move(to: from)
      path.addLine(to: to)

      let angle = atan2(to.y - from.y, to.x - from.x)
      let headLen: CGFloat = 10
      let p1 = CGPoint(x: to.x - headLen * cos(angle - .pi / 6), y: to.y - headLen * sin(angle - .pi / 6))
      let p2 = CGPoint(x: to.x - headLen * cos(angle + .pi / 6), y: to.y - headLen * sin(angle + .pi / 6))
      path.move(to: p1)
      path.addLine(to: to)
      path.addLine(to: p2)

      let shape = CAShapeLayer()
      shape.path = path.cgPath
      shape.strokeColor = color.withAlphaComponent(0.95).cgColor
      shape.fillColor = UIColor.clear.cgColor
      shape.lineWidth = 2.2
      shape.lineCap = .round
      shape.lineJoin = .round
      arrowsLayer.addSublayer(shape)

      if let label = arrow.label, !label.isEmpty {
        let badge = makeLabelLayer(text: label, color: color)
        badge.position = CGPoint(x: (from.x + to.x) * 0.5, y: (from.y + to.y) * 0.5 - 14)
        arrowsLayer.addSublayer(badge)
      }
    }

    for stroke in model.paths where stroke.points.count >= 2 {
      let color = uiColor(hex: stroke.hex, fallback: stroke.color)
      let fillAlpha = CGFloat(stroke.fillOpacity ?? 0.24)
      let path = UIBezierPath()
      let first = project(nx: stroke.points[0].x, ny: stroke.points[0].y)
      path.move(to: first)
      for pt in stroke.points.dropFirst() {
        path.addLine(to: project(nx: pt.x, ny: pt.y))
      }
      if stroke.closed { path.close() }
      let shape = CAShapeLayer()
      shape.path = path.cgPath
      shape.strokeColor = color.withAlphaComponent(0.95).cgColor
      shape.fillColor = (stroke.fill && stroke.closed) ? color.withAlphaComponent(fillAlpha).cgColor : UIColor.clear.cgColor
      shape.lineWidth = CGFloat(stroke.width)
      shape.lineCap = .round
      shape.lineJoin = .round
      arrowsLayer.addSublayer(shape)
      if let label = stroke.label, !label.isEmpty {
        let badge = makeLabelLayer(text: label, color: color)
        let size = badge.bounds.size
        badge.position = CGPoint(x: first.x + size.width * 0.5, y: max(size.height * 0.5 + 2, first.y - size.height * 0.5 - 4))
        arrowsLayer.addSublayer(badge)
      }
    }

    CATransaction.commit()
  }

  private func makeLabelLayer(text: String, color: UIColor) -> CATextLayer {
    let font = UIFont.systemFont(ofSize: 11, weight: .semibold)
    let measured = (text as NSString).size(withAttributes: [.font: font])
    let layer = CATextLayer()
    layer.string = text
    layer.font = font
    layer.fontSize = 11
    layer.foregroundColor = UIColor.white.cgColor
    layer.backgroundColor = color.withAlphaComponent(0.92).cgColor
    layer.alignmentMode = .center
    layer.contentsScale = UIScreen.main.scale
    layer.cornerRadius = 9
    layer.masksToBounds = true
    layer.bounds = CGRect(x: 0, y: 0, width: ceil(measured.width) + 14, height: ceil(measured.height) + 6)
    return layer
  }

  private func renderCursor() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    guard let cursor = model.cursor, spring.initialized else {
      cursorHaloLayer.opacity = 0
      cursorPointerLayer.opacity = 0
      cursorLabelLayer.opacity = 0
      CATransaction.commit()
      return
    }
    let pt = project(nx: spring.x, ny: spring.y)
    let color = cursor.state == "click" ? uiColor(for: .warn) : uiColor(for: .accent)
    let haloAlpha: Float = cursor.state == "think" ? 0.34 : 0.22
    cursorHaloLayer.fillColor = color.cgColor
    cursorHaloLayer.position = pt
    cursorHaloLayer.opacity = haloAlpha
    cursorPointerLayer.fillColor = color.cgColor
    cursorPointerLayer.position = pt
    cursorPointerLayer.opacity = 1.0

    if let label = cursor.label, !label.isEmpty {
      let font = UIFont.systemFont(ofSize: 11, weight: .semibold)
      let measured = (label as NSString).size(withAttributes: [.font: font])
      let w = ceil(measured.width) + 14
      let h = ceil(measured.height) + 6
      cursorLabelLayer.string = label
      cursorLabelLayer.font = font
      cursorLabelLayer.backgroundColor = color.withAlphaComponent(0.92).cgColor
      cursorLabelLayer.bounds = CGRect(x: 0, y: 0, width: w, height: h)
      cursorLabelLayer.position = CGPoint(x: pt.x + 12 + w * 0.5, y: pt.y + 18)
      cursorLabelLayer.opacity = 1.0
    } else {
      cursorLabelLayer.opacity = 0
    }
    CATransaction.commit()
  }

  private func renderRipples(now: CFTimeInterval) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    ripplesLayer.sublayers = nil
    for ripple in model.ripples {
      let elapsed = max(0, now - ripple.createdAt)
      let t = min(1.0, elapsed / max(0.05, ripple.duration))
      let eased = 1.0 - pow(1.0 - t, 3.0)
      let radius = CGFloat(8.0 + 34.0 * eased)
      let pt = project(nx: ripple.x, ny: ripple.y)
      let color = uiColor(for: ripple.color)
      let shape = CAShapeLayer()
      shape.path = UIBezierPath(ovalIn: CGRect(x: pt.x - radius, y: pt.y - radius, width: radius * 2, height: radius * 2)).cgPath
      shape.fillColor = color.withAlphaComponent(CGFloat(0.22 * (1.0 - t))).cgColor
      shape.strokeColor = color.withAlphaComponent(CGFloat(0.9 * (1.0 - t))).cgColor
      shape.lineWidth = 2.0
      ripplesLayer.addSublayer(shape)
    }
    CATransaction.commit()
  }

  private func startDisplayLinkIfNeeded() {
    guard displayLink == nil else { return }
    lastTick = CACurrentMediaTime()
    let link = CADisplayLink(target: self, selector: #selector(handleFrame(_:)))
    if #available(iOS 15.0, *) {
      link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
    }
    link.add(to: .main, forMode: .common)
    displayLink = link
  }

  private func stopDisplayLink() {
    displayLink?.invalidate()
    displayLink = nil
  }

  @objc private func handleFrame(_ link: CADisplayLink) {
    let now = CACurrentMediaTime()
    let dt = now - lastTick
    lastTick = now

    let cursorMoving = spring.step(dt: dt)
    if model.cursor != nil {
      renderCursor()
    }
    let expired = model.pruneExpired(now: now)
    if expired {
      renderStaticLayers()
    }
    if model.hasActiveAnimations {
      renderRipples(now: now)
    } else if ripplesLayer.sublayers != nil {
      ripplesLayer.sublayers = nil
    }
    if !cursorMoving && !model.hasActiveAnimations {
      stopDisplayLink()
    }
  }

  private func scheduleExpiryCheck() {
    expiryTimer?.invalidate()
    expiryTimer = nil
    let now = CACurrentMediaTime()
    var soonest = Double.infinity
    for b in model.boxes { if let e = b.expiresAt { soonest = min(soonest, e) } }
    for a in model.arrows { if let e = a.expiresAt { soonest = min(soonest, e) } }
    for p in model.paths { if let e = p.expiresAt { soonest = min(soonest, e) } }
    guard soonest.isFinite else { return }
    let delay = max(0.05, soonest - now)
    expiryTimer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
      guard let self else { return }
      if self.model.pruneExpired(now: CACurrentMediaTime()) {
        self.renderStaticLayers()
      }
      self.scheduleExpiryCheck()
    }
  }
}
