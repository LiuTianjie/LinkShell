import Foundation

/// The language the phone app is set to, for the words iOS draws without the app's JavaScript: the
/// Live Activity, notification buttons, speech and Watch replies. The app stores its choice in the
/// shared group (`LinkLayout.setAppLanguage`); with none stored ("follow the system", or an app that
/// never ran) it is the first system language. English for anything that is neither Chinese nor
/// Japanese, as in the app. The Live Activity extension compiles this same file.
public enum AppLanguage: String, CaseIterable {
  case zh, en, ja

  static let storageKey = "LinkShellAppLanguage"

  public static func preferred(_ languages: [String] = Locale.preferredLanguages) -> AppLanguage {
    let first = languages.first?.lowercased() ?? ""
    if first.hasPrefix("zh") { return .zh }
    if first.hasPrefix("ja") { return .ja }
    return .en
  }

  static var defaults: UserDefaults {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "LinkShellLiveActivityAppGroup") as? String,
          let shared = UserDefaults(suiteName: group) else { return .standard }
    return shared
  }

  public static var current: AppLanguage {
    defaults.string(forKey: storageKey).flatMap(AppLanguage.init(rawValue:)) ?? preferred()
  }

  /// nil (or anything unknown) goes back to the system language.
  public static func store(_ raw: String?) {
    if let raw, let language = AppLanguage(rawValue: raw) {
      defaults.set(language.rawValue, forKey: storageKey)
    } else {
      defaults.removeObject(forKey: storageKey)
    }
  }

  public func pick(zh: String, en: String, ja: String) -> String {
    switch self {
    case .zh: return zh
    case .en: return en
    case .ja: return ja
    }
  }
}

/// Text in the app's language; every call names all three.
func appText(zh: String, en: String, ja: String) -> String {
  AppLanguage.current.pick(zh: zh, en: en, ja: ja)
}
