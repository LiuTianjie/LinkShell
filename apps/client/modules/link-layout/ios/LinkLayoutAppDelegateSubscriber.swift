import ExpoModulesCore
import Foundation
import Security
import UIKit
#if canImport(ActivityKit)
import ActivityKit
#endif

public struct LiveActivityPushToStartAuth: Codable, Sendable, Equatable {
  public let deviceId: String
  public let grant: String
  public let serviceUrl: String

  public init(deviceId: String, grant: String, serviceUrl: String) {
    self.deviceId = deviceId
    self.grant = grant
    self.serviceUrl = serviceUrl
  }
}

/// Keychain-backed storage for the device's push-to-start grant, accessible after first unlock
/// so pure-Swift background wakeups (without UIScene / React Native / account access token) can bind
/// newly push-started Live Activity update tokens directly with the push service.
public enum LiveActivityPushToStartStore {
  private static let service = "com.bd.linkshell.live-activity.pts-auth"
  private static let account = "default"

  public static func save(_ auth: LiveActivityPushToStartAuth) {
    let deviceId = auth.deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
    let grant = auth.grant.trimmingCharacters(in: .whitespacesAndNewlines)
    let serviceUrl = auth.serviceUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard !deviceId.isEmpty, !grant.isEmpty, serviceUrl.hasPrefix("https://") else {
      clear()
      return
    }
    let normalized = LiveActivityPushToStartAuth(deviceId: deviceId, grant: grant, serviceUrl: serviceUrl)
    guard let data = try? JSONEncoder().encode(normalized) else { return }
    clear()
    let query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
      kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      kSecValueData: data,
    ]
    SecItemAdd(query as CFDictionary, nil)
  }

  public static func load() -> LiveActivityPushToStartAuth? {
    let query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
      kSecReturnData: true,
      kSecMatchLimit: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess, let data = item as? Data else { return nil }
    return try? JSONDecoder().decode(LiveActivityPushToStartAuth.self, from: data)
  }

  public static func clear() {
    let query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
    ]
    SecItemDelete(query as CFDictionary)
  }
}

/// Starts observing ActivityKit during `didFinishLaunchingWithOptions` — BEFORE React Native JS
/// mounts — so background push-to-start wakeups immediately acquire a refcounted UIBackgroundTask,
/// bind newly minted update push tokens directly with `linkshell-push` using the stored
/// push-to-start grant (requiring neither UIScene/RN boot nor a fresh account access token), and buffer
/// pending activity IDs until `LinkLayoutModule` attaches.
@MainActor
public final class LiveActivityEarlyObserver {
  public static let shared = LiveActivityEarlyObserver()

  private static let safetyTimeoutSeconds: TimeInterval = 25

  private enum BindUploadResult: Sendable {
    case bound
    case expired
    case failed
  }

  private var started = false
  private var activityUpdatesTask: Task<Void, Never>?
  private var pushTokenTasks: [String: Task<Void, Never>] = [:]
  private var stateTasks: [String: Task<Void, Never>] = [:]
  private var inFlightBindings: [String: String] = [:]
  private var pendingRegistrationActivityIDs: Set<String> = []
  private var bufferedActivityIDs: Set<String> = []
  private var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid
  private var safetyTimer: DispatchWorkItem?
  private var onActivityDiscovered: (@MainActor (String) -> Void)?

  private init() {}

  private static var pushServiceURL: String {
    (Bundle.main.object(forInfoDictionaryKey: "LinkShellLiveActivityPushURL") as? String ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
  }

  private static func isRemoteReady(_ activityId: String) -> Bool {
    UserDefaults.standard.bool(forKey: "LinkShellLiveActivity.remote." + activityId)
  }

  private static func ptsBoundKey(_ activityId: String) -> String {
    "LinkShellLiveActivity.ptsBound." + activityId
  }

  private static func normalizedComputerKey(_ key: String?) -> String? {
    guard let trimmed = key?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return trimmed
  }

  /// Synchronously scans existing ActivityKit activities (critical on push-to-start cold launches
  /// where the activity is already present before `activityUpdates` begins iterating) and starts
  /// observing `activityUpdates` and `pushTokenUpdates` in pure Swift.
  public func start() {
    guard !started else { return }
    started = true
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      let pushEnabled = !Self.pushServiceURL.isEmpty
      for activity in Activity<LinkShellAttentionAttributes>.activities {
        guard activity.activityState == .active || activity.activityState == .stale else { continue }
        LiveActivityMetadata.recordIfMissing(activityID: activity.id)
        if pushEnabled {
          observeAndBindActivity(activity)
          if !Self.isRemoteReady(activity.id) {
            acquireBackgroundTask(for: activity.id)
            recordObservedActivity(activity.id)
          }
        }
      }
      activityUpdatesTask = Task { @MainActor [weak self] in
        for await activity in Activity<LinkShellAttentionAttributes>.activityUpdates {
          if Task.isCancelled { break }
          guard let self else { break }
          guard activity.activityState == .active || activity.activityState == .stale else { continue }
          LiveActivityMetadata.recordIfMissing(activityID: activity.id)
          if !Self.pushServiceURL.isEmpty {
            if !Self.isRemoteReady(activity.id) {
              // Acquire background execution time immediately, even before `pushToken` is minted.
              self.acquireBackgroundTask(for: activity.id)
            }
            self.observeAndBindActivity(activity)
          }
          self.recordObservedActivity(activity.id)
        }
      }
    }
    #endif
  }

