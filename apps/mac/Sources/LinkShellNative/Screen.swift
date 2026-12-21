import AppKit
import CoreVideo
import Darwin
import Foundation
import IOSurface
import LinkShellScreen

/// Structured native screen failure payload matching `@linkshell/client-core`'s `ScreenFailureCode`
/// and `DesktopMedia`'s IPC error schema so Electron forwards typed codes without string matching.
struct DesktopScreenFailure: Equatable {
  enum Code {
    static let rtcUnsupportedFallback = "rtc_unsupported_fallback"
    static let decoderUnsupported = "decoder_unsupported"
    static let transportTimeout = "transport_timeout"
    static let transportDisconnected = "transport_disconnected"
    static let negotiationFailed = "negotiation_failed"
    static let configFailed = "config_failed"
    static let takenOver = "taken_over"
    static let idleTimeout = "idle_timeout"
    static let permissionDenied = "permission_denied"
    static let hostOutdated = "host_outdated"
    static let nativeUnavailable = "native_unavailable"
    static let unknown = "unknown"

    static let all: Set<String> = [
      rtcUnsupportedFallback,
      decoderUnsupported,
      transportTimeout,
      transportDisconnected,
      negotiationFailed,
      configFailed,
      takenOver,
      idleTimeout,
      permissionDenied,
      hostOutdated,
      nativeUnavailable,
      unknown,
    ]
  }

  static let takenMessage = "屏幕画面被另一台设备接手了"
  static let idleMessage = "长时间没有操作，画面已断开"
  static let defaultMessage = "原生画面连接失败"

  let code: String
  let recoverable: Bool
  let fallbackImmediately: Bool
  let message: String

  init(code: String, recoverable: Bool, fallbackImmediately: Bool = false, message: String) {
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    self.code = Code.all.contains(code) ? code : Code.unknown
    self.recoverable = recoverable
    self.fallbackImmediately = fallbackImmediately
    self.message = trimmed.isEmpty ? Self.defaultMessage : String(trimmed.prefix(2048))
  }

  func ipcEvent(id: String) -> [String: Any] {
    [
      "id": id,
      "type": "error",
      "error": message,
      "code": code,
      "recoverable": recoverable,
      "fallbackImmediately": fallbackImmediately,
    ]
  }

  static func defaults(for code: String) -> (recoverable: Bool, fallbackImmediately: Bool) {
    let recoverable = ![Code.takenOver, Code.idleTimeout, Code.permissionDenied, Code.hostOutdated].contains(code)
    let fallbackImmediately = [Code.rtcUnsupportedFallback, Code.decoderUnsupported, Code.nativeUnavailable].contains(code)
    return (recoverable, fallbackImmediately)
  }

  static func fromSurfaceError(_ message: String) -> DesktopScreenFailure {
    let isDecoder = message.contains("硬件解码") || message.contains("像素格式")
    return DesktopScreenFailure(
      code: isDecoder ? Code.decoderUnsupported : Code.nativeUnavailable,
      recoverable: true,
      fallbackImmediately: true,
      message: message
    )
  }

  static func fromIpcError(_ value: [String: Any]) -> DesktopScreenFailure {
    let rawMessage = (value["error"] as? String) ?? (value["message"] as? String) ?? Self.defaultMessage
    let trimmed = rawMessage.trimmingCharacters(in: .whitespacesAndNewlines)
    let message = trimmed.isEmpty ? Self.defaultMessage : String(trimmed.prefix(2048))
    if let rawCode = value["code"] as? String, Code.all.contains(rawCode) {
      let defaults = Self.defaults(for: rawCode)
      return DesktopScreenFailure(
        code: rawCode,
        recoverable: DesktopScreenBridge.boolean(value["recoverable"]) ?? defaults.recoverable,
        fallbackImmediately: DesktopScreenBridge.boolean(value["fallbackImmediately"]) ?? defaults.fallbackImmediately,
        message: message
      )
    }
    return classifyLegacyMessage(message)
  }

