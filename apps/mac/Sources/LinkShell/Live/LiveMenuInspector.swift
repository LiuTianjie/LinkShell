import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Pure, unit-testable bilingual menu path scorer for macOS `AXMenuBar` items.
enum LiveMenuMatcher {
  struct Entry: Equatable {
    let path: String
    let title: String
    let shortcut: String?
    let checked: Bool
  }

  private static let synonyms: [String: [String]] = [
    "全屏": ["进入全屏幕", "全屏幕", "enter full screen", "full screen", "fullscreen", "toggle full screen"],
    "进入全屏": ["进入全屏幕", "enter full screen", "full screen"],
    "退出全屏": ["退出全屏幕", "exit full screen", "leave full screen"],
    "fullscreen": ["enter full screen", "进入全屏幕", "全屏幕", "toggle full screen"],
    "full screen": ["进入全屏幕", "全屏幕", "enter full screen", "toggle full screen"],
    "enter full screen": ["进入全屏幕", "全屏幕", "full screen"],
    "exit full screen": ["退出全屏幕", "leave full screen"],
    "放大": ["bigger", "zoom in", "larger", "increase font", "增大", "变大"],
    "bigger": ["放大", "zoom in", "larger", "增大"],
    "smaller": ["缩小", "zoom out", "减小"],
    "缩小": ["smaller", "zoom out", "decrease font", "减小", "变小"],
    "实际大小": ["actual size", "reset zoom", "default size", "默认大小"],
    "zoom in": ["放大", "bigger", "larger"],
    "zoom out": ["缩小", "smaller"],
    "删除": ["移到废纸篓", "移至废纸篓", "delete", "move to trash", "trash"],
    "delete": ["移到废纸篓", "移至废纸篓", "move to trash", "trash", "删除"],
    "废纸篓": ["移到废纸篓", "移至废纸篓", "move to trash", "trash"],
    "trash": ["移到废纸篓", "移至废纸篓", "move to trash", "delete"],
    "move to trash": ["移到废纸篓", "移至废纸篓", "trash", "delete"],
    "新建标签页": ["new tab", "打开新标签页", "新建标签"],
    "new tab": ["新建标签页", "新建标签"],
    "关闭其他标签页": ["close other tabs", "关闭其它标签页"],
    "close other tabs": ["关闭其他标签页", "关闭其它标签页"],
    "新建窗口": ["new window"],
    "新建会话": ["new chat", "new session", "new conversation", "新建对话", "新建聊天"],
    "new chat": ["新建会话", "新建对话", "new session", "new conversation"],
    "设置": ["偏好设置", "settings", "preferences"],
    "preferences": ["设置", "偏好设置", "settings"],
    "清屏": ["clear to start", "clear scrollback", "clear", "清除到开头"],
    "导出": ["export"],
    "保存": ["save"],
    "查找": ["find", "搜索", "search"],
  ]

