import AppKit

/// `--menubar <socket>`: the menu bar item of LinkShell's window. macOS draws a menu bar item
/// only for a process running the bundle's main executable (this one), and the window runs as
/// `LinkShell Desktop`; so the window has the system open this, which shows the item it is sent,
/// reports a click back, and ends when the window's app has gone (its socket closes).
///
/// Window → here:
/// `{"t":"menu","tooltip":"…","badge":"none"|"waiting"|"running","items":[{"header":true,"label":"…"},{"id":"open","label":"…","enabled":true},{"label":"More","submenu":[...]},{"separator":true}]}`.
/// Here → window: `{"t":"click","id":"open"}`; `{"t":"reopen"}` when the app is opened again.
@MainActor final class MenuBar: NSObject, NSApplicationDelegate {
  enum BadgeState: String, Equatable {
    case none
    case waiting
    case running

    init(raw: Any?) {
      guard let value = raw as? String, let parsed = BadgeState(rawValue: value) else {
        self = .none
        return
      }
      self = parsed
    }
  }

  private let link: Link
  private var item: NSStatusItem!
  private var badge: BadgeState = .none
  private var termSource: DispatchSourceSignal?

  private init(link: Link) {
    self.link = link
  }

  static func run(link: Link) -> Never {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let bar = MenuBar(link: link)
    app.delegate = bar
    withExtendedLifetime(bar) { app.run() }
    exit(0)
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    signal(SIGTERM, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    source.setEventHandler { exit(0) }
    source.resume()
    termSource = source
    link.read(each: { [weak self] message in self?.handle(message) }, end: { exit(0) })
  }

  /// Opened from Finder, the Dock or Spotlight while running, the system may pick this instance.
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    link.emit(["t": "reopen"])
    return false
  }

  private func handle(_ message: [String: Any]) {
    let type = message["t"] as? String
    if type == "shutdown" {
      exit(0)
    }
    guard type == "menu" else { return }
    let nextBadge = BadgeState(raw: message["badge"])
    // Connection alone is not ownership: the window rejects duplicate/late helpers by EOF.
    if item == nil {
      MenuBar.placeFirstTime()
      item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
      badge = nextBadge
      item.button?.image = MenuBar.icon(badge: badge)
    } else if nextBadge != badge {
      badge = nextBadge
      item.button?.image = MenuBar.icon(badge: badge)
    }
    // Avoid setting NSStatusBarButton.toolTip on macOS: mutating a status item's tooltip while
    // remote CGEvent pointer events move the cursor triggers an AppKit NSToolTipManager bug that
    // pops the status-bar tooltip ("LinkShell — N 个会话运行中") at the cursor anywhere on screen.
    item.button?.toolTip = nil
    if let tooltip = message["tooltip"] as? String {
      item.button?.setAccessibilityHelp(tooltip)
    }
    item.menu = MenuBar.menu(message["items"] as? [[String: Any]] ?? [], target: self)
  }

  private static let maxMenuDepth = 4

  static func menu(_ entries: [[String: Any]], target: AnyObject, depth: Int = 0) -> NSMenu {
    let menu = NSMenu()
    // Disable AppKit auto-enabling so `enabled: false` and section headers are always honored.
    menu.autoenablesItems = false
    for entry in entries {
      if entry["separator"] as? Bool == true {
        menu.addItem(.separator())
        continue
      }

      if entry["header"] as? Bool == true, let label = entry["label"] as? String, !label.isEmpty {
        let headerItem = NSMenuItem(title: label, action: nil, keyEquivalent: "")
        headerItem.isEnabled = false
        headerItem.attributedTitle = NSAttributedString(
          string: label,
          attributes: [
            .font: NSFont.systemFont(ofSize: 11, weight: .semibold),
            .foregroundColor: NSColor.secondaryLabelColor,
          ]
        )
        menu.addItem(headerItem)
        continue
      }

      if let children = entry["submenu"] as? [[String: Any]],
         let label = entry["label"] as? String,
         depth < maxMenuDepth {
        let submenuItem = NSMenuItem(title: label, action: nil, keyEquivalent: "")
        submenuItem.isEnabled = (entry["enabled"] as? Bool) ?? true
        submenuItem.submenu = MenuBar.menu(children, target: target, depth: depth + 1)
        menu.addItem(submenuItem)
        continue
      }

      if let id = entry["id"] as? String, let label = entry["label"] as? String {
        let enabled = (entry["enabled"] as? Bool) ?? true
        let item = NSMenuItem(
          title: label,
          action: enabled ? #selector(MenuBar.clicked(_:)) : nil,
          keyEquivalent: ""
        )
        item.representedObject = id
        item.target = enabled ? target : nil
        item.isEnabled = enabled
        menu.addItem(item)
      }
    }
    return menu
  }

