import Foundation
import Security
import Combine

// Secrets stay on this watch and never enter the shared widget defaults/container.
enum WatchKeychain {
  static func read(_ name: String) throws -> Data? {
    var query = base(name)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = item as? Data else { throw WatchLinkError(watchText(zh: "无法读取手表钥匙串，请解锁后重试", en: "Can't read the Watch keychain. Unlock and retry", ja: "Watch のキーチェーンを読み取れません。ロックを解除して再試行してください")) }
    return data
  }
  static func write(_ name: String, data: Data?) throws {
    let query = base(name)
    guard let data else {
      let status = SecItemDelete(query as CFDictionary)
      guard status == errSecSuccess || status == errSecItemNotFound else { throw WatchLinkError(watchText(zh: "无法清除手表登录状态", en: "Can't clear the sign-in on this Watch", ja: "Watch のログイン情報を消去できません")) }
      return
    }
    let values: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
    let status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
    if status == errSecItemNotFound {
      guard SecItemAdd(query.merging(values) { _, new in new } as CFDictionary, nil) == errSecSuccess else { throw WatchLinkError(watchText(zh: "无法保存手表登录状态", en: "Can't save the sign-in on this Watch", ja: "Watch のログイン情報を保存できません")) }
    } else if status != errSecSuccess { throw WatchLinkError(watchText(zh: "无法保存手表登录状态", en: "Can't save the sign-in on this Watch", ja: "Watch のログイン情報を保存できません")) }
  }
  private static func base(_ name: String) -> [String: Any] {
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "\(Bundle.main.bundleIdentifier ?? "com.bd.linkshell.watchkitapp").independent", kSecAttrAccount as String: name]
  }
}

struct WatchAccountSession: Codable {
  var accessToken: String
  var refreshToken: String
  var expiresAt: Date
  let userID: String
  let email: String?
}

/// The account service refused the refresh token. Only this means the login is gone: a network
/// failure or an outage leaves the session as it is, to be refreshed on a later try.
struct WatchAuthExpired: LocalizedError {
  var errorDescription: String? { watchText(zh: "登录已过期，请重新登录", en: "Sign-in expired. Sign in again", ja: "ログインの有効期限が切れました。再度ログインしてください") }
}

/// The membership service answered 502/503: try later, and keep the last known state meanwhile.
struct WatchMembershipUnavailable: LocalizedError {
  var errorDescription: String? { watchText(zh: "会员服务暂时不可用，请稍后重试", en: "Membership service unavailable. Try again later", ja: "メンバーシップサービスは一時的に利用できません。後でもう一度お試しください") }
}

enum WatchMembership: Equatable {
  case unknown
  case free
  case pro(expiresAt: Date, yearly: Bool)
}

@MainActor
final class WatchAccount: ObservableObject {
  @Published private(set) var session: WatchAccountSession?
  @Published private(set) var membership: WatchMembership = .unknown
  @Published private(set) var membershipLoading = false
  @Published private(set) var membershipError: String?
  private var refreshTask: Task<WatchAccountSession, Error>?
  private var generation = 0
  private let http: URLSession
  private let ownsSession: Bool
  private let authURL: URL
  private let membershipURL: URL?
  private let anonKey: String
  private let readSecret: (String) throws -> Data?
  private let writeSecret: (String, Data?) throws -> Void

  init(http: URLSession? = nil, authURL: URL? = nil, anonKey: String? = nil,
       membershipURL: URL? = nil,
       readSecret: @escaping (String) throws -> Data? = WatchKeychain.read,
       writeSecret: @escaping (String, Data?) throws -> Void = { try WatchKeychain.write($0, data: $1) }) throws {
    self.ownsSession = http == nil
    self.http = http ?? URLSession(configuration: .ephemeral, delegate: WatchHTTPDelegate(), delegateQueue: nil)
    self.readSecret = readSecret; self.writeSecret = writeSecret
    guard let url = authURL ?? URL(string: Bundle.main.object(forInfoDictionaryKey: "LinkShellAuthURL") as? String ?? ""),
          url.scheme == "https" else { throw WatchLinkError(watchText(zh: "缺少账号服务配置", en: "Account service isn't configured", ja: "アカウントサービスが設定されていません")) }
    self.authURL = url
    self.membershipURL = membershipURL
    self.anonKey = anonKey ?? Bundle.main.object(forInfoDictionaryKey: "LinkShellAuthAnonKey") as? String ?? ""
    if let data = try readSecret("account") { session = try JSONDecoder().decode(WatchAccountSession.self, from: data) }
  }

  deinit {
    // URLSession retains its delegate until invalidated; release it cleanly on deallocation.
    if ownsSession { http.invalidateAndCancel() }
  }

