import AppKit
import Foundation
import QuartzCore

/// Critically-damped 2D spring (`zeta = 1.0`) for smooth 120 Hz AI cursor interpolation with zero overshoot.
public struct LiveCursorSpring: Equatable, Sendable {
  public var x: Double
  public var y: Double
  public var vx: Double
  public var vy: Double
  public var targetX: Double
  public var targetY: Double
  /// Natural angular frequency (rad/s); 28.0 settles in ~90 ms without ringing.
  public var omega: Double

  public init(x: Double = 0.5, y: Double = 0.5, omega: Double = 28.0) {
    self.x = x
    self.y = y
    self.vx = 0
    self.vy = 0
    self.targetX = x
    self.targetY = y
    self.omega = omega
  }

  public mutating func setTarget(x: Double, y: Double, snap: Bool = false) {
    let cx = min(1.0, max(0.0, x))
    let cy = min(1.0, max(0.0, y))
    targetX = cx
    targetY = cy
    if snap {
      self.x = cx
      self.y = cy
      self.vx = 0
      self.vy = 0
    }
  }

  /// Exact closed-form critically-damped step; returns `true` if still in motion.
  @discardableResult
  public mutating func step(dt rawDt: Double) -> Bool {
    let dt = min(max(rawDt, 0.0005), 0.05)
    let w = max(1.0, omega)
    let expTerm = exp(-w * dt)

    let dx = x - targetX
    let c1x = dx
    let c2x = vx + w * dx
    x = targetX + (c1x + c2x * dt) * expTerm
    vx = (c2x - w * (c1x + c2x * dt)) * expTerm

    let dy = y - targetY
    let c1y = dy
    let c2y = vy + w * dy
    y = targetY + (c1y + c2y * dt) * expTerm
    vy = (c2y - w * (c1y + c2y * dt)) * expTerm

    let dist = hypot(x - targetX, y - targetY)
    let speed = hypot(vx, vy)
    if dist < 0.0004 && speed < 0.005 {
      x = targetX
      y = targetY
      vx = 0
      vy = 0
      return false
    }
    return true
  }
}

/// Color tokens aligned with `apps/client/src/theme/brand-colors.json`, plus optional hex (`#RRGGBB`)
/// and friendly named colors for rich `draw_sketch` illustrations.
public enum LiveOverlayPalette {
  public static func parseHex(_ raw: String?) -> NSColor? {
    guard let raw else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let hex = trimmed.hasPrefix("#") ? String(trimmed.dropFirst()) : trimmed
    guard hex.count == 6, let val = UInt32(hex, radix: 16) else { return nil }
    let r = CGFloat((val >> 16) & 0xFF) / 255.0
    let g = CGFloat((val >> 8) & 0xFF) / 255.0
    let b = CGFloat(val & 0xFF) / 255.0
    return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
  }

  public static func color(for token: String?, hex: String? = nil) -> NSColor {
    if let parsed = parseHex(hex) { return parsed }
    if let parsed = parseHex(token) { return parsed }
    switch token?.lowercased() {
    case "warn", "orange":  return NSColor(srgbRed: 1.0, green: 0.678, blue: 0.361, alpha: 1.0) // #ffad5c
    case "ok", "green":     return NSColor(srgbRed: 0.298, green: 0.765, blue: 0.541, alpha: 1.0) // #4cc38a
    case "danger", "red":   return NSColor(srgbRed: 1.0, green: 0.482, blue: 0.447, alpha: 1.0) // #ff7b72
    case "yellow", "gold":  return NSColor(srgbRed: 1.0, green: 0.835, blue: 0.310, alpha: 1.0) // #ffd54f
    case "pink":            return NSColor(srgbRed: 1.0, green: 0.561, blue: 0.749, alpha: 1.0) // #ff8fbf
    case "purple", "violet":return NSColor(srgbRed: 0.753, green: 0.545, blue: 1.0, alpha: 1.0) // #c08bff
    case "cyan", "sky":     return NSColor(srgbRed: 0.380, green: 0.835, blue: 0.980, alpha: 1.0) // #61d5fa
    case "blue":            return NSColor(srgbRed: 0.365, green: 0.635, blue: 1.0, alpha: 1.0) // #5da2ff
    case "brown":           return NSColor(srgbRed: 0.545, green: 0.353, blue: 0.216, alpha: 1.0) // #8b5a37
    case "white":           return NSColor(srgbRed: 0.965, green: 0.973, blue: 0.988, alpha: 1.0) // #f6f8fc
    case "black", "dark":   return NSColor(srgbRed: 0.118, green: 0.129, blue: 0.165, alpha: 1.0) // #1e212a
    default:                return NSColor(srgbRed: 0.553, green: 0.608, blue: 1.0, alpha: 1.0) // #8d9bff
    }
  }
}

/// Parsed item from `live.overlay` control payloads (`live-contracts.md` §1.3).
public enum LiveOverlayElement: Equatable {
  case cursor(x: Double, y: Double, state: String, label: String?)
  case box(id: String, rect: CGRect, color: String, label: String?, ttlMs: Int)
  case arrow(id: String, from: CGPoint, to: CGPoint, color: String, label: String?, ttlMs: Int)
  case ripple(id: String, x: Double, y: Double, color: String, ttlMs: Int)
  case path(id: String, points: [CGPoint], color: String, hex: String?, closed: Bool, fill: Bool, fillOpacity: Double, width: Double, label: String?, ttlMs: Int)
  case svg(id: String, svg: String, rect: CGRect, ttlMs: Int, append: Bool)