  static func normalize(_ raw: String) -> String {
    raw
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "…", with: "")
      .replacingOccurrences(of: "...", with: "")
      .lowercased()
  }

  static func expandQueries(_ rawQuery: String) -> [String] {
    let base = normalize(rawQuery)
    guard !base.isEmpty else { return [] }
    var out: [String] = [base]
    var seen = Set<String>([base])
    for (k, vals) in synonyms {
      if base == k || base.contains(k) {
        for v in vals {
          let nv = normalize(v)
          if !nv.isEmpty && seen.insert(nv).inserted { out.append(nv) }
        }
      }
    }
    return out
  }

  /// Bare top-level macOS menu-bar category names that must NEVER auto-trigger an arbitrary
  /// submenu item like `"File > New Window"` when passed alone to `app_menu(action="trigger")`.
  private static let topLevelMenuCategories: Set<String> = [
    "file", "edit", "view", "window", "help", "insert", "format", "tools", "history", "bookmarks", "profiles", "tab", "tabs", "go", "selection", "terminal", "run",
    "文件", "编辑", "查看", "视图", "显示", "窗口", "帮助", "插入", "格式", "工具", "历史记录", "书签", "标签页", "前往",
  ]

  /// Action-verb prefixes that significantly change semantics (e.g. `"New Window"` vs `"Window"`).
  private static let dangerousLeafPrefixes: [String] = [
    "new ", "close ", "delete ", "quit ", "remove ", "clear ", "reset ", "erase ", "empty ", "sign out", "log out",
    "新建", "关闭", "删除", "退出", "移除", "清除", "清空", "重置", "注销",
  ]

  static func score(query rawQuery: String, title rawTitle: String, path rawPath: String) -> Double {
    let queries = expandQueries(rawQuery)
    guard !queries.isEmpty else { return 0 }
    let title = normalize(rawTitle)
    let path = normalize(rawPath)
    guard !title.isEmpty || !path.isEmpty else { return 0 }

    let baseQuery = queries[0]
    let isBareCategory = topLevelMenuCategories.contains(baseQuery)

    var best: Double = 0
    for (idx, q) in queries.enumerated() {
      let synonymFactor = idx == 0 ? 1.0 : 0.92
      var s: Double = 0
      if title == q {
        s = 120
      } else if path == q {
        s = 118
      } else if isBareCategory {
        // Bare top-level menu queries (e.g. "Window") may list items (`score >= 35`) via path match,
        // but must stay strictly below the trigger threshold (`55`) so `"Window"` NEVER triggers `"File > New Window"`.
        if path.hasPrefix("\(q) >") {
          s = 46
        } else if title.contains(q) || path.contains(q) {
          s = 38
        }
      } else if title.hasPrefix(q) {
        s = 96
      } else if title.contains(q) {
        let introducesUnrequestedAction = dangerousLeafPrefixes.contains { prefix in
          title.hasPrefix(prefix) && !q.contains(prefix.trimmingCharacters(in: .whitespaces))
        }
        s = introducesUnrequestedAction ? 44 : 82
      } else if path.contains(q) {
        let introducesUnrequestedAction = dangerousLeafPrefixes.contains { prefix in
          title.hasPrefix(prefix) && !q.contains(prefix.trimmingCharacters(in: .whitespaces))
        }
        s = introducesUnrequestedAction ? 40 : 74
      } else {
        let tokens = q.split(whereSeparator: { $0.isWhitespace || $0 == ">" || $0 == "/" }).map(String.init).filter { !$0.isEmpty }
        if tokens.count >= 2 && tokens.allSatisfy({ path.contains($0) }) {
          s = 88
        } else if tokens.count >= 2 {
          let hits = tokens.filter { path.contains($0) }.count
          if hits > 0 {
            s = Double(hits) / Double(tokens.count) * 58.0
          }
        }
      }
      // Prefer concise titles over long verbose descriptions when scores tie.
      if s > 0 {
        s = max(1, s * synonymFactor - min(8.0, Double(title.count) * 0.12))
      }
      if s > best { best = s }
    }
    return best
  }
}

/// Native macOS `AXMenuBar` universal capability discovery & direct execution (`live.menu`).
///
/// Replaces dozens of app-specific shortcut guesses with a single general-purpose macOS primitive
/// that discovers and invokes ANY enabled menu item on ANY running app via Accessibility `AXPress`.
final class LiveMenuInspector {
  struct MenuItemRecord {
    let element: AXUIElement
    let path: String
    let title: String
    let shortcut: String?
    let checked: Bool

    func toDictionary() -> [String: Any] {
      var d: [String: Any] = ["path": path, "title": title]
      if let shortcut, !shortcut.isEmpty { d["shortcut"] = shortcut }
      if checked { d["checked"] = true }
      return d
    }
  }

  struct MenuListResult {
    let ok: Bool
    let app: String?
    let bundle: String?
    let items: [[String: Any]]
    let totalFound: Int
    let error: String?
  }

  struct MenuTriggerResult {
    let ok: Bool
    let app: String?
    let bundle: String?
    let matchedPath: String?
    let shortcut: String?
    let triggeredCount: Int
    let suggestions: [String]
    let error: String?
  }

  struct WorldStateSummary {
    let frontApp: String?
    let frontBundle: String?
    let focusedRole: String?
    let focusedTitle: String?
    let focusedEditable: Bool?
    let isFullScreen: Bool?