  private static func classifyLegacyMessage(_ rawMessage: String) -> DesktopScreenFailure {
    let trimmed = rawMessage.trimmingCharacters(in: .whitespacesAndNewlines)
    let message = trimmed.isEmpty ? Self.defaultMessage : String(trimmed.prefix(2048))
    if message == Self.takenMessage {
      return DesktopScreenFailure(code: Code.takenOver, recoverable: false, fallbackImmediately: false, message: message)
    }
    if message == Self.idleMessage {
      return DesktopScreenFailure(code: Code.idleTimeout, recoverable: false, fallbackImmediately: false, message: message)
    }
    if message.contains("暂不支持原生视频直连") {
      return DesktopScreenFailure(code: Code.rtcUnsupportedFallback, recoverable: true, fallbackImmediately: true, message: message)
    }
    if message.contains("硬件解码") || message.contains("硬件像素格式") {
      return DesktopScreenFailure(code: Code.decoderUnsupported, recoverable: true, fallbackImmediately: true, message: message)
    }
    if message.contains("原生屏幕组件不可用") || message.contains("Metal") {
      return DesktopScreenFailure(code: Code.nativeUnavailable, recoverable: true, fallbackImmediately: true, message: message)
    }
    if message.contains("权限") || message.contains("录制屏幕") || message.contains("录屏") {
      return DesktopScreenFailure(code: Code.permissionDenied, recoverable: false, fallbackImmediately: false, message: message)
    }
    if message.contains("更新 LinkShell") {
      return DesktopScreenFailure(code: Code.hostOutdated, recoverable: false, fallbackImmediately: false, message: message)
    }
    if message.contains("不支持") || message.contains("不可用") {
      return DesktopScreenFailure(code: Code.unknown, recoverable: false, fallbackImmediately: false, message: message)
    }
    if message.contains("超时") {
      return DesktopScreenFailure(code: Code.transportTimeout, recoverable: true, fallbackImmediately: false, message: message)
    }
    if message.contains("直连") || message.contains("网络") || message.contains("无法建立") || message.contains("中断") || message.contains("断开") {
      return DesktopScreenFailure(code: Code.transportDisconnected, recoverable: true, fallbackImmediately: false, message: message)
    }
    return DesktopScreenFailure(code: Code.unknown, recoverable: true, fallbackImmediately: false, message: message)
  }
}

/// Non-AppKit relay for background Mach/pipe/process callbacks so `NativeScreen` and its
/// `NSView` hierarchy are never retained or deallocated off the main thread during rapid switching.
private final class NativeScreenRelay {
  private let lock = NSLock()
  private var closed = false
  private var lastFrameToken: UInt64 = 0
  private var wantedSmooth: Bool
  private var frameSink: DesktopScreenFrameSink?
  private weak var screen: NativeScreen?

  init(screen: NativeScreen, frameSink: DesktopScreenFrameSink, smooth: Bool) {
    self.screen = screen
    self.frameSink = frameSink
    self.wantedSmooth = smooth
  }

  func setSmooth(_ value: Bool) {
    lock.lock()
    wantedSmooth = value
    lock.unlock()
  }

  func close() {
    lock.lock()
    closed = true
    frameSink = nil
    screen = nil
    lock.unlock()
  }

  func receiveFrame(_ shared: IOSurface?, token: UInt64, metadata: Data, release: @escaping () -> Void) {
    lock.lock()
    let accepted = !closed && token > lastFrameToken
    if accepted { lastFrameToken = token }
    let smooth = wantedSmooth
    let sink = accepted ? frameSink : nil
    lock.unlock()
    // Decoder and release callbacks can send concurrently; never present an older arrival.
    guard accepted, let sink, let shared,
          let picture = DesktopScreenFrame.importSurface(shared, metadata: metadata, release: release) else {
      release()
      return
    }
    // Thread-safe mailbox: never schedule frames on the Electron/AppKit main thread.
    // On macOS 14+, both paths present through `CAMetalDisplayLink` (`preferredFrameLatency = 1`,
    // triple-buffered) for locked ProMotion 120/144 Hz cadence without WindowServer judder.
    if !smooth {
      sink.receiveImmediate(picture)
    } else {
      sink.receive(picture)
    }
  }

  func dispatchEvent(_ value: [String: Any]) {
    lock.lock()
    let isClosed = closed
    lock.unlock()
    guard !isClosed else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.lock.lock()
      let target = self.closed ? nil : self.screen
      self.lock.unlock()
      target?.handleMainEvent(value)
    }
  }

  func dispatchFailure(_ failure: DesktopScreenFailure) {
    lock.lock()
    let isClosed = closed
    lock.unlock()
    guard !isClosed else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.lock.lock()
      let target = self.closed ? nil : self.screen
      self.lock.unlock()
      target?.fail(failure)
    }
  }
}

/// Keeps a single pre-spawned `--desktop-media` standby child warm with `WebRTC.framework` and
/// SSL/VideoToolbox already initialized so opening or switching remote screens avoids cold dyld lag.
final class WarmDesktopMedia {
  struct Standby {
    let helper: String
    let process: Process
    let input: Pipe
    let output: Pipe
  }

  private static let lock = NSLock()
  private static var standby: Standby?
  private static var shuttingDown = false
  private static var terminateObserverInstalled = false

  private static func installTerminateObserverIfNeeded() {
    guard !terminateObserverInstalled else { return }
    terminateObserverInstalled = true
    DispatchQueue.main.async {
      NotificationCenter.default.addObserver(
        forName: NSApplication.willTerminateNotification,
        object: nil,
        queue: .main
      ) { _ in
        WarmDesktopMedia.shutdown()
      }
    }
  }