  public static func parse(_ raw: [String: Any]) -> LiveOverlayElement? {
    guard let kind = raw["k"] as? String else { return nil }
    let color = (raw["c"] as? String) ?? "accent"
    let label = (raw["label"] as? String).flatMap { $0.isEmpty ? nil : String($0.prefix(48)) }
    let ttl = max(150, min(30_000, (raw["ttl"] as? NSNumber)?.intValue ?? 3500))
    switch kind {
    case "cursor":
      guard let x = (raw["x"] as? NSNumber)?.doubleValue,
            let y = (raw["y"] as? NSNumber)?.doubleValue,
            x.isFinite, y.isFinite else { return nil }
      return .cursor(x: min(1, max(0, x)), y: min(1, max(0, y)), state: (raw["s"] as? String) ?? "move", label: label)
    case "box":
      guard let arr = raw["r"] as? [NSNumber], arr.count == 4 else { return nil }
      let rect = CGRect(
        x: min(1, max(0, arr[0].doubleValue)),
        y: min(1, max(0, arr[1].doubleValue)),
        width: min(1, max(0.002, arr[2].doubleValue)),
        height: min(1, max(0.002, arr[3].doubleValue))
      )
      return .box(id: (raw["id"] as? String) ?? UUID().uuidString, rect: rect, color: color, label: label, ttlMs: ttl)
    case "arrow":
      guard let from = raw["from"] as? [NSNumber], from.count == 2,
            let to = raw["to"] as? [NSNumber], to.count == 2 else { return nil }
      return .arrow(
        id: (raw["id"] as? String) ?? UUID().uuidString,
        from: CGPoint(x: min(1, max(0, from[0].doubleValue)), y: min(1, max(0, from[1].doubleValue))),
        to: CGPoint(x: min(1, max(0, to[0].doubleValue)), y: min(1, max(0, to[1].doubleValue))),
        color: color,
        label: label,
        ttlMs: ttl
      )
    case "ripple":
      guard let x = (raw["x"] as? NSNumber)?.doubleValue,
            let y = (raw["y"] as? NSNumber)?.doubleValue,
            x.isFinite, y.isFinite else { return nil }
      return .ripple(id: (raw["id"] as? String) ?? UUID().uuidString, x: min(1, max(0, x)), y: min(1, max(0, y)), color: color, ttlMs: max(200, min(3000, (raw["ttl"] as? NSNumber)?.intValue ?? 600)))
    case "path":
      guard let rawPts = raw["pts"] as? [[NSNumber]], rawPts.count >= 2 else { return nil }
      var pts: [CGPoint] = []
      pts.reserveCapacity(min(160, rawPts.count))
      for pt in rawPts.prefix(160) where pt.count >= 2 {
        let px = pt[0].doubleValue
        let py = pt[1].doubleValue
        if px.isFinite && py.isFinite {
          pts.append(CGPoint(x: min(1, max(0, px)), y: min(1, max(0, py))))
        }
      }
      guard pts.count >= 2 else { return nil }
      let closed = (raw["closed"] as? Bool) ?? false
      let fill = (raw["fill"] as? Bool) ?? false
      let rawHex = (raw["hex"] as? String).flatMap { LiveOverlayPalette.parseHex($0) != nil ? $0 : nil }
      let rawFillOpacity = (raw["fillOpacity"] as? NSNumber)?.doubleValue
      let fillOpacity = rawFillOpacity.map { min(1.0, max(0.0, $0)) } ?? 0.24
      let width = max(1.5, min(16.0, (raw["w"] as? NSNumber)?.doubleValue ?? 3.0))
      return .path(
        id: (raw["id"] as? String) ?? UUID().uuidString,
        points: pts,
        color: color,
        hex: rawHex,
        closed: closed,
        fill: fill,
        fillOpacity: fillOpacity,
        width: width,
        label: label,
        ttlMs: max(1000, min(30_000, (raw["ttl"] as? NSNumber)?.intValue ?? 15_000))
      )
    case "svg":
      guard let rawSvg = raw["svg"] as? String, !rawSvg.isEmpty, rawSvg.utf8.count <= 65_536 else { return nil }
      let rawX = (raw["x"] as? NSNumber)?.doubleValue ?? 0.0
      let rawY = (raw["y"] as? NSNumber)?.doubleValue ?? 0.0
      let rawW = (raw["w"] as? NSNumber)?.doubleValue ?? 1.0
      let rawH = (raw["h"] as? NSNumber)?.doubleValue ?? 1.0
      guard rawX.isFinite, rawY.isFinite, rawW.isFinite, rawH.isFinite else { return nil }
      let x = min(0.99, max(0.0, rawX))
      let y = min(0.99, max(0.0, rawY))
      let w = min(1.0 - x, max(0.01, rawW))
      let h = min(1.0 - y, max(0.01, rawH))
      let svgTtl = max(150, min(30_000, (raw["ttl"] as? NSNumber)?.intValue ?? 15_000))
      let append = (raw["append"] as? Bool) ?? false
      return .svg(
        id: (raw["id"] as? String).flatMap { $0.isEmpty ? nil : String($0.prefix(40)) } ?? UUID().uuidString,
        svg: rawSvg,
        rect: CGRect(x: x, y: y, width: w, height: h),
        ttlMs: svgTtl,
        append: append
      )
    default:
      return nil
    }
  }
}

/// Click-through native `CALayer` vector overlay rendered directly over `DesktopScreenSurface`'s
/// Metal stage and `LiveOverlayWindow` at 120 Hz with critically-damped cursor interpolation,
/// soft Codex-style aurora halo, and non-flickering epoch-guarded vector shapes.
public final class DesktopLiveOverlayLayer: CALayer {
  private struct TimedEntry {
    let element: LiveOverlayElement
    let expiresAt: CFTimeInterval

    var isRipple: Bool {
      if case .ripple = element { return true }
      return false
    }
  }

