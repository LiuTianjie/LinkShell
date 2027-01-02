import AppKit
import CryptoKit
import Combine
import SwiftUI

/// Pure helper reading `hostMode` (`"app"` | `"service"`) from `<home>/config.json` and producing
/// dynamic quit menu titles matching Pillar 2.1 ownership semantics.
enum DesktopHostOwnership {
  static func readHostMode(home: String) -> String {
    let url = URL(fileURLWithPath: home).appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: url),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let raw = object["hostMode"] as? String else {
      return "app"
    }
    return raw == "service" ? "service" : "app"
  }

  static func quitMenuTitle(hostMode: String) -> String {
    hostMode == "service" ? "退出桌面窗口（保持后台服务运行）" : "退出 LinkShell"
  }

  static let quitAllMenuTitle = "停止后台服务并退出"

  static func quitActionName(forceStopAll: Bool) -> String {
    forceStopAll ? "quit-all" : "quit-host"
  }
}

/// The status UI has its own lifecycle; screen workers still exit with their host socket.
@MainActor final class Desktop: NSObject, NSApplicationDelegate, NSWindowDelegate, NSPopoverDelegate {
  private let model = DesktopModel()
  private let workspace = DesktopWorkspace()
  private var window: NSWindow!
  private var statusItem: NSStatusItem!
  private let popover = NSPopover()
  private var outsideClicks: Any?
  private static let wanted = Notification.Name("com.bd.linkshell.host.desktop.wanted")
  private var statusSubscription: AnyCancellable?
  private var appearanceSubscription: AnyCancellable?
  private var scope = ""
  private var lock: Int32 = -1
  private var primary = false
  private var terminationPending = false
  private var stopAllOnQuit = false
  private var lastHostMode = "app"
  private var termSignalSource: DispatchSourceSignal?

