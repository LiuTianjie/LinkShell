import AppKit
import CoreGraphics
import Darwin
import Foundation

/// Remote screen privacy controls on macOS:
/// - `curtain`: blanks physical displays locally with click-through, non-shared black windows so
///   bystanders see a dark screen while ScreenCaptureKit continues streaming the real desktop.
/// - `lockOnDisconnect`: locks the session (`SACLockScreenImmediate` / `⌃⌘Q`) and sleeps displays
///   (`pmset displaysleepnow`) as soon as the last remote viewer disconnects.
final class ScreenPrivacy {
  static let shared = ScreenPrivacy()
  /// Posted whenever privacy curtain windows are shown, hidden, or recreated (e.g. display change)
  /// so running `SCStream`s immediately hot-update their `SCContentFilter` exclusion list.
  static let curtainDidChangeNotification = Notification.Name("com.bd.linkshell.privacy.curtainDidChange")

  private let lock = NSLock()
  private(set) var curtain = false
  private(set) var lockOnDisconnect = false
  private var windowIDs: Set<CGWindowID> = []
  private var windows: [NSWindow] = []
  private var screenObserver: NSObjectProtocol?

  private let customApplyCurtain: ((Bool) -> Set<CGWindowID>)?
  private let customLockHost: (() -> Void)?

  init(
    applyCurtain: ((Bool) -> Set<CGWindowID>)? = nil,
    lockHost: (() -> Void)? = nil
  ) {
    self.customApplyCurtain = applyCurtain
    self.customLockHost = lockHost
  }

  deinit {
    let observer = screenObserver
    let windowsToClose = windows
    screenObserver = nil
    windows.removeAll()
    if let observer {
      NotificationCenter.default.removeObserver(observer)
    }
    if !windowsToClose.isEmpty {
      let closeWindows = {
        for window in windowsToClose {
          window.orderOut(nil)
          window.close()
        }
      }
      if Thread.isMainThread {
        closeWindows()
      } else {
        DispatchQueue.main.async(execute: closeWindows)
      }
    }
  }

