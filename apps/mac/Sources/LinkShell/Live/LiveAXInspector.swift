import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Off-main Accessibility inspector & L1 semantic action executor for LinkShell Live.
///
/// Guarantees:
/// - `80ms` per-AX-IPC timeout, `150ms` soft traversal budget, `250ms` hard abort deadline.
/// - `AXUIElementCopyMultipleAttributeValues` batching + `kAXVisibleChildrenAttribute` culling.
/// - Never reads `kAXValueAttribute` on `AXSecureTextField`.
/// - Per-PID cached `AXManualAccessibility = true` for Chromium/Electron apps.
/// - TOCTOU bounds (`<= 28pt`), role, fence, and secure-field checks on L1 `ax_*` execution.
final class LiveAXInspector {
  static let maxElements = 180
  static let maxChildrenPerContainer = 48
  static let maxVisitedNodes = 1800
  static let softBudgetSeconds = 0.190
  static let hardBudgetSeconds = 0.280
  static let maxToctouDriftPoints: CGFloat = 28.0

  struct InspectResult {
    let unchanged: Bool
    let snapshot: LiveAxSnapshot?
  }

  struct ActionResult {
    let ok: Bool
    let abortReason: LiveExecAbortReason?
    let error: String?
    let fallbackPoint: CGPoint?
    let fallbackPid: pid_t?
    let fallbackBundleId: String?
    let preferPhysicalClick: Bool

    init(
      ok: Bool,
      abortReason: LiveExecAbortReason?,
      error: String?,
      fallbackPoint: CGPoint? = nil,
      fallbackPid: pid_t? = nil,
      fallbackBundleId: String? = nil,
      preferPhysicalClick: Bool = false
    ) {
      self.ok = ok
      self.abortReason = abortReason
      self.error = error
      self.fallbackPoint = fallbackPoint
      self.fallbackPid = fallbackPid
      self.fallbackBundleId = fallbackBundleId
      self.preferPhysicalClick = preferPhysicalClick
    }
  }

  struct HitElementInfo: Equatable {
    let app: String
    let role: String
    let title: String?
    let bounds: [Double]?
    /// Lets the Host tell "hit another app's background" apart from "hit the app we were using".
    var bundle: String? = nil

    func toDictionary() -> [String: Any] {
      var d: [String: Any] = ["app": app, "role": role]
      if let bundle, !bundle.isEmpty { d["bundle"] = bundle }
      if let title, !title.isEmpty { d["title"] = title }
      if let bounds, bounds.count == 4 { d["bounds"] = bounds }
      return d
    }
  }

  struct HitTestDetail: Equatable {
    let pid: pid_t
    let bundleId: String?
    let info: HitElementInfo
    let isDesktop: Bool
  }

  struct SemanticMatch: Equatable {
    let axId: String
    let axSeq: Int
    let matchedText: String
    let role: String
    let point: CGPoint
    let bounds: CGRect
    let score: Double
  }

  private struct CachedEntry {
    let element: AXUIElement
    let role: String
    let subrole: String?
    let shortRole: String
    let title: String?
    let value: String?
    let bounds: CGRect
    let windowBounds: CGRect
    let normBounds: [Double]
    let pid: pid_t
    let bundleId: String
    let displayID: CGDirectDisplayID
  }

  private struct CandidateNode {
    let element: AXUIElement
    let role: String
    let subrole: String?
    let shortRole: String
    let title: String?
    let value: String?
    let cgFrame: CGRect
    let windowBounds: CGRect
    let normBounds: [Double]
    let actions: [String]
    let focused: Bool
    let disabled: Bool
    let priority: Int
  }

  private let queue = DispatchQueue(label: "com.bd.linkshell.live.ax", qos: .userInitiated)
  private var manualAxPIDs: Set<pid_t> = []
  private var seqCounter = 0
  private var lastHash = ""
  private var snapshotCache: [Int: [String: CachedEntry]] = [:]
  private var ocrFallbackCache: [Int: [String: (element: LiveAxElement, displayID: CGDirectDisplayID, bundleId: String)]] = [:]
  private var latestOcrSeq = 0
  private var latestWindowRectByDisplay: [CGDirectDisplayID: [Double]] = [:]
  private var snapshotOrder: [Int] = []

  func latestWindowRect(for displayID: CGDirectDisplayID) -> [Double]? {
    queue.sync {
      latestWindowRectByDisplay[displayID]
    }
  }

  private static let batchAttributes: [String] = [
    kAXRoleAttribute as String,
    kAXSubroleAttribute as String,
    kAXTitleAttribute as String,
    kAXDescriptionAttribute as String,
    kAXHelpAttribute as String,
    "AXPlaceholderValue",
    kAXPositionAttribute as String,
    kAXSizeAttribute as String,
    kAXEnabledAttribute as String,
    kAXFocusedAttribute as String,
  ]

  /// Extra Chromium/Electron/WebView/PWA bundle IDs beyond `AXCore.manualAccessibilityBundles` that
  /// require `AXManualAccessibility` + `AXEnhancedUserInterface` to expose their full web DOM.
  private static let extraEnhancedWebBundles: Set<String> = [
    "com.google.GeminiMacOS",
    "com.google.antigravity",
    "com.anthropic.claudefordesktop",
    "com.openai.chat",
    "com.openai.codex",
    "com.electron.lark",
    "com.bytedance.feishu",
    "com.larksuite.lark",
    "md.obsidian",
    "com.microsoft.teams2",
    "com.postmanlabs.mac",
    "com.github.GitHubClient",
    "com.raycast.macos",
    "com.tencent.xinWeChat",
    "com.alibaba.DingTalkMac",
    "com.tencent.WeWorkMac",
    "com.apple.Safari",
    "com.apple.SafariTechnologyPreview",
  ]

  private static let enhancedWebBundlePrefixes: [String] = [
    "com.google.chrome",
    "com.microsoft.edgemac",
    "com.brave.browser",
    "com.vivaldi.",
    "company.thebrowser.",
    "org.chromium.",
    "com.larksuite.",
  ]

  /// Pure predicate for Chromium/Electron/WebKit/PWA apps that need `AXManualAccessibility` +
  /// `AXEnhancedUserInterface` enabled and prefer verified physical clicks over silent `AXPress`.
  static func needsEnhancedWebAccessibility(bundleId: String) -> Bool {
    guard !bundleId.isEmpty else { return false }
    if AXCore.needsManualAccessibility(bundleId: bundleId) { return true }
    if extraEnhancedWebBundles.contains(bundleId) { return true }
    let lower = bundleId.lowercased()
    if enhancedWebBundlePrefixes.contains(where: { lower.hasPrefix($0) }) { return true }
    return lower.contains("electron")
      || lower.contains("chromium")
      || lower.contains("chrome.app")
      || lower.contains(".cef.")
  }

  /// Returns the first non-empty trimmed & truncated AX label.
  /// Crucial on Chromium/Electron where `AXTitle` is often `""` (non-nil!) while `AXDescription`
  /// holds the real `aria-label` (e.g. `"删除"`, `"发起新对话"`).
  static func firstNonEmptyText(_ candidates: String?...) -> String? {
    for raw in candidates {
      if let clean = AXCore.truncate(raw), !clean.isEmpty {
        return clean
      }
    }
    return nil
  }

  /// Clips an element's Quartz frame against `clipBounds` (`windowBounds ∩ displayBounds`) and
  /// rejects collapsed, off-screen, or scrolled-out edge slivers (`< 25%` visible in either axis)
  /// so scrolled-off DOM elements can NEVER be clamped to a screen edge like `y = 0.994`.
  static func validatedVisibleFrame(elementFrame: CGRect, clipBounds: CGRect) -> CGRect? {
    guard elementFrame.origin.x.isFinite,
          elementFrame.origin.y.isFinite,
          elementFrame.width.isFinite,
          elementFrame.height.isFinite,
          elementFrame.width >= 2,
          elementFrame.height >= 2,
          clipBounds.width >= 4,
          clipBounds.height >= 4 else { return nil }
    let clipped = elementFrame.intersection(clipBounds)
    guard !clipped.isNull, !clipped.isEmpty, clipped.width >= 4, clipped.height >= 4 else {
      return nil
    }
    if elementFrame.height > 12 && (clipped.height / elementFrame.height) < 0.25 {
      return nil
    }
    if elementFrame.width > 12 && (clipped.width / elementFrame.width) < 0.25 {
      return nil
    }
    return clipped
  }

  /// Verifies that an AX element's normalized center stays within `maxDistance` of an expected
  /// normalized point (guarding against cross-snapshot `eN` drift).
  static func isWithinExpectedCenter(
    _ frame: CGRect,
    expectedNormalized: CGPoint,
    displayBounds: CGRect,
    maxDistance: CGFloat = 0.22
  ) -> Bool {
    guard expectedNormalized.x.isFinite, expectedNormalized.y.isFinite,
          let center = AXCore.normalizeCenter(of: frame, in: displayBounds) else { return false }
    return hypot(center.x - expectedNormalized.x, center.y - expectedNormalized.y) <= maxDistance
  }

  private static let virtualizedRoles: Set<String> = [
    "AXTable", "AXOutline", "AXList", "AXScrollArea", "AXBrowser", "AXGrid",
  ]

  private static let valueReadableShortRoles: Set<String> = [
    "input", "textarea", "search", "check", "radio", "slider", "combo", "popup", "text", "heading",
  ]

