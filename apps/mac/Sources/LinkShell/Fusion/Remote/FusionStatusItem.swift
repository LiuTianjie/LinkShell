import AppKit

/// What someone sitting at the remote Mac sees while it lends its apps: a menu bar item that says
/// so, and the one way to stop it from here (docs/v2/fusion.md §4.3). Without it the extra
/// displays and the missing Dock have no explanation.
final class FusionStatusItem: NSObject {
  private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  private let stateLine = NSMenuItem(title: "", action: nil, keyEquivalent: "")
  private let localName: String
  private let onEnd: () -> Void
  private let language = NativeLanguage.preferred()

  init(localName: String, onEnd: @escaping () -> Void) {
    self.localName = localName
    self.onEnd = onEnd
    super.init()
    if let button = item.button {
      let name = language.pick(zh: "LinkShell 融合模式", en: "LinkShell Fusion Mode", ja: "LinkShell 融合モード")
      button.image = NSImage(systemSymbolName: "rectangle.on.rectangle", accessibilityDescription: name)
      button.image?.isTemplate = true
      button.toolTip = name
    }
    let menu = NSMenu()
    stateLine.isEnabled = false
    menu.addItem(stateLine)
    menu.addItem(.separator())
    let end = NSMenuItem(title: language.pick(zh: "结束融合", en: "Stop Fusion Mode", ja: "融合モードを終了"), action: #selector(endFusion), keyEquivalent: "")
    end.target = self
    menu.addItem(end)
    item.menu = menu
    update(state: nil)
  }

  /// nil: the normal line, "融合中：<local computer>".
  func update(state: String?) {
    stateLine.title = state ?? Self.inUse(by: localName, language: language)
  }

  /// The line while the local computer is gone and may come back.
  func showWaiting() {
    stateLine.title = Self.waiting(for: localName, language: language)
  }

  static func inUse(by localName: String, language: NativeLanguage) -> String {
    let who = localName.isEmpty ? language.pick(zh: "另一台电脑", en: "Another computer", ja: "別のコンピュータ") : localName
    return language.pick(
      zh: "融合中：\(who) 正在使用这台 Mac 的应用",
      en: "Fusion Mode: \(who) is using this Mac’s apps",
      ja: "融合モード中：\(who) がこの Mac のアプリを使用しています"
    )
  }

  static func waiting(for localName: String, language: NativeLanguage) -> String {
    let who = localName.isEmpty ? language.pick(zh: "本地电脑", en: "the local computer", ja: "ローカルのコンピュータ") : localName
    return language.pick(
      zh: "正在等待 \(who) 重新连接…",
      en: "Waiting for \(who) to reconnect…",
      ja: "\(who) の再接続を待っています…"
    )
  }

  func remove() {
    NSStatusBar.system.removeStatusItem(item)
  }

  @objc private func endFusion() { onEnd() }
}