    func apply(to msg: inout [String: Any]) {
      if let frontApp, !frontApp.isEmpty { msg["frontAppName"] = frontApp }
      if let frontBundle, !frontBundle.isEmpty { msg["frontBundle"] = frontBundle }
      if let focusedRole, !focusedRole.isEmpty { msg["focusedRole"] = focusedRole }
      if let focusedTitle, !focusedTitle.isEmpty { msg["focusedTitle"] = focusedTitle }
      if let focusedEditable { msg["focusedEditable"] = focusedEditable }
      if let isFullScreen { msg["isFullScreen"] = isFullScreen }
    }
  }

  private let queue = DispatchQueue(label: "com.bd.linkshell.live.menu", qos: .userInitiated)
  private static let axTimeoutSeconds: Float = 0.08
  private static let walkBudgetSeconds: CFAbsoluteTime = 0.24
  private static let maxCollectedItems = 260
  private static let maxReturnedItems = 60

  /// Reads compact objective world state for the frontmost app (`focusedRole`, `focusedEditable`,
  /// `isFullScreen`) in `<15ms` off-main.
  static func readWorldStateSummary() -> WorldStateSummary {
    guard let front = NSWorkspace.shared.frontmostApplication else {
      return WorldStateSummary(frontApp: nil, frontBundle: nil, focusedRole: nil, focusedTitle: nil, focusedEditable: nil, isFullScreen: nil)
    }
    let appEl = AXUIElementCreateApplication(front.processIdentifier)
    AXUIElementSetMessagingTimeout(appEl, axTimeoutSeconds)

    var focusedRole: String?
    var focusedTitle: String?
    var focusedEditable: Bool?
    if let focused = AXCore.axElement(AXCore.copyAttribute(appEl, kAXFocusedUIElementAttribute as String)) {
      AXUIElementSetMessagingTimeout(focused, axTimeoutSeconds)
      let role = AXCore.stringValue(AXCore.copyAttribute(focused, kAXRoleAttribute as String))
      focusedRole = role
      focusedTitle = AXCore.stringValue(AXCore.copyAttribute(focused, kAXTitleAttribute as String))
        ?? AXCore.stringValue(AXCore.copyAttribute(focused, kAXDescriptionAttribute as String))
      if let role {
        let editableRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXWebArea"]
        if editableRoles.contains(role) {
          focusedEditable = true
        } else {
          var settable = DarwinBoolean(false)
          if AXUIElementIsAttributeSettable(focused, kAXValueAttribute as CFString, &settable) == .success {
            focusedEditable = settable.boolValue
          }
        }
      }
    }

    var isFullScreen: Bool?
    if let win = AXCore.axElement(AXCore.copyAttribute(appEl, kAXFocusedWindowAttribute as String))
      ?? AXCore.axElement(AXCore.copyAttribute(appEl, kAXMainWindowAttribute as String)) {
      AXUIElementSetMessagingTimeout(win, axTimeoutSeconds)
      isFullScreen = AXCore.boolValue(AXCore.copyAttribute(win, "AXFullScreen"))
    }

    return WorldStateSummary(
      frontApp: front.localizedName,
      frontBundle: front.bundleIdentifier,
      focusedRole: focusedRole,
      focusedTitle: focusedTitle.map { String($0.prefix(64)) },
      focusedEditable: focusedEditable,
      isFullScreen: isFullScreen
    )
  }

  func listMenus(
    appQuery: String?,
    bundleId: String?,
    query: String?,
    completion: @escaping (MenuListResult) -> Void
  ) {
    queue.async { [weak self] in
      guard let self else { return }
      completion(self.listMenusSync(appQuery: appQuery, bundleId: bundleId, query: query))
    }
  }

  func triggerMenu(
    appQuery: String?,
    bundleId: String?,
    query: String,
    repeatCount: Int = 1,
    completion: @escaping (MenuTriggerResult) -> Void
  ) {
    queue.async { [weak self] in
      guard let self else { return }
      completion(self.triggerMenuSync(appQuery: appQuery, bundleId: bundleId, query: query, repeatCount: repeatCount))
    }
  }

