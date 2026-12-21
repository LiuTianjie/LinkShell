import ApplicationServices
import CoreGraphics
import Foundation
import LinkShellScreen
import os

// MARK: - Pure Testable Primitives

/// Sliding-window mouse deadzone (`12pt / 250ms`) + AI cursor echo filter (`15ms / 2pt`)
/// so micro-vibrations on a desk or post-AI pointer settles never trigger false barge-ins.
struct LiveMouseDeadzoneTracker {
  static let windowSeconds: Double = 0.250
  static let thresholdPoints: Double = 12.0
  static let aiEchoWindowSeconds: Double = 0.015
  static let aiEchoRadiusPoints: Double = 2.5

  private var anchorPoint: CGPoint?
  private var anchorTime: Double = 0

  mutating func reset() {
    anchorPoint = nil
    anchorTime = 0
  }

  /// Returns `true` when movement represents intentional local human mouse motion.
  mutating func recordMove(
    at point: CGPoint,
    now: Double,
    lastAiLocation: CGPoint?,
    lastAiTime: Double
  ) -> Bool {
    if let aiLoc = lastAiLocation,
       now - lastAiTime <= Self.aiEchoWindowSeconds,
       hypot(Double(point.x - aiLoc.x), Double(point.y - aiLoc.y)) <= Self.aiEchoRadiusPoints {
      return false
    }
    if let anchor = anchorPoint, now - anchorTime <= Self.windowSeconds {
      let dist = hypot(Double(point.x - anchor.x), Double(point.y - anchor.y))
      if dist >= Self.thresholdPoints {
        anchorPoint = nil
        anchorTime = 0
        return true
      }
      return false
    }
    anchorPoint = point
    anchorTime = now
    return false
  }
}

/// Detects physical double-Escape (`keyCode == 53`, ignoring key autorepeat) within `350ms`.
struct LiveDoubleEscDetector {
  static let escKeyCode: Int64 = 53
  static let maxIntervalSeconds: Double = 0.350

  private var lastEscTime: Double = -.infinity

  mutating func reset() {
    lastEscTime = -.infinity
  }

  mutating func recordKeyDown(keyCode: Int64, isAutorepeat: Bool, now: Double) -> Bool {
    guard keyCode == Self.escKeyCode, !isAutorepeat else { return false }
    if now - lastEscTime <= Self.maxIntervalSeconds {
      lastEscTime = -.infinity
      return true
    }
    lastEscTime = now
    return false
  }
}

/// Evaluates whether an AI target display / normalized point / bundle ID is inside the active fence.
enum LiveSpatialFence {
  static func allowsNormalizedPoint(x: Double, y: Double) -> Bool {
    x.isFinite && y.isFinite && x >= 0.0 && x <= 1.0 && y >= 0.0 && y <= 1.0
  }

  static func allows(
    fence: LiveFence,
    displayID: CGDirectDisplayID,
    targetDisplayID: CGDirectDisplayID,
    bundleId: String?
  ) -> Bool {
    switch fence.kind {
    case .full:
      return true
    case .display:
      let expected = fence.displayId ?? String(targetDisplayID)
      return String(displayID) == expected
    case .apps:
      guard let bundleId, !bundleId.isEmpty else { return false }
      return fence.bundleIds.contains(bundleId)
    }
  }
}

/// Normalizes contract key names (`"Return"`, `"ArrowLeft"`, `"meta"`) into `Keys.swift` conventions.
enum LiveKeyNormalizer {
  static func normalizeKey(_ raw: String) -> String {
    let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch lower {
    case "enter", "return": return "return"
    case "esc", "escape": return "escape"
    case "arrowleft", "left": return "left"
    case "arrowright", "right": return "right"
    case "arrowup", "up": return "up"
    case "arrowdown", "down": return "down"
    case "del", "delete", "forwarddelete": return "delete"
    case "bksp", "backspace": return "backspace"
    case " ", "spacebar", "space": return "space"
    case "+", "plus", "add", "equal", "equals", "kp_add": return "="
    case "-", "minus", "subtract", "dash", "hyphen", "kp_subtract": return "-"
    case "slash", "forwardslash": return "/"
    case "backslash": return "\\"
    case "period", "dot": return "."
    case "comma": return ","
    case "semicolon": return ";"
    case "quote", "apostrophe": return "'"
    case "backquote", "grave": return "`"
    case "bracketleft": return "["
    case "bracketright": return "]"
    case "pgup", "pageup": return "pageup"
    case "pgdn", "pagedown": return "pagedown"
    default: return lower
    }
  }

