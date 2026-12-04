import ExpoModulesCore
import Foundation
import UIKit
#if canImport(ActivityKit)
import ActivityKit
#endif

/// Starts observing ActivityKit during `didFinishLaunchingWithOptions` — BEFORE React Native JS
/// mounts — so background push-to-start wakeups immediately acquire a refcounted UIBackgroundTask
/// and buffer pending activity IDs until `LinkLayoutModule` attaches.
@MainActor
public final class LiveActivityEarlyObserver {
  public static let shared = LiveActivityEarlyObserver()

  private static let safetyTimeoutSeconds: TimeInterval = 25

  private var started = false
  private var activityUpdatesTask: Task<Void, Never>?
  private var pendingRegistrationActivityIDs: Set<String> = []
  private var bufferedActivityIDs: Set<String> = []
  private var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid
  private var safetyTimer: DispatchWorkItem?
  private var onActivityDiscovered: (@MainActor (String) -> Void)?

  private init() {}

  private static var pushServiceURL: String {
    Bundle.main.object(forInfoDictionaryKey: "LinkShellLiveActivityPushURL") as? String ?? ""
  }

  private static func isRemoteReady(_ activityId: String) -> Bool {
    UserDefaults.standard.bool(forKey: "LinkShellLiveActivity.remote." + activityId)
  }

  /// Synchronously scans existing ActivityKit activities (critical on push-to-start cold launches
  /// where the activity is already present before `activityUpdates` begins iterating) and starts
  /// observing `activityUpdates`.
  public func start() {
    guard !started else { return }
    started = true
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      let pushEnabled = !Self.pushServiceURL.isEmpty
      for activity in Activity<LinkShellAttentionAttributes>.activities {
        guard activity.activityState == .active || activity.activityState == .stale else { continue }
        LiveActivityMetadata.recordIfMissing(activityID: activity.id)
        if pushEnabled && !Self.isRemoteReady(activity.id) {
          acquireBackgroundTask(for: activity.id)
          recordObservedActivity(activity.id)
        }
      }
      activityUpdatesTask = Task { @MainActor [weak self] in
        for await activity in Activity<LinkShellAttentionAttributes>.activityUpdates {
          if Task.isCancelled { break }
          guard let self else { break }
          guard activity.activityState == .active || activity.activityState == .stale else { continue }
          LiveActivityMetadata.recordIfMissing(activityID: activity.id)
          if !Self.pushServiceURL.isEmpty && !Self.isRemoteReady(activity.id) {
            // Acquire background execution time immediately, even before `pushToken` is minted.
            self.acquireBackgroundTask(for: activity.id)
          }
          self.recordObservedActivity(activity.id)
        }
      }
    }
    #endif
  }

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
    if pendingRegistrationActivityIDs.isEmpty {
      endBackgroundTaskIfNeeded()
    }
  }

  public func releaseAllBackgroundTasks() {
    pendingRegistrationActivityIDs.removeAll()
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
