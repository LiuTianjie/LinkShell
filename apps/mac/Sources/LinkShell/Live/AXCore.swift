import ApplicationServices
import CoreGraphics
import Foundation

/// Safe, zero-force-cast Accessibility (AXUIElement) primitives and pure normalization / hashing helpers.
enum AXCore {
  static let perCallTimeoutSeconds: Float = 0.08

  /// Bundle IDs of Chromium/Electron apps that require `AXManualAccessibility = true` once per PID
  /// to materialize their web accessibility tree without full VoiceOver overhead.
  static let manualAccessibilityBundles: Set<String> = [
    "com.google.Chrome",
    "com.google.Chrome.canary",
    "com.google.Chrome.beta",
    "com.microsoft.edgemac",
    "company.thebrowser.Browser",
    "com.brave.Browser",
    "com.vivaldi.Vivaldi",
    "org.chromium.Chromium",
    "com.microsoft.VSCode",
    "com.microsoft.VSCodeInsiders",
    "com.todesktop.230313mzl4w4u92", // Cursor
    "com.exafunction.windsurf",
    "com.tinyspeck.slackmacgap",
    "notion.id",
    "com.figma.Desktop",
    "com.hnc.Discord",
    "com.linear",
    "com.spotify.client",
  ]

  /// Apps whose primary workspace is canvas/GPU-rendered and typically needs visual grounding.
  static let inherentlySparseBundles: Set<String> = [
    "com.apple.iphonesimulator",
    "com.figma.Desktop",
    "org.blenderfoundation.blender",
    "com.adobe.Photoshop",
    "com.adobe.illustrator",
    "com.bohemiancoding.sketch3",
  ]

  static let interactiveShortRoles: Set<String> = [
    "btn", "input", "textarea", "search", "tab", "link",
    "menu", "item", "check", "radio", "slider", "combo", "popup",
  ]

  static func needsManualAccessibility(bundleId: String) -> Bool {
    if manualAccessibilityBundles.contains(bundleId) { return true }
    let lower = bundleId.lowercased()
    return lower.contains("electron") || lower.contains("chromium")
  }

  // MARK: - Safe CFTypeID Extractors (Zero Force Casts)

  static func stringValue(_ cf: CFTypeRef?) -> String? {
    guard let cf, CFGetTypeID(cf) == CFStringGetTypeID() else { return nil }
    return (cf as? String)
  }

  static func boolValue(_ cf: CFTypeRef?) -> Bool? {
    guard let cf, CFGetTypeID(cf) == CFBooleanGetTypeID() else { return nil }
    return (cf as? NSNumber)?.boolValue
  }

  static func axElement(_ cf: CFTypeRef?) -> AXUIElement? {
    guard let cf, CFGetTypeID(cf) == AXUIElementGetTypeID() else { return nil }
    return (cf as! AXUIElement) // Safe: guarded by explicit CFGetTypeID == AXUIElementGetTypeID()
  }

  static func axElements(_ cf: CFTypeRef?) -> [AXUIElement] {
    guard let cf, CFGetTypeID(cf) == CFArrayGetTypeID(), let array = cf as? [AnyObject] else { return [] }
    let targetType = AXUIElementGetTypeID()
    var result: [AXUIElement] = []
    result.reserveCapacity(array.count)
    for item in array {
      if CFGetTypeID(item) == targetType {
        result.append(item as! AXUIElement)
      }
    }
    return result
  }

  static func cgPoint(_ cf: CFTypeRef?) -> CGPoint? {
    guard let cf, CFGetTypeID(cf) == AXValueGetTypeID() else { return nil }
    let value = cf as! AXValue
    guard AXValueGetType(value) == .cgPoint else { return nil }
    var point = CGPoint.zero
    return AXValueGetValue(value, .cgPoint, &point) ? point : nil
  }

  static func cgSize(_ cf: CFTypeRef?) -> CGSize? {
    guard let cf, CFGetTypeID(cf) == AXValueGetTypeID() else { return nil }
    let value = cf as! AXValue
    guard AXValueGetType(value) == .cgSize else { return nil }
    var size = CGSize.zero
    return AXValueGetValue(value, .cgSize, &size) ? size : nil
  }

  static func isAXErrorPlaceholder(_ cf: CFTypeRef) -> Bool {
    guard CFGetTypeID(cf) == AXValueGetTypeID() else { return false }
    return AXValueGetType(cf as! AXValue) == .axError
  }