  @objc private func clicked(_ sender: NSMenuItem) {
    guard let id = sender.representedObject as? String else { return }
    link.emit(["t": "click", "id": id])
  }

  /// Where AppKit keeps this item's place (points from the right): it is the process's first, `Item-0`.
  static let positionKey = "NSStatusItem Preferred Position Item-0"

  /// A new item goes to the far left, the end a full menu bar beside the notch hides. With no
  /// place kept yet, it starts near the right; where it is dragged to is kept under the same key.
  static func placeFirstTime(_ defaults: UserDefaults = .standard) {
    if defaults.object(forKey: positionKey) == nil { defaults.set(300.0, forKey: positionKey) }
  }

  /// The window's own template picture (both resolutions), or the drawn mark if it is missing.
  static func baseIcon() -> NSImage {
    let assets = Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/app/assets")
    let image = NSImage(size: NSSize(width: 18, height: 18))
    for name in ["trayTemplate.png", "trayTemplate@2x.png"] {
      guard let data = try? Data(contentsOf: assets.appendingPathComponent(name)), let rep = NSBitmapImageRep(data: data) else { continue }
      rep.size = image.size
      image.addRepresentation(rep)
    }
    guard !image.representations.isEmpty else { return DesktopStatusIcon.make() }
    image.isTemplate = true
    image.accessibilityDescription = "LinkShell"
    return image
  }

  /// Returns a template-preserving menu bar icon with an optional top-right status indicator.
  /// Keeping `isTemplate = true` ensures dark/light menu bar vibrancy and selected highlight inversion stay intact.
  static func icon(badge: BadgeState = .none, base: NSImage? = nil) -> NSImage {
    let source = base ?? baseIcon()
    guard badge != .none else { return source }
    let size = NSSize(width: 18, height: 18)
    let badged = NSImage(size: size, flipped: false) { rect in
      source.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1.0)
      let dotDiameter: CGFloat = 5.0
      let dotRect = NSRect(
        x: rect.maxX - dotDiameter - 0.5,
        y: rect.maxY - dotDiameter - 0.5,
        width: dotDiameter,
        height: dotDiameter
      )
      // Carve a 1pt clear halo so the status dot reads sharply against the glyph in template mode.
      let haloRect = dotRect.insetBy(dx: -1.1, dy: -1.1)
      if let ctx = NSGraphicsContext.current {
        ctx.saveGraphicsState()
        ctx.compositingOperation = .clear
        NSBezierPath(ovalIn: haloRect).fill()
        ctx.restoreGraphicsState()
      }
      NSColor.black.setFill()
      NSColor.black.setStroke()
      switch badge {
      case .waiting:
        // Solid dot: session needs approval or an answer.
        NSBezierPath(ovalIn: dotRect).fill()
      case .running:
        // Crisp ring: active running session without blocking prompt.
        let ring = NSBezierPath(ovalIn: dotRect.insetBy(dx: 0.75, dy: 0.75))
        ring.lineWidth = 1.4
        ring.stroke()
      case .none:
        break
      }
      return true
    }
    badged.isTemplate = true
    badged.accessibilityDescription = badge == .waiting ? "LinkShell (waiting)" : "LinkShell (running)"
    return badged
  }
}