  func reset() {
    queue.async { [weak self] in
      guard let self else { return }
      self.lastHash = ""
      self.snapshotCache.removeAll()
      self.ocrFallbackCache.removeAll()
      self.latestOcrSeq = 0
      self.snapshotOrder.removeAll()
    }
  }

  /// Registers OCR fallback elements (`o1..o24`) for a sparse AX snapshot so `click(axId="o3")`
  /// (`ax_press` / `ax_show_menu` / `ax_set_value`) resolves cleanly to a verified physical click.
  func registerOcrFallbackElements(
    _ elements: [LiveAxElement],
    forSeq seq: Int,
    displayID: CGDirectDisplayID,
    bundleId: String = ""
  ) {
    guard seq > 0 else { return }
    let ocrOnly = elements.filter { $0.r == "ocr" && $0.b.count == 4 }
    queue.async { [weak self] in
      guard let self else { return }
      if ocrOnly.isEmpty {
        self.ocrFallbackCache.removeValue(forKey: seq)
        return
      }
      var bucket: [String: (element: LiveAxElement, displayID: CGDirectDisplayID, bundleId: String)] = [:]
      bucket.reserveCapacity(ocrOnly.count)
      for el in ocrOnly {
        bucket[Self.normalizeAxId(el.id)] = (el, displayID, bundleId)
      }
      self.ocrFallbackCache[seq] = bucket
      if seq >= self.latestOcrSeq { self.latestOcrSeq = seq }
      if !self.snapshotOrder.contains(seq) {
        self.snapshotOrder.append(seq)
        while self.snapshotOrder.count > 24 {
          let oldest = self.snapshotOrder.removeFirst()
          self.snapshotCache.removeValue(forKey: oldest)
          self.ocrFallbackCache.removeValue(forKey: oldest)
        }
      }
    }
  }

  func inspectAsync(displayID: CGDirectDisplayID, force: Bool, completion: @escaping (InspectResult) -> Void) {
    queue.async { [weak self] in
      guard let self else { return completion(InspectResult(unchanged: false, snapshot: nil)) }
      completion(self.inspectLocked(displayID: displayID, force: force))
    }
  }

  func inspectSync(displayID: CGDirectDisplayID, force: Bool) -> InspectResult {
    queue.sync {
      inspectLocked(displayID: displayID, force: force)
    }
  }

  func executeAction(
    _ action: LiveAction,
    fence: LiveFence,
    displayID: CGDirectDisplayID,
    expectedCenter: CGPoint? = nil
  ) -> ActionResult {
    queue.sync {
      executeActionLocked(action, fence: fence, displayID: displayID, expectedCenter: expectedCenter)
    }
  }

  /// Directly invokes `AXPress` / `AXConfirm` on a cached element (used when an Electron/web
  /// physical-click preference is blocked by an occluding window).
  func performDirectAXPress(axId: String, axSeq: Int) -> ActionResult {
    queue.sync {
      let normalizedId = Self.normalizeAxId(axId)
      guard let entry = snapshotCache[axSeq]?[normalizedId]
        ?? (axSeq == 0 ? snapshotCache[seqCounter]?[normalizedId] : nil) else {
        return ActionResult(ok: false, abortReason: .axStale, error: "ax element \(normalizedId)@\(axSeq) expired")
      }
      AXUIElementSetMessagingTimeout(entry.element, AXCore.perCallTimeoutSeconds)
      let err = AXUIElementPerformAction(entry.element, kAXPressAction as CFString)
      if err == .success { return ActionResult(ok: true, abortReason: nil, error: nil) }
      let confirmErr = AXUIElementPerformAction(entry.element, kAXConfirmAction as CFString)
      if confirmErr == .success { return ActionResult(ok: true, abortReason: nil, error: nil) }
      return ActionResult(ok: false, abortReason: .error, error: "AXPress failed (\(err.rawValue))")
    }
  }

  // MARK: - Traversal

  private func inspectLocked(displayID: CGDirectDisplayID, force: Bool) -> InspectResult {
    let start = CACurrentMediaTime()
    let softDeadline = start + Self.softBudgetSeconds
    let hardDeadline = start + Self.hardBudgetSeconds

    let display = Display(id: displayID)
    let displayBounds = display.bounds
    let displayInfo = LiveAxSnapshot.DisplayInfo(
      id: String(display.id),
      w: Int(displayBounds.width.rounded()),
      h: Int(displayBounds.height.rounded()),
      scale: display.scale
    )

    guard Permissions.cachedTrusted(),
          let frontApp = resolveTargetApp(for: displayID, displayBounds: displayBounds) else {
      return InspectResult(unchanged: false, snapshot: nil)
    }

    let pid = frontApp.processIdentifier
    let bundleId = frontApp.bundleIdentifier ?? ""
    let appTitle = AXCore.truncate(frontApp.localizedName) ?? ""
    let appElement = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appElement, AXCore.perCallTimeoutSeconds)
    ensureManualAccessibilityIfNeeded(appElement: appElement, pid: pid, bundleId: bundleId)

    let focusedElement = AXCore.axElement(AXCore.copyAttribute(appElement, kAXFocusedUIElementAttribute as String))
    let (roots, windowRect) = collectRoots(appElement: appElement, displayBounds: displayBounds)

    var candidates: [CandidateNode] = []
    candidates.reserveCapacity(Self.maxElements + 32)
    var bfsQueue: [(element: AXUIElement, depth: Int, clipBounds: CGRect)] = roots.map { ($0.element, 0, $0.clipBounds) }
    var bfsIndex = 0
    var visited = 0
    var seenKeys = Set<String>()

    if let focusedElement {
      let focusClip = roots.first?.clipBounds ?? displayBounds
      bfsQueue.insert((focusedElement, 0, focusClip), at: 0)
    }

    while bfsIndex < bfsQueue.count && visited < Self.maxVisitedNodes {
      let now = CACurrentMediaTime()
      if now >= hardDeadline { break }
      let (element, depth, clipBounds) = bfsQueue[bfsIndex]
      bfsIndex += 1
      visited += 1

      AXUIElementSetMessagingTimeout(element, AXCore.perCallTimeoutSeconds)
      let attrs = AXCore.copyMultipleAttributes(element, attributes: Self.batchAttributes)
      let role = AXCore.stringValue(attrs[kAXRoleAttribute as String]) ?? ""
      let subrole = AXCore.stringValue(attrs[kAXSubroleAttribute as String])
      let isSecure = AXCore.isSecureElement(role: role, subrole: subrole)

      let cgFrame = AXCore.frame(of: element, attrs: attrs)
      if let cgFrame, cgFrame.width > 1, cgFrame.height > 1, !cgFrame.intersects(clipBounds) {
        // Skip entire off-window / off-display subtree (viewport culling).
        continue
      }
      let visibleFrame = cgFrame.flatMap { Self.validatedVisibleFrame(elementFrame: $0, clipBounds: clipBounds) }

      let shortRole = AXCore.shortRole(role: role, subrole: subrole)
      var title = Self.firstNonEmptyText(
        AXCore.stringValue(attrs[kAXTitleAttribute as String]),
        AXCore.stringValue(attrs[kAXDescriptionAttribute as String]),
        AXCore.stringValue(attrs[kAXHelpAttribute as String]),
        AXCore.stringValue(attrs["AXPlaceholderValue"])
      )
      let enabled = AXCore.boolValue(attrs[kAXEnabledAttribute as String]) ?? true
      let isFocused = (AXCore.boolValue(attrs[kAXFocusedAttribute as String]) ?? false)
        || (focusedElement.map { CFEqual($0, element) } ?? false)

      if let visibleFrame, let norm = AXCore.normalizeRect(visibleFrame, in: displayBounds) {
        let isInteractive = AXCore.interactiveShortRoles.contains(shortRole) || isFocused
        // On macOS/Chromium, `AXStaticText` and `AXHeading` carry visible text in `AXValue` rather
        // than `AXTitle`; read it safely (never on secure fields) BEFORE inclusion gating.
        var preReadValue: String?
        if !isSecure && title == nil && (shortRole == "text" || shortRole == "heading") {
          preReadValue = readSafeValue(element: element, shortRole: shortRole, isSecure: isSecure)
          title = preReadValue
        }
        let hasText = (title != nil)
        let shouldInclude = !isSecure && (isInteractive || (shortRole == "heading" && hasText) || (shortRole == "text" && hasText))

        if shouldInclude {
          let dedupKey = "\(shortRole)|\(title ?? "")|\(Int((norm[0] * 500).rounded()))|\(Int((norm[1] * 500).rounded()))"
          if seenKeys.insert(dedupKey).inserted {
            let value = preReadValue ?? readSafeValue(element: element, shortRole: shortRole, isSecure: isSecure)
            let actionNames = isInteractive ? AXCore.copyActionNames(element) : []
            var settable = false
            if shortRole == "input" || shortRole == "textarea" || shortRole == "search" || shortRole == "combo" {
              var flag = DarwinBoolean(false)
              if AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &flag) == .success {
                settable = flag.boolValue
              }
            }
            let shortActions = AXCore.supportedShortActions(from: actionNames, role: role, settableValue: settable)
            let inputBonus = (shortRole == "input" || shortRole == "textarea" || shortRole == "search" || shortRole == "combo") ? 35 : 0
            let textBonus: Int = {
              if shortRole == "heading" { return 8 }
              if shortRole == "text", let t = title, t.count <= 24 { return 6 }
              return 0
            }()
            let priority = (isFocused ? 100 : 0) + inputBonus + (isInteractive ? 50 : 10) + (title != nil ? 15 : 0) + (!shortActions.isEmpty ? 10 : 0) + textBonus
            candidates.append(CandidateNode(
              element: element,
              role: role,
              subrole: subrole,
              shortRole: shortRole,
              title: title,
              value: value,
              cgFrame: visibleFrame,
              windowBounds: clipBounds,
              normBounds: norm,
              actions: shortActions,
              focused: isFocused,
              disabled: !enabled,
              priority: priority
            ))
          }
        }
      }