  private var localEpoch: Int = 0
  private var lastSeq: Int = -1
  private var stageRect: CGRect = .zero
  private var cursorVisible = false
  private var cursorState = "idle"
  private var cursorLabel: String?
  private var spring = LiveCursorSpring()
  private var arcStart = CGPoint(x: 0.5, y: 0.5)
  private var arcEnd = CGPoint(x: 0.5, y: 0.5)
  private var intentPoint: CGPoint?
  private var intentStartedAt: CFTimeInterval = 0
  private var intentExpiresAt: CFTimeInterval = 0
  private var entries: [TimedEntry] = []
  private var renderedStaticShapes: [LiveOverlayElement] = []
  private var renderedShapesStage: CGRect = .zero
  private var renderedShapesScale: CGFloat = 0

  private let shapesLayer = CALayer()
  private let ripplesLayer = CALayer()
  private let intentHighlightRing = CAShapeLayer()
  private let cursorLayer = CAShapeLayer()
  private let cursorGlowContainer = CALayer()
  private let cursorGlowGradient = CAGradientLayer()
  private let cursorGlowFeatherMask = CAGradientLayer()
  private let cursorGlowRing = CAShapeLayer()
  private let cursorPill = CATextLayer()
  private let statusContainer = CALayer()
  private let statusOrb = CALayer()
  private let statusOrbGradient = CAGradientLayer()
  private let statusOrbEyes = CAShapeLayer()
  private let statusDot = CALayer()
  private let statusText = CATextLayer()
  private var statusVisible = false
  private var statusPulsing = false
  private var currentStatusColorToken = "accent"
  private var animTimer: DispatchSourceTimer?
  private var lastTickAt: CFTimeInterval = 0

  public override init() {
    super.init()
    configureLayers()
  }

  public override init(layer: Any) {
    super.init(layer: layer)
  }

  required init?(coder: NSCoder) { nil }

  deinit {
    animTimer?.cancel()
  }

  private func activeScale() -> CGFloat {
    contentsScale > 0 ? contentsScale : (NSScreen.main?.backingScaleFactor ?? 2)
  }

