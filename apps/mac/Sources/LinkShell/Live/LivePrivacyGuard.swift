import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation

/// Pure input snapshot for deterministic privacy evaluation (shared by runtime & unit tests).
struct LivePrivacySnapshot: Equatable {
  let screenLocked: Bool
  let secureEventInput: Bool
  let frontBundleId: String
  let focusedElementIsSecure: Bool
  let visibleSensitiveWindowBundle: String?
}

/// Real-time privacy gate for LinkShell Live perception & execution.
///
/// Pauses model video frames and AI execution (without interrupting the human 120 Hz screen view)
/// whenever:
/// 1. The macOS session screen is locked (`CGSSessionScreenIsLocked`).
/// 2. Carbon `IsSecureEventInputEnabled()` is active (catches Terminal `sudo`/`ssh` password prompts).
/// 3. Foreground app OR any visible window on the captured display belongs to a password manager
///    or macOS authentication dialog (`SecurityAgent`, `LocalAuthentication.UIAgent`, 1Password, etc.).
/// 4. The currently focused AX element is an `AXSecureTextField` (never reading `kAXValueAttribute`).
final class LivePrivacyGuard {
  static let sensitiveBundleIds: Set<String> = [
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.bitwarden.desktop",
    "com.apple.keychainaccess",
    "com.apple.Passwords",
    "com.apple.SecurityAgent",
    "com.apple.LocalAuthentication.UIAgent",
    "org.keepassxc.keepassxc",
    "com.dashlane.Dashlane",
    "com.lastpass.LastPass",
  ]

  static func evaluate(_ snapshot: LivePrivacySnapshot) -> LivePrivacyReason? {
    if snapshot.screenLocked { return .screenLocked }
    if snapshot.secureEventInput { return .secureInput }
    if sensitiveBundleIds.contains(snapshot.frontBundleId) { return .passwordApp }
    if let visible = snapshot.visibleSensitiveWindowBundle, !visible.isEmpty { return .passwordApp }
    if snapshot.focusedElementIsSecure { return .secureField }
    return nil
  }

  var onChange: ((Bool, LivePrivacyReason?) -> Void)?

  private let stateLock = NSLock()
  private var _reason: LivePrivacyReason?
  private var _displayID: CGDirectDisplayID = CGMainDisplayID()

  private let pollQueue = DispatchQueue(label: "com.bd.linkshell.live.privacy", qos: .utility)
  private var timer: DispatchSourceTimer?
  private var workspaceObserver: NSObjectProtocol?
  private var running = false

  deinit {
    let t = timer
    let obs = workspaceObserver
    timer = nil
    workspaceObserver = nil
    t?.cancel()
    if let obs {
      let remove = { NSWorkspace.shared.notificationCenter.removeObserver(obs) }
      if Thread.isMainThread { remove() } else { DispatchQueue.main.async(execute: remove) }
    }
  }

  var currentReason: LivePrivacyReason? {
    stateLock.lock()
    defer { stateLock.unlock() }
    return _reason
  }