  private func listMenusSync(appQuery: String?, bundleId: String?, query: String?) -> MenuListResult {
    guard AXIsProcessTrusted() else {
      return MenuListResult(ok: false, app: nil, bundle: nil, items: [], totalFound: 0, error: "Accessibility permission not granted")
    }
    guard let target = resolveTargetApp(appQuery: appQuery, bundleId: bundleId) else {
      return MenuListResult(ok: false, app: appQuery, bundle: bundleId, items: [], totalFound: 0, error: "target app not running")
    }
    let collected = collectMenuItems(for: target)
    let trimmedQuery = query?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let filtered: [MenuItemRecord]
    if trimmedQuery.isEmpty {
      filtered = Array(collected.prefix(Self.maxReturnedItems))
    } else {
      let ranked = collected
        .map { (item: $0, score: LiveMenuMatcher.score(query: trimmedQuery, title: $0.title, path: $0.path)) }
        .filter { $0.score >= 35 }
        .sorted { $0.score > $1.score }
      filtered = Array(ranked.prefix(24).map(\.item))
    }
    return MenuListResult(
      ok: true,
      app: target.localizedName,
      bundle: target.bundleIdentifier,
      items: filtered.map { $0.toDictionary() },
      totalFound: collected.count,
      error: nil
    )
  }

  private func triggerMenuSync(
    appQuery: String?,
    bundleId: String?,
    query: String,
    repeatCount: Int
  ) -> MenuTriggerResult {
    guard AXIsProcessTrusted() else {
      return MenuTriggerResult(ok: false, app: nil, bundle: nil, matchedPath: nil, shortcut: nil, triggeredCount: 0, suggestions: [], error: "Accessibility permission not granted")
    }
    let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedQuery.isEmpty else {
      return MenuTriggerResult(ok: false, app: appQuery, bundle: bundleId, matchedPath: nil, shortcut: nil, triggeredCount: 0, suggestions: [], error: "missing menu query")
    }
    guard let target = resolveTargetApp(appQuery: appQuery, bundleId: bundleId) else {
      return MenuTriggerResult(ok: false, app: appQuery, bundle: bundleId, matchedPath: nil, shortcut: nil, triggeredCount: 0, suggestions: [], error: "target app not running")
    }

    // Activate app if not already frontmost so dynamic menu items populate accurately.
    if NSWorkspace.shared.frontmostApplication?.processIdentifier != target.processIdentifier {
      _ = target.activate(options: [.activateIgnoringOtherApps])
      usleep(70_000)
    }

    let collected = collectMenuItems(for: target)
    let ranked = collected
      .map { (item: $0, score: LiveMenuMatcher.score(query: trimmedQuery, title: $0.title, path: $0.path)) }
      .sorted { $0.score > $1.score }

    guard let best = ranked.first, best.score >= 55 else {
      let suggestions = Array(ranked.prefix(8).map(\.item.path))
      return MenuTriggerResult(
        ok: false,
        app: target.localizedName,
        bundle: target.bundleIdentifier,
        matchedPath: nil,
        shortcut: nil,
        triggeredCount: 0,
        suggestions: suggestions,
        error: "no enabled menu item matched '\(trimmedQuery)' in \(target.localizedName ?? "app")"
      )
    }

    let count = max(1, min(12, repeatCount))
    var triggered = 0
    for idx in 0..<count {
      AXUIElementSetMessagingTimeout(best.item.element, 0.20)
      let err = AXUIElementPerformAction(best.item.element, kAXPressAction as CFString)
      if err == .success {
        triggered += 1
      } else if triggered == 0 {
        return MenuTriggerResult(
          ok: false,
          app: target.localizedName,
          bundle: target.bundleIdentifier,
          matchedPath: best.item.path,
          shortcut: best.item.shortcut,
          triggeredCount: 0,
          suggestions: Array(ranked.prefix(6).map(\.item.path)),
          error: "AXPress failed on menu '\(best.item.path)' (code \(err.rawValue))"
        )
      } else {
        break
      }
      if idx + 1 < count { usleep(40_000) }
    }

    return MenuTriggerResult(
      ok: triggered > 0,
      app: target.localizedName,
      bundle: target.bundleIdentifier,
      matchedPath: best.item.path,
      shortcut: best.item.shortcut,
      triggeredCount: triggered,
      suggestions: [],
      error: nil
    )
  }