  static func warm(helper: String) {
    guard FileManager.default.isExecutableFile(atPath: helper) else { return }
    lock.lock()
    if shuttingDown { lock.unlock(); return }
    if let existing = standby, existing.helper == helper, existing.process.isRunning {
      lock.unlock()
      return
    }
    let old = standby
    standby = nil
    installTerminateObserverIfNeeded()
    lock.unlock()

    if let old { terminate(old) }

    let process = Process()
    let input = Pipe()
    let output = Pipe()
    process.executableURL = URL(fileURLWithPath: helper)
    process.arguments = ["--desktop-media"]
    process.standardInput = input
    process.standardOutput = output
    process.standardError = FileHandle.standardError
    process.terminationHandler = { [weak process] _ in
      lock.lock()
      if let current = standby, current.process === process {
        standby = nil
      }
      lock.unlock()
    }
    do {
      try process.run()
      try? input.fileHandleForReading.close()
      try? output.fileHandleForWriting.close()
      let created = Standby(helper: helper, process: process, input: input, output: output)
      lock.lock()
      if shuttingDown || standby != nil {
        lock.unlock()
        terminate(created)
      } else {
        standby = created
        lock.unlock()
      }
    } catch {
      try? input.fileHandleForReading.close()
      try? input.fileHandleForWriting.close()
      try? output.fileHandleForReading.close()
      try? output.fileHandleForWriting.close()
    }
  }

  static func claim(helper: String) -> Standby? {
    lock.lock()
    guard let existing = standby, existing.helper == helper, existing.process.isRunning else {
      lock.unlock()
      return nil
    }
    standby = nil
    lock.unlock()
    existing.process.terminationHandler = nil
    return existing
  }

  /// Releases any idle standby process when stopping a screen view WITHOUT permanently latching
  /// `shuttingDown = true`, so later `screenWarm` / `screenStart` calls still warm cleanly.
  static func clearStandby() {
    lock.lock()
    let old = standby
    standby = nil
    lock.unlock()
    if let old { terminate(old) }
  }

  static func shutdown() {
    lock.lock()
    shuttingDown = true
    let old = standby
    standby = nil
    lock.unlock()
    if let old { terminate(old) }
  }

  private static func terminate(_ item: Standby) {
    try? item.input.fileHandleForWriting.close()
    try? item.output.fileHandleForReading.close()
    terminateProcessWithEscalation(item.process)
  }
}

/// Sends SIGTERM to a fallback `--desktop-media` child process and escalates to SIGKILL after
/// `timeoutMs` on a utility queue if the WebRTC child fails to exit promptly.
private func terminateProcessWithEscalation(_ proc: Process, timeoutMs: Int = 500) {
  // Clear once on caller thread; never mutate Foundation's non-thread-safe terminationHandler off-thread.
  proc.terminationHandler = nil
  guard proc.isRunning else { return }
  let pid = proc.processIdentifier
  proc.terminate()
  DispatchQueue.global(qos: .utility).async {
    let deadline = DispatchTime.now() + .milliseconds(timeoutMs)
    while proc.isRunning && DispatchTime.now() < deadline {
      Thread.sleep(forTimeInterval: 0.025)
    }
    if proc.isRunning, pid > 0 {
      _ = Darwin.kill(pid, SIGKILL)
    }
  }
}

/// A real NSView in Electron's window, not a floating window or Chromium video surface.
/// Primary path: single-process in-Electron `NativeDirectReceiver` (Rust UDP + VideoToolbox +
/// Metal `DesktopScreenFrameSink` + `ScreenAudioPlayer`) with ZERO `--desktop-media` child process
/// and ZERO Mach IPC. Falls back lazily to `--desktop-media` WebRTC only for legacy hosts or
/// TURN-only networks.
final class NativeScreen: NSObject {
  private enum TransportMode {
    /// Waiting for the host's first signaling frame (`native.offer` vs legacy `rtc.*`).
    case probing
    /// Active single-process Rust UDP + VideoToolbox + Metal path.
    case nativeDirect
    /// Lazily spawned `--desktop-media` WebRTC + Mach IOSurface fallback path.
    case webrtcFallback
  }

  static var current: NativeScreen?
  static var desiredSystemShortcutCapture = false
  let id: String
  private let helperPath: String
  private let preferH264: Bool
  private weak var host: NSView?
  private let clip = DesktopScreenClipView(frame: .zero)
  private let surface: DesktopScreenSurface
  private let shortcutCapture = SystemShortcutCapture(physicalKeys: false, forwardsModifiers: false)
  private let callback: Callback

  // Single-process native UDP receiver + audio player (active in `.probing` and `.nativeDirect`)
  private var mode: TransportMode = .probing
  private var directReceiver: NativeDirectReceiver?
  private var audioPlayer: ScreenAudioPlayer?
  /// Non-`native` signals (`session`, `control`, `screen.configure`) cached in case WebRTC fallback activates.
  private var fallbackSignalLog: [[String: Any]] = []

