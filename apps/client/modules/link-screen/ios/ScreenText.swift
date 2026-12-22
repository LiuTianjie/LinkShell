import Foundation

/// The phone app's language for the screen's own failure messages, which the app shows as they are.
/// It is the preference LinkLayout stores in the shared group (`AppLanguage` there); with none, the
/// first system language. English for anything that is neither Chinese nor Japanese.
enum ScreenLanguage: String {
  case zh, en, ja

  static var current: ScreenLanguage {
    let group = Bundle.main.object(forInfoDictionaryKey: "LinkShellLiveActivityAppGroup") as? String
    let defaults = group.flatMap(UserDefaults.init(suiteName:)) ?? .standard
    if let stored = defaults.string(forKey: "LinkShellAppLanguage").flatMap(ScreenLanguage.init(rawValue:)) { return stored }
    let first = Locale.preferredLanguages.first?.lowercased() ?? ""
    if first.hasPrefix("zh") { return .zh }
    if first.hasPrefix("ja") { return .ja }
    return .en
  }

  func pick(zh: String, en: String, ja: String) -> String {
    switch self {
    case .zh: return zh
    case .en: return en
    case .ja: return ja
    }
  }
}

func screenText(zh: String, en: String, ja: String) -> String {
  ScreenLanguage.current.pick(zh: zh, en: en, ja: ja)
}

enum ScreenMessages {
  /// Compared by the connection audit (`tools/fixtures/ConnectionAudit.swift`).
  static var directTimeout: String { screenText(zh: "视频直连超时", en: "The video connection timed out", ja: "映像の直接接続がタイムアウトしました") }
}