  private func resolveTargetApp(appQuery: String?, bundleId: String?) -> NSRunningApplication? {
    let trimmed = appQuery?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let trimmedBundle = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if trimmed.isEmpty && trimmedBundle.isEmpty {
      return NSWorkspace.shared.frontmostApplication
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
    if let bestPid = ranked.first?.pid {
      return running.first(where: { $0.processIdentifier == bestPid })
    }
    return nil
  }

  private func collectMenuItems(for app: NSRunningApplication) -> [MenuItemRecord] {
    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(appEl, Self.axTimeoutSeconds)
    guard let menuBar = AXCore.axElement(AXCore.copyAttribute(appEl, kAXMenuBarAttribute as String)) else {
      return []
    }
    AXUIElementSetMessagingTimeout(menuBar, Self.axTimeoutSeconds)
    let topItems = AXCore.axElements(AXCore.copyAttribute(menuBar, kAXChildrenAttribute as String))
    let deadline = CFAbsoluteTimeGetCurrent() + Self.walkBudgetSeconds
    var out: [MenuItemRecord] = []

    for (topIndex, topEl) in topItems.enumerated() {
      if CFAbsoluteTimeGetCurrent() >= deadline || out.count >= Self.maxCollectedItems { break }
      // Skip the leftmost macOS Apple menu (``) to keep the app menu surface focused and safe.
      if topIndex == 0 { continue }
      AXUIElementSetMessagingTimeout(topEl, Self.axTimeoutSeconds)
      let topTitle = AXCore.stringValue(AXCore.copyAttribute(topEl, kAXTitleAttribute as String))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if topTitle.isEmpty || topTitle == "Apple" || topTitle == "" { continue }
      let subMenus = AXCore.axElements(AXCore.copyAttribute(topEl, kAXChildrenAttribute as String))
      for subMenu in subMenus {
        walkMenu(subMenu, prefix: [topTitle], depth: 1, deadline: deadline, out: &out)
      }
    }
    return out
  }

  private func walkMenu(
    _ menuEl: AXUIElement,
    prefix: [String],
    depth: Int,
    deadline: CFAbsoluteTime,
    out: inout [MenuItemRecord]
  ) {
    guard depth <= 3, CFAbsoluteTimeGetCurrent() < deadline, out.count < Self.maxCollectedItems else { return }
    AXUIElementSetMessagingTimeout(menuEl, Self.axTimeoutSeconds)
    let items = AXCore.axElements(AXCore.copyAttribute(menuEl, kAXChildrenAttribute as String))
    for item in items {
      if CFAbsoluteTimeGetCurrent() >= deadline || out.count >= Self.maxCollectedItems { break }
      AXUIElementSetMessagingTimeout(item, Self.axTimeoutSeconds)
      let enabled = AXCore.boolValue(AXCore.copyAttribute(item, kAXEnabledAttribute as String)) ?? true
      if !enabled { continue }
      let title = AXCore.stringValue(AXCore.copyAttribute(item, kAXTitleAttribute as String))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if title.isEmpty { continue }

      let subChildren = AXCore.axElements(AXCore.copyAttribute(item, kAXChildrenAttribute as String))
      if !subChildren.isEmpty && depth < 3 {
        for sub in subChildren {
          walkMenu(sub, prefix: prefix + [title], depth: depth + 1, deadline: deadline, out: &out)
        }
        continue
      }

      let path = (prefix + [title]).joined(separator: " > ")
      let shortcut = formatMenuShortcut(item)
      let markChar = AXCore.stringValue(AXCore.copyAttribute(item, kAXMenuItemMarkCharAttribute as String)) ?? ""
      let checked = !markChar.isEmpty
      out.append(MenuItemRecord(element: item, path: path, title: title, shortcut: shortcut, checked: checked))
    }
  }

  private func formatMenuShortcut(_ item: AXUIElement) -> String? {
    guard let cmdChar = AXCore.stringValue(AXCore.copyAttribute(item, kAXMenuItemCmdCharAttribute as String)),
          !cmdChar.isEmpty else { return nil }
    let mods = (AXCore.copyAttribute(item, kAXMenuItemCmdModifiersAttribute as String) as? NSNumber)?.intValue ?? 0
    // kAXMenuItemModifierShift=1, Option=2, Control=4, NoCommand=8
    var s = ""
    if (mods & 4) != 0 { s += "⌃" }
    if (mods & 2) != 0 { s += "⌥" }
    if (mods & 1) != 0 { s += "⇧" }
    if (mods & 8) == 0 { s += "⌘" }
    return s + cmdChar
  }
}