  private func configureLayers() {
    let scale = activeScale()
    masksToBounds = true
    isGeometryFlipped = true
    actions = ["bounds": NSNull(), "position": NSNull(), "opacity": NSNull()]
    shapesLayer.actions = ["sublayers": NSNull(), "bounds": NSNull(), "position": NSNull()]
    ripplesLayer.actions = ["sublayers": NSNull(), "bounds": NSNull(), "position": NSNull()]
    addSublayer(shapesLayer)
    addSublayer(ripplesLayer)

    // Soft 120ms pre-click target intent highlight ring so the user immediately sees Dive's target.
    intentHighlightRing.contentsScale = scale
    intentHighlightRing.fillColor = LiveOverlayPalette.color(for: "accent").withAlphaComponent(0.11).cgColor
    intentHighlightRing.strokeColor = LiveOverlayPalette.color(for: "accent").withAlphaComponent(0.78).cgColor
    intentHighlightRing.lineWidth = 1.8
    intentHighlightRing.isHidden = true
    intentHighlightRing.actions = ["path": NSNull(), "opacity": NSNull(), "hidden": NSNull()]
    addSublayer(intentHighlightRing)

    // Codex Computer Use style AI pointer with a soft, feathered flowing aurora halo.
    let haloSize: CGFloat = 66
    cursorGlowContainer.bounds = CGRect(x: 0, y: 0, width: haloSize, height: haloSize)
    cursorGlowContainer.anchorPoint = CGPoint(x: 0.5, y: 0.5)
    cursorGlowContainer.isHidden = true
    cursorGlowContainer.contentsScale = scale
    cursorGlowContainer.actions = ["position": NSNull(), "hidden": NSNull(), "opacity": NSNull(), "transform": NSNull()]

    cursorGlowGradient.frame = CGRect(x: 0, y: 0, width: haloSize, height: haloSize)
    cursorGlowGradient.contentsScale = scale
    cursorGlowGradient.type = .conic
    cursorGlowGradient.startPoint = CGPoint(x: 0.5, y: 0.5)
    cursorGlowGradient.endPoint = CGPoint(x: 0.5, y: 0.0)
    cursorGlowGradient.colors = [
      NSColor(srgbRed: 0.553, green: 0.608, blue: 1.0, alpha: 0.90).cgColor,  // #8d9bff indigo
      NSColor(srgbRed: 0.349, green: 0.808, blue: 0.980, alpha: 0.86).cgColor, // #59cefa sky cyan
      NSColor(srgbRed: 0.298, green: 0.804, blue: 0.584, alpha: 0.82).cgColor, // #4ccd95 mint
      NSColor(srgbRed: 0.776, green: 0.525, blue: 1.0, alpha: 0.88).cgColor,  // #c686ff orchid
      NSColor(srgbRed: 0.553, green: 0.608, blue: 1.0, alpha: 0.90).cgColor,
    ]
    // Radial alpha feather mask eliminates hard circular edges so the conic aurora reads as soft light.
    cursorGlowFeatherMask.frame = cursorGlowGradient.bounds
    cursorGlowFeatherMask.contentsScale = scale
    cursorGlowFeatherMask.type = .radial
    cursorGlowFeatherMask.startPoint = CGPoint(x: 0.5, y: 0.5)
    cursorGlowFeatherMask.endPoint = CGPoint(x: 1.0, y: 1.0)
    cursorGlowFeatherMask.colors = [
      NSColor.black.withAlphaComponent(0.18).cgColor,
      NSColor.black.withAlphaComponent(0.62).cgColor,
      NSColor.black.withAlphaComponent(0.32).cgColor,
      NSColor.black.withAlphaComponent(0.08).cgColor,
      NSColor.black.withAlphaComponent(0.0).cgColor,
    ]
    cursorGlowFeatherMask.locations = [0.0, 0.30, 0.54, 0.78, 1.0]
    cursorGlowGradient.mask = cursorGlowFeatherMask
    cursorGlowContainer.addSublayer(cursorGlowGradient)

    cursorGlowRing.contentsScale = scale
    cursorGlowRing.path = CGPath(ellipseIn: CGRect(x: 21, y: 21, width: haloSize - 42, height: haloSize - 42), transform: nil)
    cursorGlowRing.fillColor = NSColor.white.withAlphaComponent(0.06).cgColor
    cursorGlowRing.strokeColor = NSColor.white.withAlphaComponent(0.34).cgColor
    cursorGlowRing.lineWidth = 0.9
    cursorGlowContainer.addSublayer(cursorGlowRing)
    addSublayer(cursorGlowContainer)

    // Crisp macOS-proportioned pointer vector with exact tip anchored at (0, 0).
    let arrow = CGMutablePath()
    arrow.move(to: CGPoint(x: 0, y: 0))
    arrow.addLine(to: CGPoint(x: 0.4, y: 20.6))
    arrow.addLine(to: CGPoint(x: 5.5, y: 15.6))
    arrow.addLine(to: CGPoint(x: 9.4, y: 23.0))
    arrow.addLine(to: CGPoint(x: 12.1, y: 21.6))
    arrow.addLine(to: CGPoint(x: 8.2, y: 14.3))
    arrow.addLine(to: CGPoint(x: 15.0, y: 13.8))
    arrow.closeSubpath()

    cursorLayer.anchorPoint = .zero
    cursorLayer.path = arrow
    cursorLayer.contentsScale = scale
    cursorLayer.fillColor = NSColor(srgbRed: 0.08, green: 0.09, blue: 0.13, alpha: 0.96).cgColor
    cursorLayer.strokeColor = NSColor.white.cgColor
    cursorLayer.lineWidth = 1.75
    cursorLayer.lineJoin = .round
    cursorLayer.lineCap = .round
    cursorLayer.shadowColor = LiveOverlayPalette.color(for: "accent").cgColor
    cursorLayer.shadowRadius = 8
    cursorLayer.shadowOpacity = 0.68
    cursorLayer.shadowOffset = .zero
    cursorLayer.isHidden = true
    cursorLayer.actions = ["position": NSNull(), "transform": NSNull(), "hidden": NSNull()]
    addSublayer(cursorLayer)

    cursorPill.fontSize = 11
    cursorPill.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
    cursorPill.alignmentMode = .center
    cursorPill.contentsScale = scale
    cursorPill.foregroundColor = NSColor.white.cgColor
    cursorPill.backgroundColor = NSColor(srgbRed: 0.10, green: 0.11, blue: 0.16, alpha: 0.90).cgColor
    cursorPill.borderColor = LiveOverlayPalette.color(for: "accent").withAlphaComponent(0.55).cgColor
    cursorPill.borderWidth = 1.0
    cursorPill.cornerRadius = 6
    cursorPill.masksToBounds = true
    cursorPill.isHidden = true
    cursorPill.actions = ["position": NSNull(), "bounds": NSNull(), "hidden": NSNull()]
    addSublayer(cursorPill)

    // Refined Dive orb status capsule for DesktopScreenSurface (mirrors LiveOverlayWindow aesthetic).
    statusContainer.backgroundColor = NSColor(srgbRed: 0.08, green: 0.09, blue: 0.12, alpha: 0.90).cgColor
    statusContainer.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
    statusContainer.borderWidth = 1.0
    statusContainer.cornerRadius = 19
    statusContainer.masksToBounds = false
    statusContainer.shadowColor = NSColor.black.cgColor
    statusContainer.shadowOpacity = 0.30
    statusContainer.shadowRadius = 10
    statusContainer.shadowOffset = CGSize(width: 0, height: 3)
    statusContainer.isHidden = true
    statusContainer.zPosition = 1000
    statusContainer.contentsScale = scale
    statusContainer.actions = ["position": NSNull(), "bounds": NSNull(), "hidden": NSNull(), "borderColor": NSNull()]

    statusOrb.bounds = CGRect(x: 0, y: 0, width: 26, height: 26)
    statusOrb.anchorPoint = .zero
    statusOrb.cornerRadius = 13
    statusOrb.masksToBounds = true
    statusOrb.contentsScale = scale
    statusOrbGradient.frame = statusOrb.bounds
    statusOrbGradient.contentsScale = scale
    statusOrbGradient.startPoint = CGPoint(x: 0.15, y: 0.10)
    statusOrbGradient.endPoint = CGPoint(x: 0.85, y: 0.95)
    statusOrbGradient.colors = [
      NSColor(srgbRed: 0.38, green: 0.46, blue: 0.98, alpha: 1.0).cgColor,
      NSColor(srgbRed: 0.34, green: 0.78, blue: 0.96, alpha: 1.0).cgColor,
    ]
    statusOrb.addSublayer(statusOrbGradient)
    statusOrbEyes.contentsScale = scale
    statusOrbEyes.strokeColor = NSColor.white.withAlphaComponent(0.96).cgColor
    statusOrbEyes.fillColor = NSColor.white.withAlphaComponent(0.96).cgColor
    statusOrbEyes.lineWidth = 1.8
    statusOrbEyes.lineCap = .round
    statusOrbEyes.lineJoin = .round
    statusOrb.addSublayer(statusOrbEyes)
    statusContainer.addSublayer(statusOrb)

    statusDot.cornerRadius = 3.5
    statusDot.backgroundColor = LiveOverlayPalette.color(for: "accent").cgColor
    statusDot.contentsScale = scale
    statusDot.actions = ["position": NSNull(), "bounds": NSNull(), "backgroundColor": NSNull()]
    statusContainer.addSublayer(statusDot)

    statusText.fontSize = 13
    statusText.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
    statusText.alignmentMode = .left
    statusText.contentsScale = scale
    statusText.foregroundColor = NSColor.white.withAlphaComponent(0.96).cgColor
    statusText.actions = ["position": NSNull(), "bounds": NSNull(), "string": NSNull()]
    statusContainer.addSublayer(statusText)
    addSublayer(statusContainer)
  }