  // Lazy `--desktop-media` WebRTC fallback resources (nil until `.webrtcFallback`)
  private var port: DesktopFramePort?
  private var process: Process?
  private var input: Pipe?
  private var output: Pipe?
  private var pipe: DesktopMediaPipe?
  private var relay: NativeScreenRelay?

  private var closed = false
  private var ready = false
  private var pending: [[String: Any]] = []
  private var rect: CGRect
  private var holes: [DesktopScreenHole]
  private var overlayOpen: Bool
  private var visible = true
  private var lastSentVisible: Bool?
  private var fullScreen = false
  private var fullScreenOverlay: DesktopFullScreenOverlay?
  private var wantedControl = false
  private var wantedAudioMuted = true
  private var wantedSmooth: Bool
  private var systemShortcutCaptureEnabled: Bool
  private var startup: DispatchWorkItem?

  init(
    host: NSView,
    helper: String,
    id: String,
    rect: CGRect,
    holes: [DesktopScreenHole] = [],
    overlayOpen: Bool = false,
    smooth: Bool = true,
    preferH264: Bool = false,
    fullScreen: Bool = false,
    audioMuted: Bool = false,
    systemShortcutCapture: Bool = NativeScreen.desiredSystemShortcutCapture,
    callback: Callback
  ) throws {
    self.helperPath = helper
    self.preferH264 = preferH264
    self.host = host
    self.id = id
    self.rect = rect
    self.holes = holes
    self.overlayOpen = overlayOpen
    self.wantedSmooth = smooth
    self.wantedAudioMuted = audioMuted
    self.fullScreen = fullScreen
    self.systemShortcutCaptureEnabled = systemShortcutCapture
    self.callback = callback
    self.surface = DesktopScreenSurface(frame: .zero, smooth: smooth)
    super.init()

    surface.fullScreen = fullScreen
    clip.overlayOpen = overlayOpen
    clip.addSubview(surface)
    host.addSubview(clip, positioned: .above, relativeTo: nil)

    // Wire in-process native direct receiver & audio player immediately (0 ms startup, zero child process).
    let receiver = NativeDirectReceiver(
      frameSink: surface.frameSink,
      smooth: smooth,
      preferH264: preferH264,
      audioMuted: audioMuted
    )
    let player = ScreenAudioPlayer(muted: audioMuted)
    self.directReceiver = receiver
    self.audioPlayer = player

    receiver.onSignal = { [weak self] message in
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed, self.mode != .webrtcFallback else { return }
        self.callback.call(["id": self.id, "type": "signal", "message": message])
      }
    }
    receiver.onStatus = { [weak self] status in
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed, self.mode != .webrtcFallback else { return }
        self.callback.call(["id": self.id, "type": "status", "status": status])
      }
    }
    receiver.onCursor = { [weak self] cursor in
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed, self.mode != .webrtcFallback else { return }
        self.surface.updateCursor(cursor)
      }
    }
    receiver.onControlChanged = { [weak self] enabled, physicalKeys in
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed, self.mode != .webrtcFallback else { return }
        self.surface.controlEnabled = enabled
        self.surface.physicalKeys = physicalKeys
        self.shortcutCapture.physicalKeys = physicalKeys
        self.syncSystemShortcutCapture()
      }
    }
    receiver.onAudioPacket = { [weak player] packet in
      player?.enqueue(packet)
    }
    receiver.onLiveAiAudioPacket = { [weak player] packet in
      player?.enqueueLiveAi(packet)
    }
    receiver.onLiveAudioFlush = { [weak player] epoch in
      player?.flushLiveAi(audioEpoch: epoch)
    }
    receiver.onLiveOverlay = { [weak self] msg in
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed, self.mode != .webrtcFallback else { return }
        self.surface.updateLiveOverlay(msg)
      }
    }
    receiver.onLiveVoiceHint = { [weak self] msg in
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed, self.mode != .webrtcFallback else { return }
        self.callback.call(["id": self.id, "type": "status", "status": ["liveVoice": msg]])
      }
    }
    player.onLiveMicPacket = { [weak self] packet in
      self?.directReceiver?.sendLiveMicPacket(packet)
    }
    receiver.onWarmFallbackNeeded = { [helperPath] in
      DispatchQueue.global(qos: .utility).async {
        WarmDesktopMedia.warm(helper: helperPath)
      }
    }
    receiver.onFallbackToWebRTC = { [weak self] reason in
      DispatchQueue.main.async { [weak self] in
        self?.activateWebRtcFallback(notifyHost: true, reason: reason, initialSignal: nil)
      }
    }
    receiver.onTerminalError = { [weak self] errPayload in
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed else { return }
        self.fail(DesktopScreenFailure.fromIpcError(errPayload))
      }
    }

    surface.onMove = { [weak self] x, y, replaceable in
      guard let self, !self.closed else { return }
      if self.mode == .webrtcFallback {
        guard self.ready else { return }
        self.pipe?.sendMove(x: x, y: y, replaceable: replaceable)
      } else {
        self.directReceiver?.sendPointerMove(x: x, y: y, replaceable: replaceable)
      }
    }
    surface.onInput = { [weak self] message, replaceable in
      guard let self, !self.closed else { return }
      if self.mode == .webrtcFallback {
        guard self.ready else { return }
        self.pipe?.send(["type": "input", "message": message, "replaceable": replaceable])
      } else {
        self.directReceiver?.sendInput(message, replaceable: replaceable)
      }
    }
    surface.onFirstFrame = { [weak self] in
      guard let self, self.mode == .webrtcFallback else { return }
      self.pipe?.send(["type": "presented"])
    }
    surface.onFailure = { [weak self] error in self?.fail(DesktopScreenFailure.fromSurfaceError(error)) }
    surface.onExitFullScreen = { [weak self] in
      guard let self, !self.closed else { return }
      self.callback.call(["id": self.id, "type": "status", "status": ["exitFullScreen": true]])
    }
    surface.onFocusChanged = { [weak self] _ in
      self?.syncSystemShortcutCapture()
    }
    surface.onLiveBargeIn = { [weak self] reason in
      guard let self, !self.closed else { return }
      self.audioPlayer?.flushLiveAi()
      self.directReceiver?.sendLiveBargeIn(reason: reason)
      self.callback.call(["id": self.id, "type": "status", "status": ["liveBargeInReason": Int(reason)]])
    }
    shortcutCapture.onInput = { [weak self] message in
      guard let self, !self.closed else { return }
      if self.mode == .webrtcFallback {
        guard self.ready else { return }
        self.pipe?.send(["type": "input", "message": message, "replaceable": false])
      } else {
        self.directReceiver?.sendInput(message, replaceable: false)
      }
    }
    shortcutCapture.onReleaseAll = { [weak self] in
      guard let self, !self.closed else { return }
      self.surface.releaseHeldInputs()
    }
    shortcutCapture.isComposingText = { [weak surface] in
      surface?.hasMarkedText() == true
    }
    shortcutCapture.syncModifierFlags = { [weak surface] flags in
      surface?.syncPhysicalModifiers(flags)
    }

    layout()
    // The rate this Mac can show, as the phone works out its own: frames beyond it would be
    // encoded and sent only to be dropped here, bits taken from every frame that is shown.
    for name in [NSWindow.didChangeScreenNotification, ProcessInfo.thermalStateDidChangeNotification, Notification.Name.NSProcessInfoPowerStateDidChange] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.reportDisplayRate() })
    }
    for name in [
      NSApplication.didBecomeActiveNotification,
      NSApplication.didResignActiveNotification,
      NSApplication.didHideNotification,
      NSApplication.didUnhideNotification,
      NSWindow.didBecomeKeyNotification,
      NSWindow.didResignKeyNotification,
    ] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        self?.syncSystemShortcutCapture()
      })
    }
    reportDisplayRate()
    syncSystemShortcutCapture()
  }

  /// Transitions seamlessly from single-process native UDP to the `--desktop-media` WebRTC
  /// child process (reusing the same Metal `DesktopScreenSurface` and `/stream` WebSocket).
  private func activateWebRtcFallback(notifyHost: Bool, reason: String?, initialSignal: [String: Any]?) {
    guard !closed, mode != .webrtcFallback else { return }
    mode = .webrtcFallback
    directReceiver?.stop()
    directReceiver = nil
    audioPlayer?.stop()
    audioPlayer = nil

    if notifyHost {
      var msg: [String: Any] = ["t": "native.fallback"]
      if let reason, !reason.isEmpty { msg["reason"] = reason }
      callback.call(["id": id, "type": "signal", "message": msg])
    }

    guard let createdPort = DesktopFramePort(receiver: true) else {
      fail(DesktopScreenFailure(
        code: DesktopScreenFailure.Code.nativeUnavailable,
        recoverable: true,
        fallbackImmediately: true,
        message: "无法创建原生画面通道"
      ))
      return
    }
    self.port = createdPort
    let rawClaimed = WarmDesktopMedia.claim(helper: helperPath)
    let claimed = (rawClaimed?.process.isRunning == true) ? rawClaimed : nil
    let proc = claimed?.process ?? Process()
    let inPipe = claimed?.input ?? Pipe()
    let outPipe = claimed?.output ?? Pipe()
    let mediaPipe = DesktopMediaPipe(output: inPipe.fileHandleForWriting)
    let frameRelay = NativeScreenRelay(screen: self, frameSink: surface.frameSink, smooth: wantedSmooth)

    self.process = proc
    self.input = inPipe
    self.output = outPipe
    self.pipe = mediaPipe
    self.relay = frameRelay

    // Queue cached session/control signals plus the triggering `rtc` message for delivery on `ready`.
    for cached in fallbackSignalLog {
      if pending.count < 128 { pending.append(["type": "signal", "message": cached]) }
    }
    fallbackSignalLog.removeAll()
    if let initialSignal, pending.count < 128 {
      pending.append(["type": "signal", "message": initialSignal])
    }

    proc.terminationHandler = { [weak frameRelay] _ in
      frameRelay?.dispatchFailure(DesktopScreenFailure(
        code: DesktopScreenFailure.Code.transportDisconnected,
        recoverable: true,
        fallbackImmediately: false,
        message: "原生画面进程已退出，请重新连接"
      ))
    }

    do {
      if claimed == nil {
        proc.executableURL = URL(fileURLWithPath: helperPath)
        proc.arguments = ["--desktop-media"]
        proc.standardInput = inPipe
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.standardError
        try proc.run()
        // Close the parent's duplicate child ends so EOF reflects actual child termination.
        try? inPipe.fileHandleForReading.close()
        try? outPipe.fileHandleForWriting.close()
      }
      createdPort.receive(child: proc.processIdentifier) { [weak frameRelay, mediaPipe] shared, token, metadata in
        guard let frameRelay else { mediaPipe.sendRelease(token); return }
        frameRelay.receiveFrame(shared, token: token, metadata: metadata) { mediaPipe.sendRelease(token) }
      }
      DesktopMediaPipe.read(outPipe.fileHandleForReading, each: { [weak frameRelay] in frameRelay?.dispatchEvent($0) }, end: { [weak frameRelay] in
        frameRelay?.dispatchFailure(DesktopScreenFailure(
          code: DesktopScreenFailure.Code.transportDisconnected,
          recoverable: true,
          fallbackImmediately: false,
          message: "原生画面连接已关闭，请重新连接"
        ))
      })
      mediaPipe.send([
        "type": "start",
        "port": createdPort.name,
        "smooth": wantedSmooth,
        "preferH264": preferH264,
        "audioMuted": wantedAudioMuted,
      ])
    } catch {
      fail(DesktopScreenFailure(
        code: DesktopScreenFailure.Code.nativeUnavailable,
        recoverable: true,
        fallbackImmediately: true,
        message: error.localizedDescription
      ))
      return
    }

    let timeout = DispatchWorkItem { [weak self] in
      self?.fail(DesktopScreenFailure(
        code: DesktopScreenFailure.Code.transportTimeout,
        recoverable: true,
        fallbackImmediately: false,
        message: "原生画面进程未就绪，请重新连接"
      ))
    }
    startup = timeout
    DispatchQueue.main.asyncAfter(deadline: .now() + 10, execute: timeout)
  }

  deinit {
    relay?.close()
    directReceiver?.stop()
    audioPlayer?.stop()
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers.removeAll()
    shortcutCapture.teardown()
  }

  private var observers: [NSObjectProtocol] = []
  private var reportedRate: Int?
  private func reportDisplayRate() {
    guard !closed else { return }
    let screen = host?.window?.screen ?? NSScreen.main
    let refresh = screen?.maximumFramesPerSecond ?? 60
    let constrained = ProcessInfo.processInfo.isLowPowerModeEnabled
      || [.serious, .critical].contains(ProcessInfo.processInfo.thermalState)
    let rate = constrained ? min(refresh, 60) : refresh
    guard rate != reportedRate else { return }
    reportedRate = rate
    callback.call(["id": id, "type": "status", "status": ["displayFps": rate]])
  }

  fileprivate func handleMainEvent(_ value: [String: Any]) {
    guard !closed, mode == .webrtcFallback else { return }
    switch value["type"] as? String {
    case "ready":
      ready = true; startup?.cancel(); startup = nil
      let showing = visible && !clip.isHidden
      lastSentVisible = showing
      pipe?.send(["type": "visible", "enabled": showing])
      pipe?.send(["type": "control", "enabled": wantedControl])
      pipe?.send(["type": "pacing", "smooth": wantedSmooth])
      for message in pending { pipe?.send(message) }
      pending.removeAll()
    case "surfaceControl":
      surface.controlEnabled = value["enabled"] as? Bool == true
      syncSystemShortcutCapture()
    case "surfaceKeys":
      surface.physicalKeys = value["enabled"] as? Bool == true
      shortcutCapture.physicalKeys = surface.physicalKeys
    case "cursor": if let cursor = value["message"] as? [String: Any] { surface.updateCursor(cursor) }
    case "error": fail(DesktopScreenFailure.fromIpcError(value))
    case "signal", "status": callback.call(value.merging(["id": id]) { _, new in new })
    default: break
    }
  }

  func message(_ value: [String: Any]) {
    guard !closed, value["id"] as? String == id else { return }
    switch value["type"] as? String {
    case "stop": stop()
    case "layout":
      var changed = false
      if let rect = DesktopScreenBridge.rect(value["rect"]) {
        self.rect = rect
        changed = true
      }
      if let holes = DesktopScreenBridge.holes(value["holes"]) {
        self.holes = holes
        changed = true
      }
      if let open = DesktopScreenBridge.boolean(value["overlayOpen"]) {
        if !self.overlayOpen && open {
          surface.releaseHeldInputs()
        }
        self.overlayOpen = open
        clip.overlayOpen = open
        changed = true
      }
      if changed { layout() }
    case "fullscreen":
      if let enabled = DesktopScreenBridge.boolean(value["enabled"]) {
        fullScreen = enabled
        surface.fullScreen = enabled
        MainActor.assumeIsolated { syncFullScreenOverlay() }
      }
    case "control":
      if let enabled = DesktopScreenBridge.boolean(value["enabled"]) {
        wantedControl = enabled
        MainActor.assumeIsolated { fullScreenOverlay?.updateState(control: wantedControl, audioMuted: wantedAudioMuted) }
        if mode == .webrtcFallback {
          if ready { pipe?.send(["type": "control", "enabled": enabled]) }
        } else {
          directReceiver?.setControl(enabled)
        }
      }
    case "pacing":
      if let smooth = DesktopScreenBridge.boolean(value["smooth"]) {
        wantedSmooth = smooth
        relay?.setSmooth(smooth)
        surface.setSmooth(smooth)
        if mode == .webrtcFallback {
          if ready { pipe?.send(["type": "pacing", "smooth": smooth]) }
        } else {
          directReceiver?.setSmooth(smooth)
        }
      }
    case "systemShortcutCapture":
      if let enabled = DesktopScreenBridge.boolean(value["enabled"]) {
        NativeScreen.desiredSystemShortcutCapture = enabled
        _ = setSystemShortcutCapture(enabled)
      }
    case "mute", "audio":
      if let muted = DesktopScreenBridge.boolean(value["muted"]) {
        wantedAudioMuted = muted
      } else if let enabled = DesktopScreenBridge.boolean(value["enabled"]) {
        wantedAudioMuted = !enabled
      }
      MainActor.assumeIsolated { fullScreenOverlay?.updateState(control: wantedControl, audioMuted: wantedAudioMuted) }
      if mode == .webrtcFallback {
        if ready { pipe?.send(value) }
        else if pending.count < 128 { pending.append(value) }
      } else {
        audioPlayer?.setMuted(wantedAudioMuted)
        directReceiver?.setAudioMuted(wantedAudioMuted)
      }
    case "signal":
      guard let message = value["message"] as? [String: Any], DesktopMediaIPC.data(message) != nil else { return }
      if mode == .webrtcFallback {
        let command: [String: Any] = ["type": "signal", "message": message]
        if ready { pipe?.send(command) }
        else if pending.count < 128 { pending.append(command) }
        else {
          fail(DesktopScreenFailure(
            code: DesktopScreenFailure.Code.negotiationFailed,
            recoverable: true,
            fallbackImmediately: false,
            message: "原生画面协商队列已满，请重新连接"
          ))
        }
        return
      }
      // Legacy host or WebRTC-only stream sent `rtc.*` directly without `native.offer`: switch cleanly.
      if message["rtc"] != nil {
        activateWebRtcFallback(notifyHost: false, reason: nil, initialSignal: message)
        return
      }
      if let native = message["native"] as? [String: Any], (native["t"] as? String) == "offer" {
        mode = .nativeDirect
      } else if message["native"] == nil,
                message["session"] != nil || message["control"] != nil || message["audio"] != nil || (message["t"] as? String) == "screen.configure" {
        if fallbackSignalLog.count >= 64 {
          fallbackSignalLog.removeFirst()
        }
        fallbackSignalLog.append(message)
      }
      directReceiver?.receiveSignal(message)
    case "live.overlay":
      if let payload = value["payload"] as? [String: Any] {
        surface.updateLiveOverlay(payload)
      } else {
        surface.updateLiveOverlay(value)
      }
    case "live.mode":
      let active = (value["mode"] as? String) == "copilot" && (value["active"] as? Bool ?? true)
      surface.liveCopilotActive = active
      if !active && (value["active"] as? Bool == false) {
        surface.clearLiveOverlay()
      }
    case "live.voice":
      let enabled = DesktopScreenBridge.boolean(value["enabled"]) == true
      let mode = (value["mode"] as? String) ?? "handsfree"
      let talking = DesktopScreenBridge.boolean(value["talking"]) ?? true
      audioPlayer?.setLiveVoice(enabled: enabled, mode: mode, talking: talking)
    case "live.bargeIn":
      let reason = UInt8(clamping: (value["reason"] as? NSNumber)?.intValue ?? Int(NativeLiveBargeInReason.emergencyStop.rawValue))
      audioPlayer?.flushLiveAi()
      surface.clearLiveOverlay()
      directReceiver?.sendLiveBargeIn(reason: reason)
    default: break
    }
  }

  @discardableResult
  func setSystemShortcutCapture(_ enabled: Bool) -> Bool {
    guard !closed else { return false }
    systemShortcutCaptureEnabled = enabled
    return syncSystemShortcutCapture()
  }

  @discardableResult
  private func syncSystemShortcutCapture() -> Bool {
    guard !closed else {
      shortcutCapture.teardown()
      return false
    }
    shortcutCapture.physicalKeys = surface.physicalKeys
    let windowIsKey = host?.window?.isKeyWindow == true
    let appIsActive = NSApp.map { $0.isActive && !$0.isHidden } ?? false
    let surfaceActive = visible && !clip.isHidden && !overlayOpen && surface.controlEnabled && !closed
    let surfaceFocused = surface.hasControlFocus
    return shortcutCapture.updateState(
      enabled: systemShortcutCaptureEnabled,
      windowIsKey: windowIsKey,
      appIsActive: appIsActive,
      surfaceActive: surfaceActive,
      surfaceFocused: surfaceFocused
    )
  }

  func setVisible(_ visible: Bool) { self.visible = visible; layout() }
  private func layout() {
    guard !closed, let host else { return }
    let requested = CGRect(x: rect.minX, y: host.isFlipped ? rect.minY : host.bounds.height - rect.maxY, width: rect.width, height: rect.height)
    let clipped = requested.intersection(host.bounds)
    let showing = visible && !clipped.isEmpty && !clipped.isNull
    clip.isHidden = !showing
    surface.setActive(showing)
    if mode == .webrtcFallback {
      if ready, lastSentVisible != showing {
        lastSentVisible = showing
        pipe?.send(["type": "visible", "enabled": showing])
      }
    } else if lastSentVisible != showing {
      lastSentVisible = showing
      directReceiver?.setVisible(showing)
    }
    guard showing else {
      clip.applyCutouts([], in: host)
      MainActor.assumeIsolated { syncFullScreenOverlay() }
      syncSystemShortcutCapture()
      return
    }
    clip.frame = clipped
    clip.overlayOpen = overlayOpen
    clip.applyCutouts(holes, in: host)
    surface.frame = CGRect(x: requested.minX - clipped.minX,
      y: host.isFlipped ? requested.minY - clipped.minY : clipped.maxY - requested.maxY,
      width: requested.width, height: requested.height)
    MainActor.assumeIsolated {
      syncFullScreenOverlay()
      fullScreenOverlay?.layout()
    }
    syncSystemShortcutCapture()
  }
  @MainActor private func syncFullScreenOverlay() {
    let showing = fullScreen && visible && !clip.isHidden && !closed
    if showing {
      if fullScreenOverlay == nil {
        fullScreenOverlay = DesktopFullScreenOverlay(
          onExit: { [weak self] in
            guard let self, !self.closed else { return }
            self.callback.call(["id": self.id, "type": "status", "status": ["exitFullScreen": true]])
          },
          onAction: { [weak self] action in
            guard let self, !self.closed else { return }
            self.callback.call(["id": self.id, "type": "status", "status": ["hudAction": action]])
          }
        )
      }
      fullScreenOverlay?.updateState(control: wantedControl, audioMuted: wantedAudioMuted)
      fullScreenOverlay?.attach(to: clip)
    } else {
      fullScreenOverlay?.detach()
      fullScreenOverlay = nil
    }
  }
  fileprivate func fail(_ failure: DesktopScreenFailure) {
    guard !closed else { return }
    callback.call(failure.ipcEvent(id: id))
    stop()
  }
  func stop() {
    guard !closed else { return }
    closed = true
    relay?.close()
    relay = nil
    directReceiver?.stop()
    directReceiver = nil
    audioPlayer?.stop()
    audioPlayer = nil
    fallbackSignalLog.removeAll()
    startup?.cancel(); startup = nil
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers.removeAll()
    shortcutCapture.teardown()
    shortcutCapture.onInput = nil
    shortcutCapture.onReleaseAll = nil
    shortcutCapture.isComposingText = nil
    shortcutCapture.syncModifierFlags = nil
    MainActor.assumeIsolated {
      fullScreenOverlay?.detach()
      fullScreenOverlay = nil
    }
    surface.stop(); clip.removeFromSuperview()
    pending.removeAll(); ready = false
    pipe?.send(["type": "stop"]); pipe?.close()
    pipe = nil
    port?.stop()
    port = nil
    try? input?.fileHandleForWriting.close()
    try? output?.fileHandleForReading.close()
    input = nil
    output = nil
    if let proc = process {
      terminateProcessWithEscalation(proc)
    }
    process = nil
    callback.release()
    if NativeScreen.current === self { NativeScreen.current = nil }
  }
}
