import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

enum LiveWindowAction: String, Equatable {
  case focus
  case moveHere = "move_here"
  case left
  case right
  case max
  case fullscreen
  case exitFullscreen = "exit_fullscreen"
  case minimize
  case close
}

struct LiveWindowCandidate: Equatable {
  let pid: pid_t
  let app: String
  let bundle: String
  let bundleName: String
  let executableName: String
  let isRegular: Bool

  init(
    pid: pid_t,
    app: String,
    bundle: String,
    bundleName: String,
    executableName: String = "",
    isRegular: Bool = true
  ) {
    self.pid = pid
    self.app = app
    self.bundle = bundle
    self.bundleName = bundleName
    self.executableName = executableName
    self.isRegular = isRegular
  }
}

/// Pure, unit-testable coordinate & window-layout math for multi-monitor macOS workspaces.
enum LiveWindowLayout {
  /// Converts an AppKit Cocoa global-screen rectangle (bottom-left origin of main display, Y up)
  /// into Quartz/AX global display coordinates (top-left origin of main display, Y down).
  static func appKitRectToCG(_ rect: CGRect, mainScreenHeight: CGFloat) -> CGRect {
    CGRect(
      x: rect.origin.x,
      y: mainScreenHeight - (rect.origin.y + rect.size.height),
      width: rect.size.width,
      height: rect.size.height
    )
  }

  /// Resolves the active visible frame (excluding menu bar & Dock) in Quartz/AX coordinates.
  /// Must be called on the main thread to read `NSScreen.screens`; safely falls back to
  /// `CGDisplayBounds` off-main or when no matching `NSScreen` exists.
  static func visibleFrameInCG(for displayID: CGDirectDisplayID) -> CGRect {
    let rawBounds = CGDisplayBounds(displayID)
    let fallback = CGRect(
      x: rawBounds.minX,
      y: rawBounds.minY + min(25, rawBounds.height * 0.1),
      width: rawBounds.width,
      height: Swift.max(100, rawBounds.height - min(25, rawBounds.height * 0.1))
    )
    guard Thread.isMainThread else { return fallback }
    let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
    guard mainHeight > 1,
          let screen = NSScreen.screens.first(where: {
            ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == displayID
          }) else {
      return fallback
    }
    let converted = appKitRectToCG(screen.visibleFrame, mainScreenHeight: mainHeight)
    return (converted.width >= 100 && converted.height >= 100) ? converted : fallback
  }

  /// Determines which display owns `frame` by maximum overlap area, falling back to nearest display.
  static func displayID(forWindowFrame frame: CGRect, displays: [Display]) -> CGDirectDisplayID? {
    guard !displays.isEmpty else { return nil }
    var bestID: CGDirectDisplayID?
    var bestArea: CGFloat = 0
    for d in displays {
      let inter = frame.intersection(d.bounds)
      if !inter.isNull && !inter.isEmpty {
        let area = inter.width * inter.height
        if area > bestArea {
          bestArea = area
          bestID = d.id
        }
      }
    }
    if let bestID { return bestID }
    let center = CGPoint(x: frame.midX, y: frame.midY)
    return displays.min { a, b in
      hypot(a.bounds.midX - center.x, a.bounds.midY - center.y)
        < hypot(b.bounds.midX - center.x, b.bounds.midY - center.y)
    }?.id
  }

  /// Computes the target AX/CG frame for `action` within `visibleFrame`.
  /// Returns `nil` when no move/resize is required (e.g. `minimize`, `close`, or `focus` when the
  /// window is already located on the target display).
  static func targetFrame(
    action: LiveWindowAction,
    visibleFrame: CGRect,
    currentFrame: CGRect?
  ) -> CGRect? {
    guard visibleFrame.width >= 100, visibleFrame.height >= 100 else { return nil }
    switch action {
    case .left:
      let leftW = floor(visibleFrame.width * 0.5)
      return CGRect(x: visibleFrame.minX, y: visibleFrame.minY, width: leftW, height: visibleFrame.height)

    case .right:
      let leftW = floor(visibleFrame.width * 0.5)
      return CGRect(
        x: visibleFrame.minX + leftW,
        y: visibleFrame.minY,
        width: visibleFrame.width - leftW,
        height: visibleFrame.height
      )

    case .max:
      return visibleFrame

    case .focus:
      if let cur = currentFrame, cur.width >= 40, cur.height >= 40 {
        let center = CGPoint(x: cur.midX, y: cur.midY)
        if visibleFrame.contains(center) {
          // Already on the target display — preserve user's layout and only raise/activate.
          return nil
        }
        return centeredFitRect(currentSize: cur.size, inside: visibleFrame)
      }
      return nil

    case .moveHere:
      if let cur = currentFrame, cur.width >= 40, cur.height >= 40 {
        let center = CGPoint(x: cur.midX, y: cur.midY)
        let toleranceBounds = visibleFrame.insetBy(dx: -8, dy: -8)
        if visibleFrame.contains(center) && toleranceBounds.contains(cur) {
          return nil
        }
        return centeredFitRect(currentSize: cur.size, inside: visibleFrame)
      }
      let w = (visibleFrame.width * 0.85).rounded()
      let h = (visibleFrame.height * 0.85).rounded()
      return CGRect(
        x: (visibleFrame.minX + (visibleFrame.width - w) * 0.5).rounded(),
        y: (visibleFrame.minY + (visibleFrame.height - h) * 0.5).rounded(),
        width: w,
        height: h
      )

    case .minimize, .close, .fullscreen, .exitFullscreen:
      return nil
    }
  }

  /// Verifies whether `actual` satisfies the intended tiling geometry of `target` for `action`.
  /// Tolerances allow macOS terminal character-cell grid rounding and Dock/menu-bar insets while
  /// reliably catching AX resize/move stalls that leave a window un-tiled.
  static func frameMatchesTarget(
    _ actual: CGRect,
    target: CGRect,
    action: LiveWindowAction
  ) -> Bool {
    switch action {
    case .left, .right, .max:
      return abs(actual.minX - target.minX) <= 64
        && abs(actual.minY - target.minY) <= 64
        && abs(actual.width - target.width) <= 140
        && abs(actual.height - target.height) <= 140
    case .focus, .moveHere, .fullscreen, .exitFullscreen, .minimize, .close:
      return true
    }
  }

  private static func centeredFitRect(currentSize: CGSize, inside visibleFrame: CGRect) -> CGRect {
    let w = min(Swift.max(currentSize.width, 320), visibleFrame.width).rounded()
    let h = min(Swift.max(currentSize.height, 240), visibleFrame.height).rounded()
    let rawX = (visibleFrame.minX + (visibleFrame.width - w) * 0.5).rounded()
    let rawY = (visibleFrame.minY + (visibleFrame.height - h) * 0.5).rounded()
    let x = min(Swift.max(rawX, visibleFrame.minX), Swift.max(visibleFrame.minX, visibleFrame.maxX - w))
    let y = min(Swift.max(rawY, visibleFrame.minY), Swift.max(visibleFrame.minY, visibleFrame.maxY - h))
    return CGRect(x: x, y: y, width: w, height: h)
  }