  private func updateStatusOrbExpression(text: String) {
    let eyes = CGMutablePath()
    if text.contains("隐私") || text.contains("暂停") {
      eyes.move(to: CGPoint(x: 7.5, y: 13.0))
      eyes.addQuadCurve(to: CGPoint(x: 11.2, y: 13.0), control: CGPoint(x: 9.35, y: 14.8))
      eyes.move(to: CGPoint(x: 14.8, y: 13.0))
      eyes.addQuadCurve(to: CGPoint(x: 18.5, y: 13.0), control: CGPoint(x: 16.65, y: 14.8))
      statusOrbEyes.fillColor = nil
    } else if text.contains("说话") {
      eyes.move(to: CGPoint(x: 7.5, y: 14.0))
      eyes.addQuadCurve(to: CGPoint(x: 11.3, y: 14.0), control: CGPoint(x: 9.4, y: 10.8))
      eyes.move(to: CGPoint(x: 14.7, y: 14.0))
      eyes.addQuadCurve(to: CGPoint(x: 18.5, y: 14.0), control: CGPoint(x: 16.6, y: 10.8))
      statusOrbEyes.fillColor = nil
    } else if text.contains("异常") || text.contains("急停") {
      eyes.move(to: CGPoint(x: 8.2, y: 11.2)); eyes.addLine(to: CGPoint(x: 11.4, y: 14.4))
      eyes.move(to: CGPoint(x: 11.4, y: 11.2)); eyes.addLine(to: CGPoint(x: 8.2, y: 14.4))
      eyes.move(to: CGPoint(x: 14.6, y: 11.2)); eyes.addLine(to: CGPoint(x: 17.8, y: 14.4))
      eyes.move(to: CGPoint(x: 17.8, y: 11.2)); eyes.addLine(to: CGPoint(x: 14.6, y: 14.4))
      statusOrbEyes.fillColor = nil
    } else {
      eyes.addRoundedRect(in: CGRect(x: 8.6, y: 10.4, width: 3.0, height: 5.2), cornerWidth: 1.5, cornerHeight: 1.5, transform: .identity)
      eyes.addRoundedRect(in: CGRect(x: 14.4, y: 10.4, width: 3.0, height: 5.2), cornerWidth: 1.5, cornerHeight: 1.5, transform: .identity)
      statusOrbEyes.fillColor = NSColor.white.withAlphaComponent(0.96).cgColor
    }
    statusOrbEyes.path = eyes
  }

  /// Shows or updates the top-center Dive orb status capsule on `DesktopScreenSurface`.
  public func setStatus(text: String?, colorToken: String, pulsing: Bool) {
    guard let text, !text.isEmpty else {
      statusVisible = false
      statusPulsing = false
      statusDot.removeAnimation(forKey: "divePulse")
      statusContainer.isHidden = true
      return
    }
    statusVisible = true
    statusPulsing = pulsing
    currentStatusColorToken = colorToken
    let color = LiveOverlayPalette.color(for: colorToken)
    statusOrbGradient.colors = [
      color.cgColor,
      color.blended(withFraction: 0.35, of: .white)?.cgColor ?? color.cgColor,
    ]
    updateStatusOrbExpression(text: text)
    statusDot.backgroundColor = color.cgColor
    statusText.string = text
    statusContainer.borderColor = color.withAlphaComponent(0.36).cgColor
    layoutStatusBadge()
    statusContainer.isHidden = false
    if pulsing {
      if statusDot.animation(forKey: "divePulse") == nil {
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 1.0
        pulse.toValue = 0.35
        pulse.duration = 0.78
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        statusDot.add(pulse, forKey: "divePulse")
      }
    } else {
      statusDot.removeAnimation(forKey: "divePulse")
      statusDot.opacity = 1.0
    }
  }

  private func layoutStatusBadge() {
    guard statusVisible, stageRect.width > 160 else {
      statusContainer.isHidden = true
      return
    }
    let scale = activeScale()
    statusText.contentsScale = scale
    statusOrbEyes.contentsScale = scale
    let str = (statusText.string as? String) ?? ""
    let font = NSFont.systemFont(ofSize: 13, weight: .semibold)
    let measured = (str as NSString).size(withAttributes: [.font: font])
    let textW = ceil(measured.width) + 4
    let badgeH: CGFloat = 38
    let badgeW = max(144, 6 + 26 + 9 + textW + 10 + 7 + 12)
    let x = stageRect.minX + (stageRect.width - badgeW) * 0.5
    let y = stageRect.minY + 30
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    statusContainer.frame = CGRect(x: x, y: y, width: badgeW, height: badgeH)
    statusOrb.position = CGPoint(x: 6, y: (badgeH - 26) * 0.5)
    statusText.frame = CGRect(x: 41, y: (badgeH - ceil(measured.height)) * 0.5 - 0.5, width: textW, height: ceil(measured.height) + 2)
    statusDot.frame = CGRect(x: badgeW - 19, y: (badgeH - 7) * 0.5, width: 7, height: 7)
    CATransaction.commit()
  }

  public func setStageRect(_ rect: CGRect) {
    let scale = activeScale()
    let scaleChanged = abs(renderedShapesScale - scale) > 0.01
    guard stageRect != rect || scaleChanged else { return }
    stageRect = rect
    syncRetinaScales(scale)
    redrawAll()
  }

  private func syncRetinaScales(_ scale: CGFloat) {
    intentHighlightRing.contentsScale = scale
    cursorLayer.contentsScale = scale
    cursorGlowContainer.contentsScale = scale
    cursorGlowGradient.contentsScale = scale
    cursorGlowFeatherMask.contentsScale = scale
    cursorGlowRing.contentsScale = scale
    cursorPill.contentsScale = scale
    statusContainer.contentsScale = scale
    statusOrb.contentsScale = scale
    statusOrbGradient.contentsScale = scale
    statusOrbEyes.contentsScale = scale
    statusDot.contentsScale = scale
    statusText.contentsScale = scale
  }