  static func normalizeMods(_ mods: [String]) -> [String] {
    var out: [String] = []
    for raw in mods {
      switch raw.lowercased() {
      case "meta", "cmd", "command", "super": if !out.contains("cmd") { out.append("cmd") }
      case "ctrl", "control": if !out.contains("ctrl") { out.append("ctrl") }
      case "alt", "opt", "option": if !out.contains("alt") { out.append("alt") }
      case "shift": if !out.contains("shift") { out.append("shift") }
      default: break
      }
    }
    return out
  }
}

// MARK: - InputArbiter (<5ms Human Preemption)

/// Hardware & remote input preemption arbiter for LinkShell Live.
///
/// Runs a dedicated `.userInteractive` background `CFRunLoop` event tap that checks `eventSourceUserData`
/// (`LSAI` / `LSHU`) in `<5µs` and immediately bumps `bargeInEpoch` on local mouse/keyboard input or
/// double-Esc emergency stop, without prompting for Input Monitoring permission.
final class InputArbiter {
  /// Synthetic `CGEvent` tag attached to every AI-injected event (`"LSAI"`).
  static let aiEventTag: Int64 = 0x4C53_4149
  /// Synthetic `CGEvent` tag attached to every remote-human event (`"LSHU"`).
  static let remoteHumanTag: Int64 = 0x4C53_4855

  /// Skydive-style per-activity physical input quiet windows (ms): a brief mouse nudge yields
  /// control for only 350 ms instead of hard-locking the session for 1.5 s.
  static let pointerMoveQuietMs = 350
  static let mouseClickQuietMs = 800
  static let keyboardQuietMs = 1200

  static func quietPeriodMs(for reason: LiveBargeInReason, isMouseMove: Bool = false) -> Int {
    switch reason {
    case .localMouse:
      return isMouseMove ? pointerMoveQuietMs : mouseClickQuietMs
    case .localKey:
      return keyboardQuietMs
    case .remoteInput:
      return mouseClickQuietMs
    case .emergencyStop, .speechEnd:
      return 0
    }
  }

  private var _onBargeIn: ((Int, LiveBargeInReason) -> Void)?
  var onBargeIn: ((Int, LiveBargeInReason) -> Void)? {
    get {
      os_unfair_lock_lock(unfairLock)
      defer { os_unfair_lock_unlock(unfairLock) }
      return _onBargeIn
    }
    set {
      os_unfair_lock_lock(unfairLock)
      _onBargeIn = newValue
      os_unfair_lock_unlock(unfairLock)
    }
  }

  private let unfairLock: UnsafeMutablePointer<os_unfair_lock>
  private var _epoch: Int = 0
  private var _displayGeneration: Int = 1
  private var _steeringRevision: Int = 0
  private var _lastBargeInQuietMs: Int = mouseClickQuietMs
  private var _mode: LiveMode = .tutor
  private var _fence: LiveFence = .full
  private var _aiExecuting = false
  private var _lastAiLocation: CGPoint?
  private var _lastAiTime: Double = -.infinity
  private var mouseTracker = LiveMouseDeadzoneTracker()
  private var escDetector = LiveDoubleEscDetector()

  private let tapLifecycleLock = NSLock()
  private var tapRunning = false
  private var tapRunLoop: CFRunLoop?
  private var eventTap: CFMachPort?

  init(mode: LiveMode = .tutor, fence: LiveFence = .full) {
    unfairLock = .allocate(capacity: 1)
    unfairLock.initialize(to: os_unfair_lock())
    _mode = mode
    _fence = fence
  }

  deinit {
    stop()
    unfairLock.deinitialize(count: 1)
    unfairLock.deallocate()
  }

  var currentEpoch: Int {
    os_unfair_lock_lock(unfairLock)
    defer { os_unfair_lock_unlock(unfairLock) }
    return _epoch
  }

  var displayGeneration: Int {
    os_unfair_lock_lock(unfairLock)
    defer { os_unfair_lock_unlock(unfairLock) }
    return _displayGeneration
  }

  var steeringRevision: Int {
    os_unfair_lock_lock(unfairLock)
    defer { os_unfair_lock_unlock(unfairLock) }
    return _steeringRevision
  }

  var lastBargeInQuietMs: Int {
    os_unfair_lock_lock(unfairLock)
    defer { os_unfair_lock_unlock(unfairLock) }
    return _lastBargeInQuietMs
  }

  @discardableResult
  func bumpDisplayGeneration() -> Int {
    os_unfair_lock_lock(unfairLock)
    _displayGeneration += 1
    let next = _displayGeneration
    os_unfair_lock_unlock(unfairLock)
    return next
  }

