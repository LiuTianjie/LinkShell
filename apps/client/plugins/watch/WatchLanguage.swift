import Foundation

/// The language the watch app and its complications write their own words in. The phone app's
/// choice comes with every snapshot from the phone and is kept in the shared group, so the watch
/// face follows it too; until one arrives it is the watch's first system language. English for
/// anything that is neither Chinese nor Japanese, as on the phone.
public enum WatchLanguage: String, CaseIterable {
  case zh, en, ja

  static let storageKey = "LinkShellAppLanguage"

  public static func preferred(_ languages: [String] = Locale.preferredLanguages) -> WatchLanguage {
    let first = languages.first?.lowercased() ?? ""
    if first.hasPrefix("zh") { return .zh }
    if first.hasPrefix("ja") { return .ja }
    return .en
  }

  private static var defaults: UserDefaults {
    let group = (Bundle.main.object(forInfoDictionaryKey: "LinkShellWatchAppGroup") as? String) ?? "group.com.bd.linkshell"
    return UserDefaults(suiteName: group) ?? .standard
  }

  public static var current: WatchLanguage {
    defaults.string(forKey: storageKey).flatMap(WatchLanguage.init(rawValue:)) ?? preferred()
  }

  /// Keeps the phone app's language; returns whether it changed. An unknown value is ignored, so
  /// an older phone that sends none leaves the last choice (or the system language) in place.
  @discardableResult
  public static func remember(_ raw: String?) -> Bool {
    guard let raw, let language = WatchLanguage(rawValue: raw), language != current else { return false }
    defaults.set(language.rawValue, forKey: storageKey)
    return true
  }

  public func pick(zh: String, en: String, ja: String) -> String {
    switch self {
    case .zh: return zh
    case .en: return en
    case .ja: return ja
    }
  }
}

/// Text in the current language; every call names all three.
func watchText(zh: String, en: String, ja: String) -> String {
  WatchLanguage.current.pick(zh: zh, en: en, ja: ja)
}