  /// Applies a `live.overlay` JSON payload. Ignores stale messages whose `epoch < localEpoch`.
  public func apply(_ message: [String: Any]) {
    let epoch = (message["epoch"] as? NSNumber)?.intValue ?? 0
    let seq = (message["seq"] as? NSNumber)?.intValue ?? 0
    if epoch < localEpoch { return }
    if epoch == localEpoch && seq > 0 && seq <= lastSeq { return }
    if epoch > localEpoch {
      lastSeq = -1
    }
    localEpoch = epoch
    lastSeq = seq
    opacity = 1.0

    let rawItems = (message["items"] as? [[String: Any]]) ?? []
    let now = CACurrentMediaTime()
    var nextTimed: [TimedEntry] = []

    for raw in rawItems {
      guard let item = LiveOverlayElement.parse(raw) else { continue }
      switch item {
      case let .cursor(x, y, state, label):
        let snap = !cursorVisible
        let prevPos = CGPoint(x: spring.x, y: spring.y)
        let nextTarget = CGPoint(x: x, y: y)
        let travel = hypot(nextTarget.x - prevPos.x, nextTarget.y - prevPos.y)
        cursorVisible = true
        cursorState = state
        cursorLabel = label
        arcStart = snap ? nextTarget : prevPos
        arcEnd = nextTarget
        spring.setTarget(x: x, y: y, snap: snap)
        if state == "click" || (!snap && travel >= 0.02) {
          intentPoint = nextTarget
          intentStartedAt = now
          intentExpiresAt = now + (state == "click" ? 0.24 : 0.18)
        }
      case let .box(_, _, _, _, ttlMs):
        nextTimed.append(TimedEntry(element: item, expiresAt: now + Double(ttlMs) / 1000.0))
      case let .arrow(_, _, _, _, _, ttlMs):
        nextTimed.append(TimedEntry(element: item, expiresAt: now + Double(ttlMs) / 1000.0))
      case let .ripple(_, _, _, _, ttlMs):
        nextTimed.append(TimedEntry(element: item, expiresAt: now + Double(ttlMs) / 1000.0))
      case let .path(_, _, _, _, _, _, _, _, _, ttlMs):
        nextTimed.append(TimedEntry(element: item, expiresAt: now + Double(ttlMs) / 1000.0))
      case .svg:
        // Rendered natively by `LiveOverlayWindow`'s transparent click-through `WKWebView` below this layer.
        break
      }
    }

    if rawItems.isEmpty {
      cursorVisible = false
      cursorLabel = nil
      entries = []
    } else {
      // Preserve active freehand sketches (`.path`) when transient cursor/ripple/box updates arrive
      // so moving the AI cursor never erases or flickers a drawing the user asked for.
      let incomingHasPaths = nextTimed.contains {
        if case .path = $0.element { return true }
        return false
      }
      if !incomingHasPaths {
        let keptPaths = entries.filter {
          if $0.expiresAt <= now { return false }
          if case .path = $0.element { return true }
          return false
        }
        nextTimed.append(contentsOf: keptPaths)
      }
      entries = nextTimed
    }
    redrawAll()
    ensureAnimationRunningIfNeeded()
  }

  /// Immediately dims overlay on local human input and advances `localEpoch` to ignore in-flight packets.
  public func optimisticBargeIn() {
    localEpoch &+= 1
    lastSeq = -1
    opacity = 0.15
  }

  public func clear() {
    animTimer?.cancel()
    animTimer = nil
    cursorVisible = false
    cursorLabel = nil
    intentPoint = nil
    intentExpiresAt = 0
    entries.removeAll()
    renderedStaticShapes.removeAll()
    cursorGlowGradient.removeAnimation(forKey: "auroraSpin")
    intentHighlightRing.isHidden = true
    cursorLayer.isHidden = true
    cursorGlowContainer.isHidden = true
    cursorPill.isHidden = true
    shapesLayer.sublayers = nil
    ripplesLayer.sublayers = nil
    opacity = 1.0
  }

  private func ensureAuroraSpin(running: Bool) {
    if running {
      if cursorGlowGradient.animation(forKey: "auroraSpin") == nil {
        let spin = CABasicAnimation(keyPath: "transform.rotation.z")
        spin.fromValue = 0
        spin.toValue = Double.pi * 2
        spin.duration = 3.2
        spin.repeatCount = .infinity
        spin.isRemovedOnCompletion = false
        cursorGlowGradient.add(spin, forKey: "auroraSpin")
      }
    } else {
      cursorGlowGradient.removeAnimation(forKey: "auroraSpin")
    }
  }