  func updateSteeringRevision(_ rev: Int) {
    guard rev > 0 else { return }
    os_unfair_lock_lock(unfairLock)
    if rev > _steeringRevision {
      _steeringRevision = rev
    }
    os_unfair_lock_unlock(unfairLock)
  }

  /// Skydive `InputGuard` dual-dimension validation: rejects actions computed against an older
  /// display layout (`displayGeneration`) or a superseded user intent (`steeringRevision`).
  func validateObservation(expectedDisplayGen: Int?, expectedSteeringRev: Int?) -> LiveExecAbortReason? {
    os_unfair_lock_lock(unfairLock)
    defer { os_unfair_lock_unlock(unfairLock) }
    if let gen = expectedDisplayGen, gen > 0, gen != _displayGeneration {
      return .staleObservation
    }
    if let rev = expectedSteeringRev, rev > 0, rev < _steeringRevision {
      return .superseded
    }
    return nil
  }

  var mode: LiveMode {
    get {
      os_unfair_lock_lock(unfairLock)
      defer { os_unfair_lock_unlock(unfairLock) }
      return _mode
    }
    set {
      os_unfair_lock_lock(unfairLock)
      _mode = newValue
      mouseTracker.reset()
      os_unfair_lock_unlock(unfairLock)
    }
  }

  var fence: LiveFence {
    get {
      os_unfair_lock_lock(unfairLock)
      defer { os_unfair_lock_unlock(unfairLock) }
      return _fence
    }
    set {
      os_unfair_lock_lock(unfairLock)
      _fence = newValue
      os_unfair_lock_unlock(unfairLock)
    }
  }

  func setAiExecuting(_ active: Bool) {
    os_unfair_lock_lock(unfairLock)
    if _aiExecuting != active {
      _aiExecuting = active
      mouseTracker.reset()
    }
    os_unfair_lock_unlock(unfairLock)
  }

  /// Synchronizes `currentEpoch` and immediately aborts any in-flight AI action batch when the
  /// Host initiates a hard barge-in (e.g. mobile/web RPC `live.bargeIn` or emergency stop).
  func syncFromHostBargeIn(epoch: Int, isEmergency: Bool) {
    os_unfair_lock_lock(unfairLock)
    if epoch > _epoch {
      _epoch = epoch
    } else if isEmergency {
      _epoch += 1
    }
    _aiExecuting = false
    mouseTracker.reset()
    if isEmergency {
      _mode = .tutor
    }
    os_unfair_lock_unlock(unfairLock)
  }

  func recordAiPointerLocation(_ point: CGPoint) {
    let now = CFAbsoluteTimeGetCurrent()
    os_unfair_lock_lock(unfairLock)
    _lastAiLocation = point
    _lastAiTime = now
    os_unfair_lock_unlock(unfairLock)
  }

  func start() {
    guard !Launch.dryRun else { return }
    tapLifecycleLock.lock()
    if tapRunning {
      tapLifecycleLock.unlock()
      return
    }
    tapRunning = true
    tapLifecycleLock.unlock()

    let thread = Thread { [weak self] in
      self?.runEventTapLoop()
    }
    thread.name = "com.bd.linkshell.live.arbiter"
    thread.qualityOfService = .userInteractive
    thread.start()
  }

  func stop() {
    tapLifecycleLock.lock()
    tapRunning = false
    let rl = tapRunLoop
    let tap = eventTap
    tapRunLoop = nil
    eventTap = nil
    tapLifecycleLock.unlock()

    if let tap {
      CGEvent.tapEnable(tap: tap, enable: false)
    }
    if let rl {
      CFRunLoopStop(rl)
    }
  }

  /// Called synchronously at the TOP of `NativeScreenSender`'s Rust I/O input callback (before
  /// `inputQueue` / `inputGate`) for `<5ms` remote human preemption and unblockable emergency stop.
  func preemptByRemoteInput(reason: NativeLiveBargeInReason) {
    if reason == .speechEnd {
      onBargeIn?(currentEpoch, .speechEnd)
      return
    }
    let isEmergency = (reason == .emergencyStop)
    let triggeredEpoch: Int?
    let handler: ((Int, LiveBargeInReason) -> Void)?
    os_unfair_lock_lock(unfairLock)
    if isEmergency || _aiExecuting {
      _epoch += 1
      _aiExecuting = false
      _lastBargeInQuietMs = Self.quietPeriodMs(for: isEmergency ? .emergencyStop : .remoteInput)
      mouseTracker.reset()
      if isEmergency { _mode = .tutor }
      triggeredEpoch = _epoch
      handler = _onBargeIn
    } else {
      triggeredEpoch = nil
      handler = nil
    }
    os_unfair_lock_unlock(unfairLock)

    if let epoch = triggeredEpoch {
      handler?(epoch, isEmergency ? .emergencyStop : .remoteInput)
    }
  }