  private static let aliasGroups: [[String]] = [
    ["chrome", "google chrome", "谷歌", "谷歌浏览器", "com.google.chrome"],
    ["safari", "safari浏览器", "com.apple.safari"],
    ["arc", "company.thebrowser.browser"],
    ["edge", "microsoft edge", "微软浏览器", "com.microsoft.edgemac"],
    ["brave", "brave browser", "com.brave.browser"],
    ["firefox", "火狐", "火狐浏览器", "org.mozilla.firefox"],
    ["豆包", "豆包浏览器", "doubao"],
    ["wechat", "微信", "com.tencent.xinwechat"],
    ["feishu", "lark", "飞书", "com.electron.lark", "com.bytedance.feishu"],
    ["finder", "访达", "com.apple.finder"],
    ["system settings", "system preferences", "settings", "设置", "系统设置", "系统偏好设置", "com.apple.systempreferences"],
    ["vscode", "vs code", "visual studio code", "code", "com.microsoft.vscode"],
    ["cursor", "com.todesktop.230313mzl4w4u92"],
    ["antigravity", "反重力", "com.google.antigravity"],
    ["terminal", "终端", "com.apple.terminal"],
    ["ghostty", "ghosty", "gosty", "com.mitchellh.ghostty"],
    ["iterm", "iterm2", "com.googlecode.iterm2"],
    ["warp", "dev.warp.warp-stable"],
    ["kitty", "net.kovidgoyal.kitty"],
    ["alacritty", "org.alacritty"],
    ["wezterm", "com.github.wez.wezterm"],
    ["gemini", "google gemini", "杰米尼", "com.google.geminimacos"],
    ["claude", "克劳德", "com.anthropic.claudefordesktop"],
    ["chatgpt", "com.openai.chat"],
    ["codex", "com.openai.codex"],
    ["xcode", "com.apple.dt.xcode"],
    ["notes", "备忘录", "com.apple.notes"],
    ["mail", "邮件", "邮箱", "com.apple.mail"],
    ["calendar", "日历", "com.apple.ical"],
    ["music", "音乐", "apple music", "com.apple.music"],
    ["messages", "信息", "短信", "com.apple.mobilesms"],
    ["photos", "照片", "相册", "com.apple.photos"],
    ["preview", "预览", "com.apple.preview"],
    ["activity monitor", "活动监视器", "com.apple.activitymonitor"],
    ["calculator", "计算器", "com.apple.calculator"],
    ["reminders", "提醒事项", "com.apple.reminders"],
    ["passwords", "密码", "com.apple.passwords"],
    ["screen sharing", "屏幕共享", "com.apple.screensharing"],
    ["slack", "com.tinyspeck.slackmacgap"],
    ["notion", "notion.id"],
    ["obsidian", "md.obsidian"],
    ["figma", "com.figma.desktop"],
    ["blender", "org.blenderfoundation.blender"],
    ["raycast", "com.raycast.macos"],
    ["docker", "com.docker.docker"],
    ["orbstack", "dev.kdrag0n.macvirt"],
    ["dingtalk", "钉钉", "com.alibaba.dingtalkmac"],
    ["wecom", "企业微信", "com.tencent.weworkmac"],
    ["tencentmeeting", "腾讯会议", "com.tencent.meeting"],
    ["neteasemusic", "网易云", "网易云音乐", "com.netease.163music"],
    ["clash", "clash verge", "io.github.clash-verge-rev.clash-verge-rev"],
    ["airpoise", "tech.itool.airpoise"],
  ]

  static func compactAppToken(_ text: String) -> String {
    var out = ""
    out.reserveCapacity(text.count)
    for scalar in text.lowercased().unicodeScalars {
      if scalar == " " || scalar == "\t" || scalar == "_" || scalar == "-" || scalar == "." {
        continue
      }
      out.unicodeScalars.append(scalar)
    }
    return out
  }

  static func levenshteinDistance(_ a: String, _ b: String) -> Int {
    let sa = Array(a)
    let sb = Array(b)
    let m = sa.count
    let n = sb.count
    if m == 0 { return n }
    if n == 0 { return m }
    var prev = Array(0...n)
    var curr = Array(repeating: 0, count: n + 1)
    for i in 1...m {
      curr[0] = i
      for j in 1...n {
        let cost = sa[i - 1] == sb[j - 1] ? 0 : 1
        curr[j] = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
      }
      swap(&prev, &curr)
    }
    return prev[n]
  }

  private static func hasWordBoundaryPrefix(_ text: String, prefix: String) -> Bool {
    guard text.hasPrefix(prefix) else { return false }
    if text.count == prefix.count { return true }
    let idx = text.index(text.startIndex, offsetBy: prefix.count)
    let next = text[idx]
    return next == " " || next == "-" || next == "_" || next == "." || next == "(" || next.isNumber
  }

  private static func isHelperOrLauncherCandidate(_ c: LiveWindowCandidate) -> Bool {
    let b = c.bundle.lowercased()
    let a = c.app.lowercased()
    return b.hasSuffix(".launcher")
      || b.hasSuffix(".helper")
      || b.contains(".helper.")
      || a.contains("helper")
      || a.contains("launcher")
  }

  /// Ranks all running app candidates matching `query` and/or exact `bundleId`, sorted best-first.
  /// Preferring exact bundleId, regular activation policy, and non-helper main processes avoids
  /// latching onto background launchers (e.g. `GeminiAppLauncher`) or duplicate helper PIDs (e.g. WeChat).
  static func matchRunningApps(
    query: String?,
    bundleId: String? = nil,
    candidates: [LiveWindowCandidate]
  ) -> [LiveWindowCandidate] {
    let q = (query ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: ".app", with: "", options: [.caseInsensitive, .anchored, .backwards])
      .lowercased()
    let reqBundle = (bundleId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !q.isEmpty || !reqBundle.isEmpty else { return [] }

    var searchTerms: [String] = []
    if !q.isEmpty { searchTerms.append(q) }
    if !reqBundle.isEmpty && !searchTerms.contains(reqBundle) { searchTerms.append(reqBundle) }

    for group in aliasGroups where group.contains(where: { term in
      (!q.isEmpty && (term == q || (q.contains(term) && term.count >= 2)))
        || (!reqBundle.isEmpty && term == reqBundle)
    }) {
      for alias in group where !searchTerms.contains(alias) {
        searchTerms.append(alias)
      }
    }

    let wantsHelper = q.contains("helper") || q.contains("launcher")
    var scored: [(candidate: LiveWindowCandidate, score: Int)] = []
    scored.reserveCapacity(candidates.count)

    for c in candidates {
      let appLower = c.app.lowercased()
      let bundleLower = c.bundle.lowercased()
      let bundleNameLower = c.bundleName.lowercased()
      let execLower = c.executableName.lowercased()
      let labels = [appLower, bundleNameLower, execLower].filter { !$0.isEmpty }
      var score = 0

      if !reqBundle.isEmpty && bundleLower == reqBundle {
        score = 220
      }

      for (idx, term) in searchTerms.enumerated() {
        let bonus = idx == 0 ? 10 : 0
        if !bundleLower.isEmpty && bundleLower == term {
          score = Swift.max(score, 110 + bonus)
        } else if labels.contains(term) {
          score = Swift.max(score, 95 + bonus)
        } else if labels.contains(where: { hasWordBoundaryPrefix($0, prefix: term) }) {
          score = Swift.max(score, 78 + bonus)
        } else if labels.contains(where: { $0.hasPrefix(term) }) {
          score = Swift.max(score, 70 + bonus)
        } else {
          let compactTerm = compactAppToken(term)
          if !compactTerm.isEmpty && labels.contains(where: { compactAppToken($0) == compactTerm }) {
            score = Swift.max(score, 66 + bonus)
          } else if labels.contains(where: { $0.contains(term) }) || bundleLower.contains(term) {
            score = Swift.max(score, 50 + bonus)
          } else if term.count >= 3 && !appLower.isEmpty && term.contains(appLower) {
            score = Swift.max(score, 35 + bonus)
          } else if compactTerm.count >= 4 {
            for label in labels {
              let compactLabel = compactAppToken(label)
              guard !compactLabel.isEmpty, abs(compactLabel.count - compactTerm.count) <= 2 else { continue }
              let dist = levenshteinDistance(compactTerm, compactLabel)
              let sim = 1.0 - Double(dist) / Double(Swift.max(compactLabel.count, compactTerm.count))
              if dist <= 2 && sim >= 0.72 {
                score = Swift.max(score, 60 - dist * 10 + bonus)
              }
            }
          }
        }
      }

      guard score > 0 else { continue }
      if !c.isRegular {
        score -= 15
      }
      if !wantsHelper && reqBundle != bundleLower && isHelperOrLauncherCandidate(c) {
        score -= 28
      }
      if score > 0 {
        scored.append((c, score))
      }
    }

    scored.sort { lhs, rhs in
      if lhs.score != rhs.score { return lhs.score > rhs.score }
      if lhs.candidate.isRegular != rhs.candidate.isRegular { return lhs.candidate.isRegular }
      return lhs.candidate.app.count < rhs.candidate.app.count
    }
    return scored.map(\.candidate)
  }

  static func matchRunningApp(query: String, candidates: [LiveWindowCandidate]) -> LiveWindowCandidate? {
    matchRunningApps(query: query, bundleId: nil, candidates: candidates).first
  }
}

/// Background workspace enumeration (`live.workspace`) & reliable cross-display window manager (`live.window`).
final class LiveWindowManager {
  struct FrontAppEntry {
    let app: String
    let bundle: String
    let title: String
    let pid: Int

