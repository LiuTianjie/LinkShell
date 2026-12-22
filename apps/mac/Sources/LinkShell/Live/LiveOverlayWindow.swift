import AppKit
import CoreGraphics
import Foundation
import LinkShellScreen
import QuartzCore
import WebKit

/// Defense-in-depth SVG sanitizer & CSP-hardened HTML document builder for `render_svg_overlay`.
///
/// Enforces:
/// - Strict `<svg>...</svg>` root extraction and 64 KiB cap.
/// - Complete removal of `<script>`, `<foreignObject>`, active HTML/embed/SMIL-handler tags,
///   XML `<!DOCTYPE>`/`<!ENTITY>`/`<?...?>`, ALL `on*=` event handlers, `javascript:`/`vbscript:`/
///   `file:`/`data:text/html`/`data:image/svg+xml`, and ALL external `http://`/`https://`/`//` URLs.
/// - Safe internal `#id` gradient/filter/clip references preserved.
/// - Injects `pathLength="100"` on geometric shape elements for pure-CSS 320 ms `stroke-dashoffset`
///   draw-in animation with `allowsContentJavaScript = false` (zero JS execution).
enum LiveSvgSanitizer {
  static let maxInputBytes = 65_536
  static let cspHeaderValue = "default-src 'none'; style-src 'unsafe-inline'; img-src data:;"
  static let drawInDurationMs = 320
  static let strokeStaggerStepMs = 110
  static let maxTotalStaggerSpanMs = 2_200

  struct RenderItem: Equatable {
    let id: String
    let sanitizedSvg: String
    let rect: CGRect
    let ttlMs: Int
    let isNew: Bool
  }

  private static let blockedContainerTags = [
    "script", "foreignObject", "iframe", "object", "embed", "applet",
    "frame", "frameset", "form", "input", "textarea", "button",
    "audio", "video", "source", "track", "canvas", "math",
    "template", "portal", "noscript", "handler", "listener",
    "set", "animate", "animateMotion", "animateTransform", "feImage",
    "a", "image",
    "link", "meta", "base", "title", "head", "body", "html",
  ]