  static func run() -> Never {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let desktop = Desktop()
    app.delegate = desktop
    withExtendedLifetime(desktop) { app.run() }
    exit(0)
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    scope = SHA256.hash(data: Data(model.home.utf8)).map { String(format: "%02x", $0) }.joined()
    if !model.preview {
      let path = NSTemporaryDirectory() + "com.bd.linkshell.desktop.\(scope).lock"
      lock = Darwin.open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
      if lock < 0 || flock(lock, LOCK_EX | LOCK_NB) != 0 {
        DistributedNotificationCenter.default().postNotificationName(Self.wanted, object: scope, userInfo: ["checkUpdates": Launch.has("--check-updates")], deliverImmediately: true)
        NSApp.terminate(nil); return
      }
      primary = true
      DistributedNotificationCenter.default().addObserver(self, selector: #selector(handleRequest(_:)), name: Self.wanted, object: scope, suspensionBehavior: .deliverImmediately)
    }
    if !model.preview {
      workspace.onAppearance = { [weak model = self.model] value in
        if model?.appearance != value { model?.appearance = value }
      }
      appearanceSubscription = model.$appearance.sink { [weak workspace = self.workspace] value in workspace?.setAppearance(value) }
    }
    let root = NSHostingView(rootView: DesktopRootView(model: model, workspace: workspace))
    let windowStyle: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: model.preview && Launch.has("--dashboard-tall") ? 1000 : 820), styleMask: windowStyle, backing: .buffered, defer: false)
    window.title = "LinkShell"
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.collectionBehavior.insert(.fullScreenPrimary)
    window.backgroundColor = DesktopStyle.windowBackground
    window.contentView = root
    window.minSize = NSSize(width: 940, height: 640)
    window.isReleasedWhenClosed = false
    window.delegate = self
    if !model.preview { window.setFrameAutosaveName("LinkShellDesktop") }
    window.center()
    installMenu()
    installTermHandler()
    model.start()
    if model.preview && Launch.has("--workspace-preview-management") { workspace.setManaging(true) }
    if !model.preview { workspace.start() }
    if Launch.has("--check-updates") { workspace.setManaging(true); model.selected = "更新"; model.checkUpdates() }
    // The menu-bar popover as it is drawn, for looking at it without a status item (preview only).
    if let path = Launch.value(after: "--popover-snapshot"), model.preview {
      let popoverView = NSHostingView(rootView: DesktopPopover(model: model, open: { _ in }))
      popoverView.appearance = model.appearance == "light" ? NSAppearance(named: .aqua) : model.appearance == "dark" ? NSAppearance(named: .darkAqua) : nil
      popoverView.frame = NSRect(origin: .zero, size: popoverView.fittingSize)
      let holder = NSWindow(contentRect: popoverView.frame, styleMask: [.borderless], backing: .buffered, defer: false)
      holder.contentView = popoverView
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
        popoverView.frame = NSRect(origin: .zero, size: popoverView.fittingSize)
        popoverView.layoutSubtreeIfNeeded()
        guard let bitmap = popoverView.bitmapImageRepForCachingDisplay(in: popoverView.bounds) else { exit(1) }
        popoverView.cacheDisplay(in: popoverView.bounds, to: bitmap)
        guard let data = bitmap.representation(using: .png, properties: [:]) else { exit(1) }
        do { try data.write(to: URL(fileURLWithPath: path)); exit(0) } catch { exit(1) }
      }
      return
    }
    if let path = Launch.value(after: "--dashboard-snapshot"), model.preview {
      root.layoutSubtreeIfNeeded()
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
        guard let bitmap = root.bitmapImageRepForCachingDisplay(in: root.bounds) else { exit(1) }
        root.cacheDisplay(in: root.bounds, to: bitmap)
        guard let data = bitmap.representation(using: .png, properties: [:]) else { exit(1) }
        do { try data.write(to: URL(fileURLWithPath: path)); exit(0) } catch { exit(1) }
      }
      return
    }
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    statusItem.button?.image = DesktopStatusIcon.make()
    updateStatusIcon()
    statusSubscription = model.objectWillChange.sink { [weak self] _ in
      DispatchQueue.main.async {
        self?.updateStatusIcon()
        self?.refreshQuitMenuIfNeeded()
      }
    }
    statusItem.button?.target = self
    statusItem.button?.action = #selector(togglePopover)
    popover.behavior = .transient
    popover.delegate = self
    popover.contentViewController = NSHostingController(rootView: DesktopPopover(model: model, open: { [weak self] page in
      if page == "工作台" { self?.workspace.setManaging(false) }
      else { self?.workspace.setManaging(true); self?.model.selected = page }
      self?.showWindow()
    }))
    showWindow()
  }

  private func installTermHandler() {
    signal(SIGTERM, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    source.setEventHandler {
      // Takeover sends SIGTERM when replacing a stale native dashboard instance.
      NSApp.terminate(nil)
    }
    source.resume()
    termSignalSource = source
  }

  private func refreshQuitMenuIfNeeded() {
    let mode = DesktopHostOwnership.readHostMode(home: model.home)
    if mode != lastHostMode {
      installMenu()
    }
  }

  private func installMenu() {
    let mode = DesktopHostOwnership.readHostMode(home: model.home)
    lastHostMode = mode
    let main = NSMenu(); let app = NSMenu(); let item = NSMenuItem(); item.submenu = app; main.addItem(item)
    app.addItem(withTitle: DesktopText.tr("打开 LinkShell"), action: #selector(reopen), keyEquivalent: "0").target = self
    if !model.preview {
      app.addItem(withTitle: DesktopText.tr("工作台"), action: #selector(openWorkspace), keyEquivalent: "1").target = self
      app.addItem(withTitle: DesktopText.tr("本机管理"), action: #selector(openManagement), keyEquivalent: "2").target = self
    }
    app.addItem(withTitle: DesktopText.tr("关闭窗口"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    app.addItem(.separator())
    app.addItem(withTitle: DesktopText.tr(DesktopHostOwnership.quitMenuTitle(hostMode: mode)), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    if mode == "service" {
      app.addItem(withTitle: DesktopText.tr(DesktopHostOwnership.quitAllMenuTitle), action: #selector(quitAll), keyEquivalent: "").target = self
    }
    let editItem = NSMenuItem(); let edit = NSMenu(title: DesktopText.tr("编辑")); editItem.submenu = edit; main.addItem(editItem)
    edit.addItem(withTitle: DesktopText.tr("剪切"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: DesktopText.tr("复制"), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: DesktopText.tr("粘贴"), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: DesktopText.tr("全选"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    let windowItem = NSMenuItem(); let windows = NSMenu(title: DesktopText.tr("窗口")); windowItem.submenu = windows; main.addItem(windowItem)
    windows.addItem(withTitle: DesktopText.tr("最小化"), action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    windows.addItem(withTitle: DesktopText.tr("缩放"), action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
    let fullscreen = windows.addItem(withTitle: DesktopText.tr("进入全屏"), action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
    fullscreen.keyEquivalentModifierMask = [.command, .control]
    NSApp.windowsMenu = windows
    NSApp.mainMenu = main
  }
  @objc private func openWorkspace() { workspace.setManaging(false); showWindow() }
  @objc private func openManagement() { workspace.setManaging(true); showWindow() }
  @objc private func quitAll() {
    stopAllOnQuit = true
    NSApp.terminate(nil)
  }
  private func updateStatusIcon() {
    // Keep status-bar accessibility help updated without setting NSStatusBarButton.toolTip, which
    // triggers macOS NSToolTipManager ghost tooltips at the cursor during remote screen control.
    let tip = DesktopText.statusTooltip(service: model.serviceLabel, pending: model.pending)
    if statusItem.button?.toolTip != nil { statusItem.button?.toolTip = nil }
    if statusItem.button?.accessibilityHelp() != tip { statusItem.button?.setAccessibilityHelp(tip) }
  }
  @objc private func handleRequest(_ notification: Notification) {
    if notification.userInfo?["checkUpdates"] as? Bool == true { workspace.setManaging(true); model.selected = "更新"; model.checkUpdates() }
    showWindow()
  }
  @objc private func reopen() { showWindow() }
  private func showWindow() {
    popover.performClose(nil)
    NSApp.setActivationPolicy(.regular)
    window.makeKeyAndOrderFront(nil)
    if window.isMiniaturized { window.deminiaturize(nil) }
    if !model.preview { workspace.setWindowVisible(true) }
    NSApp.activate(ignoringOtherApps: true)
  }
  @objc private func togglePopover() {
    if popover.isShown { popover.performClose(nil) }
    else if let button = statusItem.button { popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY) }
  }
  // .transient only sees clicks while LinkShell is the active app, and opening the panel doesn't
  // activate it; a click in another app or on the desktop only reaches a global monitor.
  func popoverDidShow(_ notification: Notification) {
    guard outsideClicks == nil else { return }
    outsideClicks = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] _ in
      DispatchQueue.main.async { self?.popover.performClose(nil) }
    }
  }
  func popoverDidClose(_ notification: Notification) {
    if let outsideClicks { NSEvent.removeMonitor(outsideClicks) }
    outsideClicks = nil
  }
  func windowWillClose(_ notification: Notification) {
    if !model.preview { workspace.setWindowVisible(false) }
    NSApp.setActivationPolicy(.accessory)
  }
  func windowDidFailToEnterFullScreen(_ window: NSWindow) { workspace.fullScreenFailed() }
  func windowDidFailToExitFullScreen(_ window: NSWindow) { workspace.fullScreenFailed() }
  func windowDidMiniaturize(_ notification: Notification) { if !model.preview { workspace.setWindowVisible(false) } }
  func windowDidDeminiaturize(_ notification: Notification) { if !model.preview { workspace.setWindowVisible(true) } }
  func applicationDidHide(_ notification: Notification) { if !model.preview { workspace.setWindowVisible(false) } }
  func applicationDidUnhide(_ notification: Notification) {
    if !model.preview { workspace.setWindowVisible(window.isVisible && !window.isMiniaturized) }
  }
  func applicationWillTerminate(_ notification: Notification) {
    if !model.preview { workspace.setWindowVisible(false); workspace.stop() }
  }
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard primary && !model.preview else { return .terminateNow }
    guard !terminationPending else { return .terminateLater }
    terminationPending = true
    Task { @MainActor in
      let saved = await workspace.flushStorage()
      var confirmed = saved
      if !saved { confirmed = await workspace.confirmDiscard(continuing: "仍然退出") }
      if confirmed && !model.appUpdater.prepared {
        let forceStopAll = stopAllOnQuit
        stopAllOnQuit = false
        do {
          if forceStopAll {
            _ = try await Task.detached { try DesktopCommand.run(["desktop", "--action", DesktopHostOwnership.quitActionName(forceStopAll: true)], timeout: 55) }.value
          } else {
            // `quit-host` honors `hostMode` ("service" preserves 24/7 Host; "app" stops Host & sweeps orphans).
            try await model.stopForQuit()
          }
        }
        catch {
          confirmed = false
          let alert = NSAlert(); alert.messageText = DesktopText.tr("未能退出 LinkShell"); alert.informativeText = error.localizedDescription; alert.runModal()
        }
      } else {
        stopAllOnQuit = false
      }
      terminationPending = false
      sender.reply(toApplicationShouldTerminate: confirmed)
    }
    return .terminateLater
  }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { showWindow(); return true }
}
