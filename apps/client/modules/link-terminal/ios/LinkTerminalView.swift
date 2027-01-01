import ExpoModulesCore
import GhosttyTerminal
import UIKit
import UniformTypeIdentifiers

final class LinkTerminalView: ExpoView {
  let onFontSize = EventDispatcher()
  let onInput = EventDispatcher()
  let onResize = EventDispatcher()
  let onFile = EventDispatcher()
  let onError = EventDispatcher()
  let onModifiers = EventDispatcher()
  private let terminal = TerminalView(frame: .zero)
  private let jumpButton = UIButton(type: .system)
  private let controller = TerminalController()
  private var session: InMemoryTerminalSession!
  private let replayLock = NSLock()
  private let replayQueue = DispatchQueue(label: "com.bd.linkshell.terminal.replay", qos: .userInitiated)
  private var replayOps: [(@escaping () -> Void) -> Void] = []
  private var replayOpActive = false
  private var pendingEndReplayFinalize = false
  private var restoring = false
  private var applyingReplayGrid = false
  private var pendingResize: (UInt32, UInt32)?
  private var importedURLs: [URL] = []
  private var fontSize: Float = 9
  private var theme: [String: String] = [:]
  private var liveSize: (UInt32, UInt32)?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    Self.pruneStaleImports()
    if ProcessInfo.processInfo.environment["LINKSHELL_TERMINAL_DEBUG"] == "1" { TerminalDebugLog.enable([.metrics, .actions]) }
    session = InMemoryTerminalSession(write: { [weak self] data in
      guard let self else { return }
      self.replayLock.lock()
      let muted = self.restoring
      self.replayLock.unlock()
      if !muted { self.onInput(["data": String(decoding: data, as: UTF8.self)]) }
    }, resize: { [weak self] size in
      guard let self else { return }
      let nextSize = (UInt32(size.columns), UInt32(size.rows))
      self.replayLock.lock()
      let isSynthetic = self.applyingReplayGrid
      let muted = self.restoring
      if !isSynthetic && muted {
        // Record real viewport resizes requested during replay so endReplay applies them immediately.
        self.pendingResize = nextSize
      }
      self.replayLock.unlock()
      guard !isSynthetic, !muted else { return }
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.replayLock.lock()
        let stillRestoring = self.restoring
        if stillRestoring { self.pendingResize = nextSize }
        self.replayLock.unlock()
        guard !stillRestoring else { return }
        self.liveSize = nextSize
        self.onResize(["cols": size.columns, "rows": size.rows])
      }
    }, suppressesPixelOnlyResizes: true)
    terminal.delegate = self
    terminal.usesSystemScrollback = true
    terminal.controller = controller
    terminal.configuration = TerminalSurfaceOptions(backend: .inMemory(session), fontSize: fontSize)
    terminal.inputAccessoryItems = []
    terminal.isAccessibilityElement = true
    terminal.accessibilityLabel = "终端"
    terminal.accessibilityTraits = [.allowsDirectInteraction]
    terminal.onImportProviders = { [weak self] providers in self?.importFiles(providers) }
    terminal.setStickyModifierChangeHandler { [weak self] in
      guard let self else { return }
      self.onModifiers(["ctrl": self.terminal.stickyActivation(for: .ctrl) != .inactive])
    }
    addSubview(terminal)
    var config = UIButton.Configuration.filled()
    config.image = UIImage(systemName: "arrow.down")
    config.cornerStyle = .capsule
    config.baseBackgroundColor = .secondarySystemBackground
    config.baseForegroundColor = .label
    jumpButton.configuration = config
    jumpButton.accessibilityLabel = "回到最新输出"
    jumpButton.isHidden = true
    jumpButton.addAction(UIAction { [weak self] _ in self?.terminal.returnToLiveOutput() }, for: .touchUpInside)
    addSubview(jumpButton)
    applyTheme()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      finalizeDeferredEndReplayIfNeeded()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    terminal.frame = bounds.insetBy(dx: 8, dy: 0)
    jumpButton.frame = CGRect(x: bounds.maxX - 54, y: bounds.maxY - 52, width: 44, height: 44)
    finalizeDeferredEndReplayIfNeeded()
  }

  func write(_ data: String) { session.receive(data) }
  func reset() { session.receive("\u{1b}c") }
  func focus() { _ = terminal.acquireProgrammaticFocus() }
  func blur() { _ = terminal.resignFirstResponder() }
  func paste(_ text: String) { _ = terminal.paste(text: text) }
  func pasteClipboard() { terminal.paste(nil) }
  func toggleCtrl() { terminal.toggleStickyModifier(.ctrl) }

  func key(_ name: String, _ shift: Bool, _ ctrl: Bool, _ alt: Bool) {
    var mods: TerminalInputModifiers = []
    if shift { mods.insert(.shift) }
    if ctrl { mods.insert(.ctrl) }
    if alt { mods.insert(.alt) }
    let keys: [String: TerminalKey] = ["enter": .enter, "escape": .escape, "tab": .tab,
      "up": .arrowUp, "down": .arrowDown, "left": .arrowLeft, "right": .arrowRight,
      "backspace": .backspace, "home": .home, "end": .end, "pageUp": .pageUp, "pageDown": .pageDown]
    if let key = keys[name] { _ = terminal.sendKey(key, modifiers: mods) }
    else if name.count == 1, let character = name.first, let press = TerminalKeyPress(typing: character, modifiers: mods) {
      _ = terminal.sendKey(press)
    }
  }

  func setFontSize(_ size: Double) {
    fontSize = Float(min(32, max(6, size)))
    if terminal.surface == nil {
      terminal.configuration = TerminalSurfaceOptions(backend: .inMemory(session), fontSize: fontSize)
    } else { _ = terminal.performBindingAction("set_font_size:\(fontSize)") }
  }

  func setTheme(_ values: [String: String]) {
    guard theme != values else { return }
    theme = values
    applyTheme()
  }

  private func applyTheme() {
    let values = theme
    var config = TerminalConfiguration().fontSize(fontSize)
      .custom("smooth-scroll", "true")
      .custom("mouse-scroll-multiplier", "precision:1,discrete:3")
    if let value = values["background"] { config = config.background(value); backgroundColor = UIColor(hex: value) }
    if let value = values["foreground"] { config = config.foreground(value) }
    if let value = values["cursor"] { config = config.cursorColor(value) }
    if let value = values["selectionBackground"], value.hasPrefix("#") { config = config.selectionBackground(value) }
    let names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"]
    for (index, name) in names.enumerated() { if let value = values[name] { config = config.palette(index, color: value) } }
    _ = controller.setTheme(TerminalTheme(light: config, dark: config))
  }

  deinit {
    replayLock.lock()
    let urls = importedURLs
    importedURLs.removeAll()
    replayLock.unlock()
    if !urls.isEmpty {
      DispatchQueue.global(qos: .utility).async {
        let fm = FileManager.default
        for url in urls { try? fm.removeItem(at: url) }
      }
    }
  }

  private func enqueueReplayOp(_ op: @escaping (@escaping () -> Void) -> Void) {
    replayOps.append(op)
    if !replayOpActive {
      drainNextReplayOp()
    }
  }

  private func drainNextReplayOp() {
    guard !replayOps.isEmpty else {
      replayOpActive = false
      return
    }
    replayOpActive = true
    let next = replayOps.removeFirst()
    next { [weak self] in
      DispatchQueue.main.async { [weak self] in
        self?.drainNextReplayOp()
      }
    }
  }

  /// Waits for Ghostty to parse queued output. When no surface is attached yet (`waitForPendingOutput`
  /// returns `false`), retries briefly up to `timeoutSeconds` so mount-time replay waits for attach
  /// instead of racing ahead and leaking writebacks at the wrong grid size.
  private func waitForPendingOutputBounded(_ session: InMemoryTerminalSession, timeoutSeconds: TimeInterval = 2.0) -> Bool {
    if session.waitForPendingOutput() {
      return true
    }
    let deadline = ProcessInfo.processInfo.systemUptime + timeoutSeconds
    while ProcessInfo.processInfo.systemUptime < deadline {
      Thread.sleep(forTimeInterval: 0.02)
      if session.waitForPendingOutput() {
        return true
      }
    }
    return session.waitForPendingOutput()
  }

  private func finalizeEndReplayOnMain() {
    pendingEndReplayFinalize = false
    controller.suppressesExternalEffects = false
    replayLock.lock()
    restoring = false
    let deferred = pendingResize
    pendingResize = nil
    replayLock.unlock()
    if let (cols, rows) = deferred {
      liveSize = (cols, rows)
      onResize(["cols": Int(cols), "rows": Int(rows)])
    }
  }

  private func finalizeDeferredEndReplayIfNeeded() {
    guard pendingEndReplayFinalize, terminal.surface != nil, !replayOpActive else { return }
    pendingEndReplayFinalize = false
    let session = self.session!
    enqueueReplayOp { [weak self] done in
      guard let self else { done(); return }
      self.replayQueue.async { [weak self] in
        guard let self else { done(); return }
        let drained = self.waitForPendingOutputBounded(session, timeoutSeconds: 1.0)
        DispatchQueue.main.async { [weak self] in
          guard let self else { done(); return }
          if drained {
            self.finalizeEndReplayOnMain()
          } else {
            self.pendingEndReplayFinalize = true
          }
          done()
        }
      }
    }
  }

  func beginReplay(_ reset: Bool) {
    pendingEndReplayFinalize = false
    controller.suppressesExternalEffects = true
    replayLock.lock()
    restoring = true
    replayLock.unlock()
    let session = self.session!
    enqueueReplayOp { done in
      if reset { session.receive("\u{1b}c\u{1b}[3J") }
      done()
    }
  }

  func replay(_ data: String, _ cols: Int, _ rows: Int, promise: Promise) {
    let session = self.session!
    let safeCols = UInt32(min(max(cols, 1), 4096))
    let safeRows = UInt32(min(max(rows, 1), 4096))
    enqueueReplayOp { [weak self] done in
      guard let self else { promise.resolve(nil); done(); return }
      self.replayQueue.async { [weak self] in
        guard let self else {
          DispatchQueue.main.async { promise.resolve(nil) }
          done()
          return
        }
        // Drain prior writes off the main thread so UI responsiveness and Ghostty's main-thread tick never stall.
        _ = self.waitForPendingOutputBounded(session)
        DispatchQueue.main.async { [weak self] in
          guard let self else { promise.resolve(nil); done(); return }
          self.replayLock.lock(); self.applyingReplayGrid = true; self.replayLock.unlock()
          session.applyGridSize(columns: safeCols, rows: safeRows)
          self.replayLock.lock(); self.applyingReplayGrid = false; self.replayLock.unlock()
          session.receive(data)
          self.replayQueue.async { [weak self] in
            _ = self?.waitForPendingOutputBounded(session)
            DispatchQueue.main.async {
              promise.resolve(nil)
              done()
            }
          }
        }
      }
    }
  }

  func endReplay(promise: Promise) {
    let session = self.session!
    enqueueReplayOp { [weak self] done in
      guard let self else { promise.resolve(nil); done(); return }
      self.replayQueue.async { [weak self] in
        guard let self else {
          DispatchQueue.main.async { promise.resolve(nil) }
          done()
          return
        }
        _ = self.waitForPendingOutputBounded(session)
        DispatchQueue.main.async { [weak self] in
          guard let self else { promise.resolve(nil); done(); return }
          self.replayLock.lock()
          let target = self.pendingResize ?? self.liveSize
          self.applyingReplayGrid = true
          self.replayLock.unlock()
          if let (cols, rows) = target {
            session.applyGridSize(columns: cols, rows: rows)
          }
          self.replayLock.lock(); self.applyingReplayGrid = false; self.replayLock.unlock()
          self.replayQueue.async { [weak self] in
            guard let self else {
              DispatchQueue.main.async { promise.resolve(nil) }
              done()
              return
            }
            let drained = self.waitForPendingOutputBounded(session)
            DispatchQueue.main.async { [weak self] in
              guard let self else { promise.resolve(nil); done(); return }
              if drained {
                self.finalizeEndReplayOnMain()
              } else {
                // Surface is still unattached: keep replay writebacks muted until the surface
                // attaches and drains, while resolving JS so callers never deadlock.
                self.pendingEndReplayFinalize = true
              }
              promise.resolve(nil)
              done()
            }
          }
        }
      }
    }
  }

  private static func pruneStaleImports() {
    DispatchQueue.global(qos: .utility).async {
      let fm = FileManager.default
      let dir = fm.temporaryDirectory.appendingPathComponent("linkshell-imports", isDirectory: true)
      guard let entries = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey], options: [.skipsHiddenFiles]) else { return }
      let cutoff = Date().addingTimeInterval(-600)
      for entry in entries {
        let modified = (try? entry.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        if modified < cutoff { try? fm.removeItem(at: entry) }
      }
    }
  }

  private func importFiles(_ providers: [NSItemProvider]) {
    for provider in providers {
      guard let type = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .image) == true })
        ?? provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .data) == true }) else { continue }
      provider.loadFileRepresentation(forTypeIdentifier: type) { [weak self] source, error in
        guard let self else { return }
        guard let source else {
          self.onError(["message": "无法读取粘贴或拖入的文件"])
          return
        }
        var createdTarget: URL?
        do {
          let dir = FileManager.default.temporaryDirectory.appendingPathComponent("linkshell-imports", isDirectory: true)
          try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
          let name = provider.suggestedName ?? source.lastPathComponent
          let target = dir.appendingPathComponent(UUID().uuidString + "-" + source.lastPathComponent)
          let size = try source.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
          guard size <= 30 * 1024 * 1024 else { self.onError(["message": "文件超过 30 MB"]); return }
          try FileManager.default.copyItem(at: source, to: target)
          createdTarget = target
          self.replayLock.lock()
          self.importedURLs.append(target)
          self.replayLock.unlock()
          self.onFile(["uri": target.absoluteString, "name": name, "size": size])
        } catch {
          if let createdTarget { try? FileManager.default.removeItem(at: createdTarget) }
          self.onError(["message": "无法暂存文件，请重试"])
        }
      }
    }
  }
}

private extension UIColor {
  convenience init?(hex: String) {
    guard let value = UInt32(hex.trimmingCharacters(in: CharacterSet(charactersIn: "#")), radix: 16) else { return nil }
    self.init(red: CGFloat(value >> 16 & 255) / 255, green: CGFloat(value >> 8 & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
  }
}

extension LinkTerminalView: TerminalSurfaceScrollbarDelegate {
  func terminalDidUpdateScrollbar(_ scrollbar: TerminalScrollbar) {
    jumpButton.isHidden = scrollbar.offset + scrollbar.len >= scrollbar.total
  }
}

extension LinkTerminalView: TerminalSurfaceFontSizeDelegate {
  func terminalDidChangeFontSize(_ size: Float) {
    let clamped = min(32, max(6, size))
    if clamped != size { setFontSize(Double(clamped)); return }
    fontSize = clamped
    onFontSize(["size": clamped])
  }
}