    func toDictionary() -> [String: Any] {
      ["app": app, "bundle": bundle, "title": title, "pid": pid]
    }
  }

  struct DisplayInfoEntry {
    let id: String
    let index: Int
    let name: String
    let w: Int
    let h: Int
    let main: Bool
    let active: Bool
    let builtin: Bool

    func toDictionary() -> [String: Any] {
      [
        "id": id,
        "index": index,
        "name": name,
        "w": w,
        "h": h,
        "main": main,
        "active": active,
        "builtin": builtin,
      ]
    }
  }

  struct WorkspaceWindowEntry {
    let app: String
    let bundle: String
    let title: String
    let displayId: String?
    let onActiveDisplay: Bool
    let minimized: Bool

    func toDictionary() -> [String: Any] {
      var d: [String: Any] = [
        "app": app,
        "bundle": bundle,
        "title": title,
        "onActiveDisplay": onActiveDisplay,
        "minimized": minimized,
      ]
      if let displayId { d["displayId"] = displayId }
      return d
    }
  }

  struct WorkspaceResult {
    let ok: Bool
    let frontApp: FrontAppEntry?
    let displays: [DisplayInfoEntry]
    let windows: [WorkspaceWindowEntry]
    let error: String?
  }

  struct WindowActionResult {
    let ok: Bool
    let app: String?
    let movedToDisplay: String?
    let onActiveDisplay: Bool?
    let isFullScreen: Bool?
    let error: String?

    init(
      ok: Bool,
      app: String?,
      movedToDisplay: String?,
      onActiveDisplay: Bool?,
      isFullScreen: Bool? = nil,
      error: String?
    ) {
      self.ok = ok
      self.app = app
      self.movedToDisplay = movedToDisplay
      self.onActiveDisplay = onActiveDisplay
      self.isFullScreen = isFullScreen
      self.error = error
    }
  }

  private let queue = DispatchQueue(label: "com.bd.linkshell.live.window", qos: .userInitiated)
  private static let axTimeoutSeconds: Float = 0.20

  func listWorkspace(activeDisplayID: CGDirectDisplayID = CGMainDisplayID(), completion: @escaping (WorkspaceResult) -> Void) {
    let screenNames = Self.snapshotDisplayNames()
    queue.async {
      completion(self.listWorkspaceSync(activeDisplayID: activeDisplayID, screenNames: screenNames))
    }
  }

  static func snapshotDisplayNames() -> [CGDirectDisplayID: String] {
    let readNames: () -> [CGDirectDisplayID: String] = {
      var map: [CGDirectDisplayID: String] = [:]
      for screen in NSScreen.screens {
        if let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber {
          let id = CGDirectDisplayID(num.uint32Value)
          let name = screen.localizedName.trimmingCharacters(in: .whitespacesAndNewlines)
          if !name.isEmpty { map[id] = name }
        }
      }
      return map
    }
    if Thread.isMainThread {
      return readNames()
    }
    return DispatchQueue.main.sync(execute: readNames)
  }

  static func displayLabel(for display: Display, screenNames: [CGDirectDisplayID: String]) -> String {
    if let named = screenNames[display.id], !named.isEmpty { return named }
    return CGDisplayIsBuiltin(display.id) != 0 ? "Built-in Display" : "External Display"
  }