  /// Re-checks active Live Activities after JS mirrors fresh push-to-start credentials to Keychain.
  public func retryUnboundActivities() {
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *), !Self.pushServiceURL.isEmpty {
      for activity in Activity<LinkShellAttentionAttributes>.activities {
        guard activity.activityState == .active || activity.activityState == .stale else { continue }
        observeAndBindActivity(activity)
      }
    }
    #endif
  }

  public func cleanupActivity(_ activityId: String) {
    guard !activityId.isEmpty else { return }
    pushTokenTasks.removeValue(forKey: activityId)?.cancel()
    stateTasks.removeValue(forKey: activityId)?.cancel()
    inFlightBindings.removeValue(forKey: activityId)
    UserDefaults.standard.removeObject(forKey: Self.ptsBoundKey(activityId))
    releaseBackgroundTask(for: activityId)
  }

  #if canImport(ActivityKit)
  @available(iOS 16.2, *)
  private func observeAndBindActivity(_ activity: Activity<LinkShellAttentionAttributes>) {
    guard !Self.pushServiceURL.isEmpty,
          let computerKey = Self.normalizedComputerKey(activity.attributes.computerKey) else {
      return
    }
    if let existingToken = activity.pushToken {
      triggerBackgroundBind(activityId: activity.id, computerKey: computerKey, tokenData: existingToken)
    }
    if pushTokenTasks[activity.id] == nil {
      pushTokenTasks[activity.id] = Task { @MainActor [weak self] in
        for await tokenData in activity.pushTokenUpdates {
          if Task.isCancelled { break }
          guard let self else { break }
          self.triggerBackgroundBind(activityId: activity.id, computerKey: computerKey, tokenData: tokenData)
        }
      }
    }
    if stateTasks[activity.id] == nil {
      stateTasks[activity.id] = Task { @MainActor [weak self] in
        for await state in activity.activityStateUpdates {
          if Task.isCancelled { break }
          if state == .ended || state == .dismissed {
            self?.cleanupActivity(activity.id)
            break
          }
        }
      }
    }
  }

  @available(iOS 16.2, *)
  private func triggerBackgroundBind(activityId: String, computerKey: String, tokenData: Data) {
    let tokenHex = tokenData.map { String(format: "%02x", $0) }.joined()
    guard !tokenHex.isEmpty else { return }
    let boundKey = Self.ptsBoundKey(activityId)
    if UserDefaults.standard.string(forKey: boundKey) == tokenHex {
      if onActivityDiscovered == nil {
        releaseBackgroundTask(for: activityId)
      }
      return
    }
    if inFlightBindings[activityId] == tokenHex { return }
    guard let auth = LiveActivityPushToStartStore.load(),
          auth.serviceUrl == Self.pushServiceURL,
          !auth.deviceId.isEmpty,
          !auth.grant.isEmpty else {
      if onActivityDiscovered == nil {
        releaseBackgroundTask(for: activityId)
      }
      return
    }
    acquireBackgroundTask(for: activityId)
    inFlightBindings[activityId] = tokenHex
    Task { @MainActor [weak self] in
      let result = await Self.uploadBoundActivityToken(
        auth: auth,
        activityId: activityId,
        computerKey: computerKey,
        tokenHex: tokenHex
      )
      guard let self else { return }
      if self.inFlightBindings[activityId] == tokenHex {
        self.inFlightBindings.removeValue(forKey: activityId)
      }
      if result == .bound {
        let stillAlive = Activity<LinkShellAttentionAttributes>.activities.contains {
          $0.id == activityId && ($0.activityState == .active || $0.activityState == .stale)
        }
        if stillAlive {
          UserDefaults.standard.set(tokenHex, forKey: boundKey)
        }
      }
      // On background cold launches with UIScene, React Native never boots; release the
      // UIBackgroundTask as soon as native Swift finishes binding the token. Also finish the
      // background task if JS already released its side while this native upload was in flight.
      if self.onActivityDiscovered == nil {
        self.releaseBackgroundTask(for: activityId)
      } else if self.pendingRegistrationActivityIDs.isEmpty && self.inFlightBindings.isEmpty {
        self.endBackgroundTaskIfNeeded()
      }
    }
  }

  private nonisolated static func uploadBoundActivityToken(
    auth: LiveActivityPushToStartAuth,
    activityId: String,
    computerKey: String,
    tokenHex: String
  ) async -> BindUploadResult {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "/?#")
    guard let encodedDeviceId = auth.deviceId.addingPercentEncoding(withAllowedCharacters: allowed),
          let url = URL(string: "\(auth.serviceUrl)/v1/push-to-start/\(encodedDeviceId)/activity") else {
      return .failed
    }
    let payload: [String: String] = [
      "activityId": activityId,
      "token": tokenHex,
      "computerKey": computerKey,
    ]
    guard let body = try? JSONSerialization.data(withJSONObject: payload) else {
      return .failed
    }
    var request = URLRequest(url: url)
    request.httpMethod = "PUT"
    request.timeoutInterval = 10
    request.setValue("Bearer \(auth.grant)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "content-type")
    request.httpBody = body

    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 10
    config.timeoutIntervalForResource = 15
    config.waitsForConnectivity = false
    let session = URLSession(configuration: config)
    defer { session.finishTasksAndInvalidate() }

    for attempt in 0..<2 {
      if Task.isCancelled { return .failed }
      do {
        let (_, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse {
          if (200..<300).contains(http.statusCode) { return .bound }
          if http.statusCode == 410 { return .expired }
          if (400..<500).contains(http.statusCode) && http.statusCode != 429 && http.statusCode != 409 {
            return .failed
          }
        }
      } catch {
        // Retry once on transient network disruption during wakeup.
      }
      if attempt == 0 {
        try? await Task.sleep(nanoseconds: 1_500_000_000)
      }
    }
    return .failed
  }
  #endif

  private func recordObservedActivity(_ activityId: String) {
    if let handler = onActivityDiscovered {
      handler(activityId)
    } else {
      bufferedActivityIDs.insert(activityId)
    }
  }

  public func attach(handler: @escaping @MainActor (String) -> Void) -> [String] {
    onActivityDiscovered = handler
    let buffered = Array(bufferedActivityIDs)
    bufferedActivityIDs.removeAll()
    return buffered
  }

  public func detach() {
    onActivityDiscovered = nil
  }

  /// Refcounted background task acquisition: completing activity A never prematurely ends
  /// background execution while activity B is still awaiting `pushTokenUpdates` or Host subscribe.
  public func acquireBackgroundTask(for activityId: String) {
    guard !activityId.isEmpty else { return }
    pendingRegistrationActivityIDs.insert(activityId)
    if backgroundTaskId == .invalid {
      backgroundTaskId = UIApplication.shared.beginBackgroundTask(withName: "LinkShellLiveActivityRegister") { [weak self] in
        Task { @MainActor [weak self] in
          self?.releaseAllBackgroundTasks()
        }
      }
    }
    scheduleSafetyExpiration()
  }

  public func releaseBackgroundTask(for activityId: String) {
    guard !activityId.isEmpty else { return }
    pendingRegistrationActivityIDs.remove(activityId)
    bufferedActivityIDs.remove(activityId)
    if pendingRegistrationActivityIDs.isEmpty && inFlightBindings.isEmpty {
      endBackgroundTaskIfNeeded()
    }
  }

  public func releaseAllBackgroundTasks() {
    pendingRegistrationActivityIDs.removeAll()
    inFlightBindings.removeAll()
    endBackgroundTaskIfNeeded()
  }

  private func scheduleSafetyExpiration() {
    safetyTimer?.cancel()
    guard backgroundTaskId != .invalid else { return }
    let work = DispatchWorkItem { [weak self] in
      Task { @MainActor [weak self] in
        self?.releaseAllBackgroundTasks()
      }
    }
    safetyTimer = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.safetyTimeoutSeconds, execute: work)
  }

  private func endBackgroundTaskIfNeeded() {
    safetyTimer?.cancel()
    safetyTimer = nil
    guard backgroundTaskId != .invalid else { return }
    let taskId = backgroundTaskId
    backgroundTaskId = .invalid
    UIApplication.shared.endBackgroundTask(taskId)
  }
}

public class LinkLayoutAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    if Thread.isMainThread {
      MainActor.assumeIsolated {
        LiveActivityEarlyObserver.shared.start()
      }
    } else {
      DispatchQueue.main.sync {
        MainActor.assumeIsolated {
          LiveActivityEarlyObserver.shared.start()
        }
      }
    }
    return true
  }
}