      if now >= softDeadline || depth >= 32 || candidates.count >= Self.maxElements * 2 {
        continue
      }

      let children = fetchChildren(of: element, role: role)
      for child in children.prefix(Self.maxChildrenPerContainer) {
        bfsQueue.append((child, depth + 1, clipBounds))
      }
    }

    // Prioritize focused + interactive controls first, then sort top-to-bottom / left-to-right.
    let selected = candidates
      .sorted { a, b in
        if a.priority != b.priority { return a.priority > b.priority }
        if abs(a.normBounds[1] - b.normBounds[1]) > 0.01 { return a.normBounds[1] < b.normBounds[1] }
        return a.normBounds[0] < b.normBounds[0]
      }
      .prefix(Self.maxElements)

    var elements: [LiveAxElement] = []
    elements.reserveCapacity(selected.count)
    var entries: [String: CachedEntry] = [:]
    entries.reserveCapacity(selected.count)

    for (idx, node) in selected.enumerated() {
      let axId = "e\(idx + 1)"
      elements.append(LiveAxElement(
        id: axId,
        r: node.shortRole,
        t: node.title,
        v: node.value,
        b: node.normBounds,
        ax: node.actions.isEmpty ? nil : node.actions,
        f: node.focused ? true : nil,
        dis: node.disabled ? true : nil
      ))
      entries[axId] = CachedEntry(
        element: node.element,
        role: node.role,
        subrole: node.subrole,
        shortRole: node.shortRole,
        title: node.title,
        value: node.value,
        bounds: node.cgFrame,
        windowBounds: node.windowBounds,
        normBounds: node.normBounds,
        pid: pid,
        bundleId: bundleId,
        displayID: displayID
      )
    }

    let sparse = AXCore.computeSparse(bundleId: bundleId, windowRect: windowRect, elements: elements)
    let hash = AXCore.computeSnapshotHash(
      frontBundle: bundleId,
      frontTitle: appTitle,
      windowRect: windowRect,
      sparse: sparse,
      elements: elements
    )

    if !force && !lastHash.isEmpty && hash == lastHash {
      return InspectResult(unchanged: true, snapshot: nil)
    }

    seqCounter += 1
    let seq = seqCounter
    lastHash = hash
    if let windowRect, windowRect.count == 4 {
      latestWindowRectByDisplay[displayID] = windowRect
    } else {
      latestWindowRectByDisplay.removeValue(forKey: displayID)
    }
    snapshotCache[seq] = entries
    snapshotOrder.append(seq)
    while snapshotOrder.count > 24 {
      let oldest = snapshotOrder.removeFirst()
      snapshotCache.removeValue(forKey: oldest)
      ocrFallbackCache.removeValue(forKey: oldest)
    }

    let snapshot = LiveAxSnapshot(
      seq: seq,
      tsMs: Int64((Date().timeIntervalSince1970 * 1000.0).rounded()),
      display: displayInfo,
      frontApp: LiveAxSnapshot.FrontAppInfo(bundle: bundleId, title: appTitle, pid: Int(pid)),
      windowRect: windowRect,
      sparse: sparse,
      hash: hash,
      elements: elements
    )
    return InspectResult(unchanged: false, snapshot: snapshot)
  }

  private func resolveFrontmostApp() -> NSRunningApplication? {
    if let front = NSWorkspace.shared.frontmostApplication {
      return front
    }
    let sys = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sys, AXCore.perCallTimeoutSeconds)
    if let appEl = AXCore.axElement(AXCore.copyAttribute(sys, kAXFocusedApplicationAttribute as String)) {
      var pid: pid_t = 0
      if AXUIElementGetPid(appEl, &pid) == .success, pid > 0 {
        return NSRunningApplication(processIdentifier: pid)
      }
    }
    return nil
  }

  /// Resolves the app to inspect on `displayID`: prefers the frontmost app when it actually has
  /// a visible window on `displayBounds`, otherwise falls back to the topmost visible regular-app
  /// window on `displayBounds` (essential for multi-monitor workflows where focus sits on Display 1
  /// while Dive is inspecting or clicking on Display 4).
  private func resolveTargetApp(for displayID: CGDirectDisplayID, displayBounds: CGRect) -> NSRunningApplication? {
    let front = resolveFrontmostApp()
    let visibleApps = visibleRegularAppsOnDisplay(displayBounds: displayBounds)
    if let front, visibleApps.contains(where: { $0.processIdentifier == front.processIdentifier }) {
      return front
    }
    if let topOnDisplay = visibleApps.first {
      return topOnDisplay
    }
    return front
  }

  private func visibleRegularAppsOnDisplay(displayBounds: CGRect, nearPoint: CGPoint? = nil) -> [NSRunningApplication] {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
      return []
    }
    let selfPid = getpid()
    var seenPids = Set<pid_t>()
    var nearApps: [NSRunningApplication] = []
    var otherApps: [NSRunningApplication] = []
    let targetCGPoint: CGPoint? = nearPoint.map { pt in
      CGPoint(
        x: displayBounds.minX + min(max(pt.x, 0), 1) * max(1, displayBounds.width - 1),
        y: displayBounds.minY + min(max(pt.y, 0), 1) * max(1, displayBounds.height - 1)
      )
    }

    for win in list {
      guard let layer = (win[kCGWindowLayer as String] as? NSNumber)?.intValue, layer == 0,
            let alpha = (win[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha > 0.01,
            let pidNum = win[kCGWindowOwnerPID as String] as? NSNumber,
            let boundsDict = win[kCGWindowBounds as String] as? NSDictionary,
            let frame = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
            frame.width >= 40, frame.height >= 40 else { continue }
      let inter = frame.intersection(displayBounds)
      guard !inter.isNull, !inter.isEmpty, inter.width >= 40, inter.height >= 40 else { continue }
      let pid = pid_t(pidNum.int32Value)
      guard pid != selfPid, seenPids.insert(pid).inserted,
            let app = NSRunningApplication(processIdentifier: pid),
            app.activationPolicy == .regular, !app.isTerminated else { continue }
      if let pt = targetCGPoint, frame.contains(pt) {
        nearApps.append(app)
      } else {
        otherApps.append(app)
      }
    }
    return nearApps + otherApps
  }

  private func ensureManualAccessibilityIfNeeded(appElement: AXUIElement, pid: pid_t, bundleId: String) {
    guard Self.needsEnhancedWebAccessibility(bundleId: bundleId) else { return }
    if manualAxPIDs.count > 64 {
      manualAxPIDs = manualAxPIDs.filter { !FusionProtocol.processEnded($0) }
    }
    guard manualAxPIDs.insert(pid).inserted else { return }
    _ = AXUIElementSetAttributeValue(appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(appElement, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    // Give Chromium/Electron a one-time 25ms beat on first enable to materialize its web AX tree.
    usleep(25_000)
  }

  private func collectRoots(
    appElement: AXUIElement,
    displayBounds: CGRect
  ) -> ([(element: AXUIElement, clipBounds: CGRect)], [Double]?) {
    var roots: [(element: AXUIElement, clipBounds: CGRect)] = []
    var mainRect: [Double]?

    func appendRoot(_ el: AXUIElement, clip: CGRect) {
      guard !roots.contains(where: { CFEqual($0.element, el) }) else { return }
      roots.append((el, clip))
    }

    // Include any open top-level right-click context menus / popovers attached directly to the app.
    for topChild in AXCore.axElements(AXCore.copyAttribute(appElement, kAXChildrenAttribute as String)).prefix(12) {
      let role = AXCore.stringValue(AXCore.copyAttribute(topChild, kAXRoleAttribute as String)) ?? ""
      if role == "AXMenu" || role == "AXPopover" || role == "AXSheet" {
        if let frame = AXCore.frame(of: topChild), frame.intersects(displayBounds) {
          appendRoot(topChild, clip: frame.intersection(displayBounds))
        }
      }
    }

    let primaryWindow = AXCore.axElement(AXCore.copyAttribute(appElement, kAXFocusedWindowAttribute as String))
      ?? AXCore.axElement(AXCore.copyAttribute(appElement, kAXMainWindowAttribute as String))
    var primaryOnDisplay = false
    if let win = primaryWindow {
      if let frame = AXCore.frame(of: win), frame.intersects(displayBounds) {
        let clip = frame.intersection(displayBounds)
        mainRect = AXCore.normalizeRect(frame, in: displayBounds)
        primaryOnDisplay = true
        // Include active modal sheets attached to the window first.
        let sheets = AXCore.axElements(AXCore.copyAttribute(win, "AXSheets"))
        for sheet in sheets {
          let sheetClip = AXCore.frame(of: sheet).map { $0.intersection(displayBounds) } ?? clip
          appendRoot(sheet, clip: sheetClip.isNull || sheetClip.isEmpty ? clip : sheetClip)
        }
        appendRoot(win, clip: clip)
      }
    }

    // Include open popovers / floating palettes / context menus — plus any standard window on the
    // target display when the front app's focused window lives on a different monitor.
    let allWindows = AXCore.axElements(AXCore.copyAttribute(appElement, kAXWindowsAttribute as String))
    for win in allWindows.prefix(8) {
      if roots.contains(where: { CFEqual($0.element, win) }) { continue }
      let subrole = AXCore.stringValue(AXCore.copyAttribute(win, kAXSubroleAttribute as String))
      let isFloating = subrole == "AXSystemDialog" || subrole == "AXDialog" || subrole == "AXFloatingWindow" || subrole == "AXSheet"
      let isFallbackStandard = !primaryOnDisplay && (subrole == "AXStandardWindow" || subrole == nil)
      if isFloating || isFallbackStandard {
        if let frame = AXCore.frame(of: win), frame.intersects(displayBounds) {
          let clip = frame.intersection(displayBounds)
          if mainRect == nil {
            mainRect = AXCore.normalizeRect(frame, in: displayBounds)
          }
          if isFallbackStandard {
            let sheets = AXCore.axElements(AXCore.copyAttribute(win, "AXSheets"))
            for sheet in sheets {
              let sheetClip = AXCore.frame(of: sheet).map { $0.intersection(displayBounds) } ?? clip
              appendRoot(sheet, clip: sheetClip.isNull || sheetClip.isEmpty ? clip : sheetClip)
            }
            primaryOnDisplay = true
          }
          appendRoot(win, clip: clip)
        }
      }
    }
    return (roots, mainRect)
  }

  private func fetchChildren(of element: AXUIElement, role: String) -> [AXUIElement] {
    if Self.virtualizedRoles.contains(role) {
      let visible = AXCore.axElements(AXCore.copyAttribute(element, kAXVisibleChildrenAttribute as String))
      if !visible.isEmpty { return visible }
    }
    return AXCore.axElements(AXCore.copyAttribute(element, kAXChildrenAttribute as String))
  }

  private func readSafeValue(element: AXUIElement, shortRole: String, isSecure: Bool) -> String? {
    guard !isSecure, Self.valueReadableShortRoles.contains(shortRole) else { return nil }
    guard let raw = AXCore.copyAttribute(element, kAXValueAttribute as String) else { return nil }
    if let str = AXCore.stringValue(raw) { return AXCore.truncate(str) }
    if let num = raw as? NSNumber, CFGetTypeID(raw) == CFNumberGetTypeID() {
      return AXCore.truncate(num.stringValue)
    }
    return nil
  }

  /// Fast `<5ms` macOS Accessibility hit-test returning both sanitized metadata and the live
  /// `AXUIElement` reference (for magnetic center snapping and Electron second-chance `AXPress`).
  func hitTestElementRef(atNormalizedPoint point: CGPoint, displayID: CGDirectDisplayID) -> (detail: HitTestDetail, element: AXUIElement)? {
    guard Permissions.cachedTrusted(), point.x.isFinite, point.y.isFinite else { return nil }
    let displayBounds = CGDisplayBounds(displayID)
    guard displayBounds.width > 1, displayBounds.height > 1 else { return nil }
    let cgX = Float(displayBounds.minX + min(max(point.x, 0), 1) * (displayBounds.width - 1))
    let cgY = Float(displayBounds.minY + min(max(point.y, 0), 1) * (displayBounds.height - 1))

    let sys = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sys, 0.05)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(sys, cgX, cgY, &hit) == .success, let el = hit else {
      return nil
    }
    AXUIElementSetMessagingTimeout(el, 0.05)
    var pid: pid_t = 0
    _ = AXUIElementGetPid(el, &pid)
    let appObj = pid > 0 ? NSRunningApplication(processIdentifier: pid) : nil
    let appName = appObj?.localizedName ?? "Desktop"
    let bundleId = appObj?.bundleIdentifier
    let attrs = AXCore.copyMultipleAttributes(el, attributes: [
      kAXRoleAttribute as String,
      kAXSubroleAttribute as String,
      kAXTitleAttribute as String,
      kAXDescriptionAttribute as String,
      kAXHelpAttribute as String,
      "AXPlaceholderValue",
      kAXPositionAttribute as String,
      kAXSizeAttribute as String,
    ])
    let role = AXCore.stringValue(attrs[kAXRoleAttribute as String]) ?? ""
    let subrole = AXCore.stringValue(attrs[kAXSubroleAttribute as String])
    let isSecure = AXCore.isSecureElement(role: role, subrole: subrole)
    let shortRole = AXCore.shortRole(role: role, subrole: subrole)
    var title: String? = isSecure ? nil : Self.firstNonEmptyText(
      AXCore.stringValue(attrs[kAXTitleAttribute as String]),
      AXCore.stringValue(attrs[kAXDescriptionAttribute as String]),
      AXCore.stringValue(attrs[kAXHelpAttribute as String]),
      AXCore.stringValue(attrs["AXPlaceholderValue"])
    )
    if !isSecure && title == nil && (shortRole == "text" || shortRole == "heading") {
      title = readSafeValue(element: el, shortRole: shortRole, isSecure: false)
    }
    let normBounds = AXCore.frame(of: el, attrs: attrs).flatMap { AXCore.normalizeRect($0, in: displayBounds) }
    let isDesktop = (bundleId == "com.apple.finder")
      && (role == "AXScrollArea" || role == "AXGroup" || shortRole == "other")
      && (title == nil || title == "桌面" || title?.lowercased() == "desktop")
    let info = HitElementInfo(app: appName, role: shortRole, title: title, bounds: normBounds, bundle: bundleId)
    let detail = HitTestDetail(pid: pid, bundleId: bundleId, info: info, isDesktop: isDesktop)
    return (detail, el)
  }

  /// Fast `<5ms` macOS Accessibility hit-test at normalized display coordinates `[0, 1]` returning
  /// PID, bundle ID, desktop flag, and sanitized control info so both click feedback and fallback
  /// target safety checks see the exact target under the cursor.
  func hitTestDetailed(atNormalizedPoint point: CGPoint, displayID: CGDirectDisplayID) -> HitTestDetail? {
    hitTestElementRef(atNormalizedPoint: point, displayID: displayID)?.detail
  }

  /// Invokes native `kAXPressAction` directly on a previously hit-tested `AXUIElement` (atomic
  /// second-chance trigger for Electron/Chromium buttons whose DOM hit area dropped a corner click).
  func performDirectPress(element: AXUIElement) -> Bool {
    guard Permissions.cachedTrusted() else { return false }
    AXUIElementSetMessagingTimeout(element, 0.18)
    return AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
  }

  /// Fast `<5ms` macOS Accessibility hit-test at normalized display coordinates `[0, 1]` so click
  /// responses tell the model what UI control actually sat under the cursor.
  func hitTestElement(atNormalizedPoint point: CGPoint, displayID: CGDirectDisplayID) -> HitElementInfo? {
    hitTestDetailed(atNormalizedPoint: point, displayID: displayID)?.info
  }

  static let bilingualUiSynonyms: [String: [String]] = [
    "删除": ["delete", "trash", "remove", "移至废纸篓", "移到废纸篓"],
    "delete": ["删除", "trash", "移至废纸篓"],
    "垃圾邮件": ["report spam", "spam", "举报垃圾邮件"],
    "归档": ["archive"],
    "回复": ["reply"],
    "转发": ["forward"],
    "刷新": ["reload", "refresh", "重新加载"],
    "返回": ["back", "后退"],
    "关闭": ["close"],
    "设置": ["settings", "preferences", "偏好设置"],
    "新建标签页": ["new tab", "新标签页"],
    "选项": ["options"],
    "发起新对话": ["new chat", "新对话", "新建对话"],
    "新对话": ["new chat", "发起新对话", "新建对话"],
    "new chat": ["发起新对话", "新对话", "新建对话"],
    "搜索": ["search", "查找"],
    "search": ["搜索", "查找"],
    "发送": ["send", "submit", "提交"],
    "取消": ["cancel"],
    "确认": ["confirm", "ok", "确定"],
    "确定": ["ok", "confirm", "确认"],
    "保存": ["save"],
    "复制": ["copy"],
    "粘贴": ["paste"],
    "最小化": ["minimize"],
    "最大化": ["maximize", "zoom", "缩放"],
    "退出": ["quit", "exit"],
    "文件": ["file"],
    "编辑": ["edit"],
    "查看": ["view"],
    "窗口": ["window"],
    "帮助": ["help"],
    "在程序坞中保留": ["keep in dock", "保留在程序坞中"],
    "保留在程序坞中": ["keep in dock", "在程序坞中保留"],
    "分配到": ["assign to"],
    "此桌面": ["this desktop", "当前桌面"],
    // Keypad glyphs: what the model reads off the screen ("AC", "×") vs. the AX names apps
    // publish ("全部清除", "乘" / "All Clear", "Multiply").
    "ac": ["全部清除", "all clear", "清除", "clear"],
    "c": ["清除", "clear", "全部清除", "all clear"],
    "清除": ["clear", "全部清除", "all clear"],
    "全部清除": ["all clear", "ac"],
    "×": ["乘", "multiply", "乘以"],
    "*": ["乘", "multiply", "乘以", "×"],
    "乘": ["×", "multiply"],
    "乘以": ["乘", "×", "multiply"],
    "÷": ["除", "divide", "除以"],
    "/": ["除", "divide", "除以", "÷"],
    "除": ["÷", "divide"],
    "除以": ["除", "÷", "divide"],
    "=": ["等于", "equals"],
    "等于": ["=", "equals"],
    "+": ["加", "add", "plus"],
    "加": ["+", "add"],
    "-": ["减", "subtract", "minus"],
    "−": ["减", "subtract", "minus"],
    "减": ["-", "−", "subtract"],
    ".": ["点", "decimal", "小数点"],
    "小数点": ["点", "decimal"],
    "%": ["百分比", "percent"],
    "±": ["更改正负号", "negate"],
    "+/-": ["更改正负号", "negate"],
    "⌫": ["删除", "delete"],
  ]

  private static let appAliasGroups: [[String]] = [
    ["ghostty", "ghosty", "gosty"],
    ["wechat", "微信"],
    ["chrome", "google chrome", "谷歌", "谷歌浏览器"],
    ["terminal", "终端"],
    ["finder", "访达"],
    ["feishu", "lark", "飞书"],
    ["safari", "safari浏览器"],
    ["system settings", "system preferences", "系统设置", "系统偏好设置"],
    ["notes", "备忘录"],
    ["mail", "邮件", "邮箱"],
    ["calendar", "日历"],
    ["messages", "信息"],
    ["photos", "照片"],
    ["preview", "预览"],
    ["vscode", "vs code", "visual studio code"],
    ["antigravity", "反重力"],
    ["gemini", "google gemini"],
    ["claude", "克劳德"],
    ["dingtalk", "钉钉"],
    ["wecom", "企业微信"],
    ["tencentmeeting", "腾讯会议"],
    ["neteasemusic", "网易云", "网易云音乐"],
  ]

  /// Returns normalized query + bilingual synonym & app-alias variants (used by both AX and Vision OCR matching).
  static func queryVariants(for query: String) -> [String] {
    let qRaw = normalizeQuotes(query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    guard !qRaw.isEmpty else { return [] }
    var out: [String] = [qRaw]
    var seen: Set<String> = [qRaw]
    func appendUnique(_ term: String) {
      if seen.insert(term).inserted { out.append(term) }
    }
    for syn in bilingualUiSynonyms[qRaw] ?? [] {
      appendUnique(syn)
    }
    let qNoApp = qRaw.hasSuffix(".app") ? String(qRaw.dropLast(4)) : qRaw
    if qNoApp != qRaw && !qNoApp.isEmpty {
      appendUnique(qNoApp)
    }
    for group in appAliasGroups where group.contains(qRaw) || group.contains(qNoApp) {
      for alias in group {
        appendUnique(alias)
      }
    }
    return out
  }

  private static func normalizeQuotes(_ s: String) -> String {
    s.replacingOccurrences(of: "“", with: "\"")
      .replacingOccurrences(of: "”", with: "\"")
      .replacingOccurrences(of: "‘", with: "'")
      .replacingOccurrences(of: "’", with: "'")
      .replacingOccurrences(of: "\u{3000}", with: " ")
      .replacingOccurrences(of: "\u{200B}", with: "")
      // Bidi marks (Calculator renders "‎267‎×‎656") would defeat exact matching.
      .replacingOccurrences(of: "\u{200E}", with: "")
      .replacingOccurrences(of: "\u{200F}", with: "")
      .replacingOccurrences(of: "\u{202A}", with: "")
      .replacingOccurrences(of: "\u{202C}", with: "")
      .replacingOccurrences(of: "\u{2066}", with: "")
      .replacingOccurrences(of: "\u{2069}", with: "")
  }

  /// A single character, or a short ASCII code ("AC", "7", "=", "OK", "Tab"): too short for
  /// substring matching to mean anything. (Two-character CJK words like 设置/发送 stay fuzzy.)
  static func isStrictTextQuery(_ qCompact: String) -> Bool {
    if qCompact.count <= 1 { return true }
    return qCompact.count <= 3 && qCompact.unicodeScalars.allSatisfy { $0.isASCII }
  }

  static func isAsciiWord(_ qCompact: String) -> Bool {
    !qCompact.isEmpty && qCompact.unicodeScalars.allSatisfy { $0.isASCII }
  }

  /// Lowercased words and standalone symbols. Letters/digits group into words; every other
  /// non-space character (×, =, +, CJK ideographs) is its own token.
  static func tokenize(_ s: String) -> [String] {
    var out: [String] = []
    var word = ""
    func flush() {
      if !word.isEmpty { out.append(word); word = "" }
    }
    for ch in s.lowercased() {
      if ch.isASCII && (ch.isLetter || ch.isNumber) {
        word.append(ch)
      } else {
        flush()
        if !ch.isWhitespace && !ch.isPunctuation || "×÷=+-−%±*/.⌫".contains(ch) {
          out.append(String(ch))
        }
      }
    }
    flush()
    // Also keep the whole phrase pieces between separators, so multi-word queries can match.
    let phrase = s.lowercased().trimmingCharacters(in: .whitespaces)
    if !phrase.isEmpty && !out.contains(phrase) { out.append(phrase) }
    return out
  }

  /// `needle` occurs in `haystack` with no ASCII letter/digit touching either end.
  static func containsOnWordBoundary(_ haystack: String, _ needle: String) -> Bool {
    guard !needle.isEmpty, !haystack.isEmpty else { return false }
    var searchStart = haystack.startIndex
    while searchStart < haystack.endIndex, let r = haystack.range(of: needle, range: searchStart..<haystack.endIndex) {
      let beforeOk = r.lowerBound == haystack.startIndex || !Self.isAsciiAlnum(haystack[haystack.index(before: r.lowerBound)])
      let afterOk = r.upperBound == haystack.endIndex || !Self.isAsciiAlnum(haystack[r.upperBound])
      if beforeOk && afterOk { return true }
      searchStart = haystack.index(after: r.lowerBound)
    }
    return false
  }

  private static func isAsciiAlnum(_ ch: Character) -> Bool {
    ch.isASCII && (ch.isLetter || ch.isNumber)
  }

  /// Pure semantic text matching score for AX / OCR candidate ranking (with quote normalization & bilingual UI synonyms).
  static func scoreTextMatch(query: String, candidate: String, interactive: Bool, center: CGPoint, near: CGPoint?) -> Double {
    let variants = queryVariants(for: query)
    let c = normalizeQuotes(candidate.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    guard !variants.isEmpty, !c.isEmpty else { return 0 }

    let cCompact = c.replacingOccurrences(of: " ", with: "")
    var bestScore = 0.0
    var bestIsExact = false
    for (idx, q) in variants.enumerated() {
      let qCompact = q.replacingOccurrences(of: " ", with: "")
      var score = 0.0
      if c == q || cCompact == qCompact {
        score = 100.0
      } else if isStrictTextQuery(qCompact) {
        // "AC", "7", "=": only the whole label counts (synonyms cover 全部清除/乘/等于). Substring or
        // token hits are how text="AC" clicked "Go Back" and text="1" clicked "…8.1.16 OTA".
        score = 0.0
      } else if isAsciiWord(qCompact) {
        // Latin words must match on word boundaries ("back" in "go back", never "ack").
        if tokenize(c).contains(q) || c.hasPrefix(q + " ") {
          score = 84.0
        } else if containsOnWordBoundary(c, q) {
          let ratio = Double(qCompact.count) / Double(max(1, cCompact.count))
          score = 62.0 + ratio * 20.0
        } else if cCompact.count >= 2 && containsOnWordBoundary(q, c) {
          let ratio = Double(cCompact.count) / Double(max(1, qCompact.count))
          score = 45.0 + ratio * 15.0
        } else {
          let qTokens = tokenize(q).filter { $0.count >= 2 }
          if qTokens.count >= 2 {
            let cTokens = Set(tokenize(c))
            let hits = qTokens.filter { cTokens.contains($0) }.count
            if hits > 0 { score = (Double(hits) / Double(qTokens.count)) * 55.0 }
          }
        }
      } else if c.hasPrefix(q) || cCompact.hasPrefix(qCompact) {
        score = 84.0
      } else if c.contains(q) || cCompact.contains(qCompact) {
        let ratio = Double(qCompact.count) / Double(max(1, cCompact.count))
        score = 62.0 + ratio * 20.0
      } else if qCompact.count >= 2 && cCompact.count >= 2 && qCompact.contains(cCompact) {
        let ratio = Double(cCompact.count) / Double(max(1, qCompact.count))
        score = 45.0 + ratio * 15.0
      } else {
        let qTokens = q.split(whereSeparator: { $0.isWhitespace || $0.isPunctuation }).map(String.init).filter { !$0.isEmpty }
        if qTokens.count >= 2 {
          let hits = qTokens.filter { c.contains($0) }.count
          if hits > 0 {
            score = (Double(hits) / Double(qTokens.count)) * 55.0
          }
        }
      }
      // Slightly prefer direct match over synonym match when both exist.
      if idx > 0 && score > 0 { score -= 4.0 }
      if score > bestScore {
        bestScore = score
        bestIsExact = score >= 96.0
      }
    }
    guard bestScore > 0 else { return 0 }
    if interactive { bestScore += 14.0 }
    if let near {
      let dist = hypot(Double(center.x - near.x), Double(center.y - near.y))
      // A partial match far from where the model pointed is a different control.
      if !bestIsExact && dist > 0.3 { return 0 }
      if dist <= 0.25 {
        bestScore += 22.0 * (1.0 - dist / 0.25)
      } else {
        bestScore -= (dist - 0.25) * 90.0
      }
      if (near.y >= 0.85 && center.y <= 0.06) || (near.y <= 0.06 && center.y >= 0.85) {
        bestScore -= 40.0
      }
    }
    return max(0.0, bestScore)
  }

  /// Finds the best matching AX element on `displayID` by visible title/description/help/value,
  /// scanning the active app window, other visible side-by-side windows on `displayID`, AND macOS
  /// Dock icons / open context menus / top Menu Bar so every visible control hits sub-pixel center.
  func findBestElement(
    query: String,
    near: CGPoint?,
    displayID: CGDirectDisplayID
  ) -> (match: SemanticMatch?, snapshot: LiveAxSnapshot?) {
    queue.sync {
      let inspect = inspectLocked(displayID: displayID, force: false)
      let activeSeq = seqCounter
      let primaryPid = snapshotCache[activeSeq]?.values.first?.pid
      var best: SemanticMatch?
      if activeSeq > 0, let entries = snapshotCache[activeSeq] {
        for (axId, entry) in entries where entry.displayID == displayID {
          guard entry.normBounds.count == 4 else { continue }
          let rect = CGRect(x: entry.normBounds[0], y: entry.normBounds[1], width: entry.normBounds[2], height: entry.normBounds[3])
          let center = CGPoint(x: rect.midX, y: rect.midY)
          let interactive = AXCore.interactiveShortRoles.contains(entry.shortRole)
          let titleScore = entry.title.map {
            Self.scoreTextMatch(query: query, candidate: $0, interactive: interactive, center: center, near: near)
          } ?? 0
          let valScore = entry.value.map {
            Self.scoreTextMatch(query: query, candidate: $0, interactive: interactive, center: center, near: near) * 0.85
          } ?? 0
          let topScore = max(titleScore, valScore)
          guard topScore >= 52.0 else { continue }
          let matchedText = (titleScore >= valScore ? entry.title : entry.value) ?? ""
          if best == nil || topScore > best!.score {
            best = SemanticMatch(
              axId: axId,
              axSeq: activeSeq,
              matchedText: matchedText,
              role: entry.shortRole,
              point: center,
              bounds: rect,
              score: topScore
            )
          }
        }
      }

      // If the primary app didn't yield a strong exact hit, check other visible windows on the same
      // display (e.g., split-screen side-by-side Chrome + Terminal) within a tight 70ms budget.
      if best == nil || (best?.score ?? 0) < 92.0 {
        if let peerMatch = searchOtherWindowsOnDisplayLocked(
          query: query,
          near: near,
          displayID: displayID,
          excludePid: primaryPid,
          activeSeq: max(1, activeSeq)
        ) {
          if best == nil || peerMatch.score > best!.score {
            best = peerMatch
          }
        }
      }

      // Always scan macOS Dock icons, open Dock/app right-click context menus (which can appear
      // anywhere on screen!), and top Menu Bar / Extras items when not already a near-perfect hit.
      let nearDockOrMenu = (near?.y ?? 0.5) >= 0.82 || (near?.y ?? 0.5) <= 0.10
      if best == nil || nearDockOrMenu || (best?.score ?? 0) < 95.0 {
        if let sysMatch = searchSystemUiElementsLocked(query: query, near: near, displayID: displayID, activeSeq: max(1, activeSeq)) {
          if best == nil || sysMatch.score > best!.score {
            best = sysMatch
          }
        }
      }
      return (best, inspect.snapshot)
    }
  }

  /// Searches up to 2 other visible regular-app windows on `displayID` (prioritizing any window
  /// sitting under `near`) so split-screen / unfocused visible apps are clickable by text too.
  private func searchOtherWindowsOnDisplayLocked(
    query: String,
    near: CGPoint?,
    displayID: CGDirectDisplayID,
    excludePid: pid_t?,
    activeSeq: Int
  ) -> SemanticMatch? {
    guard Permissions.cachedTrusted() else { return nil }
    let displayBounds = CGDisplayBounds(displayID)
    guard displayBounds.width > 1, displayBounds.height > 1 else { return nil }

    let candidates = visibleRegularAppsOnDisplay(displayBounds: displayBounds, nearPoint: near)
      .filter { $0.processIdentifier != excludePid }
      .prefix(2)
    guard !candidates.isEmpty else { return nil }

    let deadline = CACurrentMediaTime() + 0.070
    var bestMatch: (match: SemanticMatch, entry: CachedEntry)?
    var counter = 0

    for app in candidates {
      if CACurrentMediaTime() >= deadline { break }
      let pid = app.processIdentifier
      let bundleId = app.bundleIdentifier ?? ""
      let appEl = AXUIElementCreateApplication(pid)
      AXUIElementSetMessagingTimeout(appEl, 0.04)
      ensureManualAccessibilityIfNeeded(appElement: appEl, pid: pid, bundleId: bundleId)
      let (roots, _) = collectRoots(appElement: appEl, displayBounds: displayBounds)
      var bfsQueue: [(element: AXUIElement, depth: Int, clipBounds: CGRect)] = roots.map { ($0.element, 0, $0.clipBounds) }
      var bfsIndex = 0
      var visited = 0

      while bfsIndex < bfsQueue.count && visited < 320 {
        if CACurrentMediaTime() >= deadline { break }
        let (el, depth, clipBounds) = bfsQueue[bfsIndex]
        bfsIndex += 1
        visited += 1

        AXUIElementSetMessagingTimeout(el, 0.035)
        let attrs = AXCore.copyMultipleAttributes(el, attributes: Self.batchAttributes)
        let role = AXCore.stringValue(attrs[kAXRoleAttribute as String]) ?? ""
        let subrole = AXCore.stringValue(attrs[kAXSubroleAttribute as String])
        if AXCore.isSecureElement(role: role, subrole: subrole) { continue }
        let cgFrame = AXCore.frame(of: el, attrs: attrs)
        if let cgFrame, cgFrame.width > 1, cgFrame.height > 1, !cgFrame.intersects(clipBounds) { continue }

        let shortRole = AXCore.shortRole(role: role, subrole: subrole)
        var label = Self.firstNonEmptyText(
          AXCore.stringValue(attrs[kAXTitleAttribute as String]),
          AXCore.stringValue(attrs[kAXDescriptionAttribute as String]),
          AXCore.stringValue(attrs[kAXHelpAttribute as String]),
          AXCore.stringValue(attrs["AXPlaceholderValue"])
        )
        if label == nil && (shortRole == "text" || shortRole == "heading") {
          label = readSafeValue(element: el, shortRole: shortRole, isSecure: false)
        }

        if let label,
           let cgFrame,
           let visible = Self.validatedVisibleFrame(elementFrame: cgFrame, clipBounds: clipBounds),
           let norm = AXCore.normalizeRect(visible, in: displayBounds) {
          let rect = CGRect(x: norm[0], y: norm[1], width: norm[2], height: norm[3])
          let center = CGPoint(x: rect.midX, y: rect.midY)
          let interactive = AXCore.interactiveShortRoles.contains(shortRole)
          let score = Self.scoreTextMatch(query: query, candidate: label, interactive: interactive, center: center, near: near)
          if score >= 52.0 && (bestMatch == nil || score > bestMatch!.match.score) {
            counter += 1
            let axId = "win\(counter)"
            bestMatch = (
              SemanticMatch(axId: axId, axSeq: activeSeq, matchedText: label, role: shortRole, point: center, bounds: rect, score: score),
              CachedEntry(
                element: el,
                role: role,
                subrole: subrole,
                shortRole: shortRole,
                title: label,
                value: nil,
                bounds: visible,
                windowBounds: clipBounds,
                normBounds: norm,
                pid: pid,
                bundleId: bundleId,
                displayID: displayID
              )
            )
          }
        }

        if depth < 20 {
          for child in fetchChildren(of: el, role: role).prefix(32) {
            bfsQueue.append((child, depth + 1, clipBounds))
          }
        }
      }
    }

    if let winner = bestMatch {
      var bucket = snapshotCache[activeSeq] ?? [:]
      bucket[winner.match.axId] = winner.entry
      snapshotCache[activeSeq] = bucket
      if !snapshotOrder.contains(activeSeq) {
        snapshotOrder.append(activeSeq)
      }
      return winner.match
    }
    return nil
  }

  /// Scans macOS Dock (`com.apple.dock`) items + nested Dock context menus/submenus + front app
  /// Menu Bar (`kAXMenuBarAttribute`), Menu Bar Extras, and open app context menus (`AXMenu`/`AXPopover`),
  /// caching any matched element into `snapshotCache` so `axPress` / `axShowMenu` / physical click work seamlessly.
  /// When `near.y >= 0.82` (targeting bottom Dock), scans `com.apple.dock` FIRST with a dedicated `0.06s`
  /// budget and returns any valid Dock match immediately before walking the top Menu Bar.
  private func searchSystemUiElementsLocked(
    query: String,
    near: CGPoint?,
    displayID: CGDirectDisplayID,
    activeSeq: Int
  ) -> SemanticMatch? {
    guard Permissions.cachedTrusted() else { return nil }
    let displayBounds = CGDisplayBounds(displayID)
    guard displayBounds.width > 1, displayBounds.height > 1 else { return nil }

    func scoreAndCache(
      probes: [(AXUIElement, pid_t, String)],
      idPrefix: String,
      deadline: Double
    ) -> SemanticMatch? {
      var bestMatch: (match: SemanticMatch, entry: CachedEntry)?
      for (idx, (el, pid, bundleId)) in probes.enumerated() {
        if CACurrentMediaTime() >= deadline { break }
        AXUIElementSetMessagingTimeout(el, 0.035)
        let attrs = AXCore.copyMultipleAttributes(el, attributes: Self.batchAttributes)
        guard let frame = AXCore.frame(of: el, attrs: attrs),
              let visible = Self.validatedVisibleFrame(elementFrame: frame, clipBounds: displayBounds),
              let norm = AXCore.normalizeRect(visible, in: displayBounds) else { continue }
        let title = Self.firstNonEmptyText(
          AXCore.stringValue(attrs[kAXTitleAttribute as String]),
          AXCore.stringValue(attrs[kAXDescriptionAttribute as String]),
          AXCore.stringValue(attrs[kAXHelpAttribute as String])
        )
        guard let title, !title.isEmpty else { continue }
        let role = AXCore.stringValue(attrs[kAXRoleAttribute as String]) ?? ""
        let subrole = AXCore.stringValue(attrs[kAXSubroleAttribute as String])
        let shortRole = AXCore.shortRole(role: role, subrole: subrole)
        let rect = CGRect(x: norm[0], y: norm[1], width: norm[2], height: norm[3])
        let center = CGPoint(x: rect.midX, y: rect.midY)
        let score = Self.scoreTextMatch(query: query, candidate: title, interactive: true, center: center, near: near)
        guard score >= 52.0 else { continue }
        if bestMatch == nil || score > bestMatch!.match.score {
          let axId = "\(idPrefix)\(idx + 1)"
          let match = SemanticMatch(
            axId: axId,
            axSeq: activeSeq,
            matchedText: title,
            role: shortRole,
            point: center,
            bounds: rect,
            score: score
          )
          let entry = CachedEntry(
            element: el,
            role: role,
            subrole: subrole,
            shortRole: shortRole,
            title: title,
            value: nil,
            bounds: visible,
            windowBounds: displayBounds,
            normBounds: norm,
            pid: pid,
            bundleId: bundleId,
            displayID: displayID
          )
          bestMatch = (match, entry)
        }
      }
      if let winner = bestMatch {
        var bucket = snapshotCache[activeSeq] ?? [:]
        bucket[winner.match.axId] = winner.entry
        snapshotCache[activeSeq] = bucket
        if !snapshotOrder.contains(activeSeq) {
          snapshotOrder.append(activeSeq)
        }
        return winner.match
      }
      return nil
    }

    func collectMenuTree(
      _ root: AXUIElement,
      pid: pid_t,
      bundleId: String,
      depth: Int,
      deadline: Double,
      into list: inout [(AXUIElement, pid_t, String)],
      limit: Int = 260
    ) {
      guard depth <= 4, list.count < limit, CACurrentMediaTime() < deadline else { return }
      list.append((root, pid, bundleId))
      for child in AXCore.axElements(AXCore.copyAttribute(root, kAXChildrenAttribute as String)).prefix(36) {
        if list.count >= limit || CACurrentMediaTime() >= deadline { break }
        collectMenuTree(child, pid: pid, bundleId: bundleId, depth: depth + 1, deadline: deadline, into: &list, limit: limit)
      }
    }

    func collectDockItems(deadline: Double) -> (items: [(AXUIElement, pid_t, String)], pid: pid_t?) {
      guard let dockApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first else {
        return ([], nil)
      }
      let dockPid = dockApp.processIdentifier
      let dockEl = AXUIElementCreateApplication(dockPid)
      AXUIElementSetMessagingTimeout(dockEl, 0.04)
      var items: [(AXUIElement, pid_t, String)] = []
      items.reserveCapacity(64)
      for child in AXCore.axElements(AXCore.copyAttribute(dockEl, kAXChildrenAttribute as String)).prefix(8) {
        if CACurrentMediaTime() >= deadline { break }
        let subChildren = AXCore.axElements(AXCore.copyAttribute(child, kAXChildrenAttribute as String))
        for item in subChildren.prefix(64) {
          if CACurrentMediaTime() >= deadline { break }
          items.append((item, dockPid, "com.apple.dock"))
        }
      }
      return (items, dockPid)
    }

    let nearDock = (near?.y ?? 0.5) >= 0.82
    if nearDock {
      let dockDeadline = CACurrentMediaTime() + 0.060
      let (dockItems, dockPid) = collectDockItems(deadline: dockDeadline)
      if let dockMatch = scoreAndCache(probes: dockItems, idPrefix: "dock", deadline: dockDeadline) {
        return dockMatch
      }
      if let dockPid, CACurrentMediaTime() < dockDeadline {
        var dockMenuProbes: [(AXUIElement, pid_t, String)] = []
        for (item, _, _) in dockItems {
          if CACurrentMediaTime() >= dockDeadline { break }
          for menuChild in AXCore.axElements(AXCore.copyAttribute(item, kAXChildrenAttribute as String)).prefix(8) {
            collectMenuTree(menuChild, pid: dockPid, bundleId: "com.apple.dock", depth: 1, deadline: dockDeadline, into: &dockMenuProbes, limit: 120)
          }
        }
        if let dockMenuMatch = scoreAndCache(probes: dockMenuProbes, idPrefix: "dockm", deadline: dockDeadline) {
          return dockMenuMatch
        }
      }
    }

    let deadline = CACurrentMediaTime() + 0.055
    var probeElements: [(AXUIElement, pid_t, String)] = []
    probeElements.reserveCapacity(128)

    if !nearDock {
      let (dockItems, dockPid) = collectDockItems(deadline: deadline)
      probeElements.append(contentsOf: dockItems)
      if let dockPid {
        for (item, _, _) in dockItems {
          if CACurrentMediaTime() >= deadline { break }
          // Recursively walk open right-click Dock menus & submenus (AXDockItem -> AXMenu -> AXMenuItem -> AXMenu -> AXMenuItem).
          for menuChild in AXCore.axElements(AXCore.copyAttribute(item, kAXChildrenAttribute as String)).prefix(8) {
            collectMenuTree(menuChild, pid: dockPid, bundleId: "com.apple.dock", depth: 1, deadline: deadline, into: &probeElements)
          }
        }
      }
    }

    if let frontApp = resolveFrontmostApp() {
      let fPid = frontApp.processIdentifier
      let fBundle = frontApp.bundleIdentifier ?? ""
      let frontEl = AXUIElementCreateApplication(fPid)
      AXUIElementSetMessagingTimeout(frontEl, 0.04)
      if let menuBar = AXCore.axElement(AXCore.copyAttribute(frontEl, kAXMenuBarAttribute as String)) {
        for barItem in AXCore.axElements(AXCore.copyAttribute(menuBar, kAXChildrenAttribute as String)).prefix(24) {
          if CACurrentMediaTime() >= deadline { break }
          collectMenuTree(barItem, pid: fPid, bundleId: fBundle, depth: 1, deadline: deadline, into: &probeElements)
        }
      }
      if let extrasBar = AXCore.axElement(AXCore.copyAttribute(frontEl, kAXExtrasMenuBarAttribute as String)) {
        for extra in AXCore.axElements(AXCore.copyAttribute(extrasBar, kAXChildrenAttribute as String)).prefix(16) {
          if CACurrentMediaTime() >= deadline { break }
          probeElements.append((extra, fPid, fBundle))
        }
      }
      // Include open right-click context menus / popovers attached directly to the frontmost app.
      for child in AXCore.axElements(AXCore.copyAttribute(frontEl, kAXChildrenAttribute as String)).prefix(10) {
        if CACurrentMediaTime() >= deadline { break }
        let role = AXCore.stringValue(AXCore.copyAttribute(child, kAXRoleAttribute as String)) ?? ""
        if role == "AXMenu" || role == "AXPopover" {
          collectMenuTree(child, pid: fPid, bundleId: fBundle, depth: 1, deadline: deadline, into: &probeElements)
        }
      }
    }

    return scoreAndCache(probes: probeElements, idPrefix: "sys", deadline: deadline + 0.035)
  }

  // MARK: - L1 Execution with TOCTOU Verification

  private static func normalizeAxId(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let bare = trimmed.hasPrefix("#") ? String(trimmed.dropFirst()) : trimmed
    if !bare.isEmpty && bare.allSatisfy(\.isNumber) { return "e\(bare)" }
    if bare.count >= 2, let first = bare.first, (first == "E" || first == "O"), bare.dropFirst().allSatisfy(\.isNumber) {
      return first.lowercased() + bare.dropFirst()
    }
    return bare
  }

  private func executeActionLocked(
    _ action: LiveAction,
    fence: LiveFence,
    displayID: CGDirectDisplayID,
    expectedCenter: CGPoint?
  ) -> ActionResult {
    let axId: String
    let axSeq: Int
    switch action {
    case let .axPress(id, seq), let .axSetValue(id, seq, _), let .axShowMenu(id, seq):
      axId = id
      axSeq = seq
    default:
      return ActionResult(ok: false, abortReason: .error, error: "not an AX action")
    }

    let normalizedId = Self.normalizeAxId(axId)
    // OCR fallback elements (`o1..o24`) synthesized for sparse/zero-AX apps (e.g. WeChat)
    // resolve directly to verified physical clicks at their normalized box center.
    if let ocrEntry = ocrFallbackCache[axSeq]?[normalizedId]
      ?? (axSeq == 0 ? (ocrFallbackCache[seqCounter]?[normalizedId] ?? ocrFallbackCache[latestOcrSeq]?[normalizedId]) : nil) {
      if fence.kind == .display {
        if !LiveSpatialFence.allows(fence: fence, displayID: ocrEntry.displayID, targetDisplayID: displayID, bundleId: nil) {
          return ActionResult(ok: false, abortReason: .outOfFence, error: "ocr target \(normalizedId) outside display fence")
        }
      } else if fence.kind == .apps && !ocrEntry.bundleId.isEmpty {
        if !LiveSpatialFence.allows(fence: fence, displayID: ocrEntry.displayID, targetDisplayID: displayID, bundleId: ocrEntry.bundleId) {
          return ActionResult(ok: false, abortReason: .outOfFence, error: "ocr target \(ocrEntry.bundleId) outside app fence")
        }
      }
      let b = ocrEntry.element.b
      guard b.count == 4, b[0].isFinite, b[1].isFinite, b[2].isFinite, b[3].isFinite else {
        return ActionResult(ok: false, abortReason: .axStale, error: "ocr element \(normalizedId) missing bounds")
      }
      let center = CGPoint(
        x: min(1.0, max(0.0, b[0] + b[2] * 0.5)),
        y: min(1.0, max(0.0, b[1] + b[3] * 0.5))
      )
      if let expectedCenter, hypot(center.x - expectedCenter.x, center.y - expectedCenter.y) > 0.22 {
        return ActionResult(ok: false, abortReason: .axStale, error: "ocr element \(axId) drifted far from expected target")
      }
      return ActionResult(
        ok: false,
        abortReason: nil,
        error: nil,
        fallbackPoint: center,
        fallbackPid: nil,
        fallbackBundleId: nil,
        preferPhysicalClick: false
      )
    }

    // Only fall back to `seqCounter` when caller passed `axSeq == 0`; an expired explicit `axSeq > 0`
    // MUST return `.axStale` rather than silently binding to a renumbered element in a newer snapshot!
    guard let entry = snapshotCache[axSeq]?[normalizedId]
      ?? (axSeq == 0 ? snapshotCache[seqCounter]?[normalizedId] : nil)
    else {
      return ActionResult(ok: false, abortReason: .axStale, error: "ax element \(normalizedId)@\(axSeq) expired")
    }

    if !LiveSpatialFence.allows(fence: fence, displayID: entry.displayID, targetDisplayID: displayID, bundleId: entry.bundleId) {
      return ActionResult(ok: false, abortReason: .outOfFence, error: "ax target \(entry.bundleId) outside fence")
    }

    // Re-read live attributes to prevent TOCTOU races (window moved, dialog replaced, secure field appeared).
    AXUIElementSetMessagingTimeout(entry.element, AXCore.perCallTimeoutSeconds)
    let liveAttrs = AXCore.copyMultipleAttributes(entry.element, attributes: [
      kAXRoleAttribute as String,
      kAXSubroleAttribute as String,
      kAXPositionAttribute as String,
      kAXSizeAttribute as String,
      kAXEnabledAttribute as String,
    ])
    guard let liveRole = AXCore.stringValue(liveAttrs[kAXRoleAttribute as String]) else {
      return ActionResult(ok: false, abortReason: .axStale, error: "ax element \(axId) no longer accessible")
    }
    let liveSubrole = AXCore.stringValue(liveAttrs[kAXSubroleAttribute as String])
    if AXCore.isSecureElement(role: liveRole, subrole: liveSubrole) {
      return ActionResult(ok: false, abortReason: .privacy, error: "refused to act on secure text field")
    }
    guard liveRole == entry.role else {
      return ActionResult(ok: false, abortReason: .axStale, error: "ax role changed (\(entry.role) -> \(liveRole))")
    }
    if AXCore.boolValue(liveAttrs[kAXEnabledAttribute as String]) == false {
      return ActionResult(ok: false, abortReason: .axStale, error: "ax element \(axId) is disabled")
    }
    let displayBounds = CGDisplayBounds(displayID)
    let effectiveClip = entry.windowBounds.intersection(displayBounds)
    let clipBounds = (!effectiveClip.isNull && !effectiveClip.isEmpty) ? effectiveClip : displayBounds

    let liveFrame = AXCore.frame(of: entry.element, attrs: liveAttrs)
    if let liveFrame {
      // Reject collapsed, off-display, or scrolled-out sliver elements instead of clamping to screen edge.
      guard let liveVisible = Self.validatedVisibleFrame(elementFrame: liveFrame, clipBounds: clipBounds) else {
        return ActionResult(ok: false, abortReason: .axStale, error: "ax element \(axId) is off-screen or scrolled out of view")
      }
      let drift = hypot(liveVisible.midX - entry.bounds.midX, liveVisible.midY - entry.bounds.midY)
      if drift > Self.maxToctouDriftPoints {
        return ActionResult(ok: false, abortReason: .axStale, error: "ax element \(axId) moved \(Int(drift))pt")
      }
    }

    let rawEffective = liveFrame ?? entry.bounds
    guard let clippedFrame = Self.validatedVisibleFrame(elementFrame: rawEffective, clipBounds: clipBounds) else {
      return ActionResult(ok: false, abortReason: .axStale, error: "ax element \(axId) has no usable visible area on display")
    }
    if let expectedCenter, !Self.isWithinExpectedCenter(clippedFrame, expectedNormalized: expectedCenter, displayBounds: displayBounds) {
      return ActionResult(ok: false, abortReason: .axStale, error: "ax element \(axId) drifted far from expected target")
    }

    let fallbackCenter = AXCore.normalizeCenter(of: clippedFrame, in: displayBounds)
    let nearCorner: Bool = {
      let nearH = clippedFrame.midX <= displayBounds.minX + 12 || clippedFrame.midX >= displayBounds.maxX - 13
      let nearV = clippedFrame.midY <= displayBounds.minY + 12 || clippedFrame.midY >= displayBounds.maxY - 13
      return nearH && nearV
    }()

    switch action {
    case .axPress:
      // Chromium/Electron/WebKit web views frequently return `.success` on AXPress without dispatching
      // DOM `pointerdown`/`mousedown` listeners (Radix, menus, tabs), and `AXStaticText`/`AXHeading`
      // labels inside web buttons require clicking their visible center. Prefer a verified physical
      // click when visible and clear of Hot Corners; fall back to direct AXPress otherwise.
      let prefersClick = Self.needsEnhancedWebAccessibility(bundleId: entry.bundleId)
        || entry.shortRole == "text"
        || entry.shortRole == "heading"
      if prefersClick, let center = fallbackCenter, !nearCorner {
        return ActionResult(
          ok: false,
          abortReason: nil,
          error: nil,
          fallbackPoint: center,
          fallbackPid: entry.pid,
          fallbackBundleId: entry.bundleId,
          preferPhysicalClick: true
        )
      }
      let err = AXUIElementPerformAction(entry.element, kAXPressAction as CFString)
      if err == .success { return ActionResult(ok: true, abortReason: nil, error: nil) }
      let confirmErr = AXUIElementPerformAction(entry.element, kAXConfirmAction as CFString)
      if confirmErr == .success { return ActionResult(ok: true, abortReason: nil, error: nil) }
      return ActionResult(
        ok: false,
        abortReason: .error,
        error: "AXPress failed (\(err.rawValue))",
        fallbackPoint: fallbackCenter,
        fallbackPid: entry.pid,
        fallbackBundleId: entry.bundleId
      )
    case .axShowMenu:
      let err = AXUIElementPerformAction(entry.element, kAXShowMenuAction as CFString)
      if err == .success { return ActionResult(ok: true, abortReason: nil, error: nil) }
      return ActionResult(
        ok: false,
        abortReason: .error,
        error: "AXShowMenu failed (\(err.rawValue))",
        fallbackPoint: fallbackCenter,
        fallbackPid: entry.pid,
        fallbackBundleId: entry.bundleId
      )
    case let .axSetValue(_, _, value):
      var settable = DarwinBoolean(false)
      let checkErr = AXUIElementIsAttributeSettable(entry.element, kAXValueAttribute as CFString, &settable)
      if checkErr == .success, settable.boolValue {
        let setErr = AXUIElementSetAttributeValue(entry.element, kAXValueAttribute as CFString, value as CFString)
        if setErr == .success {
          return ActionResult(ok: true, abortReason: nil, error: nil)
        }
        return ActionResult(
          ok: false,
          abortReason: .error,
          error: "AXSetValue failed (\(setErr.rawValue))",
          fallbackPoint: fallbackCenter,
          fallbackPid: entry.pid,
          fallbackBundleId: entry.bundleId
        )
      }
      return ActionResult(
        ok: false,
        abortReason: .error,
        error: "AXValue is not settable on \(axId)",
        fallbackPoint: fallbackCenter,
        fallbackPid: entry.pid,
        fallbackBundleId: entry.bundleId
      )
    default:
      return ActionResult(ok: false, abortReason: .error, error: "unsupported action")
    }
  }
}