  static func resolveDisplayTarget(
    spec: String?,
    activeDisplayID: CGDirectDisplayID,
    displays: [Display] = Display.all,
    screenNames: [CGDirectDisplayID: String] = [:]
  ) -> Display? {
    guard !displays.isEmpty else { return nil }
    let q = (spec ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if q.isEmpty || q == "other" || q == "secondary" || q == "副屏" || q == "另一块" || q == "另一个" {
      return displays.first(where: { $0.id != activeDisplayID }) ?? displays.first(where: { $0.id == activeDisplayID }) ?? displays.first
    }
    if q == "active" || q == "current" || q == "当前" {
      return displays.first(where: { $0.id == activeDisplayID }) ?? displays.first
    }
    if q == "builtin" || q == "internal" || q == "macbook" || q.contains("内置") || q.contains("笔记本") {
      return displays.first(where: { CGDisplayIsBuiltin($0.id) != 0 }) ?? displays.first
    }
    if q == "external" || q.contains("外接") {
      return displays.first(where: { CGDisplayIsBuiltin($0.id) == 0 }) ?? displays.first
    }
    if let num = Int(q), num >= 0 {
      if let byId = displays.first(where: { $0.id == CGDirectDisplayID(num) }) { return byId }
      if num < displays.count { return displays[num] }
    }
    if let byName = displays.first(where: { displayLabel(for: $0, screenNames: screenNames).lowercased().contains(q) }) {
      return byName
    }
    return displays.first(where: { $0.id != activeDisplayID }) ?? displays.first
  }

  func manageWindow(
    action: LiveWindowAction,
    appQuery: String?,
    bundleId: String? = nil,
    displayID: CGDirectDisplayID,
    targetVisibleFrame: CGRect,
    fence: LiveFence,
    privacyGuard: LivePrivacyGuard,
    completion: @escaping (WindowActionResult) -> Void
  ) {
    queue.async {
      completion(self.manageWindowSync(
        action: action,
        appQuery: appQuery,
        bundleId: bundleId,
        displayID: displayID,
        targetVisibleFrame: targetVisibleFrame,
        fence: fence,
        privacyGuard: privacyGuard
      ))
    }
  }

  // MARK: - Workspace Snapshot (`live.workspace`)

  private func listWorkspaceSync(
    activeDisplayID: CGDirectDisplayID,
    screenNames: [CGDirectDisplayID: String]
  ) -> WorkspaceResult {
    let displays = Display.all
    let mainID = CGMainDisplayID()
    let displayEntries: [DisplayInfoEntry] = displays.enumerated().map { idx, d in
      DisplayInfoEntry(
        id: String(d.id),
        index: idx,
        name: Self.displayLabel(for: d, screenNames: screenNames),
        w: Int(d.bounds.width.rounded()),
        h: Int(d.bounds.height.rounded()),
        main: d.id == mainID,
        active: d.id == activeDisplayID,
        builtin: CGDisplayIsBuiltin(d.id) != 0
      )
    }
    let eligibleApps = NSWorkspace.shared.runningApplications.filter {
      !$0.isTerminated && ($0.activationPolicy == .regular || $0.activationPolicy == .accessory)
    }
    let regularApps = eligibleApps.filter { $0.activationPolicy == .regular }
    var appByPid: [pid_t: NSRunningApplication] = [:]
    appByPid.reserveCapacity(eligibleApps.count)
    for app in eligibleApps {
      appByPid[app.processIdentifier] = app
    }

    let frontAppObj = NSWorkspace.shared.frontmostApplication
    var frontWindowTitle: String?
    var entries: [WorkspaceWindowEntry] = []
    var seenKeys = Set<String>()

    // 1. Fast z-ordered on-screen windows via WindowServer (covers all displays & visible accessory apps).
    if let cgList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
      for win in cgList {
        guard entries.count < 40 else { break }
        guard let layer = (win[kCGWindowLayer as String] as? NSNumber)?.intValue, layer == 0,
              let alpha = (win[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha > 0.01,
              let pidNum = win[kCGWindowOwnerPID as String] as? NSNumber,
              let boundsDict = win[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
              frame.width >= 40, frame.height >= 40 else { continue }
        let pid = pid_t(pidNum.int32Value)
        guard let app = appByPid[pid] else { continue }
        if app.activationPolicy == .accessory && (frame.width < 80 || frame.height < 60) {
          continue
        }
        let appName = app.localizedName ?? (win[kCGWindowOwnerName as String] as? String) ?? ""
        let bundle = app.bundleIdentifier ?? ""
        let rawTitle = (win[kCGWindowName as String] as? String) ?? ""
        let title = AXCore.truncate(rawTitle, limit: 80) ?? appName
        let dispID = LiveWindowLayout.displayID(forWindowFrame: frame, displays: displays)
        if frontWindowTitle == nil, pid == frontAppObj?.processIdentifier, !title.isEmpty {
          frontWindowTitle = title
        }
        let key = "\(pid)|\(title)|\(Int((frame.minX / 16).rounded()))|\(Int((frame.minY / 16).rounded()))"
        guard seenKeys.insert(key).inserted else { continue }
        entries.append(WorkspaceWindowEntry(
          app: appName,
          bundle: bundle,
          title: title,
          displayId: dispID.map(String.init),
          onActiveDisplay: dispID == activeDisplayID,
          minimized: false
        ))
      }
    }

    // 2. Supplement with AX windows (captures minimized windows, off-Space focused windows & richer titles within a tight 90ms budget).
    if Permissions.cachedTrusted() {
      let deadline = CACurrentMediaTime() + 0.09
      var prioritized: [NSRunningApplication] = []
      if let frontAppObj, frontAppObj.activationPolicy == .regular {
        prioritized.append(frontAppObj)
      }
      for app in regularApps where app.processIdentifier != frontAppObj?.processIdentifier {
        prioritized.append(app)
      }
      for app in prioritized.prefix(14) {
        if CACurrentMediaTime() >= deadline || entries.count >= 40 { break }
        let pid = app.processIdentifier
        let appName = app.localizedName ?? ""
        let bundle = app.bundleIdentifier ?? ""
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 0.04)
        var axWindows = AXCore.axElements(AXCore.copyAttribute(appEl, kAXWindowsAttribute as String))
        // Some apps (Feishu, WeChat, Clash Verge, Chromium PWAs) expose AXFocusedWindow/AXMainWindow even when AXWindows is empty.
        if axWindows.isEmpty {
          if let focused = AXCore.axElement(AXCore.copyAttribute(appEl, kAXFocusedWindowAttribute as String)) {
            axWindows.append(focused)
          }
          if let main = AXCore.axElement(AXCore.copyAttribute(appEl, kAXMainWindowAttribute as String)),
             !axWindows.contains(where: { CFEqual($0, main) }) {
            axWindows.append(main)
          }
        }
        for axWin in axWindows.prefix(6) {
          if CACurrentMediaTime() >= deadline || entries.count >= 40 { break }
          AXUIElementSetMessagingTimeout(axWin, 0.04)
          let attrs = AXCore.copyMultipleAttributes(axWin, attributes: [
            kAXTitleAttribute as String,
            kAXSubroleAttribute as String,
            kAXMinimizedAttribute as String,
            kAXPositionAttribute as String,
            kAXSizeAttribute as String,
          ])
          let subrole = AXCore.stringValue(attrs[kAXSubroleAttribute as String])
          if let subrole, subrole != "AXStandardWindow" && subrole != "AXDialog" { continue }
          let minimized = AXCore.boolValue(attrs[kAXMinimizedAttribute as String]) ?? false
          let frame = AXCore.frame(of: axWin, attrs: attrs)
          let title = AXCore.truncate(AXCore.stringValue(attrs[kAXTitleAttribute as String]), limit: 80) ?? appName
          if frontWindowTitle == nil, pid == frontAppObj?.processIdentifier, !title.isEmpty {
            frontWindowTitle = title
          }
          if minimized {
            let key = "\(pid)|min|\(title)"
            if seenKeys.insert(key).inserted {
              let dispID = frame.flatMap { LiveWindowLayout.displayID(forWindowFrame: $0, displays: displays) }
              entries.append(WorkspaceWindowEntry(
                app: appName,
                bundle: bundle,
                title: title,
                displayId: dispID.map(String.init),
                onActiveDisplay: dispID == activeDisplayID,
                minimized: true
              ))
            }
          } else if let frame, frame.width >= 40, frame.height >= 40 {
            let key = "\(pid)|\(title)|\(Int((frame.minX / 16).rounded()))|\(Int((frame.minY / 16).rounded()))"
            if !entries.contains(where: { $0.bundle == bundle && $0.title == title && !$0.minimized })
                && seenKeys.insert(key).inserted {
              let dispID = LiveWindowLayout.displayID(forWindowFrame: frame, displays: displays)
              entries.append(WorkspaceWindowEntry(
                app: appName,
                bundle: bundle,
                title: title,
                displayId: dispID.map(String.init),
                onActiveDisplay: dispID == activeDisplayID,
                minimized: false
              ))
            }
          }
        }
      }
    }

    let frontEntry: FrontAppEntry? = frontAppObj.map { front in
      let name = front.localizedName ?? ""
      return FrontAppEntry(
        app: name,
        bundle: front.bundleIdentifier ?? "",
        title: frontWindowTitle ?? name,
        pid: Int(front.processIdentifier)
      )
    }
    return WorkspaceResult(ok: true, frontApp: frontEntry, displays: displayEntries, windows: entries, error: nil)
  }

  // MARK: - Window Control (`live.window`)

  private func manageWindowSync(
    action: LiveWindowAction,
    appQuery: String?,
    bundleId: String?,
    displayID: CGDirectDisplayID,
    targetVisibleFrame: CGRect,
    fence: LiveFence,
    privacyGuard: LivePrivacyGuard
  ) -> WindowActionResult {
    if let reason = privacyGuard.checkNow(), reason == .screenLocked {
      return WindowActionResult(ok: false, app: appQuery, movedToDisplay: nil, onActiveDisplay: false, error: "privacy paused: \(reason.rawValue)")
    }
    if !Launch.dryRun && !Permissions.trusted() {
      return WindowActionResult(ok: false, app: appQuery, movedToDisplay: nil, onActiveDisplay: false, error: "Accessibility permission not granted")
    }

    let matchedApps = resolveRunningApps(query: appQuery, bundleId: bundleId)
    guard let primaryApp = matchedApps.first else {
      let label = appQuery?.trimmingCharacters(in: .whitespacesAndNewlines)
      let err = (label?.isEmpty == false) ? "app '\(label!)' is not running" : "no frontmost application"
      return WindowActionResult(ok: false, app: label, movedToDisplay: nil, onActiveDisplay: false, error: err)
    }

    var targetApp = primaryApp
    var appName = targetApp.localizedName ?? targetApp.bundleIdentifier ?? appQuery ?? ""
    var targetBundleId = targetApp.bundleIdentifier
    if fence.kind == .apps,
       !LiveSpatialFence.allows(fence: fence, displayID: displayID, targetDisplayID: displayID, bundleId: targetBundleId) {
      return WindowActionResult(ok: false, app: appName, movedToDisplay: nil, onActiveDisplay: false, error: "app \(targetBundleId ?? appName) outside fence")
    }

    if Launch.dryRun {
      return WindowActionResult(
        ok: true,
        app: appName,
        movedToDisplay: String(displayID),
        onActiveDisplay: action != .minimize && action != .close,
        error: nil
      )
    }

    let needsReveal = (action != .minimize && action != .close)
    let displays = Display.all

    func findWindowAcrossMatched() -> (NSRunningApplication, AXUIElement)? {
      for candidateApp in matchedApps {
        if fence.kind == .apps,
           !LiveSpatialFence.allows(fence: fence, displayID: displayID, targetDisplayID: displayID, bundleId: candidateApp.bundleIdentifier) {
          continue
        }
        let el = AXUIElementCreateApplication(candidateApp.processIdentifier)
        AXUIElementSetMessagingTimeout(el, Self.axTimeoutSeconds)
        if let win = selectTargetWindow(appElement: el, bundleId: candidateApp.bundleIdentifier) {
          return (candidateApp, win)
        }
      }
      return nil
    }

    if needsReveal && primaryApp.isHidden {
      _ = primaryApp.unhide()
      usleep(50_000)
    }

    var resolvedPair = findWindowAcrossMatched()
    if resolvedPair == nil && needsReveal {
      // Apps whose windows live on another Space, are hidden, or were closed to menu bar (e.g. WeChat)
      // sometimes expose AX windows only after LaunchServices reopen/activation.
      for candidateApp in matchedApps.prefix(2) {
        _ = candidateApp.unhide()
        _ = candidateApp.activate(options: [.activateIgnoringOtherApps])
      }
      for waitUs in [UInt32(90_000), UInt32(110_000)] {
        usleep(waitUs)
        if let pair = findWindowAcrossMatched() {
          resolvedPair = pair
          break
        }
      }
      if resolvedPair == nil, (action == .focus || action == .moveHere),
         let url = primaryApp.bundleURL {
        _ = Self.openApplicationReliably(at: url)
        for waitUs in [UInt32(120_000), UInt32(150_000)] {
          usleep(waitUs)
          if let pair = findWindowAcrossMatched() {
            resolvedPair = pair
            break
          }
        }
      }
    }

    guard let (owningApp, win) = resolvedPair else {
      // Fallback: check WindowServer CGWindowList across all matched PIDs (handles SwiftUI/GPU/Chrome PWA windows without AXWindow handles).
      let pids = Set(matchedApps.map(\.processIdentifier))
      if let cgOnScreen = Self.findCGWindowFrame(forPids: pids, query: appQuery, onScreenOnly: true) {
        let cgDisplay = LiveWindowLayout.displayID(forWindowFrame: cgOnScreen.frame, displays: displays)
        if let cgOwner = matchedApps.first(where: { $0.processIdentifier == cgOnScreen.pid }) {
          targetApp = cgOwner
          appName = cgOwner.localizedName ?? cgOwner.bundleIdentifier ?? appName
        }
        if cgDisplay == displayID && (action == .focus || action == .moveHere) {
          Self.ensureAppFrontmost(targetApp, window: nil)
          let isFront = NSWorkspace.shared.frontmostApplication?.processIdentifier == targetApp.processIdentifier
          return WindowActionResult(
            ok: isFront,
            app: appName,
            movedToDisplay: String(displayID),
            onActiveDisplay: true,
            error: isFront ? nil : "\(appName) could not be brought to front on display \(displayID)"
          )
        }
        if cgDisplay == displayID {
          return WindowActionResult(
            ok: false,
            app: appName,
            movedToDisplay: String(displayID),
            onActiveDisplay: true,
            error: "\(appName) is visible on display \(displayID) but does not expose an AX window handle for \(action.rawValue)"
          )
        }
        let actualDesc = cgDisplay.map(String.init) ?? "unknown"
        return WindowActionResult(
          ok: false,
          app: appName,
          movedToDisplay: cgDisplay.map(String.init),
          onActiveDisplay: false,
          error: "\(appName) is open on display \(actualDesc) but exposes no AX window handle to move to display \(displayID)"
        )
      }
      if let cgOffScreen = Self.findCGWindowFrame(forPids: pids, query: appQuery, onScreenOnly: false) {
        let cgDisplay = LiveWindowLayout.displayID(forWindowFrame: cgOffScreen.frame, displays: displays)
        return WindowActionResult(
          ok: false,
          app: appName,
          movedToDisplay: cgDisplay.map(String.init),
          onActiveDisplay: false,
          error: "\(appName) has an open window in another macOS Space or minimized (no AX window accessible on active Space yet)"
        )
      }
      return WindowActionResult(
        ok: false,
        app: appName,
        movedToDisplay: nil,
        onActiveDisplay: false,
        error: "no accessible window found for \(appName) (it may have no open windows or be still launching)"
      )
    }

    targetApp = owningApp
    appName = targetApp.localizedName ?? targetApp.bundleIdentifier ?? appQuery ?? ""
    targetBundleId = targetApp.bundleIdentifier

    AXUIElementSetMessagingTimeout(win, Self.axTimeoutSeconds)

    switch action {
    case .minimize:
      let setErr = AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
      if setErr != .success {
        if let minBtn = AXCore.axElement(AXCore.copyAttribute(win, kAXMinimizeButtonAttribute as String)) {
          _ = AXUIElementPerformAction(minBtn, kAXPressAction as CFString)
        } else {
          return WindowActionResult(ok: false, app: appName, movedToDisplay: nil, onActiveDisplay: nil, error: "failed to minimize \(appName) (\(setErr.rawValue))")
        }
      }
      usleep(35_000)
      let isMin = AXCore.boolValue(AXCore.copyAttribute(win, kAXMinimizedAttribute as String)) ?? true
      return WindowActionResult(
        ok: isMin,
        app: appName,
        movedToDisplay: nil,
        onActiveDisplay: !isMin,
        error: isMin ? nil : "window refused to minimize"
      )

    case .close:
      if let closeBtn = AXCore.axElement(AXCore.copyAttribute(win, kAXCloseButtonAttribute as String)) {
        AXUIElementSetMessagingTimeout(closeBtn, Self.axTimeoutSeconds)
        if AXUIElementPerformAction(closeBtn, kAXPressAction as CFString) == .success {
          return WindowActionResult(ok: true, app: appName, movedToDisplay: nil, onActiveDisplay: false, error: nil)
        }
      }
      // Fallback for apps whose AXCloseButton returns -25204 (e.g. Ghostty / Electron custom titlebars):
      // bring window forward and post tagged ⌘W.
      targetApp.activate(options: [.activateIgnoringOtherApps])
      _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
      usleep(60_000)
      if let src = CGEventSource(stateID: .hidSystemState),
         let down = CGEvent(keyboardEventSource: src, virtualKey: 13 /* W */, keyDown: true),
         let up = CGEvent(keyboardEventSource: src, virtualKey: 13 /* W */, keyDown: false) {
        down.flags = .maskCommand
        up.flags = .maskCommand
        down.setIntegerValueField(.eventSourceUserData, value: InputArbiter.aiEventTag)
        up.setIntegerValueField(.eventSourceUserData, value: InputArbiter.aiEventTag)
        down.post(tap: .cghidEventTap)
        usleep(12_000)
        up.post(tap: .cghidEventTap)
        return WindowActionResult(ok: true, app: appName, movedToDisplay: nil, onActiveDisplay: false, error: nil)
      }
      return WindowActionResult(ok: false, app: appName, movedToDisplay: nil, onActiveDisplay: nil, error: "close action failed on \(appName)")

    case .fullscreen, .exitFullscreen:
      let wantFullScreen = (action == .fullscreen)
      if AXCore.boolValue(AXCore.copyAttribute(win, kAXMinimizedAttribute as String)) == true {
        _ = AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        usleep(80_000)
      }
      var curFS = AXCore.boolValue(AXCore.copyAttribute(win, "AXFullScreen")) == true
      if wantFullScreen && !curFS {
        // Ensure the window is on the target display BEFORE entering macOS native Full Screen Space.
        let beforeFrame = AXCore.frame(of: win)
          ?? Self.findCGWindowFrame(forPids: [targetApp.processIdentifier], query: nil, onScreenOnly: false)?.frame
        let beforeDisplay = beforeFrame.flatMap { LiveWindowLayout.displayID(forWindowFrame: $0, displays: displays) }
        if beforeDisplay != displayID,
           let moveRect = LiveWindowLayout.targetFrame(action: .moveHere, visibleFrame: targetVisibleFrame, currentFrame: beforeFrame) {
          _ = Self.setWindowPosition(win, moveRect.origin)
          _ = Self.setWindowSize(win, moveRect.size)
          _ = Self.setWindowPosition(win, moveRect.origin)
          usleep(60_000)
        }
      }
      _ = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
      _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
      _ = targetApp.activate(options: [.activateIgnoringOtherApps])
      usleep(45_000)

      if curFS == wantFullScreen {
        return WindowActionResult(
          ok: true,
          app: appName,
          movedToDisplay: String(displayID),
          onActiveDisplay: true,
          isFullScreen: curFS,
          error: nil
        )
      }

      // 1) Native AXFullScreen attribute toggle (cleanest, zero shortcut conflict).
      _ = AXUIElementSetAttributeValue(win, "AXFullScreen" as CFString, wantFullScreen ? kCFBooleanTrue : kCFBooleanFalse)
      for _ in 0..<4 {
        usleep(75_000)
        curFS = AXCore.boolValue(AXCore.copyAttribute(win, "AXFullScreen")) == true
        if curFS == wantFullScreen { break }
      }

      // 2) Fallback: press AXFullScreenButton (green traffic-light button).
      if curFS != wantFullScreen,
         let fsBtn = AXCore.axElement(AXCore.copyAttribute(win, "AXFullScreenButton")) {
        AXUIElementSetMessagingTimeout(fsBtn, Self.axTimeoutSeconds)
        _ = AXUIElementPerformAction(fsBtn, kAXPressAction as CFString)
        for _ in 0..<4 {
          usleep(80_000)
          curFS = AXCore.boolValue(AXCore.copyAttribute(win, "AXFullScreen")) == true
          if curFS == wantFullScreen { break }
        }
      }

      // 3) Fallback: tagged Ctrl+Cmd+F macOS system full-screen shortcut.
      if curFS != wantFullScreen,
         let src = CGEventSource(stateID: .hidSystemState),
         let down = CGEvent(keyboardEventSource: src, virtualKey: 3 /* F */, keyDown: true),
         let up = CGEvent(keyboardEventSource: src, virtualKey: 3 /* F */, keyDown: false) {
        down.flags = [.maskControl, .maskCommand]
        up.flags = [.maskControl, .maskCommand]
        down.setIntegerValueField(.eventSourceUserData, value: InputArbiter.aiEventTag)
        up.setIntegerValueField(.eventSourceUserData, value: InputArbiter.aiEventTag)
        down.post(tap: .cghidEventTap)
        usleep(14_000)
        up.post(tap: .cghidEventTap)
        for _ in 0..<5 {
          usleep(90_000)
          curFS = AXCore.boolValue(AXCore.copyAttribute(win, "AXFullScreen")) == true
          if curFS == wantFullScreen { break }
        }
      }

      return WindowActionResult(
        ok: curFS == wantFullScreen,
        app: appName,
        movedToDisplay: String(displayID),
        onActiveDisplay: true,
        isFullScreen: curFS,
        error: curFS == wantFullScreen ? nil : "\(appName) failed to \(wantFullScreen ? "enter" : "exit") macOS Full Screen"
      )

    case .focus, .moveHere, .left, .right, .max:
      let isTilingAction = (action == .left || action == .right || action == .max)
      // Unminimize first if the window is minimized in the Dock.
      if AXCore.boolValue(AXCore.copyAttribute(win, kAXMinimizedAttribute as String)) == true {
        _ = AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        usleep(80_000)
      }

      var isFullScreen = AXCore.boolValue(AXCore.copyAttribute(win, "AXFullScreen")) == true
      var beforeFrame = AXCore.frame(of: win)
        ?? Self.findCGWindowFrame(forPids: [targetApp.processIdentifier], query: nil, onScreenOnly: false)?.frame
      var beforeDisplay = beforeFrame.flatMap { LiveWindowLayout.displayID(forWindowFrame: $0, displays: displays) }

      if isTilingAction && isFullScreen {
        // Native Full Screen ignores AXPosition/AXSize; exit Full Screen first so tiling applies cleanly.
        _ = targetApp.unhide()
        _ = targetApp.activate(options: [.activateIgnoringOtherApps])
        _ = AXUIElementSetAttributeValue(win, "AXFullScreen" as CFString, kCFBooleanFalse)
        for _ in 0..<5 {
          usleep(70_000)
          isFullScreen = AXCore.boolValue(AXCore.copyAttribute(win, "AXFullScreen")) == true
          if !isFullScreen { break }
        }
        if isFullScreen {
          return WindowActionResult(
            ok: false,
            app: appName,
            movedToDisplay: beforeDisplay.map(String.init),
            onActiveDisplay: beforeDisplay == displayID,
            isFullScreen: true,
            error: "\(appName) is in macOS Full Screen and did not exit Full Screen before tiling"
          )
        }
        usleep(60_000)
        beforeFrame = AXCore.frame(of: win)
          ?? Self.findCGWindowFrame(forPids: [targetApp.processIdentifier], query: nil, onScreenOnly: false)?.frame
        beforeDisplay = beforeFrame.flatMap { LiveWindowLayout.displayID(forWindowFrame: $0, displays: displays) }
      } else if isFullScreen && beforeDisplay != displayID {
        return WindowActionResult(
          ok: false,
          app: appName,
          movedToDisplay: beforeDisplay.map(String.init),
          onActiveDisplay: false,
          isFullScreen: true,
          error: "\(appName) is in a macOS Full Screen Space on another display and cannot be moved while fullscreen"
        )
      }

      let targetRect = LiveWindowLayout.targetFrame(
        action: action,
        visibleFrame: targetVisibleFrame,
        currentFrame: beforeFrame
      )

      // Bring the app & window forward BEFORE AX geometry updates so inactive/background apps accept resize cleanly.
      Self.ensureAppFrontmost(targetApp, window: win)

      let readWindowFrame: () -> CGRect? = {
        AXCore.frame(of: win)
          ?? Self.findCGWindowFrame(forPids: [targetApp.processIdentifier], query: nil, onScreenOnly: true)?.frame
      }

      var finalFrame: CGRect?
      if let targetRect {
        usleep(25_000)
        let appEl = AXUIElementCreateApplication(targetApp.processIdentifier)
        AXUIElementSetMessagingTimeout(appEl, Self.axTimeoutSeconds)
        // Temporarily suspend AXEnhancedUserInterface while moving/resizing (standard macOS fix for
        // Electron/Chrome/Terminal AX resize stalls), restoring it unconditionally immediately after.
        let wasEnhancedUI = AXCore.boolValue(AXCore.copyAttribute(appEl, "AXEnhancedUserInterface")) == true
        if wasEnhancedUI {
          _ = AXUIElementSetAttributeValue(appEl, "AXEnhancedUserInterface" as CFString, kCFBooleanFalse)
        }
        do {
          defer {
            if wasEnhancedUI {
              _ = AXUIElementSetAttributeValue(appEl, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
            }
          }
          _ = Self.setWindowSize(win, targetRect.size)
          _ = Self.setWindowPosition(win, targetRect.origin)
          _ = Self.setWindowSize(win, targetRect.size)
          _ = Self.setWindowPosition(win, targetRect.origin)
          usleep(40_000)
          finalFrame = readWindowFrame()

          if isTilingAction {
            let matched = finalFrame.map {
              LiveWindowLayout.frameMatchesTarget($0, target: targetRect, action: action)
            } ?? false
            if !matched {
              usleep(60_000)
              _ = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
              _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
              _ = Self.setWindowSize(win, targetRect.size)
              _ = Self.setWindowPosition(win, targetRect.origin)
              _ = Self.setWindowSize(win, targetRect.size)
              _ = Self.setWindowPosition(win, targetRect.origin)
              usleep(40_000)
              finalFrame = readWindowFrame()
            }
          }
        }
      } else {
        usleep(45_000)
        finalFrame = readWindowFrame()
      }

      let finalDisplay = finalFrame.flatMap { LiveWindowLayout.displayID(forWindowFrame: $0, displays: displays) }
      let onActive = (finalDisplay == displayID)
      if onActive {
        // Re-verify foreground activation after geometry updates so macOS 14+ WindowServer never
        // leaves another app covering the target (e.g. Codex staying in front of WeChat).
        if NSWorkspace.shared.frontmostApplication?.processIdentifier != targetApp.processIdentifier {
          Self.ensureAppFrontmost(targetApp, window: win)
        }
        let becameFront = NSWorkspace.shared.frontmostApplication?.processIdentifier == targetApp.processIdentifier
        if action == .focus && !becameFront {
          return WindowActionResult(
            ok: false,
            app: appName,
            movedToDisplay: String(displayID),
            onActiveDisplay: true,
            isFullScreen: isFullScreen,
            error: "\(appName) window is on display \(displayID) but macOS did not switch foreground focus to it"
          )
        }
        if let targetRect, isTilingAction {
          guard let actual = finalFrame,
                LiveWindowLayout.frameMatchesTarget(actual, target: targetRect, action: action) else {
            let actualDesc: String = finalFrame.map {
              "(\(Int($0.minX.rounded())),\(Int($0.minY.rounded())),\(Int($0.width.rounded()))x\(Int($0.height.rounded())))"
            } ?? "unknown"
            let targetDesc = "(\(Int(targetRect.minX.rounded())),\(Int(targetRect.minY.rounded())),\(Int(targetRect.width.rounded()))x\(Int(targetRect.height.rounded())))"
            return WindowActionResult(
              ok: false,
              app: appName,
              movedToDisplay: String(displayID),
              onActiveDisplay: true,
              isFullScreen: isFullScreen,
              error: "\(appName) failed to tile '\(action.rawValue)': actual frame \(actualDesc) did not match target \(targetDesc)"
            )
          }
        }
        return WindowActionResult(
          ok: true,
          app: appName,
          movedToDisplay: String(displayID),
          onActiveDisplay: true,
          isFullScreen: isFullScreen,
          error: nil
        )
      }
      let actualDesc = finalDisplay.map(String.init) ?? "unknown"
      return WindowActionResult(
        ok: false,
        app: appName,
        movedToDisplay: finalDisplay.map(String.init),
        onActiveDisplay: false,
        isFullScreen: isFullScreen,
        error: "\(appName) window remained on display \(actualDesc) instead of active display \(displayID) (it may be pinned to another Space or Full Screen)"
      )
    }
  }

  private func resolveRunningApps(query: String?, bundleId: String?) -> [NSRunningApplication] {
    let trimmed = query?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let trimmedBundle = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if trimmed.isEmpty && trimmedBundle.isEmpty {
      return NSWorkspace.shared.frontmostApplication.map { [$0] } ?? []
    }

    let running = NSWorkspace.shared.runningApplications.filter {
      !$0.isTerminated && ($0.activationPolicy == .regular || $0.activationPolicy == .accessory)
    }
    let candidates: [LiveWindowCandidate] = running.map { app in
      let bundleName = app.bundleURL?.deletingPathExtension().lastPathComponent ?? ""
      let execName = app.executableURL?.lastPathComponent ?? ""
      return LiveWindowCandidate(
        pid: app.processIdentifier,
        app: app.localizedName ?? bundleName,
        bundle: app.bundleIdentifier ?? "",
        bundleName: bundleName,
        executableName: execName,
        isRegular: app.activationPolicy == .regular
      )
    }

    let ranked = LiveWindowLayout.matchRunningApps(
      query: trimmed.isEmpty ? nil : trimmed,
      bundleId: trimmedBundle.isEmpty ? nil : trimmedBundle,
      candidates: candidates
    )
    var ordered: [NSRunningApplication] = []
    var seenPids = Set<pid_t>()
    for item in ranked {
      if let app = running.first(where: { $0.processIdentifier == item.pid }),
         seenPids.insert(app.processIdentifier).inserted {
        ordered.append(app)
      }
    }

    // Supplement via CGWindowList owner/title match for Chrome PWAs (`app_mode_loader`) or helpers whose window title/owner matches the query.
    if !trimmed.isEmpty {
      for cgPid in Self.matchingCGWindowPids(query: trimmed) where seenPids.insert(cgPid).inserted {
        if let app = NSRunningApplication(processIdentifier: cgPid), !app.isTerminated {
          ordered.append(app)
        }
      }
    }
    return ordered
  }

  private static func matchingCGWindowPids(query: String) -> [pid_t] {
    let qLower = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard qLower.count >= 2 else { return [] }
    guard let cgList = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
      return []
    }
    var pids: [pid_t] = []
    var seen = Set<pid_t>()
    for win in cgList {
      guard let layer = (win[kCGWindowLayer as String] as? NSNumber)?.intValue,
            layer == 0 || layer == 3,
            let pidNum = win[kCGWindowOwnerPID as String] as? NSNumber,
            let boundsDict = win[kCGWindowBounds as String] as? NSDictionary,
            let frame = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
            frame.width >= 60, frame.height >= 50 else { continue }
      let owner = ((win[kCGWindowOwnerName as String] as? String) ?? "").lowercased()
      let title = ((win[kCGWindowName as String] as? String) ?? "").lowercased()
      if owner == qLower || owner.contains(qLower) || (qLower.count >= 3 && title == qLower) {
        let pid = pid_t(pidNum.int32Value)
        if seen.insert(pid).inserted {
          pids.append(pid)
        }
      }
    }
    return pids
  }

  private static func findCGWindowFrame(
    forPids pids: Set<pid_t>,
    query: String?,
    onScreenOnly: Bool
  ) -> (pid: pid_t, frame: CGRect)? {
    let opts: CGWindowListOption = onScreenOnly
      ? [.optionOnScreenOnly, .excludeDesktopElements]
      : [.optionAll, .excludeDesktopElements]
    guard let cgList = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
      return nil
    }
    let qLower = (query ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var bestLayer0: (pid: pid_t, frame: CGRect, area: CGFloat)?
    var bestFloating: (pid: pid_t, frame: CGRect, area: CGFloat)?

    for win in cgList {
      guard let layer = (win[kCGWindowLayer as String] as? NSNumber)?.intValue,
            layer == 0 || layer == 3,
            let pidNum = win[kCGWindowOwnerPID as String] as? NSNumber,
            let boundsDict = win[kCGWindowBounds as String] as? NSDictionary,
            let frame = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
            frame.width >= 60, frame.height >= 50 else { continue }
      if onScreenOnly {
        let alpha = (win[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
        guard alpha > 0.01 else { continue }
      }
      let pid = pid_t(pidNum.int32Value)
      let ownerLower = ((win[kCGWindowOwnerName as String] as? String) ?? "").lowercased()
      let matchesPid = pids.contains(pid)
      let matchesOwner = !qLower.isEmpty && (ownerLower == qLower || ownerLower.contains(qLower))
      guard matchesPid || matchesOwner else { continue }
      let area = frame.width * frame.height
      if layer == 0 {
        if bestLayer0 == nil || area > bestLayer0!.area {
          bestLayer0 = (pid, frame, area)
        }
      } else if bestFloating == nil || area > bestFloating!.area {
        bestFloating = (pid, frame, area)
      }
    }
    if let bestLayer0 { return (bestLayer0.pid, bestLayer0.frame) }
    if let bestFloating { return (bestFloating.pid, bestFloating.frame) }
    return nil
  }

  private func selectTargetWindow(appElement: AXUIElement, bundleId: String? = nil) -> AXUIElement? {
    func collectWindows() -> [AXUIElement] {
      var ordered: [AXUIElement] = []
      if let focused = AXCore.axElement(AXCore.copyAttribute(appElement, kAXFocusedWindowAttribute as String)) {
        ordered.append(focused)
      }
      if let main = AXCore.axElement(AXCore.copyAttribute(appElement, kAXMainWindowAttribute as String)),
         !ordered.contains(where: { CFEqual($0, main) }) {
        ordered.append(main)
      }
      for win in AXCore.axElements(AXCore.copyAttribute(appElement, kAXWindowsAttribute as String)).prefix(12) {
        if !ordered.contains(where: { CFEqual($0, win) }) {
          ordered.append(win)
        }
      }
      if ordered.isEmpty {
        for child in AXCore.axElements(AXCore.copyAttribute(appElement, kAXChildrenAttribute as String)).prefix(12) {
          let role = AXCore.stringValue(AXCore.copyAttribute(child, kAXRoleAttribute as String))
          if role == (kAXWindowRole as String), !ordered.contains(where: { CFEqual($0, child) }) {
            ordered.append(child)
          }
        }
      }
      return ordered
    }

    var ordered = collectWindows()
    if ordered.isEmpty,
       let bid = bundleId,
       AXCore.needsManualAccessibility(bundleId: bid) || bid.hasPrefix("com.google.Chrome.app.") {
      _ = AXUIElementSetAttributeValue(appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)
      ordered = collectWindows()
    }
    guard !ordered.isEmpty else { return nil }

    // Prefer visible primary standard window (skipping auxiliary image/media viewers like WeChat's
    // "图片和视频" when the main chat window is open) -> other standard window -> floating -> minimized.
    var firstPrimaryStandardNonMin: AXUIElement?
    var firstStandardNonMin: AXUIElement?
    var firstNonMin: AXUIElement?
    var firstStandardMin: AXUIElement?
    var firstMin: AXUIElement?

    for win in ordered {
      AXUIElementSetMessagingTimeout(win, Self.axTimeoutSeconds)
      let attrs = AXCore.copyMultipleAttributes(win, attributes: [
        kAXTitleAttribute as String,
        kAXSubroleAttribute as String,
        kAXMinimizedAttribute as String,
        kAXSizeAttribute as String,
      ])
      let title = (AXCore.stringValue(attrs[kAXTitleAttribute as String]) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let subrole = AXCore.stringValue(attrs[kAXSubroleAttribute as String])
      let minimized = AXCore.boolValue(attrs[kAXMinimizedAttribute as String]) ?? false
      let size = AXCore.cgSize(attrs[kAXSizeAttribute as String])
      let isStandard = (subrole == "AXStandardWindow" || subrole == nil)
      let isAcceptableFloating = (subrole == "AXDialog" || subrole == "AXFloatingWindow" || subrole == "AXSystemFloatingWindow")
      let hasArea = minimized || (size == nil) || (size!.width >= 40 && size!.height >= 40)
      guard hasArea else { continue }
      let isAuxViewer = title == "图片和视频" || title == "Image Viewer" || title == "Quick Look"

      if !minimized {
        if isStandard && !isAuxViewer && firstPrimaryStandardNonMin == nil { firstPrimaryStandardNonMin = win }
        if isStandard && firstStandardNonMin == nil { firstStandardNonMin = win }
        if (isStandard || isAcceptableFloating) && firstNonMin == nil { firstNonMin = win }
      } else {
        if isStandard && firstStandardMin == nil { firstStandardMin = win }
        if firstMin == nil { firstMin = win }
      }
    }
    return firstPrimaryStandardNonMin ?? firstStandardNonMin ?? firstNonMin ?? firstStandardMin ?? firstMin ?? ordered.first
  }

  /// Brings `targetApp` to the macOS foreground reliably even from a background/accessory helper
  /// on macOS 14+ where `NSRunningApplication.activate(.activateIgnoringOtherApps)` is sometimes ignored.
  private static func ensureAppFrontmost(_ targetApp: NSRunningApplication, window: AXUIElement?) {
    _ = targetApp.unhide()
    _ = targetApp.activate(options: [.activateIgnoringOtherApps, .activateAllWindows])
    if let window {
      _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
      _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    }
    usleep(45_000)
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == targetApp.processIdentifier {
      return
    }
    if let url = targetApp.bundleURL {
      _ = openApplicationReliably(at: url)
      usleep(60_000)
      if let window {
        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
      }
    }
  }

  private static func openApplicationReliably(at bundleURL: URL) -> Bool {
    let config = NSWorkspace.OpenConfiguration()
    config.activates = true
    config.hidesOthers = false
    config.createsNewApplicationInstance = false
    let sem = DispatchSemaphore(value: 0)
    var ok = false
    NSWorkspace.shared.openApplication(at: bundleURL, configuration: config) { app, err in
      ok = (app != nil && err == nil)
      sem.signal()
    }
    _ = sem.wait(timeout: .now() + .milliseconds(320))
    return ok
  }

  private static func setWindowPosition(_ win: AXUIElement, _ point: CGPoint) -> AXError {
    var p = point
    guard let val = AXValueCreate(.cgPoint, &p) else { return .failure }
    return AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, val)
  }

  private static func setWindowSize(_ win: AXUIElement, _ size: CGSize) -> AXError {
    var s = size
    guard let val = AXValueCreate(.cgSize, &s) else { return .failure }
    return AXUIElementSetAttributeValue(win, kAXSizeAttribute as CFString, val)
  }
}