  /// `<1µs` atomic read checked by `LivePerceptionTap` on every gated frame.
  var isBlocked: Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return _reason != nil
  }

  func setDisplayID(_ displayID: CGDirectDisplayID) {
    stateLock.lock()
    _displayID = displayID
    stateLock.unlock()
  }

  func start(displayID: CGDirectDisplayID) {
    setDisplayID(displayID)
    pollQueue.async { [weak self] in
      guard let self, !self.running else { return }
      self.running = true
      self.refreshLocked()

      let t = DispatchSource.makeTimerSource(queue: self.pollQueue)
      t.schedule(deadline: .now() + .milliseconds(150), repeating: .milliseconds(150), leeway: .milliseconds(25))
      t.setEventHandler { [weak self] in self?.refreshLocked() }
      t.resume()
      self.timer = t
    }

    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      if self.workspaceObserver == nil {
        self.workspaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
          forName: NSWorkspace.didActivateApplicationNotification,
          object: nil,
          queue: nil
        ) { [weak self] _ in
          self?.pollQueue.async { [weak self] in self?.refreshLocked() }
        }
      }
    }
  }

  func stop() {
    pollQueue.async { [weak self] in
      guard let self else { return }
      self.running = false
      self.timer?.cancel()
      self.timer = nil
    }
    DispatchQueue.main.async { [weak self] in
      guard let self, let observer = self.workspaceObserver else { return }
      NSWorkspace.shared.notificationCenter.removeObserver(observer)
      self.workspaceObserver = nil
    }
    stateLock.lock()
    _reason = nil
    stateLock.unlock()
  }

  /// Performs an immediate synchronous privacy check (used right before sensitive AI actions).
  @discardableResult
  func checkNow() -> LivePrivacyReason? {
    let reason = Self.evaluate(captureSnapshot())
    updateReason(reason)
    return reason
  }

  private func refreshLocked() {
    guard running else { return }
    let reason = Self.evaluate(captureSnapshot())
    updateReason(reason)
  }

  private func updateReason(_ next: LivePrivacyReason?) {
    let changed: Bool
    stateLock.lock()
    changed = (_reason != next)
    _reason = next
    stateLock.unlock()
    if changed {
      onChange?(next != nil, next)
    }
  }

  private func captureSnapshot() -> LivePrivacySnapshot {
    stateLock.lock()
    let targetDisplayID = _displayID
    stateLock.unlock()

    let locked = Self.isScreenLocked()
    let secureInput = IsSecureEventInputEnabled()
    let frontBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
    let visibleSensitive = Self.visibleSensitiveWindowBundle(on: targetDisplayID)
    let focusedSecure = Self.isFocusedElementSecure()

    return LivePrivacySnapshot(
      screenLocked: locked,
      secureEventInput: secureInput,
      frontBundleId: frontBundle,
      focusedElementIsSecure: focusedSecure,
      visibleSensitiveWindowBundle: visibleSensitive
    )
  }

  private static func isScreenLocked() -> Bool {
    guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    if let locked = dict["CGSSessionScreenIsLocked"] as? Bool { return locked }
    if let num = dict["CGSSessionScreenIsLocked"] as? NSNumber { return num.boolValue }
    return false
  }

  private static func isFocusedElementSecure() -> Bool {
    guard Permissions.cachedTrusted() else { return false }
    let sys = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sys, 0.05)
    guard let focused = AXCore.axElement(AXCore.copyAttribute(sys, kAXFocusedUIElementAttribute as String)) else {
      return false
    }
    AXUIElementSetMessagingTimeout(focused, 0.05)
    let attrs = AXCore.copyMultipleAttributes(focused, attributes: [
      kAXRoleAttribute as String,
      kAXSubroleAttribute as String,
    ])
    return AXCore.isSecureElement(
      role: AXCore.stringValue(attrs[kAXRoleAttribute as String]),
      subrole: AXCore.stringValue(attrs[kAXSubroleAttribute as String])
    )
  }

  private static func visibleSensitiveWindowBundle(on displayID: CGDirectDisplayID) -> String? {
    let displayBounds = CGDisplayBounds(displayID)
    guard displayBounds.width > 1, displayBounds.height > 1 else { return nil }
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
      return nil
    }
    var pidCache: [pid_t: String] = [:]
    for win in list {
      guard let alpha = (win[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha > 0.01 else { continue }
      guard let pidNum = win[kCGWindowOwnerPID as String] as? NSNumber else { continue }
      let pid = pid_t(pidNum.int32Value)
      let bundle: String
      if let cached = pidCache[pid] {
        bundle = cached
      } else {
        bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
        pidCache[pid] = bundle
      }
      guard sensitiveBundleIds.contains(bundle) else { continue }
      if let boundsDict = win[kCGWindowBounds as String] as? NSDictionary,
         let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
         rect.width > 4, rect.height > 4, rect.intersects(displayBounds) {
        return bundle
      }
    }
    return nil
  }
}