  func identity() throws -> WatchIdentity {
    // Gateway keys are account-bound. A signed-out watch must use a different
    // identity, otherwise the gateway would still grant its old account access.
    let key = "identity.\(session?.userID ?? "paired")"
    if let data = try readSecret(key) { return try JSONDecoder().decode(WatchIdentity.self, from: data) }
    let identity = WatchIdentity()
    try writeSecret(key, JSONEncoder().encode(identity))
    return identity
  }

  func signIn(email: String, password: String) async throws {
    generation += 1
    resetMembership()
    let epoch = generation
    refreshTask?.cancel(); refreshTask = nil
    let next = try await grant("password", body: ["email": email.trimmingCharacters(in: .whitespacesAndNewlines), "password": password])
    guard generation == epoch else { throw CancellationError() }
    try save(next)
  }
  func token() async throws -> String? {
    guard let session else { return nil }
    if session.expiresAt.timeIntervalSinceNow > 90 { return session.accessToken }
    if let refreshTask { return try await refreshTask.value.accessToken }
    let epoch = generation
    let task = Task { try await grant("refresh_token", body: ["refresh_token": session.refreshToken]) }
    refreshTask = task
    defer { if epoch == generation { refreshTask = nil } }
    let next = try await task.value
    guard generation == epoch else { throw CancellationError() }
    try save(next)
    return next.accessToken
  }
  func signOut() throws {
    generation += 1
    resetMembership()
    refreshTask?.cancel(); refreshTask = nil
    if let userID = session?.userID { try writeSecret("identity.\(userID)", nil) }
    try writeSecret("account", nil)
    session = nil
  }
  private func resetMembership() {
    membership = .unknown; membershipLoading = false
    membershipError = nil
  }
  private func checkAccount(_ epoch: Int, _ userID: String) throws {
    guard epoch == generation, session?.userID == userID, !Task.isCancelled else { throw CancellationError() }
  }
  func refreshMembership() async {
    guard let userID = session?.userID, !membershipLoading else { return }
    let epoch = generation
    membershipLoading = true; membershipError = nil
    defer { if generation == epoch { membershipLoading = false } }
    do { membership = try await fetchMembership(epoch: epoch, userID: userID) }
    catch {
      guard generation == epoch, !Task.isCancelled, !(error is CancellationError) else { return }
      // An unreachable service says nothing about the account: keep what was last known.
      if !(error is WatchMembershipUnavailable) { membership = .unknown }
      membershipError = Self.message(error)
    }
  }
  /// Calls the account service entitlement RPC directly (`api.itool.tech/rest/v1/rpc/itool_entitlement`).
  private func fetchMembership(epoch: Int, userID: String) async throws -> WatchMembership {
    guard let token = try await token() else { throw WatchLinkError(watchText(zh: "登录已失效，请重新登录后再试", en: "Signed out. Sign in and try again", ja: "ログインが無効です。再度ログインしてからお試しください")) }
    try checkAccount(epoch, userID)
    var request: URLRequest
    if let customURL = membershipURL {
      request = URLRequest(url: customURL)
    } else {
      request = URLRequest(url: authURL.appendingPathComponent("rest/v1/rpc/itool_entitlement"))
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.setValue(anonKey, forHTTPHeaderField: "apikey")
      request.httpBody = try JSONSerialization.data(withJSONObject: ["p_product": "linkshell"])
    }
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    let (data, response) = try await membershipRequest(request)
    try checkAccount(epoch, userID)
    if response.statusCode == 401 || response.statusCode == 403 { throw WatchLinkError(watchText(zh: "登录已失效，请重新登录后再试", en: "Signed out. Sign in and try again", ja: "ログインが無効です。再度ログインしてからお試しください")) }
    if response.statusCode == 502 || response.statusCode == 503 { throw WatchMembershipUnavailable() }
    guard (200..<300).contains(response.statusCode) else { throw WatchLinkError(watchText(zh: "暂时无法获取会员状态，请稍后重试", en: "Can't check membership. Try again later", ja: "メンバーシップを確認できません。後でもう一度お試しください")) }
    return try Self.membership(from: data)
  }
  /// The result of `itool_entitlement('linkshell')`. `active` is the server's answer; an expiry
  /// already past the server's clock still reads as free.
  static func membership(from data: Data) throws -> WatchMembership {
    struct Entitlement: Decodable {
      let ok: Bool; let code: String?; let product: String?; let active: Bool?
      let valid_until: String?; let tier: String?; let server_time: String?
    }
    guard let body = try? JSONDecoder().decode(Entitlement.self, from: data) else { throw WatchLinkError(watchText(zh: "会员状态返回异常，请稍后重试", en: "Unexpected membership reply. Try again later", ja: "メンバーシップの応答が不正です。後でもう一度お試しください")) }
    guard body.ok else {
      throw WatchLinkError(body.code == "login_required" ? watchText(zh: "登录已失效，请重新登录后再试", en: "Signed out. Sign in and try again", ja: "ログインが無効です。再度ログインしてからお試しください") : watchText(zh: "会员状态返回异常，请稍后重试", en: "Unexpected membership reply. Try again later", ja: "メンバーシップの応答が不正です。後でもう一度お試しください"))
    }
    guard body.product == nil || body.product == "linkshell", let active = body.active else { throw WatchLinkError(watchText(zh: "会员状态返回异常，请稍后重试", en: "Unexpected membership reply. Try again later", ja: "メンバーシップの応答が不正です。後でもう一度お試しください")) }
    guard active else { return .free }
    guard let raw = body.valid_until, let expiry = date(raw) else { throw WatchLinkError(watchText(zh: "会员状态返回异常，请稍后重试", en: "Unexpected membership reply. Try again later", ja: "メンバーシップの応答が不正です。後でもう一度お試しください")) }
    let now = body.server_time.flatMap(date) ?? Date()
    guard expiry > now else { return .free }
    return .pro(expiresAt: expiry, yearly: body.tier == "yearly")
  }
  private func membershipRequest(_ original: URLRequest) async throws -> (Data, HTTPURLResponse) {
    var request = original
    request.timeoutInterval = 15; request.httpShouldHandleCookies = false
    let (data, response) = try await http.data(for: request)
    guard let response = response as? HTTPURLResponse else { throw WatchLinkError(watchText(zh: "账号服务没有响应", en: "No reply from the account service", ja: "アカウントサービスが応答しません")) }
    return (data, response)
  }
  private static func date(_ raw: String) -> Date? {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = formatter.date(from: raw) { return date }
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.date(from: raw)
  }
  private static func message(_ error: Error) -> String {
    guard let urlError = error as? URLError else { return error.localizedDescription }
    return urlError.code == .timedOut ? watchText(zh: "请求超时，请稍后重试", en: "Timed out. Try again later", ja: "タイムアウトしました。後でもう一度お試しください") : watchText(zh: "网络连接失败，请检查网络后重试", en: "Network error. Check your connection and retry", ja: "ネットワークエラー。接続を確認して再試行してください")
  }
  private func save(_ next: WatchAccountSession) throws {
    try writeSecret("account", JSONEncoder().encode(next))
    session = next
  }
  private func grant(_ grant: String, body: [String: String]) async throws -> WatchAccountSession {
    let url = authURL.appendingPathComponent("auth/v1/token").appending(queryItems: [URLQueryItem(name: "grant_type", value: grant)])
    var request = URLRequest(url: url)
    request.httpMethod = "POST"; request.timeoutInterval = 20
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue(anonKey, forHTTPHeaderField: "apikey")
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    let (data, response) = try await http.data(for: request)
    guard let response = response as? HTTPURLResponse else { throw WatchLinkError(watchText(zh: "账号服务没有响应", en: "No reply from the account service", ja: "アカウントサービスが応答しません")) }
    guard response.statusCode == 200 else {
      if response.statusCode == 429 { throw WatchLinkError(watchText(zh: "登录尝试过于频繁，请稍后重试", en: "Too many sign-in attempts. Try again later", ja: "ログインの試行回数が多すぎます。後でもう一度お試しください")) }
      if response.statusCode >= 500 { throw WatchLinkError(watchText(zh: "账号服务暂时不可用，请稍后重试", en: "Account service unavailable. Try again later", ja: "アカウントサービスは一時的に利用できません。後でもう一度お試しください")) }
      if grant != "password" { throw WatchAuthExpired() }
      throw WatchLinkError(watchText(zh: "邮箱或密码不正确，或邮箱尚未验证", en: "Wrong email or password, or the email isn't verified", ja: "メールアドレスかパスワードが違うか、メールアドレスが未確認です"))
    }
    struct Token: Decodable {
      let access_token: String; let refresh_token: String; let expires_in: Double
      let user: User
      struct User: Decodable { let id: String; let email: String? }
    }
    let token = try JSONDecoder().decode(Token.self, from: data)
    guard !token.access_token.isEmpty, !token.refresh_token.isEmpty, token.expires_in > 0 else { throw WatchLinkError(watchText(zh: "账号服务返回了无效凭证", en: "The account service sent invalid credentials", ja: "アカウントサービスから無効な認証情報が返されました")) }
    return WatchAccountSession(accessToken: token.access_token, refreshToken: token.refresh_token,
      expiresAt: Date().addingTimeInterval(token.expires_in), userID: token.user.id, email: token.user.email)
  }
}