  private func ensureAnimationRunningIfNeeded() {
    let now = CACurrentMediaTime()
    let hasIntent = intentPoint != nil && intentExpiresAt > now
    let needsTick = cursorVisible || !entries.isEmpty || hasIntent
    guard needsTick else {
      animTimer?.cancel()
      animTimer = nil
      return
    }
    guard animTimer == nil else { return }
    lastTickAt = CACurrentMediaTime()
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + .milliseconds(8), repeating: .milliseconds(8), leeway: .milliseconds(1))
    timer.setEventHandler { [weak self] in self?.tick() }
    timer.resume()
    animTimer = timer
  }

  private func tick() {
    let now = CACurrentMediaTime()
    let dt = now - lastTickAt
    lastTickAt = now

    var keepAlive = false
    if cursorVisible {
      let moving = spring.step(dt: dt)
      positionCursor()
      if moving { keepAlive = true }
    }
    if updateIntentHighlight(now: now) {
      keepAlive = true
    }

    let beforeCount = entries.count
    entries.removeAll { $0.expiresAt <= now }
    let hasRipples = entries.contains { $0.isRipple }
    if entries.count != beforeCount {
      // Only rebuild `shapesLayer` if static shapes (box/arrow/path) actually changed!
      redrawShapesIfNeeded()
    }
    if hasRipples {
      redrawRipples(now: now)
    } else if ripplesLayer.sublayers != nil {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      ripplesLayer.sublayers = nil
      CATransaction.commit()
    }
    if !entries.isEmpty { keepAlive = true }

    if !keepAlive {
      animTimer?.cancel()
      animTimer = nil
    }
  }

  private func redrawAll() {
    positionCursor()
    _ = updateIntentHighlight(now: CACurrentMediaTime())
    redrawShapesIfNeeded()
    redrawRipples(now: CACurrentMediaTime())
    layoutStatusBadge()
  }

  /// Pure curved-arc glide projection: adds a subtle perpendicular bow along cursor travel paths
  /// (`0` at start & target, smooth gentle lift at midpoint) so cursor transitions feel organic.
  public static func curvedArcPoint(start: CGPoint, end: CGPoint, current: CGPoint) -> CGPoint {
    let dx = end.x - start.x
    let dy = end.y - start.y
    let dist = hypot(dx, dy)
    guard dist >= 0.04 else { return current }
    let proj = ((current.x - start.x) * dx + (current.y - start.y) * dy) / (dist * dist)
    let t = min(1.0, max(0.0, proj))
    var nx = -dy / dist
    var ny = dx / dist
    // Bias arc gently upward in screen-Y (negative Y) for natural wrist-like glide motion.
    if ny > 0 {
      nx = -nx
      ny = -ny
    }
    let amp = min(0.032, dist * 0.14)
    let bow = sin(t * .pi) * amp
    return CGPoint(
      x: min(1.0, max(0.0, current.x + nx * bow)),
      y: min(1.0, max(0.0, current.y + ny * bow))
    )
  }

  @discardableResult
  private func updateIntentHighlight(now: CFTimeInterval) -> Bool {
    guard let pt = intentPoint, now < intentExpiresAt, stageRect.width > 1, stageRect.height > 1 else {
      intentPoint = nil
      intentHighlightRing.isHidden = true
      return false
    }
    let total = max(0.12, intentExpiresAt - intentStartedAt)
    let elapsed = max(0.0, now - intentStartedAt)
    let focusPhase = min(1.0, elapsed / 0.12) // First 120ms contracts briskly onto the click point.
    let fadePhase = elapsed <= 0.12 ? 0.0 : min(1.0, (elapsed - 0.12) / max(0.06, total - 0.12))
    let radius = CGFloat(22.0 - 9.0 * focusPhase)
    let cx = stageRect.minX + pt.x * stageRect.width
    let cy = stageRect.minY + pt.y * stageRect.height
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    intentHighlightRing.contentsScale = activeScale()
    intentHighlightRing.path = CGPath(ellipseIn: CGRect(x: cx - radius, y: cy - radius, width: radius * 2, height: radius * 2), transform: nil)
    intentHighlightRing.opacity = Float(max(0.0, 1.0 - fadePhase))
    intentHighlightRing.isHidden = false
    CATransaction.commit()
    return true
  }

  private func positionCursor() {
    guard cursorVisible, stageRect.width > 1, stageRect.height > 1 else {
      ensureAuroraSpin(running: false)
      cursorLayer.isHidden = true
      cursorGlowContainer.isHidden = true
      cursorPill.isHidden = true
      return
    }
    let visualPt = Self.curvedArcPoint(start: arcStart, end: arcEnd, current: CGPoint(x: spring.x, y: spring.y))
    let px = stageRect.minX + visualPt.x * stageRect.width
    let py = stageRect.minY + visualPt.y * stageRect.height
    ensureAuroraSpin(running: true)
    cursorGlowContainer.isHidden = false
    cursorGlowContainer.position = CGPoint(x: px + 5, y: py + 8)
    let isClicking = cursorState == "click"
    let haloScale: CGFloat = isClicking ? 0.84 : 1.0
    cursorGlowContainer.transform = CATransform3DMakeScale(haloScale, haloScale, 1)

    cursorLayer.isHidden = false
    cursorLayer.position = CGPoint(x: px, y: py)
    let pointerScale: CGFloat = isClicking ? 0.88 : 1.0
    cursorLayer.transform = CATransform3DMakeScale(pointerScale, pointerScale, 1)

    if let label = cursorLabel, !label.isEmpty {
      let font = NSFont.systemFont(ofSize: 11, weight: .semibold)
      let measured = (label as NSString).size(withAttributes: [.font: font])
      let textW = min(200, max(44, ceil(measured.width) + 16))
      cursorPill.contentsScale = activeScale()
      cursorPill.string = label
      cursorPill.frame = CGRect(x: px + 18, y: py + 15, width: textW, height: 20)
      cursorPill.isHidden = false
    } else {
      cursorPill.isHidden = true
    }
  }

  private func redrawRipples(now: CFTimeInterval) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    ripplesLayer.sublayers = nil
    guard stageRect.width > 1, stageRect.height > 1 else {
      CATransaction.commit()
      return
    }
    let scale = activeScale()
    for entry in entries {
      guard case let .ripple(_, x, y, colorName, ttlMs) = entry.element else { continue }
      let color = LiveOverlayPalette.color(for: colorName)
      let ttlSec = max(0.2, Double(ttlMs) / 1000.0)
      let progress = min(1.0, max(0.0, 1.0 - (entry.expiresAt - now) / ttlSec))
      let radius = CGFloat(8.0 + progress * 28.0)
      let cx = stageRect.minX + x * stageRect.width
      let cy = stageRect.minY + y * stageRect.height
      let ring = CAShapeLayer()
      ring.contentsScale = scale
      ring.path = CGPath(ellipseIn: CGRect(x: cx - radius, y: cy - radius, width: radius * 2, height: radius * 2), transform: nil)
      ring.strokeColor = color.withAlphaComponent(CGFloat(1.0 - progress)).cgColor
      ring.fillColor = nil
      ring.lineWidth = 2.2
      ripplesLayer.addSublayer(ring)
    }
    CATransaction.commit()
  }

  /// Diffs active static shapes (`.box`, `.arrow`, `.path`) before touching `shapesLayer`, so
  /// cursor moves and ripple ticks NEVER tear down or flicker existing sketches.
  private func redrawShapesIfNeeded() {
    let scale = activeScale()
    let staticShapes = entries.compactMap { entry -> LiveOverlayElement? in
      switch entry.element {
      case .box, .arrow, .path: return entry.element
      case .cursor, .ripple, .svg: return nil
      }
    }
    if staticShapes == renderedStaticShapes
      && stageRect == renderedShapesStage
      && abs(scale - renderedShapesScale) < 0.01 {
      return
    }
    renderedStaticShapes = staticShapes
    renderedShapesStage = stageRect
    renderedShapesScale = scale
    redrawShapes(staticShapes: staticShapes, scale: scale)
  }

  private func redrawShapes(staticShapes: [LiveOverlayElement], scale: CGFloat) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    shapesLayer.sublayers = nil
    guard stageRect.width > 1, stageRect.height > 1 else { return }

    for element in staticShapes {
      switch element {
      case let .box(_, rect, colorName, label, _):
        let color = LiveOverlayPalette.color(for: colorName)
        let r = CGRect(
          x: stageRect.minX + rect.minX * stageRect.width,
          y: stageRect.minY + rect.minY * stageRect.height,
          width: rect.width * stageRect.width,
          height: rect.height * stageRect.height
        )
        let box = CAShapeLayer()
        box.contentsScale = scale
        box.path = CGPath(roundedRect: r, cornerWidth: 6, cornerHeight: 6, transform: nil)
        box.strokeColor = color.cgColor
        box.fillColor = color.withAlphaComponent(0.14).cgColor
        box.lineWidth = 2.0
        shapesLayer.addSublayer(box)
        if let label, !label.isEmpty {
          shapesLayer.addSublayer(makeTagLayer(label: label, color: color, origin: CGPoint(x: r.minX, y: max(stageRect.minY + 4, r.minY - 22)), scale: scale))
        }

      case let .arrow(_, from, to, colorName, label, _):
        let color = LiveOverlayPalette.color(for: colorName)
        let p0 = CGPoint(x: stageRect.minX + from.x * stageRect.width, y: stageRect.minY + from.y * stageRect.height)
        let p1 = CGPoint(x: stageRect.minX + to.x * stageRect.width, y: stageRect.minY + to.y * stageRect.height)
        let angle = atan2(p1.y - p0.y, p1.x - p0.x)
        let headLen: CGFloat = 11
        let path = CGMutablePath()
        path.move(to: p0)
        path.addLine(to: p1)
        path.move(to: p1)
        path.addLine(to: CGPoint(x: p1.x - headLen * cos(angle - 0.45), y: p1.y - headLen * sin(angle - 0.45)))
        path.move(to: p1)
        path.addLine(to: CGPoint(x: p1.x - headLen * cos(angle + 0.45), y: p1.y - headLen * sin(angle + 0.45)))
        let arrow = CAShapeLayer()
        arrow.contentsScale = scale
        arrow.path = path
        arrow.strokeColor = color.cgColor
        arrow.fillColor = nil
        arrow.lineWidth = 2.5
        arrow.lineCap = .round
        arrow.lineJoin = .round
        shapesLayer.addSublayer(arrow)
        if let label, !label.isEmpty {
          shapesLayer.addSublayer(makeTagLayer(label: label, color: color, origin: CGPoint(x: p0.x, y: max(stageRect.minY + 4, p0.y - 22)), scale: scale))
        }

      case let .path(_, points, colorName, hex, closed, fill, fillOpacity, width, label, _):
        guard points.count >= 2 else { break }
        let color = LiveOverlayPalette.color(for: colorName, hex: hex)
        let cgPath = CGMutablePath()
        let first = CGPoint(x: stageRect.minX + points[0].x * stageRect.width, y: stageRect.minY + points[0].y * stageRect.height)
        cgPath.move(to: first)
        for pt in points.dropFirst() {
          cgPath.addLine(to: CGPoint(x: stageRect.minX + pt.x * stageRect.width, y: stageRect.minY + pt.y * stageRect.height))
        }
        if closed { cgPath.closeSubpath() }
        let shape = CAShapeLayer()
        shape.contentsScale = scale
        shape.path = cgPath
        shape.strokeColor = color.cgColor
        shape.fillColor = (fill && closed) ? color.withAlphaComponent(CGFloat(fillOpacity)).cgColor : nil
        shape.lineWidth = CGFloat(width)
        shape.lineCap = .round
        shape.lineJoin = .round
        shapesLayer.addSublayer(shape)
        if let label, !label.isEmpty {
          shapesLayer.addSublayer(makeTagLayer(label: label, color: color, origin: CGPoint(x: first.x, y: max(stageRect.minY + 4, first.y - 22)), scale: scale))
        }

      case .cursor, .ripple, .svg:
        break
      }
    }
  }

  private func makeTagLayer(label: String, color: NSColor, origin: CGPoint, scale: CGFloat) -> CATextLayer {
    let font = NSFont.systemFont(ofSize: 11, weight: .semibold)
    let measured = (label as NSString).size(withAttributes: [.font: font])
    let w = min(220, max(44, ceil(measured.width) + 14))
    let tag = CATextLayer()
    tag.string = label
    tag.font = font
    tag.fontSize = 11
    tag.contentsScale = scale
    tag.alignmentMode = .center
    tag.foregroundColor = NSColor.white.cgColor
    tag.backgroundColor = color.withAlphaComponent(0.92).cgColor
    tag.cornerRadius = 4
    tag.masksToBounds = true
    tag.frame = CGRect(x: origin.x, y: origin.y, width: w, height: 18)
    return tag
  }
}