  /// Pure event classifier used by both the `CGEventTap` callback and unit tests.
  @discardableResult
  func processEvent(
    type: CGEventType,
    userData: Int64,
    location: CGPoint,
    keyCode: Int64,
    isAutorepeat: Bool,
    now: Double = CFAbsoluteTimeGetCurrent()
  ) -> (epoch: Int, reason: LiveBargeInReason)? {
    // Ignore our own synthetic AI and remote-human events (remote human preempts via Rust callback).
    if userData == Self.aiEventTag || userData == Self.remoteHumanTag {
      return nil
    }

    var triggered: (Int, LiveBargeInReason)?
    os_unfair_lock_lock(unfairLock)
    if type == .keyDown && escDetector.recordKeyDown(keyCode: keyCode, isAutorepeat: isAutorepeat, now: now) {
      _epoch += 1
      _aiExecuting = false
      _lastBargeInQuietMs = 0
      mouseTracker.reset()
      _mode = .tutor
      triggered = (_epoch, .emergencyStop)
    } else if _aiExecuting {
      switch type {
      case .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel:
        _epoch += 1
        _aiExecuting = false
        _lastBargeInQuietMs = Self.mouseClickQuietMs
        mouseTracker.reset()
        triggered = (_epoch, .localMouse)
      case .keyDown:
        _epoch += 1
        _aiExecuting = false
        _lastBargeInQuietMs = Self.keyboardQuietMs
        mouseTracker.reset()
        triggered = (_epoch, .localKey)
      case .mouseMoved:
        if mouseTracker.recordMove(at: location, now: now, lastAiLocation: _lastAiLocation, lastAiTime: _lastAiTime) {
          _epoch += 1
          _aiExecuting = false
          _lastBargeInQuietMs = Self.pointerMoveQuietMs
          mouseTracker.reset()
          triggered = (_epoch, .localMouse)
        }
      default:
        break
      }
    }
    os_unfair_lock_unlock(unfairLock)
    return triggered
  }

  // MARK: - Dedicated Background CFRunLoop Tap

  private func runEventTapLoop() {
    let events: [CGEventType] = [
      .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown,
    ]
    let mask = events.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
    // Read-only preflight: NEVER prompt for Input Monitoring; reuse Accessibility `.defaultTap` if not granted.
    let options: CGEventTapOptions = CGPreflightListenEventAccess() ? .listenOnly : .defaultTap
    let selfPtr = Unmanaged.passUnretained(self).toOpaque()

    let callback: CGEventTapCallBack = { _, type, event, refcon in
      guard let refcon else { return Unmanaged.passUnretained(event) }
      let arbiter = Unmanaged<InputArbiter>.fromOpaque(refcon).takeUnretainedValue()
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        arbiter.reEnableTap()
        return Unmanaged.passUnretained(event)
      }
      let userData = event.getIntegerValueField(.eventSourceUserData)
      let keyCode = type == .keyDown ? event.getIntegerValueField(.keyboardEventKeycode) : 0
      let autorepeat = type == .keyDown && event.getIntegerValueField(.keyboardEventAutorepeat) != 0
      if let hit = arbiter.processEvent(
        type: type,
        userData: userData,
        location: event.location,
        keyCode: keyCode,
        isAutorepeat: autorepeat
      ) {
        let handler = arbiter.onBargeIn
        DispatchQueue.global(qos: .userInteractive).async {
          handler?(hit.epoch, hit.reason)
        }
      }
      return Unmanaged.passUnretained(event)
    }

    guard let tap = CGEvent.tapCreate(
      tap: .cgSessionEventTap,
      place: .headInsertEventTap,
      options: options,
      eventsOfInterest: mask,
      callback: callback,
      userInfo: selfPtr
    ) else {
      return
    }

    guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else {
      CFMachPortInvalidate(tap)
      return
    }
    let rl = CFRunLoopGetCurrent()

    tapLifecycleLock.lock()
    guard tapRunning else {
      tapLifecycleLock.unlock()
      CFMachPortInvalidate(tap)
      return
    }
    eventTap = tap
    tapRunLoop = rl
    tapLifecycleLock.unlock()

    CFRunLoopAddSource(rl, source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    CFRunLoopRun()

    CFRunLoopRemoveSource(rl, source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: false)
    CFMachPortInvalidate(tap)
  }

  private func reEnableTap() {
    tapLifecycleLock.lock()
    let tap = eventTap
    let running = tapRunning
    tapLifecycleLock.unlock()
    if running, let tap {
      CGEvent.tapEnable(tap: tap, enable: true)
    }
  }
}