  // MARK: - Batch IPC Helpers

  static func copyAttribute(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var out: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &out)
    guard err == .success, let value = out, !isAXErrorPlaceholder(value) else { return nil }
    return value
  }

  static func copyMultipleAttributes(_ element: AXUIElement, attributes: [String]) -> [String: CFTypeRef] {
    guard !attributes.isEmpty else { return [:] }
    let cfAttrs = attributes as CFArray
    var rawValues: CFArray?
    let err = AXUIElementCopyMultipleAttributeValues(element, cfAttrs, [], &rawValues)
    guard err == .success, let values = rawValues as? [AnyObject], values.count == attributes.count else {
      return [:]
    }
    var dict: [String: CFTypeRef] = [:]
    dict.reserveCapacity(attributes.count)
    for (index, attr) in attributes.enumerated() {
      let item = values[index] as CFTypeRef
      if !isAXErrorPlaceholder(item) {
        dict[attr] = item
      }
    }
    return dict
  }

  static func copyActionNames(_ element: AXUIElement) -> [String] {
    var raw: CFArray?
    let err = AXUIElementCopyActionNames(element, &raw)
    guard err == .success, let names = raw as? [String] else { return [] }
    return names
  }

  static func frame(of element: AXUIElement, attrs: [String: CFTypeRef]? = nil) -> CGRect? {
    let posRef = attrs?[kAXPositionAttribute as String] ?? copyAttribute(element, kAXPositionAttribute as String)
    let sizeRef = attrs?[kAXSizeAttribute as String] ?? copyAttribute(element, kAXSizeAttribute as String)
    guard let origin = cgPoint(posRef), let size = cgSize(sizeRef),
          size.width.isFinite, size.height.isFinite,
          origin.x.isFinite, origin.y.isFinite else { return nil }
    return CGRect(origin: origin, size: size)
  }

  // MARK: - Pure Semantic & Coordinate Helpers

  static func isSecureElement(role: String?, subrole: String?) -> Bool {
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" { return true }
    if let subrole, subrole.localizedCaseInsensitiveContains("Secure") { return true }
    return false
  }

  static func shortRole(role: String?, subrole: String?) -> String {
    switch role {
    case "AXButton", "AXDisclosureTriangle", "AXIncrementor":
      return "btn"
    case "AXTextField":
      return subrole == "AXSearchField" ? "search" : "input"
    case "AXSearchField":
      return "search"
    case "AXTextArea":
      return "textarea"
    case "AXRadioButton":
      return subrole == "AXTabButton" ? "tab" : "radio"
    case "AXTab", "AXTabGroup":
      return "tab"
    case "AXLink":
      return "link"
    case "AXMenu", "AXMenuBarItem", "AXMenuButton":
      return "menu"
    case "AXMenuItem":
      return "item"
    case "AXCheckBox", "AXSwitch":
      return "check"
    case "AXSlider":
      return "slider"
    case "AXComboBox":
      return "combo"
    case "AXPopUpButton":
      return "popup"
    case "AXHeading":
      return "heading"
    case "AXStaticText":
      return "text"
    default:
      return "other"
    }
  }

  static func supportedShortActions(from actionNames: [String], role: String?, settableValue: Bool) -> [String] {
    var out: [String] = []
    if actionNames.contains(kAXPressAction as String) { out.append("press") }
    if settableValue && !isSecureElement(role: role, subrole: nil) { out.append("setValue") }
    if actionNames.contains(kAXShowMenuAction as String) { out.append("showMenu") }
    if actionNames.contains(kAXConfirmAction as String) { out.append("confirm") }
    return out
  }

  /// Normalizes a CG global-space rectangle (which may have negative coordinates on multi-monitor
  /// setups and mixed 1x/2x DPI scales) into `[x, y, w, h]` in `[0, 1]` relative to `displayBounds`.
  static func normalizeRect(_ rect: CGRect, in displayBounds: CGRect) -> [Double]? {
    guard displayBounds.width > 1, displayBounds.height > 1 else { return nil }
    let clipped = rect.intersection(displayBounds)
    guard !clipped.isNull, !clipped.isEmpty, clipped.width >= 1, clipped.height >= 1 else { return nil }
    func r4(_ v: Double) -> Double { (min(1.0, max(0.0, v)) * 10_000.0).rounded() / 10_000.0 }
    let nx = r4(Double((clipped.minX - displayBounds.minX) / displayBounds.width))
    let ny = r4(Double((clipped.minY - displayBounds.minY) / displayBounds.height))
    let nw = r4(Double(clipped.width / displayBounds.width))
    let nh = r4(Double(clipped.height / displayBounds.height))
    guard nw > 0, nh > 0 else { return nil }
    return [nx, ny, nw, nh]
  }

  /// Normalizes the visible center of a CG global-space rectangle into `[0, 1]` display coordinates.
  static func normalizeCenter(of rect: CGRect, in displayBounds: CGRect) -> CGPoint? {
    guard displayBounds.width > 1, displayBounds.height > 1 else { return nil }
    let clipped = rect.intersection(displayBounds)
    guard !clipped.isNull, !clipped.isEmpty, clipped.width >= 1, clipped.height >= 1 else { return nil }
    let nx = min(1.0, max(0.0, Double((clipped.midX - displayBounds.minX) / displayBounds.width)))
    let ny = min(1.0, max(0.0, Double((clipped.midY - displayBounds.minY) / displayBounds.height)))
    return CGPoint(x: nx, y: ny)
  }

  static func truncate(_ text: String?, limit: Int = 64) -> String? {
    guard let raw = text else { return nil }
    let collapsed = raw
      .replacingOccurrences(of: "\r\n", with: " ")
      .replacingOccurrences(of: "\n", with: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !collapsed.isEmpty else { return nil }
    if collapsed.count <= limit { return collapsed }
    return String(collapsed.prefix(limit))
  }

  /// Heuristic for whether visual grounding / ROI zoom should be preferred over AX alone.
  /// Excludes top browser/window chrome (~8.5% height) so Chrome hosting Figma/Canvas/WebGL
  /// isn't misclassified as rich AX just because of the browser tab bar and address bar.
  static func computeSparse(bundleId: String, windowRect: [Double]?, elements: [LiveAxElement]) -> Bool {
    if inherentlySparseBundles.contains(bundleId) { return true }
    let topEdge = windowRect?[1] ?? 0.0
    let winHeight = windowRect?[3] ?? 1.0
    let chromeCutoff = topEdge + min(0.11, max(0.06, winHeight * 0.10))

    var contentInteractive = 0
    for el in elements {
      guard interactiveShortRoles.contains(el.r), el.b.count == 4 else { continue }
      let cy = el.b[1] + el.b[3] * 0.5
      if cy > chromeCutoff {
        contentInteractive += 1
      }
    }
    return contentInteractive < 4
  }

  /// Standard 64-bit FNV-1a formatted as 16 lowercase hexadecimal characters.
  static func fnv1a64Hex(_ text: String) -> String {
    var hash: UInt64 = 0xcbf2_9ce4_8422_2325
    let prime: UInt64 = 0x0000_0100_0000_01b3
    for byte in text.utf8 {
      hash ^= UInt64(byte)
      hash = hash &* prime
    }
    return String(format: "%016llx", hash)
  }

  /// Quantizes element coordinates to `0.002` buckets so minor sub-pixel jitters don't churn the delta hash.
  static func computeSnapshotHash(
    frontBundle: String,
    frontTitle: String,
    windowRect: [Double]?,
    sparse: Bool,
    elements: [LiveAxElement]
  ) -> String {
    func q(_ v: Double) -> Int { Int((v / 0.002).rounded()) }
    var parts: [String] = []
    parts.reserveCapacity(elements.count + 4)
    parts.append("b=\(frontBundle)")
    parts.append("t=\(frontTitle)")
    parts.append("s=\(sparse ? 1 : 0)")
    if let wr = windowRect, wr.count == 4 {
      parts.append("w=\(q(wr[0])),\(q(wr[1])),\(q(wr[2])),\(q(wr[3]))")
    }
    for el in elements {
      let b = el.b
      let rectStr = b.count == 4 ? "\(q(b[0])),\(q(b[1])),\(q(b[2])),\(q(b[3]))" : ""
      parts.append("\(el.r)|\(el.t ?? "")|\(el.v ?? "")|\(rectStr)|\(el.f == true ? 1 : 0)|\(el.dis == true ? 1 : 0)")
    }
    return fnv1a64Hex(parts.joined(separator: "\n"))
  }
}