  static func sanitize(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.utf8.count <= maxInputBytes else { return nil }

    var s = trimmed
    // Strip XML processing instructions, DOCTYPE/ENTITY (XXE), CDATA wrappers, and comments.
    s = replacing(s, pattern: #"<\?[\s\S]*?\?>"#, with: "")
    s = replacing(s, pattern: #"<!DOCTYPE[\s\S]*?>"#, with: "", caseInsensitive: true)
    s = replacing(s, pattern: #"<!ENTITY[\s\S]*?>"#, with: "", caseInsensitive: true)
    s = replacing(s, pattern: #"<!--[\s\S]*?-->"#, with: "")
    s = replacing(s, pattern: #"<!\[CDATA\[[\s\S]*?\]\]>"#, with: "")

    // Run dangerous element removal to fixed point so nested obfuscations like `<scr<script>ipt>`
    // or HTML5 slash-separated tags like `<a/href="//evil.com/x">` and `<image/href=...>` cannot survive.
    for _ in 0..<4 {
      let before = s
      for tag in blockedContainerTags {
        s = replacing(
          s,
          pattern: "<\\s*\(tag)(?=[\\s/>])[^>]*>[\\s\\S]*?<\\s*/\\s*\(tag)\\s*>",
          with: "",
          caseInsensitive: true
        )
        s = replacing(
          s,
          pattern: "<\\s*/?\\s*\(tag)(?=[\\s/>])[^>]*>",
          with: "",
          caseInsensitive: true
        )
      }
      if s == before { break }
    }

    // Extract root `<svg ...>...</svg>` strictly (including `<svg/onload=...>`).
    guard let svgRange = firstMatchRange(s, pattern: #"<svg(?=[\s/>])[\s\S]*</svg\s*>"#, caseInsensitive: true) else {
      return nil
    }
    s = String(s[svgRange])

    // Sanitize `<style>` blocks (strip `@import`, `expression()`, external `url(...)`, keeping `url(#id)`).
    s = sanitizeStyleBlocks(s)

    // Tokenize and rebuild every opening tag's attributes (handling HTML5 `/` and whitespace
    // attribute separators cleanly without gluing tokens): strips ALL `on*=` handlers, `xmlns*`,
    // dangerous URI schemes, external `http(s)://` / `//` URLs, and unsafe inline `style` rules.
    s = sanitizeOpeningTagAttributes(s)

    // Final defense-in-depth scrub against residual `javascript:` / `vbscript:` / `http(s)://` tokens.
    s = replacing(s, pattern: #"javascript\s*:"#, with: "", caseInsensitive: true)
    s = replacing(s, pattern: #"vbscript\s*:"#, with: "", caseInsensitive: true)
    s = replacing(s, pattern: #"https?://[^\s"'`<>)]+"#, with: "", caseInsensitive: true)

    // Inject `pathLength="100"` and staggered `--ls-d` per-stroke CSS delays so multi-stroke
    // drawings animate smoothly stroke-by-stroke with zero JavaScript execution.
    s = injectStrokeAnimationMetadata(s)

    let finalSvg = s.trimmingCharacters(in: .whitespacesAndNewlines)
    guard finalSvg.lowercased().hasPrefix("<svg"), finalSvg.lowercased().hasSuffix("</svg>") else {
      return nil
    }
    return finalSvg
  }

  /// Wraps sanitized SVG overlay items into a transparent, click-through, CSP-hardened HTML document
  /// with smooth 320 ms CSS `stroke-dashoffset` draw-in animation and TTL fade-out.
  static func buildHTML(items: [RenderItem]) -> String {
    var bodyParts: [String] = []
    bodyParts.reserveCapacity(items.count)

    for item in items {
      let leftPct = String(format: "%.3f", min(1.0, max(0.0, Double(item.rect.minX))) * 100.0)
      let topPct = String(format: "%.3f", min(1.0, max(0.0, Double(item.rect.minY))) * 100.0)
      let widthPct = String(format: "%.3f", min(1.0, max(0.01, Double(item.rect.width))) * 100.0)
      let heightPct = String(format: "%.3f", min(1.0, max(0.01, Double(item.rect.height))) * 100.0)
      let fadeMs = 260
      let fadeDelayMs = max(drawInDurationMs, item.ttlMs - fadeMs)
      let animStyle: String
      if item.isNew {
        animStyle = "animation: ls-item-in 180ms ease-out 0ms forwards, ls-item-out \(fadeMs)ms ease-in \(fadeDelayMs)ms forwards;"
      } else {
        animStyle = "animation: ls-item-out \(fadeMs)ms ease-in \(fadeDelayMs)ms forwards;"
      }
      let cls = item.isNew ? "ls-svg-item ls-new" : "ls-svg-item"
      bodyParts.append(
        "<div class=\"\(cls)\" style=\"left:\(leftPct)%;top:\(topPct)%;width:\(widthPct)%;height:\(heightPct)%;\(animStyle)\">\(item.sanitizedSvg)</div>"
      )
    }

    return """
    <!DOCTYPE html>
    <html>
    <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="\(cspHeaderValue)">
    <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent !important;
      pointer-events: none;
      user-select: none;
      -webkit-user-select: none;
    }
    .ls-svg-stage {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
    }
    .ls-svg-item {
      position: absolute;
      pointer-events: none;
    }
    .ls-svg-item > svg {
      width: 100%;
      height: 100%;
      display: block;
      overflow: visible;
    }
    @keyframes ls-draw-in {
      from { stroke-dashoffset: 102; }
      to { stroke-dashoffset: 0; }
    }
    @keyframes ls-fill-in {
      0%, 55% { fill-opacity: 0; }
    }
    @keyframes ls-item-in {
      from { opacity: 0; }
      to { opacity: 1; }
    }
    @keyframes ls-item-out {
      from { opacity: 1; }
      to { opacity: 0; }
    }
    .ls-svg-item.ls-new :is(path, circle, ellipse, rect, polyline, polygon, line):not([stroke-dasharray]) {
      stroke-dasharray: 102;
      stroke-dashoffset: 102;
      animation:
        ls-draw-in \(drawInDurationMs)ms cubic-bezier(0.22, 1, 0.36, 1) var(--ls-d, 0ms) both,
        ls-fill-in 380ms ease-out var(--ls-d, 0ms) backwards;
    }
    .ls-svg-item.ls-new :is(path, circle, ellipse, rect, polyline, polygon, line)[stroke-dasharray] {
      animation: ls-fill-in 320ms ease-out var(--ls-d, 0ms) backwards;
    }
    </style>
    </head>
    <body><div class="ls-svg-stage">\(bodyParts.joined())</div></body>
    </html>
    """
  }

  private static func sanitizeCSS(_ css: String) -> String {
    // Neutralize CSS backslash escapes & numeric entities before matching dangerous directives/URLs.
    var out = replacing(css, pattern: #"\\[0-9a-fA-F]{1,6}\s?|\\."#, with: "")
    out = decodeNumericEntities(out)
    out = replacing(out, pattern: #"@import\b[^;}\n]*;?"#, with: "", caseInsensitive: true)
    out = replacing(out, pattern: #"expression\s*\([^)]*\)"#, with: "", caseInsensitive: true)
    out = replacing(out, pattern: #"behavior\s*:[^;}\n]*;?"#, with: "", caseInsensitive: true)
    out = replacing(out, pattern: #"-moz-binding\s*:[^;}\n]*;?"#, with: "", caseInsensitive: true)
    // Allow ONLY internal fragment references `url(#id)` inside CSS; block http(s)://, //, data:, javascript:.
    out = replacing(out, pattern: #"url\s*\(\s*(?:['"])?\s*(?!#)[^)]*\)"#, with: "none", caseInsensitive: true)
    return out
  }

  private static func sanitizeStyleBlocks(_ svg: String) -> String {
    guard let regex = try? NSRegularExpression(
      pattern: #"(<style\b[^>]*>)([\s\S]*?)(</style\s*>)"#,
      options: [.caseInsensitive]
    ) else { return svg }
    let ns = svg as NSString
    let matches = regex.matches(in: svg, range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return svg }
    var result = svg
    for m in matches.reversed() {
      let open = ns.substring(with: m.range(at: 1))
      let body = sanitizeCSS(ns.substring(with: m.range(at: 2)))
      let close = ns.substring(with: m.range(at: 3))
      if let range = Range(m.range, in: result) {
        result.replaceSubrange(range, with: open + body + close)
      }
    }
    return result
  }

  /// Rewrites every opening tag `<tag ...>` by tokenizing attributes with HTML5 whitespace + `/`
  /// separator semantics so payloads like `<svg/onload=alert(1)>` or `<path d="M0 0"/onclick="..."/>`
  /// are stripped completely and surviving attributes are cleanly space-delimited.
  private static func sanitizeOpeningTagAttributes(_ svg: String) -> String {
    guard let tagRegex = try? NSRegularExpression(
      pattern: #"<([a-zA-Z][a-zA-Z0-9:_-]*)((?:[\s/][^>]*)?)>"#,
      options: []
    ) else { return svg }

    let ns = svg as NSString
    let matches = tagRegex.matches(in: svg, range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return svg }

    var result = svg
    for m in matches.reversed() {
      let tagName = ns.substring(with: m.range(at: 1))
      let rawTail = ns.substring(with: m.range(at: 2))
      guard let fullRange = Range(m.range, in: result) else { continue }

      let trimmedEnd = rawTail.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
      let isSelfClosing = trimmedEnd.hasSuffix("/")
      let attrSlice = isSelfClosing ? String(trimmedEnd.dropLast()) : trimmedEnd
      let cleanedAttrs = rebuildSafeAttributes(from: attrSlice)
      let replacement = "<\(tagName)\(cleanedAttrs)\(isSelfClosing ? "/>" : ">")"
      result.replaceSubrange(fullRange, with: replacement)
    }
    return result
  }

  private static func rebuildSafeAttributes(from raw: String) -> String {
    let chars = Array(raw)
    let n = chars.count
    var i = 0
    var out = ""

    func isSep(_ c: Character) -> Bool {
      c == " " || c == "\t" || c == "\n" || c == "\r" || c == "\u{0C}" || c == "/"
    }
    func isWs(_ c: Character) -> Bool {
      c == " " || c == "\t" || c == "\n" || c == "\r" || c == "\u{0C}"
    }

    while i < n {
      while i < n && isSep(chars[i]) { i += 1 }
      guard i < n else { break }

      let nameStart = i
      while i < n && !isSep(chars[i]) && chars[i] != "=" && chars[i] != ">" {
        i += 1
      }
      let name = String(chars[nameStart..<i])
      guard !name.isEmpty else {
        i += 1
        continue
      }

      while i < n && isWs(chars[i]) { i += 1 }
      var hasValue = false
      var rawVal = ""
      if i < n && chars[i] == "=" {
        hasValue = true
        i += 1
        while i < n && isWs(chars[i]) { i += 1 }
        if i < n && (chars[i] == "\"" || chars[i] == "'" || chars[i] == "`") {
          let q = chars[i]
          i += 1
          let valStart = i
          while i < n && chars[i] != q { i += 1 }
          rawVal = String(chars[valStart..<i])
          if i < n && chars[i] == q { i += 1 }
        } else {
          let valStart = i
          while i < n && !isWs(chars[i]) && chars[i] != ">" {
            // Unquoted values in HTML5 can be terminated by `/attr=...` if another slash separator appears.
            if chars[i] == "/" && i + 1 < n && (chars[i + 1].isLetter || chars[i + 1] == "_") {
              break
            }
            i += 1
          }
          rawVal = String(chars[valStart..<i])
        }
      }

      let lowerName = name.lowercased()
      // Drop ALL event handlers (`on*`) and XML namespace declarations (`xmlns`, `xmlns:*`).
      if lowerName.hasPrefix("on") || lowerName == "xmlns" || lowerName.hasPrefix("xmlns:") {
        continue
      }
      // Reject malformed attribute names with control/quote characters.
      guard name.range(of: #"^[a-zA-Z_:][a-zA-Z0-9_.:-]*$"#, options: .regularExpression) != nil else {
        continue
      }

      if !hasValue {
        out += " \(name)"
        continue
      }

      if lowerName == "style" {
        let cleaned = sanitizeCSS(rawVal)
        let escaped = cleaned.replacingOccurrences(of: "\"", with: "&quot;")
        out += " style=\"\(escaped)\""
        continue
      }

      let normalized = decodeNumericEntitiesAndStripControls(rawVal).lowercased()
      let isUrlAttr = lowerName == "href" || lowerName == "xlink:href" || lowerName == "src"
        || lowerName == "action" || lowerName == "formaction" || lowerName == "poster"
        || lowerName == "data" || lowerName == "to" || lowerName == "from" || lowerName == "values"

      if isDangerousValue(normalized, strictUrl: isUrlAttr) {
        continue
      }

      var finalVal = rawVal
      if normalized.contains("url(") {
        finalVal = sanitizeCSS(rawVal)
      }
      let escaped = finalVal.replacingOccurrences(of: "\"", with: "&quot;")
      out += " \(name)=\"\(escaped)\""
    }
    return out
  }

  private static func isDangerousValue(_ normalizedLower: String, strictUrl: Bool) -> Bool {
    if normalizedLower.contains("javascript:")
      || normalizedLower.contains("vbscript:")
      || normalizedLower.contains("file:")
      || normalizedLower.contains("ftp:")
      || normalizedLower.contains("http://")
      || normalizedLower.contains("https://")
      || normalizedLower.contains("data:text/")
      || normalizedLower.contains("data:application/")
      || normalizedLower.contains("data:image/svg") {
      return true
    }
    if strictUrl {
      let trimmed = normalizedLower.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.hasPrefix("//") { return true }
      if trimmed.hasPrefix("data:") {
        let allowedRaster = trimmed.hasPrefix("data:image/png;")
          || trimmed.hasPrefix("data:image/jpeg;")
          || trimmed.hasPrefix("data:image/webp;")
          || trimmed.hasPrefix("data:image/gif;")
        return !allowedRaster
      }
    }
    return false
  }

  private static func decodeNumericEntities(_ raw: String) -> String {
    var s = raw
    if let hexRegex = try? NSRegularExpression(pattern: #"&#x([0-9a-fA-F]+);?"#, options: []) {
      let ns = s as NSString
      let matches = hexRegex.matches(in: s, range: NSRange(location: 0, length: ns.length))
      for m in matches.reversed() {
        let hexStr = ns.substring(with: m.range(at: 1))
        if let scalarVal = UInt32(hexStr, radix: 16), let scalar = UnicodeScalar(scalarVal),
           let range = Range(m.range, in: s) {
          s.replaceSubrange(range, with: String(Character(scalar)))
        }
      }
    }
    if let decRegex = try? NSRegularExpression(pattern: #"&#([0-9]+);?"#, options: []) {
      let ns = s as NSString
      let matches = decRegex.matches(in: s, range: NSRange(location: 0, length: ns.length))
      for m in matches.reversed() {
        let decStr = ns.substring(with: m.range(at: 1))
        if let scalarVal = UInt32(decStr), let scalar = UnicodeScalar(scalarVal),
           let range = Range(m.range, in: s) {
          s.replaceSubrange(range, with: String(Character(scalar)))
        }
      }
    }
    return s
  }

  private static func decodeNumericEntitiesAndStripControls(_ raw: String) -> String {
    let s = decodeNumericEntities(raw)
    return String(s.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F })
      .replacingOccurrences(of: " ", with: "")
  }

  private static func injectStrokeAnimationMetadata(_ svg: String) -> String {
    guard let regex = try? NSRegularExpression(
      pattern: #"<(path|circle|ellipse|rect|polyline|polygon|line)\b([^>]*?)(/?)>"#,
      options: [.caseInsensitive]
    ) else { return svg }
    let ns = svg as NSString
    let matches = regex.matches(in: svg, range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return svg }

    let total = matches.count
    let stepMs: Int
    if total <= 1 {
      stepMs = 0
    } else {
      stepMs = max(35, min(strokeStaggerStepMs, maxTotalStaggerSpanMs / (total - 1)))
    }

    var out = svg
    for idx in (0..<total).reversed() {
      let m = matches[idx]
      let tag = ns.substring(with: m.range(at: 1))
      var attrs = ns.substring(with: m.range(at: 2))
      let selfClose = ns.substring(with: m.range(at: 3))
      let delayMs = min(maxTotalStaggerSpanMs, idx * stepMs)

      let hasPathLength = attrs.range(of: #"\bpathlength\s*="#, options: [.regularExpression, .caseInsensitive]) != nil
      if !hasPathLength {
        attrs += " pathLength=\"100\""
      }

      if let styleRegex = try? NSRegularExpression(pattern: #"\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')"#, options: [.caseInsensitive]),
         let sm = styleRegex.firstMatch(in: attrs, range: NSRange(location: 0, length: (attrs as NSString).length)),
         let styleRange = Range(sm.range, in: attrs) {
        let aNS = attrs as NSString
        let existing = sm.range(at: 1).location != NSNotFound
          ? aNS.substring(with: sm.range(at: 1))
          : aNS.substring(with: sm.range(at: 2))
        let sep = existing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || existing.hasSuffix(";") ? "" : ";"
        attrs.replaceSubrange(styleRange, with: "style=\"\(existing)\(sep)--ls-d:\(delayMs)ms;\"")
      } else {
        attrs += " style=\"--ls-d:\(delayMs)ms;\""
      }

      if let range = Range(m.range, in: out) {
        out.replaceSubrange(range, with: "<\(tag)\(attrs)\(selfClose)>")
      }
    }
    return out
  }

  private static func replacing(_ input: String, pattern: String, with replacement: String, caseInsensitive: Bool = false) -> String {
    let opts: NSRegularExpression.Options = caseInsensitive ? [.caseInsensitive] : []
    guard let regex = try? NSRegularExpression(pattern: pattern, options: opts) else { return input }
    let range = NSRange(location: 0, length: (input as NSString).length)
    return regex.stringByReplacingMatches(in: input, options: [], range: range, withTemplate: replacement)
  }

  private static func firstMatchRange(_ input: String, pattern: String, caseInsensitive: Bool = false) -> Range<String.Index>? {
    let opts: NSRegularExpression.Options = caseInsensitive ? [.caseInsensitive] : []
    guard let regex = try? NSRegularExpression(pattern: pattern, options: opts) else { return nil }
    let nsRange = NSRange(location: 0, length: (input as NSString).length)
    guard let match = regex.firstMatch(in: input, options: [], range: nsRange) else { return nil }
    return Range(match.range, in: input)
  }
}

/// Local transparent click-through macOS overlay window + draggable Dive companion orb capsule.
///
/// - Renders sanitized `k: "svg"` artwork in a transparent, click-through `WKWebView` layered
///   strictly BELOW `DesktopLiveOverlayLayer` (so Codex aurora cursor & ripples always float above).
/// - Both windows stay visible in ScreenCaptureKit (`sharingType = .readOnly`, `alphaValue = 1.0`,
///   NO `CaptureExclusionRegistry` exclusion) so Mac & remote viewers share one canvas and Dive
///   can visually verify its own drawings.
/// - Positioned at `.popUpMenu` / `.popUpMenu + 1` so `ScreenPrivacy`'s black curtain always covers it.
enum DiveBadgeAction: Equatable {
  case clearCanvas
  case pause
  case stop

  /// The badge's action strip, in the system language.
  func title(_ language: NativeLanguage = .preferred()) -> String {
    switch self {
    case .clearCanvas: return language.pick(zh: "清空画布", en: "Clear Canvas", ja: "キャンバスを消去")
    case .pause: return language.pick(zh: "暂停", en: "Pause", ja: "一時停止")
    case .stop: return language.pick(zh: "关闭", en: "Close", ja: "閉じる")
    }
  }
}

/// What the badge's orb shows. The session sets it (`LiveSession.statusBadge`) because the words
/// beside the orb follow the system language and cannot be read for the state.
enum DiveStatusMood: Equatable {
  case neutral, connecting, thinking, speaking, acting, resting, alert
}

final class LiveOverlayWindow {
  struct SvgPatchResult: Equatable {
    let ok: Bool
    let matchedCount: Int
    let error: String?
    let elementSummary: [String]
  }

  private struct ActiveSvgItem {
    let id: String
    let rawSvg: String
    let sanitizedSvg: String
    let rect: CGRect
    let expiresAt: CFTimeInterval
    let ttlMs: Int
  }

  var onBadgeAction: ((DiveBadgeAction) -> Void)?
  var onWidgetDismiss: ((String) -> Void)?

  private var displayID: CGDirectDisplayID
  private var window: NSPanel?
  private var svgWebView: ClickThroughSVGWebView?
  private var vectorHostView: TransparentOverlayView?
  private let svgNavDelegate = SvgOverlayNavigationDelegate()
  private var svgLocalEpoch: Int = 0
  private var svgLastSeq: Int = -1
  private var activeSvgItems: [ActiveSvgItem] = []
  private var svgExpiryWork: DispatchWorkItem?
  private let widgetManager: LiveCanvasWidgetManager

  private var badgeWindow: NSPanel?
  private var badgeContentView: DiveBadgeContentView?

  /// Window ID of the floating Dive orb (`badgeWindow`) so standalone AI capture can exclude the
  /// status badge while keeping it visible to the user on the remote desktop stream.
  var badgeWindowID: CGWindowID? {
    guard let num = badgeWindow?.windowNumber, num > 0 else { return nil }
    return CGWindowID(num)
  }
  private var badgeLayer: DiveMascotBadgeLayer?
  private var badgeMenuExpanded = false
  private var badgeMenuCollapseWork: DispatchWorkItem?
  private var lastStatusText: String?
  private var lastStatusColorToken = "accent"
  private var lastStatusMood: DiveStatusMood = .neutral
  private var lastStatusPulsing = false
  private let overlayLayer = DesktopLiveOverlayLayer()
  private var screenObserver: NSObjectProtocol?
  private var closed = false

  init(displayID: CGDirectDisplayID) {
    self.displayID = displayID
    self.widgetManager = LiveCanvasWidgetManager(displayID: displayID)
    self.widgetManager.onDismiss = { [weak self] id in
      self?.onWidgetDismiss?(id)
    }
  }

  deinit {
    // Never capture `[weak self]` inside `deinit` (forming a weak reference during teardown can trap).
    let win = window
    let webView = svgWebView
    let expiry = svgExpiryWork
    let collapse = badgeMenuCollapseWork
    let badge = badgeWindow
    let obs = screenObserver
    let layer = overlayLayer
    window = nil
    svgWebView = nil
    vectorHostView = nil
    svgExpiryWork = nil
    badgeMenuCollapseWork = nil
    activeSvgItems.removeAll()
    badgeWindow = nil
    badgeContentView = nil
    badgeLayer = nil
    screenObserver = nil
    closed = true

    let cleanup = {
      expiry?.cancel()
      collapse?.cancel()
      if let obs { NotificationCenter.default.removeObserver(obs) }
      webView?.navigationDelegate = nil
      webView?.stopLoading()
      webView?.removeFromSuperview()
      layer.setStatus(text: nil, colorToken: "accent", pulsing: false)
      layer.clear()
      win?.orderOut(nil)
      win?.close()
      badge?.orderOut(nil)
      badge?.close()
    }
    if Thread.isMainThread { cleanup() } else { DispatchQueue.main.async(execute: cleanup) }
  }

  func open() {
    guard !Launch.dryRun else { return }
    onMain { [weak self] in
      guard let self, !self.closed else { return }
      self.createWindowLocked()
      self.installObserversLocked()
    }
  }

  func setDisplay(_ nextDisplayID: CGDirectDisplayID) {
    onMain { [weak self] in
      guard let self, !self.closed, self.displayID != nextDisplayID else { return }
      self.displayID = nextDisplayID
      self.repositionLocked(recenterBadge: true)
      self.widgetManager.setDisplay(nextDisplayID)
    }
  }

  /// Upserts a named click-through SVG layer (when `ttlMs <= 0`, stays persistent until removed/cleared).
  @discardableResult
  func upsertCanvasSvg(id: String, rawSvg: String, rect: CGRect = CGRect(x: 0, y: 0, width: 1, height: 1), ttlMs: Int = 0) -> Bool {
    guard let sanitized = LiveSvgSanitizer.sanitize(rawSvg) else { return false }
    onMain { [weak self] in
      guard let self, !self.closed else { return }
      let now = CACurrentMediaTime()
      let expiresAt: CFTimeInterval = ttlMs > 0 ? (now + Double(ttlMs) / 1000.0) : .infinity
      let renderTtl = ttlMs > 0 ? ttlMs : 3_600_000
      self.activeSvgItems.removeAll { $0.id == id || $0.expiresAt <= now }
      self.activeSvgItems.append(ActiveSvgItem(
        id: id,
        rawSvg: rawSvg,
        sanitizedSvg: sanitized,
        rect: rect,
        expiresAt: expiresAt,
        ttlMs: renderTtl
      ))
      if self.activeSvgItems.count > 16 {
        self.activeSvgItems.removeFirst(self.activeSvgItems.count - 16)
      }
      self.renderActiveSvgLocked(newIds: [id])
    }
    return true
  }

  /// Builds and renders a clean, hand-drawn animated highlight (`circle`, `box`, `underline`, `arrow`)
  /// anchored tightly to normalized screen rect `[0, 1]` with optional callout label.
  @discardableResult
  func upsertHighlight(
    id: String,
    rect: CGRect,
    style: String,
    color: String,
    label: String?,
    ttlMs: Int = 0
  ) -> Bool {
    let svg = Self.buildHighlightSvg(rect: rect, style: style, color: color, label: label)
    return upsertCanvasSvg(id: id, rawSvg: svg, rect: CGRect(x: 0, y: 0, width: 1, height: 1), ttlMs: ttlMs)
  }

  func upsertCanvasWidget(_ spec: LiveCanvasWidgetManager.WidgetSpec) {
    guard !Launch.dryRun else { return }
    widgetManager.upsert(spec)
  }

  func upsertCanvasWidgetReturningRect(_ spec: LiveCanvasWidgetManager.WidgetSpec) -> [Double]? {
    guard !Launch.dryRun else { return nil }
    return widgetManager.upsertReturningRect(spec)
  }

  func moveCanvasWidget(id: String, x: Double, y: Double) -> Bool {
    moveCanvasObject(id: id, rect: nil, x: x, y: y, w: nil, h: nil)
  }

  /// Moves and/or resizes an existing SVG artwork layer or floating card IN-PLACE in `<5ms`
  /// without redrawing SVG markup or replaying draw-in animations.
  func moveCanvasObject(
    id: String,
    rect: CGRect?,
    x: Double?,
    y: Double?,
    w: Double?,
    h: Double?
  ) -> Bool {
    moveCanvasObjectReturningRect(id: id, rect: rect, x: x, y: y, w: w, h: h).moved
  }

  /// Moves/resizes an existing SVG or floating card and returns the resulting normalized `[x, y, w, h]` rect
  /// so the host's spatial registry stays 100% synchronized for relative placement (`above`/`below`/`leftOf`/`rightOf`).
  func moveCanvasObjectReturningRect(
    id: String,
    rect: CGRect?,
    x: Double?,
    y: Double?,
    w: Double?,
    h: Double?
  ) -> (moved: Bool, rect: [Double]?) {
    var movedSvg = false
    var movedRect: [Double]?
    let run = { [weak self] in
      guard let self, !self.closed else { return }
      let now = CACurrentMediaTime()
      let aliveIndices = self.activeSvgItems.indices.filter { self.activeSvgItems[$0].expiresAt > now }
      let idx: Int? = {
        if let exact = aliveIndices.first(where: { self.activeSvgItems[$0].id == id }) { return exact }
        if id.isEmpty, aliveIndices.count == 1 { return aliveIndices[0] }
        return nil
      }()
      guard let idx else { return }
      let cur = self.activeSvgItems[idx]
      let nextRect: CGRect = {
        if let rect {
          let nx = min(0.96, max(0.0, Double(rect.origin.x)))
          let ny = min(0.96, max(0.0, Double(rect.origin.y)))
          let nw = min(1.0 - nx, max(0.04, Double(rect.size.width)))
          let nh = min(1.0 - ny, max(0.04, Double(rect.size.height)))
          return CGRect(x: nx, y: ny, width: nw, height: nh)
        }
        let nw = min(1.0, max(0.04, w ?? Double(cur.rect.size.width)))
        let nh = min(1.0, max(0.04, h ?? Double(cur.rect.size.height)))
        let nx = min(1.0 - nw, max(0.0, x ?? Double(cur.rect.origin.x)))
        let ny = min(1.0 - nh, max(0.0, y ?? Double(cur.rect.origin.y)))
        return CGRect(x: nx, y: ny, width: nw, height: nh)
      }()
      self.activeSvgItems[idx] = ActiveSvgItem(
        id: cur.id,
        rawSvg: cur.rawSvg,
        sanitizedSvg: cur.sanitizedSvg,
        rect: nextRect,
        expiresAt: cur.expiresAt,
        ttlMs: cur.ttlMs
      )
      self.renderActiveSvgLocked(newIds: [])
      func round4(_ v: Double) -> Double { (v * 10_000.0).rounded() / 10_000.0 }
      movedRect = [
        round4(Double(nextRect.minX)),
        round4(Double(nextRect.minY)),
        round4(Double(nextRect.width)),
        round4(Double(nextRect.height)),
      ]
      movedSvg = true
    }
    if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
    if movedSvg { return (true, movedRect) }
    if let x, let y {
      return widgetManager.moveReturningRect(id: id, x: x, y: y)
    }
    if let rect {
      return widgetManager.moveReturningRect(id: id, x: Double(rect.midX), y: Double(rect.midY))
    }
    return (false, nil)
  }

  /// Extracts up to `limit` concise opening tags (`<tag ...>`) and XML comments from stored raw SVG
  /// so callers can inspect exact markup and craft an exact patch on the next call.
  static func summarizeSvgElements(_ rawSvg: String, limit: Int = 24) -> [String] {
    guard limit > 0, !rawSvg.isEmpty else { return [] }
    guard let regex = try? NSRegularExpression(
      pattern: #"<!--[\s\S]*?-->|<[a-zA-Z][a-zA-Z0-9:_-]*(?:\s[^>]*)?/?>"#,
      options: []
    ) else { return [] }
    let ns = rawSvg as NSString
    let matches = regex.matches(in: rawSvg, range: NSRange(location: 0, length: ns.length))
    var out: [String] = []
    out.reserveCapacity(min(limit, matches.count))
    for m in matches.prefix(limit) {
      let snippet = ns.substring(with: m.range)
        .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      guard !snippet.isEmpty else { continue }
      if snippet.count > 140 {
        out.append(String(snippet.prefix(137)) + "...")
      } else {
        out.append(snippet)
      }
    }
    return out
  }

  /// Pure, unit-testable patcher operating on stored raw SVG markup (before sanitizer attribute injection):
  /// 1) Exact match -> 2) whitespace-tolerant regex -> 3) case-insensitive match (`find.count >= 4`),
  /// followed by optional `append` insertion right before closing `</svg>`.
  static func applySvgPatch(
    rawSvg: String,
    sanitizedSvg: String,
    find: String?,
    replace: String?,
    append: String?
  ) -> (updatedRaw: String, matchedCount: Int) {
    var updated = rawSvg.isEmpty ? sanitizedSvg : rawSvg
    var matchedCount = 0

    if let find, !find.isEmpty {
      let replacement = replace ?? ""

      // Tier 1: Exact literal match in raw SVG.
      var exactCount = 0
      var cursor = updated.startIndex
      while cursor < updated.endIndex,
            let r = updated.range(of: find, range: cursor..<updated.endIndex) {
        exactCount += 1
        cursor = r.upperBound
      }
      if exactCount > 0 {
        matchedCount = exactCount
        updated = updated.replacingOccurrences(of: find, with: replacement)
      } else if let pattern = buildWhitespaceTolerantPattern(for: find) {
        // Tier 2: Whitespace-tolerant regex match (handles indentation / newline differences).
        if let regex = try? NSRegularExpression(pattern: pattern, options: []) {
          let (next, count) = replaceMatches(in: updated, regex: regex, with: replacement)
          if count > 0 {
            updated = next
            matchedCount = count
          }
        }
        // Tier 3: Case-insensitive fallback for hex colors / attribute snippets (`find.count >= 4`).
        let trimmedFind = find.trimmingCharacters(in: .whitespacesAndNewlines)
        if matchedCount == 0,
           trimmedFind.count >= 4,
           let ciRegex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
          let (next, count) = replaceMatches(in: updated, regex: ciRegex, with: replacement)
          if count > 0 {
            updated = next
            matchedCount = count
          }
        }
      }
    }

    let trimmedAppend = append?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !trimmedAppend.isEmpty,
       let closeRegex = try? NSRegularExpression(pattern: #"</svg\s*>"#, options: [.caseInsensitive]) {
      let ns = updated as NSString
      let matches = closeRegex.matches(in: updated, range: NSRange(location: 0, length: ns.length))
      if let last = matches.last, let closeRange = Range(last.range, in: updated) {
        updated.replaceSubrange(closeRange, with: "\(trimmedAppend)</svg>")
      }
    }

    return (updatedRaw: updated, matchedCount: matchedCount)
  }

  private static func buildWhitespaceTolerantPattern(for find: String) -> String? {
    let trimmed = find.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
          let wsRegex = try? NSRegularExpression(pattern: #"\s+"#, options: []) else { return nil }
    let ns = trimmed as NSString
    let matches = wsRegex.matches(in: trimmed, range: NSRange(location: 0, length: ns.length))
    var parts: [String] = []
    var cursor = 0
    for m in matches {
      if m.range.location > cursor {
        parts.append(ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor)))
      }
      cursor = m.range.location + m.range.length
    }
    if cursor < ns.length {
      parts.append(ns.substring(from: cursor))
    }
    guard !parts.isEmpty else { return nil }

    var pattern = ""
    for (idx, tok) in parts.enumerated() {
      if idx > 0 {
        pattern += (tok == "/>" || tok == ">") ? #"\s*"# : #"\s+"#
      }
      if tok.hasSuffix("/>") && tok.count > 2 {
        let prefix = String(tok.dropLast(2))
        pattern += NSRegularExpression.escapedPattern(for: prefix) + #"\s*/>"#
      } else {
        pattern += NSRegularExpression.escapedPattern(for: tok)
      }
    }
    return pattern
  }

  private static func replaceMatches(
    in text: String,
    regex: NSRegularExpression,
    with replacement: String
  ) -> (String, Int) {
    let ns = text as NSString
    let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return (text, 0) }
    var out = text
    var count = 0
    for m in matches.reversed() {
      if let range = Range(m.range, in: out) {
        out.replaceSubrange(range, with: replacement)
        count += 1
      }
    }
    return (out, count)
  }

  /// Returns stored raw SVG markup, normalized rect, and concise element summary for `action: "get_svg"`.
  func inspectCanvasSvg(
    id: String
  ) -> (ok: Bool, id: String?, rect: [Double]?, rawSvg: String?, elementSummary: [String]) {
    var result: (ok: Bool, id: String?, rect: [Double]?, rawSvg: String?, elementSummary: [String]) = (
      ok: false, id: nil, rect: nil, rawSvg: nil, elementSummary: []
    )
    let run = { [weak self] in
      guard let self, !self.closed else { return }
      let now = CACurrentMediaTime()
      let idx: Int? = {
        if let exact = self.activeSvgItems.firstIndex(where: { $0.id == id && $0.expiresAt > now }) {
          return exact
        }
        if id.isEmpty {
          let alive = self.activeSvgItems.indices.filter { self.activeSvgItems[$0].expiresAt > now }
          if alive.count == 1 { return alive[0] }
        }
        return nil
      }()
      guard let idx else { return }
      let item = self.activeSvgItems[idx]
      let r = item.rect
      let roundedRect = [
        (Double(r.minX) * 1000.0).rounded() / 1000.0,
        (Double(r.minY) * 1000.0).rounded() / 1000.0,
        (Double(r.width) * 1000.0).rounded() / 1000.0,
        (Double(r.height) * 1000.0).rounded() / 1000.0,
      ]
      result = (
        ok: true,
        id: item.id,
        rect: roundedRect,
        rawSvg: item.rawSvg,
        elementSummary: Self.summarizeSvgElements(item.rawSvg)
      )
    }
    if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
    return result
  }

  /// Incrementally patches an existing SVG layer in place against stored `rawSvg` (exact, whitespace-tolerant,
  /// or case-insensitive substring replace; element append before `</svg>`; and/or rect move/resize),
  /// re-sanitizing through `LiveSvgSanitizer` for CSP/XSS safety and truthfully rejecting 0-match patches.
  func patchCanvasSvg(
    id: String,
    find: String?,
    replace: String?,
    append: String?,
    rect: CGRect?
  ) -> SvgPatchResult {
    var result = SvgPatchResult(ok: false, matchedCount: 0, error: "overlay window closed", elementSummary: [])
    let run = { [weak self] in
      guard let self, !self.closed else { return }
      let now = CACurrentMediaTime()
      let aliveIndices = self.activeSvgItems.indices.filter { self.activeSvgItems[$0].expiresAt > now }
      let idx: Int? = {
        if let exact = aliveIndices.first(where: { self.activeSvgItems[$0].id == id }) { return exact }
        if id.isEmpty, aliveIndices.count == 1 { return aliveIndices[0] }
        return nil
      }()
      guard let idx else {
        let activeIds = aliveIndices.map { self.activeSvgItems[$0].id }
        let err = activeIds.isEmpty
          ? "SVG layer '\(id)' not found (no active SVG layers)"
          : "SVG layer '\(id)' not found (active: \(activeIds.joined(separator: ", ")))"
        result = SvgPatchResult(ok: false, matchedCount: 0, error: err, elementSummary: [])
        return
      }
      let cur = self.activeSvgItems[idx]
      let hasFind = (find?.isEmpty == false)
      let hasAppend = (append?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
      guard hasFind || hasAppend || rect != nil else {
        result = SvgPatchResult(
          ok: false,
          matchedCount: 0,
          error: "patch requires find, append, or rect",
          elementSummary: Self.summarizeSvgElements(cur.rawSvg)
        )
        return
      }

      let (updatedRaw, matchedCount) = Self.applySvgPatch(
        rawSvg: cur.rawSvg,
        sanitizedSvg: cur.sanitizedSvg,
        find: find,
        replace: replace,
        append: append
      )
      if hasFind && matchedCount == 0 && !hasAppend {
        result = SvgPatchResult(
          ok: false,
          matchedCount: 0,
          error: "find substring not found in SVG",
          elementSummary: Self.summarizeSvgElements(cur.rawSvg)
        )
        return
      }

      guard let sanitized = LiveSvgSanitizer.sanitize(updatedRaw) else {
        result = SvgPatchResult(
          ok: false,
          matchedCount: matchedCount,
          error: "patched SVG failed sanitization",
          elementSummary: Self.summarizeSvgElements(cur.rawSvg)
        )
        return
      }
      let nextRect: CGRect = {
        guard let rect else { return cur.rect }
        let nx = min(0.96, max(0.0, Double(rect.origin.x)))
        let ny = min(0.96, max(0.0, Double(rect.origin.y)))
        let nw = min(1.0 - nx, max(0.04, Double(rect.size.width)))
        let nh = min(1.0 - ny, max(0.04, Double(rect.size.height)))
        return CGRect(x: nx, y: ny, width: nw, height: nh)
      }()
      self.activeSvgItems[idx] = ActiveSvgItem(
        id: cur.id,
        rawSvg: updatedRaw,
        sanitizedSvg: sanitized,
        rect: nextRect,
        expiresAt: cur.expiresAt,
        ttlMs: cur.ttlMs
      )
      self.renderActiveSvgLocked(newIds: [])
      result = SvgPatchResult(ok: true, matchedCount: matchedCount, error: nil, elementSummary: [])
    }
    if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
    return result
  }

  func removeCanvasObject(id: String) -> Bool {
    let removedWidget = widgetManager.remove(id: id)
    var removedSvg = false
    let run = { [weak self] in
      guard let self, !self.closed else { return }
      let before = self.activeSvgItems.count
      self.activeSvgItems.removeAll { $0.id == id }
      if self.activeSvgItems.count != before {
        removedSvg = true
        self.renderActiveSvgLocked(newIds: [])
      }
    }
    if Thread.isMainThread { run() } else { DispatchQueue.main.sync(execute: run) }
    return removedWidget || removedSvg
  }

  func clearCanvas() {
    widgetManager.clear()
    onMain { [weak self] in
      guard let self, !self.closed else { return }
      self.overlayLayer.clear()
      self.clearSvgLocked()
    }
  }

  /// Pure SVG builder for crisp text-anchored highlights (`circle`, `box`, `underline`, `arrow`).
  static func buildHighlightSvg(
    rect: CGRect,
    style: String,
    color: String,
    label: String?
  ) -> String {
    let strokeHex: String
    let fillRgba: String
    switch color.lowercased() {
    case "ok", "green", "mint":
      strokeHex = "#4cc38a"; fillRgba = "rgba(76,195,138,0.14)"
    case "warn", "orange", "amber", "yellow":
      strokeHex = "#f59e0b"; fillRgba = "rgba(245,158,11,0.15)"
    case "danger", "red", "coral":
      strokeHex = "#ff7b72"; fillRgba = "rgba(255,123,114,0.15)"
    default:
      strokeHex = "#8d9bff"; fillRgba = "rgba(141,155,255,0.15)"
    }

    let padX = max(0.008, min(0.025, rect.width * 0.14))
    let padY = max(0.008, min(0.024, rect.height * 0.25))
    let x = max(0.005, rect.minX - padX) * 1000.0
    let y = max(0.005, rect.minY - padY) * 1000.0
    let w = min(995.0 - x, max(24.0, (rect.width + padX * 2) * 1000.0))
    let h = min(995.0 - y, max(20.0, (rect.height + padY * 2) * 1000.0))
    let cx = x + w * 0.5
    let cy = y + h * 0.5

    var shapes: [String] = []
    switch style.lowercased() {
    case "box", "rect":
      shapes.append(
        "<rect x=\"\(Int(x))\" y=\"\(Int(y))\" width=\"\(Int(w))\" height=\"\(Int(h))\" rx=\"10\" fill=\"\(fillRgba)\" stroke=\"\(strokeHex)\" stroke-width=\"4.5\"/>"
      )
    case "underline", "line":
      let ly = Int(min(990.0, y + h))
      shapes.append(
        "<path d=\"M \(Int(x)) \(ly) Q \(Int(cx)) \(ly + 5) \(Int(x + w)) \(ly)\" fill=\"none\" stroke=\"\(strokeHex)\" stroke-width=\"5.5\" stroke-linecap=\"round\"/>"
      )
    case "arrow":
      let startX = cx > 500 ? max(40.0, x - 95.0) : min(960.0, x + w + 95.0)
      let startY = cy > 220 ? max(40.0, y - 65.0) : min(960.0, y + h + 65.0)
      let endX = cx > 500 ? max(10.0, x - 6.0) : min(990.0, x + w + 6.0)
      let endY = cy
      let angle = atan2(endY - startY, endX - startX)
      let headLen = 20.0
      let a1x = endX - headLen * cos(angle - 0.45)
      let a1y = endY - headLen * sin(angle - 0.45)
      let a2x = endX - headLen * cos(angle + 0.45)
      let a2y = endY - headLen * sin(angle + 0.45)
      let ctrlX = (startX + endX) * 0.5
      let ctrlY = startY
      shapes.append(
        "<path d=\"M \(Int(startX)) \(Int(startY)) Q \(Int(ctrlX)) \(Int(ctrlY)) \(Int(endX)) \(Int(endY))\" fill=\"none\" stroke=\"\(strokeHex)\" stroke-width=\"5\" stroke-linecap=\"round\"/>"
      )
      shapes.append(
        "<path d=\"M \(Int(a1x)) \(Int(a1y)) L \(Int(endX)) \(Int(endY)) L \(Int(a2x)) \(Int(a2y))\" fill=\"none\" stroke=\"\(strokeHex)\" stroke-width=\"5\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>"
      )
      shapes.append(
        "<rect x=\"\(Int(x))\" y=\"\(Int(y))\" width=\"\(Int(w))\" height=\"\(Int(h))\" rx=\"8\" fill=\"\(fillRgba)\" stroke=\"\(strokeHex)\" stroke-width=\"3\"/>"
      )
    default: // "circle" / hand-drawn highlight ellipse
      let rx = max(18.0, w * 0.56)
      let ry = max(16.0, h * 0.62)
      shapes.append(
        "<ellipse cx=\"\(Int(cx))\" cy=\"\(Int(cy))\" rx=\"\(Int(rx))\" ry=\"\(Int(ry))\" fill=\"\(fillRgba)\" stroke=\"\(strokeHex)\" stroke-width=\"4.5\"/>"
      )
    }

    if let rawLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines), !rawLabel.isEmpty {
      let safe = String(rawLabel.prefix(28))
        .replacingOccurrences(of: "&", with: "&amp;")
        .replacingOccurrences(of: "<", with: "&lt;")
        .replacingOccurrences(of: ">", with: "&gt;")
        .replacingOccurrences(of: "\"", with: "&quot;")
      let pillW = max(72.0, min(280.0, Double(safe.count) * 14.0 + 26.0))
      let pillH = 30.0
      let lx = max(12.0, min(988.0 - pillW, cx - pillW * 0.5))
      let ly = y > 46.0 ? (y - pillH - 10.0) : min(960.0, y + h + 10.0)
      shapes.append(
        "<rect x=\"\(Int(lx))\" y=\"\(Int(ly))\" width=\"\(Int(pillW))\" height=\"\(Int(pillH))\" rx=\"10\" fill=\"rgba(16,18,28,0.92)\" stroke=\"\(strokeHex)\" stroke-width=\"2\"/>"
      )
      shapes.append(
        "<text x=\"\(Int(lx + pillW * 0.5))\" y=\"\(Int(ly + 20))\" text-anchor=\"middle\" font-family=\"-apple-system, PingFang SC, sans-serif\" font-size=\"15\" font-weight=\"600\" fill=\"#ffffff\">\(safe)</text>"
      )
    }

    return "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 1000 1000\" preserveAspectRatio=\"none\">\(shapes.joined())</svg>"
  }

  /// Strips `k: "cursor"` items so `LiveOverlayWindow` NEVER draws a duplicate fake pointer arrow
  /// overlapping macOS's real cursor (converting legacy `s: "click"` cursors into a clean ripple halo
  /// when no ripple is already present).
  static func sanitizeOverlayItemsNoFakeCursor(_ items: [[String: Any]]) -> [[String: Any]] {
    let alreadyHasRipple = items.contains { ($0["k"] as? String) == "ripple" }
    var out: [[String: Any]] = []
    out.reserveCapacity(items.count)
    var synthesizedRipple = false
    for item in items {
      if (item["k"] as? String) == "cursor" {
        if !alreadyHasRipple && !synthesizedRipple,
           (item["s"] as? String) == "click",
           let x = (item["x"] as? NSNumber)?.doubleValue,
           let y = (item["y"] as? NSNumber)?.doubleValue,
           x.isFinite, y.isFinite {
          synthesizedRipple = true
          out.append([
            "k": "ripple",
            "id": "r-click-\(Int(Date().timeIntervalSince1970 * 1000))",
            "x": min(1.0, max(0.0, x)),
            "y": min(1.0, max(0.0, y)),
            "c": (item["c"] as? String) ?? "accent",
            "ttl": 600,
          ])
        }
        continue
      }
      out.append(item)
    }
    return out
  }

  func apply(epoch: Int, seq: Int, items: [[String: Any]]) {
    let filtered = Self.sanitizeOverlayItemsNoFakeCursor(items)
    let skipVectorClear = !items.isEmpty && filtered.isEmpty
    let payload: [String: Any] = ["epoch": epoch, "seq": seq, "items": filtered]
    onMain { [weak self] in
      guard let self, !self.closed else { return }
      if !skipVectorClear {
        self.overlayLayer.apply(payload)
      }
      self.applySvgItemsLocked(epoch: epoch, seq: seq, rawItems: filtered)
      if let window = self.window, window.alphaValue < 1.0 {
        window.alphaValue = 1.0
      }
    }
  }

  func setStatus(text: String?, colorToken: String, pulsing: Bool, mood: DiveStatusMood = .neutral) {
    onMain { [weak self] in
      guard let self, !self.closed else { return }
      // Use the independent draggable orb capsule window so users can drag it anywhere while
      // the full-screen annotation canvas remains 100% click-through.
      self.overlayLayer.setStatus(text: nil, colorToken: colorToken, pulsing: false)
      self.lastStatusText = text
      self.lastStatusColorToken = colorToken
      self.lastStatusPulsing = pulsing
      self.lastStatusMood = mood
      guard let text, !text.isEmpty else {
        self.badgeMenuExpanded = false
        self.badgeMenuCollapseWork?.cancel()
        self.badgeMenuCollapseWork = nil
        self.badgeWindow?.orderOut(nil)
        return
      }
      self.ensureBadgeWindowLocked()
      self.refreshBadgeLayoutLocked(text: text, colorToken: colorToken, pulsing: pulsing)
    }
  }

  private func refreshBadgeLayoutLocked(text: String, colorToken: String, pulsing: Bool) {
    guard let badgeLayer = self.badgeLayer,
          let badgeWindow = self.badgeWindow,
          let badgeView = self.badgeContentView else { return }
    let scale = badgeWindow.screen?.backingScaleFactor
      ?? self.screenForDisplay(self.displayID)?.backingScaleFactor
      ?? NSScreen.main?.backingScaleFactor
      ?? 2.0
    badgeLayer.syncScale(scale)
    let layout = badgeLayer.update(
      text: text,
      colorToken: colorToken,
      pulsing: pulsing,
      mood: self.lastStatusMood,
      menuExpanded: self.badgeMenuExpanded
    )
    badgeView.pillHitRect = layout.pillRectInAppKitView
    badgeView.actionButtonRects = layout.actionRectsInAppKitView
    var frame = badgeWindow.frame
    if abs(frame.width - layout.windowSize.width) > 0.5 || abs(frame.height - layout.windowSize.height) > 0.5 {
      // Keep top-center anchored so expanding/collapsing the mini action strip never shifts the orb pill.
      let midX = frame.midX
      let maxY = frame.maxY
      frame.size = layout.windowSize
      frame.origin.x = (midX - layout.windowSize.width * 0.5).rounded()
      frame.origin.y = (maxY - layout.windowSize.height).rounded()
      badgeWindow.setFrame(frame, display: true)
      badgeView.frame = NSRect(origin: .zero, size: layout.windowSize)
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      badgeLayer.frame = CGRect(origin: .zero, size: layout.windowSize)
      CATransaction.commit()
    }
    badgeWindow.orderFrontRegardless()
  }

  private func toggleBadgeMenuLocked() {
    guard !closed, let text = lastStatusText, !text.isEmpty else { return }
    badgeMenuExpanded.toggle()
    badgeMenuCollapseWork?.cancel()
    badgeMenuCollapseWork = nil
    if badgeMenuExpanded {
      let work = DispatchWorkItem { [weak self] in
        guard let self, !self.closed, self.badgeMenuExpanded else { return }
        self.badgeMenuExpanded = false
        self.badgeMenuCollapseWork = nil
        if let t = self.lastStatusText, !t.isEmpty {
          self.refreshBadgeLayoutLocked(text: t, colorToken: self.lastStatusColorToken, pulsing: self.lastStatusPulsing)
        }
      }
      badgeMenuCollapseWork = work
      DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(6), execute: work)
    }
    refreshBadgeLayoutLocked(text: text, colorToken: lastStatusColorToken, pulsing: lastStatusPulsing)
  }

  private func handleBadgeActionLocked(_ action: DiveBadgeAction) {
    badgeMenuExpanded = false
    badgeMenuCollapseWork?.cancel()
    badgeMenuCollapseWork = nil
    if let text = lastStatusText, !text.isEmpty {
      refreshBadgeLayoutLocked(text: text, colorToken: lastStatusColorToken, pulsing: lastStatusPulsing)
    }
    if action == .clearCanvas {
      overlayLayer.clear()
      clearSvgLocked()
      widgetManager.clear()
    }
    onBadgeAction?(action)
  }

  func optimisticBargeIn() {
    onMain { [weak self] in
      guard let self, !self.closed else { return }
      self.overlayLayer.optimisticBargeIn()
      self.svgLocalEpoch &+= 1
      self.svgLastSeq = -1
      self.clearSvgLocked()
      self.widgetManager.clear()
    }
  }

  func clear() {
    onMain { [weak self] in
      guard let self, !self.closed else { return }
      self.overlayLayer.setStatus(text: nil, colorToken: "accent", pulsing: false)
      self.overlayLayer.clear()
      self.clearSvgLocked()
      self.widgetManager.clear()
    }
  }

  func close() {
    onMain { [weak self] in
      guard let self, !self.closed else { return }
      self.closed = true
      if let obs = self.screenObserver {
        NotificationCenter.default.removeObserver(obs)
        self.screenObserver = nil
      }
      self.svgExpiryWork?.cancel()
      self.svgExpiryWork = nil
      self.badgeMenuCollapseWork?.cancel()
      self.badgeMenuCollapseWork = nil
      self.badgeMenuExpanded = false
      self.activeSvgItems.removeAll()
      self.widgetManager.clear()
      if let webView = self.svgWebView {
        webView.navigationDelegate = nil
        webView.stopLoading()
        webView.removeFromSuperview()
        self.svgWebView = nil
      }
      self.vectorHostView = nil
      self.overlayLayer.setStatus(text: nil, colorToken: "accent", pulsing: false)
      self.overlayLayer.clear()
      if let win = self.window {
        win.orderOut(nil)
        win.close()
        self.window = nil
      }
      if let badge = self.badgeWindow {
        badge.orderOut(nil)
        badge.close()
        self.badgeWindow = nil
        self.badgeContentView = nil
        self.badgeLayer = nil
      }
    }
  }

  // MARK: - Main-Thread Window Lifecycle

  private func createWindowLocked() {
    guard window == nil else { return }
    guard let screen = screenForDisplay(displayID) ?? NSScreen.main else { return }

    let win = NSPanel(
      contentRect: screen.frame,
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    win.setFrame(screen.frame, display: false)
    win.isReleasedWhenClosed = false
    win.hidesOnDeactivate = false
    win.isFloatingPanel = true
    win.becomesKeyOnlyIfNeeded = true
    win.canBecomeVisibleWithoutLogin = true
    win.backgroundColor = .clear
    win.isOpaque = false
    win.hasShadow = false
    win.ignoresMouseEvents = true
    win.sharingType = .readOnly
    // `.popUpMenu` sits above normal & fullscreen app Spaces, stays strictly below `ScreenPrivacy`
    // (`.screenSaver`), and is always composited into ScreenCaptureKit remote video frames.
    win.level = .popUpMenu
    win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    win.alphaValue = 1.0

    let localBounds = NSRect(origin: .zero, size: screen.frame.size)
    let content = TransparentOverlayView(frame: localBounds)

    // Layer 1 (bottom): transparent, click-through WKWebView for sanitized `k: "svg"` artwork.
    let webView = makeSvgWebView(frame: localBounds)
    content.addSubview(webView)
    self.svgWebView = webView

    // Layer 2 (top): transparent vector host strictly above WKWebView so Codex aurora cursor,
    // click ripples, boxes, arrows, and paths always float cleanly above SVG artwork.
    let vectorHost = TransparentOverlayView(frame: localBounds)
    vectorHost.autoresizingMask = [.width, .height]
    overlayLayer.frame = localBounds
    overlayLayer.contentsScale = screen.backingScaleFactor
    overlayLayer.setStageRect(localBounds)
    vectorHost.layer?.addSublayer(overlayLayer)
    content.addSubview(vectorHost)
    self.vectorHostView = vectorHost

    win.contentView = content
    win.orderFrontRegardless()

    self.window = win
  }

  private func makeSvgWebView(frame: NSRect) -> ClickThroughSVGWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.preferences.javaScriptCanOpenWindowsAutomatically = false
    config.defaultWebpagePreferences.allowsContentJavaScript = false

    let webView = ClickThroughSVGWebView(frame: frame, configuration: config)
    webView.autoresizingMask = [.width, .height]
    webView.setValue(false, forKey: "drawsBackground")
    webView.underPageBackgroundColor = .clear
    webView.wantsLayer = true
    webView.layer?.isOpaque = false
    webView.layer?.backgroundColor = NSColor.clear.cgColor
    webView.navigationDelegate = svgNavDelegate
    webView.isHidden = true
    return webView
  }

  private func applySvgItemsLocked(epoch: Int, seq: Int, rawItems: [[String: Any]]) {
    if epoch < svgLocalEpoch { return }
    if epoch == svgLocalEpoch && seq > 0 && seq <= svgLastSeq { return }
    if epoch > svgLocalEpoch {
      svgLastSeq = -1
    }
    svgLocalEpoch = epoch
    svgLastSeq = seq

    if rawItems.isEmpty {
      clearSvgLocked()
      return
    }

    let now = CACurrentMediaTime()
    let hasIncomingSvgKey = rawItems.contains { ($0["k"] as? String) == "svg" }
    guard hasIncomingSvgKey else {
      // Transient cursor / ripple / box update: preserve non-expired SVG artwork without flicker.
      let before = activeSvgItems.count
      activeSvgItems.removeAll { $0.expiresAt <= now }
      if activeSvgItems.count != before {
        renderActiveSvgLocked(newIds: [])
      }
      return
    }

    var prevById: [String: String] = [:]
    let survivingPrev = activeSvgItems.filter { $0.expiresAt > now }
    for prev in survivingPrev {
      prevById[prev.id] = prev.sanitizedSvg
    }

    var parsedIncoming: [(item: ActiveSvgItem, append: Bool)] = []
    var newIds = Set<String>()
    for raw in rawItems {
      guard case let .svg(id, rawSvg, rect, ttlMs, append) = LiveOverlayElement.parse(raw),
            let sanitized = LiveSvgSanitizer.sanitize(rawSvg) else { continue }
      if prevById[id] != sanitized {
        newIds.insert(id)
      }
      let activeItem = ActiveSvgItem(
        id: id,
        rawSvg: rawSvg,
        sanitizedSvg: sanitized,
        rect: rect,
        expiresAt: now + Double(ttlMs) / 1000.0,
        ttlMs: ttlMs
      )
      parsedIncoming.append((activeItem, append))
    }

    let shouldAppend = !parsedIncoming.isEmpty && parsedIncoming.allSatisfy(\.append)
    if shouldAppend {
      let incomingIds = Set(parsedIncoming.map { $0.item.id })
      var merged = survivingPrev.filter { !incomingIds.contains($0.id) }
      merged.append(contentsOf: parsedIncoming.map(\.item))
      if merged.count > 12 {
        merged.removeFirst(merged.count - 12)
      }
      activeSvgItems = merged
    } else {
      activeSvgItems = parsedIncoming.map(\.item)
    }
    renderActiveSvgLocked(newIds: newIds)
  }

  private func renderActiveSvgLocked(newIds: Set<String>) {
    svgExpiryWork?.cancel()
    svgExpiryWork = nil

    let now = CACurrentMediaTime()
    activeSvgItems.removeAll { $0.expiresAt <= now }
    guard !activeSvgItems.isEmpty else {
      svgWebView?.isHidden = true
      svgWebView?.loadHTMLString("", baseURL: nil)
      return
    }

    guard let webView = svgWebView else { return }
    let renderItems = activeSvgItems.map { item -> LiveSvgSanitizer.RenderItem in
      let remainingMs = item.expiresAt.isInfinite
        ? 3_600_000
        : max(200, Int(((item.expiresAt - now) * 1000.0).rounded()))
      return LiveSvgSanitizer.RenderItem(
        id: item.id,
        sanitizedSvg: item.sanitizedSvg,
        rect: item.rect,
        ttlMs: remainingMs,
        isNew: newIds.contains(item.id)
      )
    }
    let html = LiveSvgSanitizer.buildHTML(items: renderItems)
    webView.isHidden = false
    webView.alphaValue = 1.0
    webView.loadHTMLString(html, baseURL: nil)

    if let earliestExpiry = activeSvgItems.map(\.expiresAt).filter(\.isFinite).min() {
      let delayMs = max(50, Int(((earliestExpiry - now) * 1000.0).rounded()) + 40)
      let work = DispatchWorkItem { [weak self] in
        guard let self, !self.closed else { return }
        self.svgExpiryWork = nil
        self.renderActiveSvgLocked(newIds: [])
      }
      svgExpiryWork = work
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: work)
    }
  }

  private func clearSvgLocked() {
    svgExpiryWork?.cancel()
    svgExpiryWork = nil
    activeSvgItems.removeAll()
    svgWebView?.isHidden = true
    svgWebView?.loadHTMLString("", baseURL: nil)
  }

  private func ensureBadgeWindowLocked() {
    guard badgeWindow == nil else { return }
    guard let screen = screenForDisplay(displayID) ?? NSScreen.main else { return }
    let pad = DiveMascotBadgeLayer.shadowPad
    let initialSize = CGSize(width: 176 + pad * 2, height: DiveMascotBadgeLayer.pillHeight + pad * 2)
    let origin = CGPoint(
      x: (screen.frame.midX - initialSize.width * 0.5).rounded(),
      y: (screen.frame.maxY - 32 - DiveMascotBadgeLayer.pillHeight - pad).rounded()
    )
    let win = NSPanel(
      contentRect: NSRect(origin: origin, size: initialSize),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    win.isReleasedWhenClosed = false
    win.hidesOnDeactivate = false
    win.isFloatingPanel = true
    win.becomesKeyOnlyIfNeeded = true
    win.canBecomeVisibleWithoutLogin = true
    win.backgroundColor = .clear
    win.isOpaque = false
    // Zero window-level shadow; the CALayer renders a soft pill-contoured shadow well inside
    // 32pt transparent window padding so shadow alpha decays to 0 before the window edge.
    win.hasShadow = false
    win.ignoresMouseEvents = false
    win.isMovableByWindowBackground = false
    win.sharingType = .readOnly
    // Float 1 level above the full-screen sketch canvas, strictly below `.screenSaver` curtain.
    win.level = NSWindow.Level(rawValue: NSWindow.Level.popUpMenu.rawValue + 1)
    win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    win.alphaValue = 1.0

    let badge = DiveMascotBadgeLayer()
    badge.frame = CGRect(origin: .zero, size: initialSize)
    badge.syncScale(screen.backingScaleFactor)

    let content = DiveBadgeContentView(frame: NSRect(origin: .zero, size: initialSize), badgeLayer: badge)
    content.onToggleMenu = { [weak self] in
      self?.toggleBadgeMenuLocked()
    }
    content.onAction = { [weak self] action in
      self?.handleBadgeActionLocked(action)
    }
    win.contentView = content

    self.badgeWindow = win
    self.badgeContentView = content
    self.badgeLayer = badge
  }

  private func installObserversLocked() {
    if screenObserver == nil {
      screenObserver = NotificationCenter.default.addObserver(
        forName: NSApplication.didChangeScreenParametersNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        self?.repositionLocked(recenterBadge: false)
      }
    }
  }

  private func repositionLocked(recenterBadge: Bool) {
    guard let screen = screenForDisplay(displayID) ?? NSScreen.main else { return }
    if let win = window {
      win.setFrame(screen.frame, display: false)
      let localBounds = NSRect(origin: .zero, size: screen.frame.size)
      win.contentView?.frame = localBounds
      svgWebView?.frame = localBounds
      vectorHostView?.frame = localBounds
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      overlayLayer.frame = localBounds
      overlayLayer.contentsScale = screen.backingScaleFactor
      overlayLayer.setStageRect(localBounds)
      CATransaction.commit()
    }

    if let badge = badgeWindow, let badgeLayer = badgeLayer {
      badgeLayer.syncScale(screen.backingScaleFactor)
      if recenterBadge || !badge.frame.intersects(screen.frame) {
        let size = badge.frame.size
        let pad = DiveMascotBadgeLayer.shadowPad
        let nextOrigin = CGPoint(
          x: (screen.frame.midX - size.width * 0.5).rounded(),
          y: (screen.frame.maxY - 32 - DiveMascotBadgeLayer.pillHeight - pad).rounded()
        )
        badge.setFrameOrigin(nextOrigin)
        if badge.isVisible {
          badge.orderFrontRegardless()
        }
      }
    }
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

/// Strictly non-opaque, 100% click-through root view for the annotation window.
private final class TransparentOverlayView: NSView {
  override var isOpaque: Bool { false }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer = makeBackingLayer()
  }

  required init?(coder: NSCoder) { nil }

  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  override func makeBackingLayer() -> CALayer {
    let l = CALayer()
    l.backgroundColor = NSColor.clear.cgColor
    l.isOpaque = false
    return l
  }
}

/// Strictly click-through, transparent `WKWebView` subclass for sanitized SVG artwork.
private final class ClickThroughSVGWebView: WKWebView {
  override var isOpaque: Bool { false }
  override var acceptsFirstResponder: Bool { false }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// Locks the SVG overlay `WKWebView` strictly to local `about:blank` HTML string loads.
private final class SvgOverlayNavigationDelegate: NSObject, WKNavigationDelegate {
  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    let urlString = navigationAction.request.url?.absoluteString ?? ""
    if navigationAction.navigationType == .other && (urlString.isEmpty || urlString == "about:blank") {
      decisionHandler(.allow)
    } else {
      decisionHandler(.cancel)
    }
  }
}

/// Non-opaque draggable content view for the Dive companion orb pill:
/// - Restricts hit-testing strictly to the visible pill & mini action strip so transparent shadow
///   padding is 100% click-through to windows underneath.
/// - Distinguishes drag (`>= 4pt` movement) from single-click (toggles mini action strip or fires
///   1-tap action) so dragging remains 100% effortless.
/// - Automatically updates Retina `contentsScale` across mixed-DPI monitors (`1x` / `2x`).
private final class DiveBadgeContentView: NSView {
  private let badgeLayer: DiveMascotBadgeLayer
  var pillHitRect: CGRect = .zero
  var actionButtonRects: [(action: DiveBadgeAction, rect: CGRect)] = []
  var onToggleMenu: (() -> Void)?
  var onAction: ((DiveBadgeAction) -> Void)?

  override var isOpaque: Bool { false }

  init(frame frameRect: NSRect, badgeLayer: DiveMascotBadgeLayer) {
    self.badgeLayer = badgeLayer
    super.init(frame: frameRect)
    wantsLayer = true
    let root = makeBackingLayer()
    root.addSublayer(badgeLayer)
    layer = root
  }

  required init?(coder: NSCoder) { nil }

  override func makeBackingLayer() -> CALayer {
    let l = CALayer()
    l.backgroundColor = NSColor.clear.cgColor
    l.isOpaque = false
    return l
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    let local = convert(point, from: superview)
    if pillHitRect.contains(local) { return self }
    if actionButtonRects.contains(where: { $0.rect.contains(local) }) { return self }
    return nil
  }

  override func mouseDown(with event: NSEvent) {
    guard let win = window else { return }
    let startScreen = NSEvent.mouseLocation
    let startOrigin = win.frame.origin
    let downLocal = convert(event.locationInWindow, from: nil)
    var didDrag = false

    win.trackEvents(matching: [.leftMouseDragged, .leftMouseUp], timeout: 30.0, mode: .eventTracking) { nextEvent, stop in
      guard let nextEvent else {
        stop.pointee = true
        return
      }
      switch nextEvent.type {
      case .leftMouseDragged:
        let cur = NSEvent.mouseLocation
        let dx = cur.x - startScreen.x
        let dy = cur.y - startScreen.y
        if !didDrag && hypot(dx, dy) >= 4.0 {
          didDrag = true
        }
        if didDrag {
          win.setFrameOrigin(CGPoint(x: (startOrigin.x + dx).rounded(), y: (startOrigin.y + dy).rounded()))
        }
      case .leftMouseUp:
        stop.pointee = true
      default:
        break
      }
    }

    guard !didDrag else { return }
    if let hitAction = actionButtonRects.first(where: { $0.rect.contains(downLocal) }) {
      onAction?(hitAction.action)
    } else if pillHitRect.contains(downLocal) {
      onToggleMenu?()
    }
  }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
    layer?.contentsScale = scale
    badgeLayer.syncScale(scale)
  }
}

/// Draggable, Apple-grade LinkShell Dive companion orb capsule rendered at native Retina scale
/// inside 32pt transparent padding (`shadowRadius = 8`, `3σ + offset = 27pt < 32pt`) so the soft
/// drop shadow decays to mathematical zero before the `NSWindow` bounds — zero rectangular clipping.
private final class DiveMascotBadgeLayer: CALayer {
  struct LayoutResult {
    let windowSize: CGSize
    let pillRectInAppKitView: CGRect
    let actionRectsInAppKitView: [(action: DiveBadgeAction, rect: CGRect)]
  }

  static let shadowPad: CGFloat = 32
  static let pillHeight: CGFloat = 38
  private static let orbSize: CGFloat = 26
  private static let menuGap: CGFloat = 6
  private static let menuHeight: CGFloat = 28

  private let pill = CALayer()
  private let pillTopSheen = CAGradientLayer()
  private let orbContainer = CALayer()
  private let orbGradient = CAGradientLayer()
  private let orbSheen = CAGradientLayer()
  private let orbRim = CAShapeLayer()
  private let orbCheeks = CAShapeLayer()
  private let orbEyes = CAShapeLayer()
  private let orbHighlights = CAShapeLayer()
  private let titleLabel = CATextLayer()
  private let statusDotHalo = CALayer()
  private let statusDot = CALayer()
  private let menuStrip = CALayer()
  private var menuButtons: [(action: DiveBadgeAction, title: String, danger: Bool, layer: CALayer, label: CATextLayer)] = []

  override init() {
    super.init()
    isGeometryFlipped = true
    isOpaque = false
    backgroundColor = NSColor.clear.cgColor
    actions = ["bounds": NSNull(), "position": NSNull()]

    // Obsidian translucent glass pill with soft unclipped drop shadow.
    pill.backgroundColor = NSColor(srgbRed: 0.075, green: 0.082, blue: 0.110, alpha: 0.88).cgColor
    pill.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor
    pill.borderWidth = 0.75
    pill.cornerRadius = Self.pillHeight * 0.5
    pill.masksToBounds = false
    pill.shadowColor = NSColor.black.cgColor
    pill.shadowOpacity = 0.28
    pill.shadowRadius = 8
    pill.shadowOffset = CGSize(width: 0, height: 3)
    pill.actions = ["bounds": NSNull(), "position": NSNull(), "borderColor": NSNull(), "shadowPath": NSNull()]
    addSublayer(pill)

    // Delicate top-edge glass sheen inside the pill silhouette.
    pillTopSheen.cornerRadius = Self.pillHeight * 0.5
    pillTopSheen.masksToBounds = true
    pillTopSheen.startPoint = CGPoint(x: 0.5, y: 0.0)
    pillTopSheen.endPoint = CGPoint(x: 0.5, y: 1.0)
    pillTopSheen.colors = [
      NSColor.white.withAlphaComponent(0.11).cgColor,
      NSColor.white.withAlphaComponent(0.02).cgColor,
      NSColor.white.withAlphaComponent(0.0).cgColor,
    ]
    pillTopSheen.locations = [0.0, 0.42, 1.0]
    pillTopSheen.actions = ["bounds": NSNull(), "position": NSNull()]
    pill.addSublayer(pillTopSheen)

    // Luminous Apple-grade companion orb jewel (26x26pt).
    let orbRect = CGRect(x: 0, y: 0, width: Self.orbSize, height: Self.orbSize)
    orbContainer.bounds = orbRect
    orbContainer.anchorPoint = .zero
    orbContainer.cornerRadius = Self.orbSize * 0.5
    orbContainer.masksToBounds = true
    orbContainer.actions = ["position": NSNull()]

    orbGradient.frame = orbRect
    orbGradient.startPoint = CGPoint(x: 0.12, y: 0.08)
    orbGradient.endPoint = CGPoint(x: 0.88, y: 0.94)
    orbGradient.colors = [
      NSColor(srgbRed: 0.36, green: 0.47, blue: 0.99, alpha: 1.0).cgColor,
      NSColor(srgbRed: 0.28, green: 0.78, blue: 0.97, alpha: 1.0).cgColor,
    ]
    orbGradient.actions = ["colors": NSNull()]
    orbContainer.addSublayer(orbGradient)

    // Soft glass dome highlight at top of the orb.
    orbSheen.frame = CGRect(x: 2, y: 1, width: Self.orbSize - 4, height: Self.orbSize * 0.52)
    orbSheen.cornerRadius = (Self.orbSize - 4) * 0.48
    orbSheen.startPoint = CGPoint(x: 0.5, y: 0.0)
    orbSheen.endPoint = CGPoint(x: 0.5, y: 1.0)
    orbSheen.colors = [
      NSColor.white.withAlphaComponent(0.42).cgColor,
      NSColor.white.withAlphaComponent(0.0).cgColor,
    ]
    orbContainer.addSublayer(orbSheen)

    // Crisp hairline inner glass rim.
    orbRim.path = CGPath(ellipseIn: orbRect.insetBy(dx: 0.5, dy: 0.5), transform: nil)
    orbRim.fillColor = nil
    orbRim.strokeColor = NSColor.white.withAlphaComponent(0.28).cgColor
    orbRim.lineWidth = 0.75
    orbContainer.addSublayer(orbRim)

    // Subtle soft blush dots that give the orb warmth when active.
    orbCheeks.fillColor = NSColor.white.withAlphaComponent(0.22).cgColor
    orbCheeks.strokeColor = nil
    orbCheeks.actions = ["path": NSNull(), "opacity": NSNull()]
    orbContainer.addSublayer(orbCheeks)

    // Expressive eyes rendered crisply at native Retina scale.
    orbEyes.strokeColor = NSColor.white.withAlphaComponent(0.96).cgColor
    orbEyes.fillColor = NSColor.white.withAlphaComponent(0.96).cgColor
    orbEyes.lineWidth = 1.85
    orbEyes.lineCap = .round
    orbEyes.lineJoin = .round
    orbEyes.actions = ["path": NSNull(), "fillColor": NSNull()]
    orbContainer.addSublayer(orbEyes)

    // Tiny bright upper-left catchlights for living glass depth.
    orbHighlights.fillColor = NSColor(srgbRed: 0.25, green: 0.34, blue: 0.72, alpha: 0.22).cgColor
    orbHighlights.strokeColor = nil
    orbHighlights.actions = ["path": NSNull(), "fillColor": NSNull()]
    orbContainer.addSublayer(orbHighlights)

    pill.addSublayer(orbContainer)

    titleLabel.alignmentMode = .left
    titleLabel.actions = ["string": NSNull(), "bounds": NSNull(), "position": NSNull()]
    pill.addSublayer(titleLabel)

    statusDotHalo.cornerRadius = 5.5
    statusDotHalo.backgroundColor = LiveOverlayPalette.color(for: "accent").withAlphaComponent(0.22).cgColor
    statusDotHalo.actions = ["backgroundColor": NSNull(), "position": NSNull()]
    pill.addSublayer(statusDotHalo)

    statusDot.cornerRadius = 3.25
    statusDot.backgroundColor = LiveOverlayPalette.color(for: "accent").cgColor
    statusDot.actions = ["backgroundColor": NSNull(), "position": NSNull()]
    pill.addSublayer(statusDot)

    // Compact 1-tap mini action strip shown only when the user clicks (not drags) the orb pill.
    menuStrip.backgroundColor = NSColor(srgbRed: 0.075, green: 0.082, blue: 0.110, alpha: 0.92).cgColor
    menuStrip.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor
    menuStrip.borderWidth = 0.75
    menuStrip.cornerRadius = Self.menuHeight * 0.5
    menuStrip.masksToBounds = false
    menuStrip.shadowColor = NSColor.black.cgColor
    menuStrip.shadowOpacity = 0.24
    menuStrip.shadowRadius = 6
    menuStrip.shadowOffset = CGSize(width: 0, height: 2)
    menuStrip.isHidden = true
    menuStrip.actions = ["bounds": NSNull(), "position": NSNull(), "hidden": NSNull(), "shadowPath": NSNull()]
    addSublayer(menuStrip)

    let specs: [(DiveBadgeAction, String, Bool)] = [
      (.clearCanvas, DiveBadgeAction.clearCanvas.title(), false),
      (.pause, DiveBadgeAction.pause.title(), false),
      (.stop, DiveBadgeAction.stop.title(), true),
    ]
    for (action, title, isDanger) in specs {
      let btn = CALayer()
      btn.cornerRadius = (Self.menuHeight - 6) * 0.5
      btn.backgroundColor = isDanger
        ? NSColor(srgbRed: 1.0, green: 0.42, blue: 0.40, alpha: 0.16).cgColor
        : NSColor.white.withAlphaComponent(0.08).cgColor
      btn.actions = ["bounds": NSNull(), "position": NSNull()]
      let lbl = CATextLayer()
      lbl.alignmentMode = .center
      lbl.font = NSFont.systemFont(ofSize: 12, weight: .medium)
      lbl.fontSize = 12
      lbl.foregroundColor = isDanger
        ? NSColor(srgbRed: 1.0, green: 0.62, blue: 0.60, alpha: 0.98).cgColor
        : NSColor.white.withAlphaComponent(0.92).cgColor
      lbl.string = title
      lbl.actions = ["bounds": NSNull(), "position": NSNull()]
      btn.addSublayer(lbl)
      menuStrip.addSublayer(btn)
      menuButtons.append((action, title, isDanger, btn, lbl))
    }

    syncScale(NSScreen.main?.backingScaleFactor ?? 2.0)
  }

  override init(layer: Any) {
    super.init(layer: layer)
  }

  required init?(coder: NSCoder) { nil }

  func syncScale(_ rawScale: CGFloat) {
    let scale = max(1.0, rawScale)
    contentsScale = scale
    pill.contentsScale = scale
    pillTopSheen.contentsScale = scale
    orbContainer.contentsScale = scale
    orbGradient.contentsScale = scale
    orbSheen.contentsScale = scale
    orbRim.contentsScale = scale
    orbCheeks.contentsScale = scale
    orbEyes.contentsScale = scale
    orbHighlights.contentsScale = scale
    titleLabel.contentsScale = scale
    statusDotHalo.contentsScale = scale
    statusDot.contentsScale = scale
    menuStrip.contentsScale = scale
    for item in menuButtons {
      item.layer.contentsScale = scale
      item.label.contentsScale = scale
    }
  }

  func update(text: String, colorToken: String, pulsing: Bool, mood: DiveStatusMood = .neutral, menuExpanded: Bool = false) -> LayoutResult {
    let color = LiveOverlayPalette.color(for: colorToken)
    let attributed = Self.makeAttributedTitle(text)
    let measured = attributed.size()
    let textW = ceil(measured.width) + 2
    let textH = ceil(measured.height)
    let h = Self.pillHeight
    let pad = Self.shadowPad
    let pillW = ceil(6 + Self.orbSize + 9 + textW + 10 + 11 + 10)

    let menuBtnFont = NSFont.systemFont(ofSize: 12, weight: .medium)
    let btnWidths: [CGFloat] = menuButtons.map { item in
      ceil((item.title as NSString).size(withAttributes: [.font: menuBtnFont]).width) + 16
    }
    let menuInnerGap: CGFloat = 4
    let menuPadX: CGFloat = 4
    let menuW = menuPadX * 2 + btnWidths.reduce(0, +) + menuInnerGap * CGFloat(max(0, btnWidths.count - 1))

    let contentW = menuExpanded ? max(pillW, menuW) : pillW
    let extraH: CGFloat = menuExpanded ? (Self.menuGap + Self.menuHeight) : 0
    let winSize = CGSize(width: contentW + pad * 2, height: h + extraH + pad * 2)
    let pillX = (winSize.width - pillW) * 0.5

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    pill.frame = CGRect(x: pillX, y: pad, width: pillW, height: h)
    pillTopSheen.frame = pill.bounds
    pill.shadowPath = CGPath(roundedRect: pill.bounds, cornerWidth: h * 0.5, cornerHeight: h * 0.5, transform: nil)
    pill.borderColor = color.withAlphaComponent(0.26).cgColor
    orbContainer.position = CGPoint(x: 6, y: (h - Self.orbSize) * 0.5)
    orbGradient.colors = orbColors(for: mood, colorToken: colorToken)
    titleLabel.string = attributed
    titleLabel.frame = CGRect(x: 6 + Self.orbSize + 9, y: (h - textH) * 0.5 - 0.5, width: textW, height: textH + 1)
    let dotCenterX = pillW - 15.5
    let dotCenterY = h * 0.5
    statusDotHalo.backgroundColor = color.withAlphaComponent(0.24).cgColor
    statusDotHalo.frame = CGRect(x: dotCenterX - 5.5, y: dotCenterY - 5.5, width: 11, height: 11)
    statusDot.backgroundColor = color.cgColor
    statusDot.frame = CGRect(x: dotCenterX - 3.25, y: dotCenterY - 3.25, width: 6.5, height: 6.5)
    updateEyes(mood: mood)

    var actionRectsAppKit: [(action: DiveBadgeAction, rect: CGRect)] = []
    if menuExpanded {
      let menuX = (winSize.width - menuW) * 0.5
      let menuY = pad + h + Self.menuGap
      menuStrip.isHidden = false
      menuStrip.frame = CGRect(x: menuX, y: menuY, width: menuW, height: Self.menuHeight)
      menuStrip.shadowPath = CGPath(
        roundedRect: menuStrip.bounds,
        cornerWidth: Self.menuHeight * 0.5,
        cornerHeight: Self.menuHeight * 0.5,
        transform: nil
      )
      var bx = menuPadX
      let btnH = Self.menuHeight - 6
      for (idx, item) in menuButtons.enumerated() {
        let bw = btnWidths[idx]
        item.layer.frame = CGRect(x: bx, y: 3, width: bw, height: btnH)
        item.label.frame = CGRect(x: 0, y: (btnH - 14) * 0.5, width: bw, height: 15)
        let inRoot = CGRect(x: menuX + bx, y: menuY + 3, width: bw, height: btnH)
        let appKitRect = CGRect(x: inRoot.minX, y: winSize.height - inRoot.maxY, width: inRoot.width, height: inRoot.height)
        actionRectsAppKit.append((item.action, appKitRect))
        bx += bw + menuInnerGap
      }
    } else {
      menuStrip.isHidden = true
    }
    CATransaction.commit()

    if pulsing {
      if statusDotHalo.animation(forKey: "divePulse") == nil {
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 1.0
        pulse.toValue = 0.25
        pulse.duration = 0.85
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        statusDotHalo.add(pulse, forKey: "divePulse")
      }
    } else {
      statusDotHalo.removeAnimation(forKey: "divePulse")
      statusDotHalo.opacity = 1.0
    }

    // Convert flipped CALayer pill frame to unflipped AppKit NSView coordinates.
    let pillHitRect = CGRect(x: pillX, y: winSize.height - (pad + h), width: pillW, height: h)
    return LayoutResult(windowSize: winSize, pillRectInAppKitView: pillHitRect, actionRectsInAppKitView: actionRectsAppKit)
  }

  private static func makeAttributedTitle(_ raw: String) -> NSAttributedString {
    let primaryAttrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 13.0, weight: .semibold),
      .foregroundColor: NSColor.white.withAlphaComponent(0.96),
    ]
    if let sepRange = raw.range(of: "·") {
      let left = String(raw[..<sepRange.lowerBound]).trimmingCharacters(in: .whitespaces)
      let right = String(raw[sepRange.upperBound...]).trimmingCharacters(in: .whitespaces)
      let sepAttrs: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 13, weight: .medium),
        .foregroundColor: NSColor.white.withAlphaComponent(0.36),
      ]
      let secondaryAttrs: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 13, weight: .medium),
        .foregroundColor: NSColor.white.withAlphaComponent(0.82),
      ]
      let out = NSMutableAttributedString(string: left, attributes: primaryAttrs)
      out.append(NSAttributedString(string: " · ", attributes: sepAttrs))
      out.append(NSAttributedString(string: right, attributes: secondaryAttrs))
      return out
    }
    return NSAttributedString(string: raw, attributes: primaryAttrs)
  }

  private func orbColors(for mood: DiveStatusMood, colorToken: String) -> [CGColor] {
    if mood == .speaking || mood == .acting || colorToken == "ok" {
      return [
        NSColor(srgbRed: 0.16, green: 0.75, blue: 0.54, alpha: 1.0).cgColor,
        NSColor(srgbRed: 0.30, green: 0.87, blue: 0.80, alpha: 1.0).cgColor,
      ]
    }
    if mood == .thinking {
      return [
        NSColor(srgbRed: 0.45, green: 0.40, blue: 0.99, alpha: 1.0).cgColor,
        NSColor(srgbRed: 0.77, green: 0.51, blue: 1.0, alpha: 1.0).cgColor,
      ]
    }
    if colorToken == "warn" {
      return [
        NSColor(srgbRed: 0.95, green: 0.58, blue: 0.22, alpha: 1.0).cgColor,
        NSColor(srgbRed: 0.99, green: 0.79, blue: 0.42, alpha: 1.0).cgColor,
      ]
    }
    if colorToken == "danger" {
      return [
        NSColor(srgbRed: 0.92, green: 0.34, blue: 0.34, alpha: 1.0).cgColor,
        NSColor(srgbRed: 1.0, green: 0.54, blue: 0.52, alpha: 1.0).cgColor,
      ]
    }
    return [
      NSColor(srgbRed: 0.36, green: 0.47, blue: 0.99, alpha: 1.0).cgColor,
      NSColor(srgbRed: 0.28, green: 0.78, blue: 0.97, alpha: 1.0).cgColor,
    ]
  }

  private func updateEyes(mood: DiveStatusMood) {
    let eyes = CGMutablePath()
    let cheeks = CGMutablePath()
    let highlights = CGMutablePath()
    var showCheeks = false

    if mood == .resting {
      // Gentle peaceful sleeping eyelids curving downward.
      eyes.move(to: CGPoint(x: 7.4, y: 13.4))
      eyes.addQuadCurve(to: CGPoint(x: 11.2, y: 13.4), control: CGPoint(x: 9.3, y: 15.2))
      eyes.move(to: CGPoint(x: 14.8, y: 13.4))
      eyes.addQuadCurve(to: CGPoint(x: 18.6, y: 13.4), control: CGPoint(x: 16.7, y: 15.2))
      orbEyes.fillColor = nil
    } else if mood == .speaking {
      // Joyful curved smiling eyes (^ ^) + soft cheek blush.
      eyes.move(to: CGPoint(x: 7.4, y: 14.2))
      eyes.addQuadCurve(to: CGPoint(x: 11.4, y: 14.2), control: CGPoint(x: 9.4, y: 10.6))
      eyes.move(to: CGPoint(x: 14.6, y: 14.2))
      eyes.addQuadCurve(to: CGPoint(x: 18.6, y: 14.2), control: CGPoint(x: 16.6, y: 10.6))
      orbEyes.fillColor = nil
      showCheeks = true
    } else if mood == .thinking || mood == .connecting {
      // Curious pill eyes glancing slightly up-right.
      eyes.addRoundedRect(in: CGRect(x: 9.1, y: 9.8, width: 2.9, height: 5.0), cornerWidth: 1.45, cornerHeight: 1.45, transform: .identity)
      eyes.addRoundedRect(in: CGRect(x: 15.0, y: 9.8, width: 2.9, height: 5.0), cornerWidth: 1.45, cornerHeight: 1.45, transform: .identity)
      orbEyes.fillColor = NSColor.white.withAlphaComponent(0.96).cgColor
    } else if mood == .alert {
      // Crisp alert crosses.
      eyes.move(to: CGPoint(x: 8.2, y: 11.2)); eyes.addLine(to: CGPoint(x: 11.4, y: 14.4))
      eyes.move(to: CGPoint(x: 11.4, y: 11.2)); eyes.addLine(to: CGPoint(x: 8.2, y: 14.4))
      eyes.move(to: CGPoint(x: 14.6, y: 11.2)); eyes.addLine(to: CGPoint(x: 17.8, y: 14.4))
      eyes.move(to: CGPoint(x: 17.8, y: 11.2)); eyes.addLine(to: CGPoint(x: 14.6, y: 14.4))
      orbEyes.fillColor = nil
    } else {
      // Friendly expressive pill eyes with subtle depth + gentle rosy cheeks.
      eyes.addRoundedRect(in: CGRect(x: 8.4, y: 10.4, width: 3.1, height: 5.4), cornerWidth: 1.55, cornerHeight: 1.55, transform: .identity)
      eyes.addRoundedRect(in: CGRect(x: 14.5, y: 10.4, width: 3.1, height: 5.4), cornerWidth: 1.55, cornerHeight: 1.55, transform: .identity)
      highlights.addEllipse(in: CGRect(x: 9.0, y: 13.8, width: 1.4, height: 1.4))
      highlights.addEllipse(in: CGRect(x: 15.1, y: 13.8, width: 1.4, height: 1.4))
      orbEyes.fillColor = NSColor.white.withAlphaComponent(0.96).cgColor
      showCheeks = true
    }

    if showCheeks {
      cheeks.addEllipse(in: CGRect(x: 5.2, y: 15.6, width: 3.4, height: 2.1))
      cheeks.addEllipse(in: CGRect(x: 17.4, y: 15.6, width: 3.4, height: 2.1))
    }
    orbEyes.path = eyes
    orbCheeks.path = cheeks
    orbCheeks.opacity = showCheeks ? 1.0 : 0.0
    orbHighlights.path = highlights
  }
}