  func currentState() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    return [
      "curtain": curtain,
      "lockOnDisconnect": lockOnDisconnect,
      "supported": true,
    ]
  }

  func curtainWindowIDs() -> Set<CGWindowID> {
    lock.lock()
    defer { lock.unlock() }
    return windowIDs
  }

  @discardableResult
  func apply(curtain nextCurtain: Bool? = nil, lockOnDisconnect nextLock: Bool? = nil) -> [String: Any] {
    var shouldUpdateCurtain: Bool?
    lock.lock()
    if let nextCurtain, nextCurtain != curtain {
      curtain = nextCurtain
      shouldUpdateCurtain = nextCurtain
    }
    if let nextLock {
      lockOnDisconnect = nextLock
    }
    let snapshot: [String: Any] = [
      "curtain": curtain,
      "lockOnDisconnect": lockOnDisconnect,
      "supported": true,
    ]
    lock.unlock()

    if let enabled = shouldUpdateCurtain {
      let ids = performApplyCurtain(enabled: enabled)
      lock.lock()
      windowIDs = ids
      lock.unlock()
      notifyCurtainChanged()
    }
    return snapshot
  }

  /// Called whenever a viewer session or socket ends. When no viewers remain, any active curtain
  /// is lifted and, if armed, the Mac locks and sleeps its displays.
  @discardableResult
  func viewerDisconnected(remainingViewers: Int) -> Bool {
    guard remainingViewers <= 0 else { return false }
    var hadCurtain = false
    var shouldLock = false
    lock.lock()
    hadCurtain = curtain
    shouldLock = lockOnDisconnect
    curtain = false
    lockOnDisconnect = false
    windowIDs = []
    lock.unlock()

    if hadCurtain {
      _ = performApplyCurtain(enabled: false)
      notifyCurtainChanged()
    }
    if shouldLock {
      performLockHost()
    }
    return shouldLock
  }

  func lockNow() {
    performLockHost()
  }

  private func performApplyCurtain(enabled: Bool) -> Set<CGWindowID> {
    if let customApplyCurtain {
      return customApplyCurtain(enabled)
    }
    guard !Launch.dryRun else { return [] }
    return syncCurtainWindows(enabled: enabled)
  }

  private func performLockHost() {
    if let customLockHost {
      customLockHost()
      return
    }
    guard !Launch.dryRun else { return }
    Self.performSystemLockAndDisplaySleep()
  }

  private func notifyCurtainChanged() {
    if self === Self.shared {
      CaptureExclusionRegistry.shared.set(
        curtainWindowIDs(),
        for: CaptureExclusionRegistry.privacyCurtainBucket
      )
    }
    NotificationCenter.default.post(name: Self.curtainDidChangeNotification, object: self)
  }

  private func syncCurtainWindows(enabled: Bool) -> Set<CGWindowID> {
    let work = { [self] () -> Set<CGWindowID> in
      for window in self.windows {
        window.orderOut(nil)
        window.close()
      }
      self.windows.removeAll()
      if let observer = self.screenObserver {
        NotificationCenter.default.removeObserver(observer)
        self.screenObserver = nil
      }
      guard enabled else { return [] }

      var ids: Set<CGWindowID> = []
      for screen in NSScreen.screens {
        let window = NSWindow(
          contentRect: screen.frame,
          styleMask: [.borderless],
          backing: .buffered,
          defer: false
        )
        window.setFrame(screen.frame, display: true)
        window.isReleasedWhenClosed = false
        window.backgroundColor = .black
        window.isOpaque = true
        window.hasShadow = false
        window.ignoresMouseEvents = true
        window.sharingType = .none
        window.level = .screenSaver
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        window.orderFrontRegardless()
        self.windows.append(window)
        if window.windowNumber > 0 {
          ids.insert(CGWindowID(window.windowNumber))
        }
      }
      self.screenObserver = NotificationCenter.default.addObserver(
        forName: NSApplication.didChangeScreenParametersNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        guard let self else { return }
        self.lock.lock()
        let active = self.curtain
        self.lock.unlock()
        guard active else { return }
        let refreshed = self.syncCurtainWindows(enabled: true)
        self.lock.lock()
        self.windowIDs = refreshed
        self.lock.unlock()
        self.notifyCurtainChanged()
      }
      return ids
    }
    if Thread.isMainThread { return work() }
    return DispatchQueue.main.sync(execute: work)
  }

  private static let loginFramework = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/A/login", RTLD_LAZY)

  @discardableResult
  private static func lockScreenImmediate() -> Bool {
    typealias LockFn = @convention(c) () -> Void
    guard let handle = loginFramework,
          let symbol = dlsym(handle, "SACLockScreenImmediate") else {
      return false
    }
    unsafeBitCast(symbol, to: LockFn.self)()
    return true
  }

  private static func performSystemLockAndDisplaySleep() {
    // Prefer `SACLockScreenImmediate()` (works regardless of Accessibility grant and keyboard
    // layout like AZERTY/Dvorak), falling back to layout-resolved ⌃⌘Q only if unavailable.
    if !lockScreenImmediate(), Permissions.trusted(),
       let source = CGEventSource(stateID: .hidSystemState) {
      let flags: CGEventFlags = [.maskControl, .maskCommand]
      let keyCode = Keys.code("q") ?? 0x0C
      if let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
         let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) {
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
      }
    }
    let sleepTask = Process()
    sleepTask.executableURL = URL(fileURLWithPath: "/usr/bin/pmset")
    sleepTask.arguments = ["displaysleepnow"]
    sleepTask.standardOutput = FileHandle.nullDevice
    sleepTask.standardError = FileHandle.nullDevice
    try? sleepTask.run()
  }

  /// True when macOS is currently showing its login / lock screen (`CGSSessionScreenIsLocked`).
  static func isScreenLocked() -> Bool {
    guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    if let locked = dict["CGSSessionScreenIsLocked"] as? Bool { return locked }
    if let locked = dict["CGSSessionScreenIsLocked"] as? Int { return locked != 0 }
    return false
  }

  /// Shifted US-layout symbols mapped to their base unshifted character so lock-screen keystrokes
  /// carry authentic virtual keycodes rather than `virtualKey: 0` unicode-only events.
  private static let shiftedSymbols: [Character: String] = [
    "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
    "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
  ]

  private static let unlockQueue = DispatchQueue(label: "com.bd.linkshell.desktop-unlock", qos: .userInitiated)

  /// Wakes the display and submits the OS login password to the macOS lock screen off the main queue.
  /// Never logs the password or touches the clipboard.
  static func unlockDesktop(password: String, completion: @escaping ([String: Any]) -> Void) {
    if Launch.dryRun {
      DispatchQueue.main.async {
        completion(["ok": true, "unlocked": true, "reason": "not_locked"])
      }
      return
    }
    guard isScreenLocked() else {
      DispatchQueue.main.async {
        completion(["ok": true, "unlocked": true, "reason": "not_locked"])
      }
      return
    }
    guard Permissions.trusted() else {
      DispatchQueue.main.async {
        completion(["ok": false, "unlocked": false, "reason": "accessibility_required"])
      }
      return
    }

    Keys.warmLayout()
    unlockQueue.async {
      // Wake the display / user activity assertion so the login password field is focused.
      let wake = Process()
      wake.executableURL = URL(fileURLWithPath: "/usr/bin/caffeinate")
      wake.arguments = ["-u", "-t", "2"]
      wake.standardOutput = FileHandle.nullDevice
      wake.standardError = FileHandle.nullDevice
      try? wake.run()

      Thread.sleep(forTimeInterval: 0.25)

      let source = CGEventSource(stateID: .hidSystemState)
      source?.localEventsSuppressionInterval = 0

      func postKey(_ code: CGKeyCode, flags: CGEventFlags = []) {
        if let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true) {
          down.flags = flags
          down.post(tap: .cghidEventTap)
        }
        if let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
          up.flags = flags
          up.post(tap: .cghidEventTap)
        }
      }

      // Clear any stray characters already sitting in the lock-screen password box.
      if let aCode = Keys.code("a") {
        postKey(aCode, flags: .maskCommand)
      }
      Thread.sleep(forTimeInterval: 0.03)
      postKey(51) // Backspace
      Thread.sleep(forTimeInterval: 0.05)

      for ch in password {
        if !isScreenLocked() { break }
        if ch == "\n" || ch == "\r" { continue }
        let str = String(ch)
        if ch == " " {
          postKey(49)
        } else if ch.isASCII, ch.isUppercase, let code = Keys.code(str.lowercased()) {
          postKey(code, flags: .maskShift)
        } else if let base = shiftedSymbols[ch], let code = Keys.code(base) {
          postKey(code, flags: .maskShift)
        } else if ch.isASCII, let code = Keys.code(str) {
          postKey(code)
        } else {
          let units = Array(str.utf16)
          if let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true) {
            down.flags = []
            down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            down.post(tap: .cghidEventTap)
          }
          if let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) {
            up.flags = []
            up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            up.post(tap: .cghidEventTap)
          }
        }
        Thread.sleep(forTimeInterval: 0.02)
      }

      Thread.sleep(forTimeInterval: 0.08)
      if isScreenLocked() {
        postKey(36) // Return
      }

      // Poll up to 3.0s for macOS to leave the lock screen.
      var unlocked = !isScreenLocked()
      let deadline = Date().addingTimeInterval(3.0)
      while !unlocked && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.15)
        unlocked = !isScreenLocked()
      }

      let result: [String: Any] = unlocked
        ? ["ok": true, "unlocked": true]
        : ["ok": true, "unlocked": false, "reason": "still_locked"]
      DispatchQueue.main.async {
        completion(result)
      }
    }
  }
}
