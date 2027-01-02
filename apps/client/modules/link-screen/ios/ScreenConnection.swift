import CoreVideo
import Foundation
import Network
import QuartzCore

/// Signalling uses the existing authenticated, encrypted loopback forwarder (`/stream`).
/// Encrypted video, compact binary input, cursor updates, screen audio, and virtual mic packets
/// travel directly over LinkShell's Rust UDP + RFC 5766 TURN transport (`LinkShellTransport`).
final class ScreenConnection {
  var onMessage: (([String: Any]) -> Void)?
  var onLiveOverlayMessage: (([String: Any]) -> Void)?
  var onLiveVoiceMessage: (([String: Any]) -> Void)?
  var onLiveAudioFlush: ((Int) -> Void)?
  var onReceiving: (() -> Void)?
  var onFailure: ((String) -> Void)?
  var onStats: (([String: Any]) -> Void)?
  var onAudioAvailable: ((Bool) -> Void)?
  var onMicAvailable: ((Bool) -> Void)?
  var onMicStatus: (([String: Any]) -> Void)?
  var onMicLevel: ((Double) -> Void)?
  var onMicPermissionDenied: (() -> Void)?
  var onMicDisabled: (() -> Void)?
  var onPathChanged: ((NativeScreenPath, Bool) -> Void)?

  private let audioPlayer: ScreenAudioPlayer
  private var audioEnabled: Bool
  private var audioAvailable = false
  private var audioSyncPending = false
  private var micEnabled = false
  private var micMode = "handsfree"
  private var micTalking = false
  private var micAutoSwitch = true
  private var micAvailable = false
  private var micSyncPending = false
  private var micHostInstalled = false
  private var liveVoiceEnabled = false
  private var liveVoiceMode = "handsfree"
  private var liveVoiceTalking = false

  private let queue = DispatchQueue(label: "linkshell.screen.connection", qos: .userInteractive)
  private let decodeQueue = DispatchQueue(label: "linkshell.screen.decode", qos: .userInteractive)
  private let renderer: ScreenMetalView
  private let metrics: ScreenMetrics
  private let decoder = NativeVideoDecoderIOS()
  private let url: URL
  private var maxFps: Int
  private var session = ScreenSessionState()
  private var pendingConfiguration: [String: Any]?
  private var socket: NWConnection?
  private var transport: NativeTransportSessionIOS?
  private var iceConfig = NativeIceConfig()
  private var receivedNativeConfig = false
  private var answerSent = false
  private var pendingRemoteCandidates = NativeRemoteCandidateQueue()
  private var pathTracker = NativePathRelayTracker()
  private var localIsLan = false
  private var localRelayed = false
  private var remoteRelayed = false
  private var lastReportedPath: NativeScreenPath?
  private var lastReportedRelayed: Bool?

  private let decodeMailboxLock = NSLock()
  private var decodeMailbox = NativeDecodeMailbox<(data: Data, session: NativeTransportSessionIOS?)>()
  private var decodePaused = false

  private let telemetryLock = NSLock()
  private var decodedFramesTotal: UInt64 = 0
  private var lastDecodedWidth = 0
  private var lastDecodedHeight = 0
  private var lastDecodedCodec: NativeVideoCodec = .h264
  private var lastDecodedChroma: NativeChromaMode = .yuv420

  private var closed = false
  private var connected = false
  private var trusted = false
  private var controlRequested = false
  private var controlMessage: [String: Any] = ["t": "control"]
  private var ready = false
  private var lastHardwareActivityAt = -Double.infinity
  private var lastCursorSeq: UInt32 = 0
  private var lastPointerX: Double = 0.5
  private var lastPointerY: Double = 0.5
  private var hasLastPointer = false
  private var scrollAccumDx: Double = 0
  private var scrollAccumDy: Double = 0
  private var scrollAccumMods: UInt8 = 0
  private var lastScrollPointerSentAt: Double = -10
  private var scrollFlushTimer: DispatchSourceTimer?

  private var timer: DispatchSourceTimer?
  private var startedAt = CACurrentMediaTime()
  private var previousAt = CACurrentMediaTime()
  private var previousDecodedFrames: UInt64 = 0
  private var senderStats: [String: Any] = [:]
  private var disconnectedAt: Double?
  private var receivedPicture = false
  private var diagnosing = false
  private var configuredFastRelay = false

  init?(url: String, maxFps: Int, renderer: ScreenMetalView, metrics: ScreenMetrics, audio: Bool = false) {
    guard var target = URLComponents(string: url), target.scheme == "http", target.host == "127.0.0.1", target.port != nil else { return nil }
    NativeVideoDecoderIOS.warmCapabilities()
    target.scheme = "ws"
    target.path = "/stream"
    target.fragment = nil
    let filtered = (target.queryItems ?? []).filter {
      !["video", "transport", "maxFps", "diagnostics", "codec", "chroma", "turn", "audio"].contains($0.name)
    }
    var queryItems = filtered + [
      URLQueryItem(name: "video", value: "1"),
      URLQueryItem(name: "transport", value: "native"),
      URLQueryItem(name: "maxFps", value: String(maxFps)),
      URLQueryItem(name: "diagnostics", value: metrics.enabled ? "1" : "0"),
      URLQueryItem(name: "audio", value: audio ? "1" : "0"),
      URLQueryItem(name: "turn", value: "1"),
      URLQueryItem(name: "chroma", value: "auto"),
    ]
    if NativeVideoDecoderIOS.supportsHardwareHevc {
      queryItems.append(URLQueryItem(name: "codec", value: "hevc"))
    }
    target.queryItems = queryItems
    guard let address = target.url else { return nil }

    self.url = address
    self.maxFps = maxFps
    self.renderer = renderer
    self.metrics = metrics
    self.audioEnabled = audio
    self.audioPlayer = ScreenAudioPlayer(muted: !audio)

    self.audioPlayer.onMicPacket = { [weak self] packet in
      self?.sendMicPacket(packet)
    }
    self.audioPlayer.onMicLevel = { [weak self] level in
      self?.onMicLevel?(level)
    }
    self.audioPlayer.onMicPermissionDenied = { [weak self] in
      self?.queue.async { [weak self] in
        guard let self, !self.closed else { return }
        self.micEnabled = false
        self.micTalking = false
        if self.ready { self.signal(["t": "mic", "enabled": false, "autoSwitch": self.micAutoSwitch]) }
        self.onMicPermissionDenied?()
      }
    }
  }

  func start() {
    queue.async { [weak self] in
      guard let self, !self.closed else { return }
      let options = NWProtocolWebSocket.Options()
      options.autoReplyPing = true
      options.maximumMessageSize = 512 * 1024
      let parameters = NWParameters.tcp
      parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
      parameters.preferNoProxies = true
      let socket = NWConnection(to: .url(self.url), using: parameters)
      self.socket = socket
      socket.stateUpdateHandler = { [weak self] state in
        guard let self, !self.closed else { return }
        switch state {
        case .ready:
          self.ready = true
          if self.controlRequested { self.signal(self.controlMessage) }
          if self.audioSyncPending {
            self.audioSyncPending = false
            self.signal(["t": "audio", "enabled": self.audioEnabled])
          }
          if self.micSyncPending {
            self.micSyncPending = false
            self.signal(["t": "mic", "enabled": self.micEnabled && self.session.active, "autoSwitch": self.micAutoSwitch])
          }
          self.flushConfiguration()
          self.receive()
        case .waiting(let error):
          // Fail fast if the local loopback forwarder closed instead of waiting 25s for patience timeout.
          if case .posix(.ECONNREFUSED) = error {
            self.fail(screenText(zh: "屏幕连接失败", en: "Screen connection failed", ja: "画面に接続できませんでした"))
          }
        case .failed:
          self.fail(screenText(zh: "屏幕连接失败", en: "Screen connection failed", ja: "画面に接続できませんでした"))
        default:
          break
        }
      }
      self.startedAt = CACurrentMediaTime()
      self.previousAt = self.startedAt
      socket.start(queue: self.queue)
      let timer = DispatchSource.makeTimerSource(queue: self.queue)
      timer.schedule(deadline: .now() + 1, repeating: 1)
      timer.setEventHandler { [weak self] in self?.report() }
      timer.resume()
      self.timer = timer
    }
  }

  func stop() { queue.async { self.close() } }
  func pictureArrived() { queue.async { self.receivedPicture = true } }
  func requestStats() { queue.async { self.report(requested: true) } }

  func setAudio(_ enabled: Bool) {
    queue.async {
      guard !self.closed else { return }
      let changed = self.audioEnabled != enabled
      self.audioEnabled = enabled
      self.audioPlayer.setMuted(!(enabled && self.session.active))
      if self.ready {
        if changed || self.audioSyncPending {
          self.audioSyncPending = false
          self.signal(["t": "audio", "enabled": enabled])
        }
      } else if changed {
        self.audioSyncPending = true
      }
    }
  }

  func setMic(enabled: Bool, mode: String, talking: Bool, autoSwitch: Bool) {
    queue.async {
      guard !self.closed else { return }
      let hostChanged = self.micEnabled != enabled || self.micAutoSwitch != autoSwitch
      self.micEnabled = enabled
      self.micMode = mode == "ptt" ? "ptt" : "handsfree"
      self.micTalking = talking
      self.micAutoSwitch = autoSwitch
      let activeLocal = enabled && self.session.active && self.micHostInstalled
      self.audioPlayer.setMic(enabled: activeLocal, mode: self.micMode, talking: talking)
      if hostChanged {
        if self.ready {
          self.micSyncPending = false
          self.signal(["t": "mic", "enabled": enabled && self.session.active, "autoSwitch": autoSwitch])
        } else {
          self.micSyncPending = true
        }
      }
    }
  }

  func installMic() {
    queue.async {
      guard !self.closed, self.ready else { return }
      self.signal(["t": "mic.install"])
    }
  }

  func setLiveVoice(enabled: Bool, mode: String, talking: Bool) {
    queue.async {
      guard !self.closed else { return }
      self.liveVoiceEnabled = enabled
      self.liveVoiceMode = mode == "ptt" ? "ptt" : "handsfree"
      self.liveVoiceTalking = talking
      self.audioPlayer.setLiveVoice(enabled: enabled && self.session.active, mode: self.liveVoiceMode, talking: talking)
    }
  }

  func flushLiveAiAudio() {
    audioPlayer.flushLiveAiAudio()
  }

  /// Sends ultra-low-latency compact binary `LIVE_BARGE_IN` (`kind = 10`, payload `[reason]`),
  /// bypassing stale input-generation filtering inside `transport-rs`.
  /// Only `emergencyStop` flushes local AI speech immediately; casual `touchOrMouse`/`keyboard`
  /// inputs defer audio flushing to Mac `InputArbiter` / Host (`live.audioFlush`) so tapping the
  /// screen while Dive is idle/speaking never cuts off Dive's voice unexpectedly.
  func sendLiveBargeIn(reason: UInt8) {
    if reason == LiveBargeInReason.emergencyStop.rawValue {
      audioPlayer.flushLiveAiAudio()
    }
    queue.async { [weak self] in
      guard let self, !self.closed, self.connected, let transport = self.transport else { return }
      transport.sendInputEvent(generation: 0, kind: NativeInputKind.liveBargeIn.rawValue, payload: Data([reason]))
    }
  }

  private func sendMicPacket(_ data: Data) {
    queue.async { [weak self] in
      guard let self, !self.closed, self.session.active, self.connected,
            let transport = self.transport else { return }
      if self.liveVoiceEnabled {
        transport.sendAudio(channel: LiveAudioChannel.liveMic.rawValue, data: data)
      } else if self.micEnabled {
        transport.sendAudio(channel: LiveAudioChannel.virtualMic.rawValue, data: data)
      } else {
        return
      }
      self.noteLocalActivityIfNeeded()
    }
  }

  func setActive(_ active: Bool) {
    queue.async {
      guard !self.closed, self.session.active != active else { return }
      self.session.setActive(active)
      self.audioPlayer.setMuted(!(active && self.audioEnabled))
      if !active && self.liveVoiceEnabled {
        self.audioPlayer.setLiveVoice(enabled: false, mode: self.liveVoiceMode, talking: false)
      } else if active && self.liveVoiceEnabled {
        self.audioPlayer.setLiveVoice(enabled: true, mode: self.liveVoiceMode, talking: self.liveVoiceTalking)
      }
      if !active && self.micEnabled {
        self.micEnabled = false
        self.micTalking = false
        self.audioPlayer.setMic(enabled: false, mode: self.micMode, talking: false)
        if self.ready { self.signal(["t": "mic", "enabled": false, "autoSwitch": self.micAutoSwitch]) }
        self.onMicDisabled?()
      }
      if !active {
        self.trusted = false
        self.controlRequested = false
        self.resetScrollAccumulator()
        self.sendReleaseAll()
        // Pause decode and release VideoToolbox BEFORE iOS revokes HW decoder on backgrounding.
        self.setDecodePaused(true)
        // This immediate native signal releases held input even before WebKit processes
        // its matching full configuration. The page owns the resume and its request ID.
        if self.session.supportsPause { self.signal(["t": "hidden"]) }
      } else {
        self.startedAt = CACurrentMediaTime()
        if let st = self.transport?.stats()?.state {
          switch st {
          case .failed:
            self.fail(screenText(zh: "视频直连已中断，请重新连接", en: "The video connection dropped. Reconnect", ja: "映像の直接接続が切れました。再接続してください"))
            return
          case .disconnected:
            self.disconnectedAt = CACurrentMediaTime()
          default:
            self.disconnectedAt = nil
          }
        } else {
          self.disconnectedAt = nil
        }
        self.setDecodePaused(false)
        if !self.flushConfiguration() {
          // Even when no `screen.configure` was pending (e.g. brief background switch or
          // non-configurable host), reset VT & transport recovery so the sender emits a fresh IDR.
          self.transport?.resetRecovery()
          self.requestDecoderReset()
        }
      }
    }
  }

  func configure(_ message: [String: Any], maxFps: Int) {
    queue.async {
      guard !self.closed else { return }
      switch self.session.prepareConfiguration(message, maxFps: maxFps) {
      case .ignored:
        return
      case .alreadyApplied(let applied):
        self.maxFps = applied["maxFps"] as? Int ?? maxFps
        self.pendingConfiguration = nil
        self.onMessage?(["session": applied])
      case .send(let configuration):
        self.maxFps = configuration["maxFps"] as? Int ?? maxFps
        self.pendingConfiguration = configuration
        self.flushConfiguration()
      }
    }
  }

  @discardableResult
  private func flushConfiguration() -> Bool {
    guard ready, session.supportsConfiguration, let configuration = pendingConfiguration,
          session.active || configuration["paused"] as? Bool == true else { return false }
    pendingConfiguration = nil
    resetScrollAccumulator()
    hasLastPointer = false
    sendReleaseAll()
    transport?.resetRecovery()
    let isResume = (configuration["paused"] as? Bool) == false
    if isResume && effectiveRelayed {
      transport?.reprobeDirect()
      signal(["t": "native.reprobe"])
    }
    requestDecoderReset()
    signal(configuration)
    return true
  }

  /// Someone uses the picture (the page says so, at most every 15 s): a relayed one is ended when no one does.
  func activity() {
    queue.async {
      guard !self.closed, self.ready, self.session.active else { return }
      self.signal(["t": "activity"])
    }
  }

  func clipboard(_ message: [String: Any]) {
    queue.async {
      guard !self.closed, self.ready, self.session.active else { return }
      guard let kind = message["t"] as? String, kind == "clipboard.read" || kind == "clipboard.write" else { return }
      self.signal(message)
    }
  }

  func privacy(_ message: [String: Any]) {
    queue.async {
      guard !self.closed, self.ready, self.session.active else { return }
      guard message["t"] as? String == "screen.privacy" else { return }
      self.signal(message)
    }
  }

  func requestControl(_ message: [String: Any] = ["t": "control"]) {
    queue.async {
      guard !self.closed, self.session.active, message["t"] as? String == "control" else { return }
      if self.controlRequested && self.controlMessage["screenGeneration"] as? Int == message["screenGeneration"] as? Int { return }
      self.controlRequested = true
      self.controlMessage = message
      if self.ready { self.signal(message) }
    }
  }

  func input(_ message: [String: Any], replaceable: Bool = false) {
    queue.async {
      guard !self.closed else { return }
      // `prompt` triggers the host's macOS Accessibility dialog over WebSocket signaling (must work
      // even before control is trusted or native UDP finishes connecting).
      if message["t"] as? String == "prompt" {
        if self.ready, self.session.active { self.signal(message) }
        return
      }
      guard self.session.acceptsInput(message), self.trusted else { return }
      self.sendInputOnQueue(message, replaceable: replaceable)
    }
  }

  /// Sends a native hardware-keyboard or indirect-pointer event stamped with the active display
  /// generation (and keeps relayed idle timers alive while interacting without a WebView text field).
  func hardwareInput(_ message: [String: Any], replaceable: Bool = false) {
    queue.async {
      guard !self.closed, self.session.allowsInput, self.trusted else { return }
      var payload = message
      if self.session.supportsConfiguration {
        guard let generation = self.session.currentGeneration else { return }
        payload["screenGeneration"] = generation
      }
      self.sendInputOnQueue(payload, replaceable: replaceable)
      self.noteLocalActivityIfNeeded()
    }
  }

  /// Keeps host TURN idle timers alive (at most every 15 s) while native hardware input or
  /// hands-free virtual mic packets are flowing without WebView touch events.
  private func noteLocalActivityIfNeeded() {
    let now = CACurrentMediaTime()
    if ready, now - lastHardwareActivityAt >= 15 {
      lastHardwareActivityAt = now
      signal(["t": "activity"])
    }
  }

  private var activeGenerationU32: UInt32 {
    UInt32(clamping: max(0, session.currentGeneration ?? 0))
  }

  private func sendInputOnQueue(_ message: [String: Any], replaceable: Bool) {
    guard connected, let transport = self.transport, let kind = message["t"] as? String else { return }
    let generation = activeGenerationU32

    if kind == "move",
       let x = (message["x"] as? NSNumber)?.doubleValue,
       let y = (message["y"] as? NSNumber)?.doubleValue,
       x.isFinite, y.isFinite {
      sendPointerWithPendingScroll(transport: transport, generation: generation, x: x, y: y, replaceable: replaceable)
      return
    }

    // Route continuous mid-stream scroll over lossy `CompactPointerState` (0.1 px sub-pixel
    // accumulation + 4 ms coalescing) so 120 Hz trackpad gestures never HoL-block clicks/keys.
    if kind == "scroll", replaceable,
       let dx = (message["dx"] as? NSNumber)?.doubleValue,
       let dy = (message["dy"] as? NSNumber)?.doubleValue,
       dx.isFinite, dy.isFinite {
      if let x = (message["x"] as? NSNumber)?.doubleValue,
         let y = (message["y"] as? NSNumber)?.doubleValue,
         x.isFinite, y.isFinite {
        lastPointerX = x
        lastPointerY = y
        hasLastPointer = true
      }
      if hasLastPointer {
        let mods = NativeCompactInput.encodeModifiers(message["m"] as? [String])
        enqueueContinuousScroll(transport: transport, generation: generation, dx: dx, dy: dy, mods: mods)
        return
      }
      // Without a known pointer coordinate, fall through to reliable `LS_INPUT_SCROLL` to avoid
      // teleporting the cursor to (0.5, 0.5).
    }

    flushAccumulatedScroll(transport: transport, generation: generation)
    if kind == "scroll" {
      let phase = (message["p"] as? NSNumber)?.intValue ?? 0
      let momentum = (message["mp"] as? NSNumber)?.intValue ?? 0
      if phase == 4 || phase == 8 || momentum == 3 {
        resetScrollAccumulator()
      }
    } else if kind == "releaseAll" {
      resetScrollAccumulator()
    }

    var outgoing = message
    if kind == "down" || kind == "up" {
      if let x = (message["x"] as? NSNumber)?.doubleValue,
         let y = (message["y"] as? NSNumber)?.doubleValue,
         x.isFinite, y.isFinite {
        lastPointerX = x
        lastPointerY = y
        hasLastPointer = true
      } else if hasLastPointer {
        outgoing["x"] = lastPointerX
        outgoing["y"] = lastPointerY
      }
    }

    for packed in NativeCompactInput.packCommands(command: outgoing) {
      transport.sendInputEvent(generation: generation, kind: packed.kind, payload: packed.payload)
    }
  }

  private func sendPointerWithPendingScroll(
    transport: NativeTransportSessionIOS,
    generation: UInt32,
    x: Double,
    y: Double,
    replaceable: Bool
  ) {
    lastPointerX = x
    lastPointerY = y
    hasLastPointer = true
    let dxi = NativeCompactInput.encodeScrollDelta(scrollAccumDx)
    let dyi = NativeCompactInput.encodeScrollDelta(scrollAccumDy)
    var mods: UInt8 = 0
    if dxi != 0 || dyi != 0 {
      scrollAccumDx -= Double(dxi) / 10.0
      scrollAccumDy -= Double(dyi) / 10.0
      mods = scrollAccumMods
      lastScrollPointerSentAt = CACurrentMediaTime()
      scrollFlushTimer?.cancel()
      scrollFlushTimer = nil
    }
    transport.sendPointer(
      generation: generation,
      x: x,
      y: y,
      modsMask: mods,
      scrollDx: dxi,
      scrollDy: dyi,
      replaceable: replaceable
    )
  }

  private func enqueueContinuousScroll(
    transport: NativeTransportSessionIOS,
    generation: UInt32,
    dx: Double,
    dy: Double,
    mods: UInt8
  ) {
    if mods != scrollAccumMods,
       NativeCompactInput.encodeScrollDelta(scrollAccumDx) != 0 || NativeCompactInput.encodeScrollDelta(scrollAccumDy) != 0 {
      flushAccumulatedScroll(transport: transport, generation: generation)
    }
    scrollAccumMods = mods
    scrollAccumDx += dx
    scrollAccumDy += dy

    let now = CACurrentMediaTime()
    if now - lastScrollPointerSentAt >= 0.004 {
      flushAccumulatedScroll(transport: transport, generation: generation)
      return
    }
    guard scrollFlushTimer == nil else { return }
    let remaining = max(0.0005, 0.004 - (now - lastScrollPointerSentAt))
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + remaining)
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      self.scrollFlushTimer?.cancel()
      self.scrollFlushTimer = nil
      guard !self.closed, self.connected, self.session.allowsInput, self.trusted,
            let transport = self.transport else { return }
      self.flushAccumulatedScroll(transport: transport, generation: self.activeGenerationU32)
    }
    timer.resume()
    scrollFlushTimer = timer
  }

  private func flushAccumulatedScroll(transport: NativeTransportSessionIOS, generation: UInt32) {
    scrollFlushTimer?.cancel()
    scrollFlushTimer = nil
    let dxi = NativeCompactInput.encodeScrollDelta(scrollAccumDx)
    let dyi = NativeCompactInput.encodeScrollDelta(scrollAccumDy)
    guard dxi != 0 || dyi != 0 else { return }
    scrollAccumDx -= Double(dxi) / 10.0
    scrollAccumDy -= Double(dyi) / 10.0
    lastScrollPointerSentAt = CACurrentMediaTime()
    transport.sendPointer(
      generation: generation,
      x: lastPointerX,
      y: lastPointerY,
      modsMask: scrollAccumMods,
      scrollDx: dxi,
      scrollDy: dyi,
      replaceable: true
    )
  }

  private func resetScrollAccumulator() {
    scrollFlushTimer?.cancel()
    scrollFlushTimer = nil
    scrollAccumDx = 0
    scrollAccumDy = 0
    scrollAccumMods = 0
  }

  private func sendReleaseAll() {
    guard connected, let transport else { return }
    transport.sendInputEvent(generation: activeGenerationU32, kind: NativeInputKind.releaseAll.rawValue, payload: Data())
  }

  private func close() {
    guard !closed else { return }
    closed = true
    connected = false
    answerSent = false
    audioAvailable = false
    micAvailable = false
    micEnabled = false
    micTalking = false
    resetScrollAccumulator()
    pendingRemoteCandidates.clear()
    pathTracker.reset()
    localIsLan = false
    localRelayed = false
    remoteRelayed = false
    lastReportedPath = nil
    lastReportedRelayed = nil
    audioPlayer.stop()
    timer?.cancel(); timer = nil
    transport?.close(); transport = nil
    setDecodePaused(true)
    socket?.stateUpdateHandler = nil
    socket?.cancel(); socket = nil
  }

  private func fail(_ message: String) {
    guard !closed else { return }
    close()
    onFailure?(message)
  }

  /// Seconds a path may take to be found before falling back.
  static let patience: Double = 25

  private func diagnoseThenFail(_ message: String, reason: String) {
    guard !closed, !diagnosing else { return }
    guard transport != nil || receivedNativeConfig else { return fail(message) }
    diagnosing = true
    let summary = transportDiagnosisSummary()
    signal(["t": "rtc.diagnosis", "reason": reason, "ice": summary])
    // Give the WebSocket frame a brief moment to flush before tearing down the socket.
    queue.asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.fail(message) }
  }

  private func transportDiagnosisSummary() -> String {
    guard let stats = transport?.stats() else {
      return "native-udp transport=pending config=\(receivedNativeConfig) turn=\(iceConfig.hasTurnRelay)"
    }
    let peer = transport?.activePeerAddr() ?? "none"
    let path = NativeScreenPath.resolve(isLan: stats.isLan, isRelayed: stats.isRelayed).rawValue
    return "native-udp state=\(stats.state.rawValue) path=\(path) turn=\(iceConfig.hasTurnRelay) peer=\(peer) rxPkts=\(stats.packetsReceived) txPkts=\(stats.packetsSent) rttMs=\(stats.rttUs / 1000)"
  }

  private func signal(_ message: [String: Any]) {
    guard !closed, let data = try? JSONSerialization.data(withJSONObject: message) else { return }
    let context = NWConnection.ContentContext(identifier: "screen-signal", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
    socket?.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] error in
      if error != nil { self?.fail(screenText(zh: "屏幕信令连接已中断", en: "The screen's signaling connection dropped", ja: "画面のシグナリング接続が切れました")) }
    })
  }

  private func receive() {
    socket?.receiveMessage { [weak self] data, context, _, error in
      guard let self, !self.closed else { return }
      if error != nil { self.fail(screenText(zh: "屏幕连接已中断", en: "The screen connection dropped", ja: "画面の接続が切れました")); return }
      let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
      if metadata?.opcode == .close { self.fail(screenText(zh: "屏幕连接已结束", en: "The screen connection ended", ja: "画面の接続が終了しました")); return }
      if metadata?.opcode == .binary { self.fail(screenText(zh: "当前链路不支持原生视频", en: "This connection doesn't support native video", ja: "この接続はネイティブ映像に対応していません")); return }
      if let data, let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] { self.message(message) }
      if !self.closed { self.receive() }
    }
  }

  private func message(_ message: [String: Any]) {
    if let error = message["error"] as? String { return fail(error) }
    if let state = message["session"] as? [String: Any] {
      session.receive(state)
      flushConfiguration()
      onMessage?(["session": state])
    }
    if let state = message["control"] as? [String: Any] {
      let wasTrusted = trusted
      trusted = state["available"] as? Bool == true && state["trusted"] as? Bool == true
      if wasTrusted && !trusted {
        resetScrollAccumulator()
        sendReleaseAll()
      }
      onMessage?(["control": state])
    }
    if let clip = message["clipboard"] as? [String: Any] {
      onMessage?(["clipboard": clip])
    }
    if let clipResult = message["clipboardResult"] as? [String: Any] {
      onMessage?(["clipboardResult": clipResult])
    }
    if let privacy = message["privacy"] as? [String: Any] {
      onMessage?(["privacy": privacy])
    }
    if let mic = message["mic"] as? [String: Any] {
      let wasInstalled = micHostInstalled
      let installed = mic["installed"] as? Bool == true
      let hostActive = mic["active"] as? Bool == true
      micHostInstalled = installed
      let activeLocal = micEnabled && session.active && installed
      audioPlayer.setMic(enabled: activeLocal, mode: micMode, talking: micTalking)
      if !wasInstalled && activeLocal && !hostActive && ready {
        signal(["t": "mic", "enabled": true, "autoSwitch": micAutoSwitch])
      }
      onMicStatus?(mic)
      onMessage?(["mic": mic])
    }
    if let native = message["native"] as? [String: Any], let type = native["t"] as? String {
      switch type {
      case "config":
        receivedNativeConfig = true
        iceConfig = NativeIceConfig.parse(from: native, fallback: iceConfig)
        if let fast = native["fastRelay"] as? Bool {
          configuredFastRelay = fast
        }
      case "offer":
        if let fast = native["fastRelay"] as? Bool {
          configuredFastRelay = fast
        }
        acceptNativeOffer(native)
      case "candidate":
        if let candidate = native["candidate"] as? String, !candidate.isEmpty {
          if let transport, answerSent {
            transport.addRemoteCandidate(json: candidate)
          } else {
            _ = pendingRemoteCandidates.enqueue(candidate)
          }
        }
      case "path":
        if let relayed = native["relayed"] as? Bool {
          remoteRelayed = relayed
          if connected {
            publishPathIfChanged()
          }
        }
      case "stats":
        senderStats = native
      case "off":
        fail(screenText(zh: "当前网络无法建立视频直连", en: "Can't make a direct video connection on this network", ja: "このネットワークでは映像の直接接続を確立できません"))
      default:
        break
      }
      return
    }
    // Host fell back to WebRTC because native UDP transport is unavailable on that platform/version.
    if message["rtc"] is [String: Any] {
      fail(screenText(zh: "当前电脑不支持原生直连，正在切换兼容模式", en: "This computer doesn't support native video. Switching to compatibility mode", ja: "このコンピュータはネイティブ接続に未対応です。互換モードに切り替えています"))
    }
  }

  private func acceptNativeOffer(_ native: [String: Any]) {
    guard transport == nil, !closed else { return }
    guard let offerJson = native["offer"] as? String, !offerJson.isEmpty, offerJson.utf8.count < 128_000 else {
      return fail(screenText(zh: "电脑返回了无效的视频协商信息", en: "The computer sent invalid video negotiation", ja: "コンピュータから無効な映像ネゴシエーションが返されました"))
    }
    iceConfig = NativeIceConfig.parse(from: native, fallback: iceConfig)
    let localIPs = NativeCandidateFilter.discoverLocalCandidateIPs()

    var cfg = NativeTransportConfigIOS()
    cfg.bindAddr = "0.0.0.0:0"
    cfg.advertisedIPs = localIPs
    cfg.handshakeTimeoutMs = iceConfig.recommendedHandshakeTimeoutMs
    cfg.frameDeadlineMs = 400
    cfg.supportsHevc = NativeVideoDecoderIOS.supportsHardwareHevc
    cfg.supportsYuv444 = NativeVideoDecoderIOS.supportsHardware444
    cfg.supportsLtr = true
    cfg.stunServers = iceConfig.stunServersCsv
    cfg.turnServersJson = iceConfig.turnServersJson
    cfg.turnMaxKbps = iceConfig.turnMaxKbps

    guard let session = NativeTransportSessionIOS(config: cfg) else {
      return fail(screenText(zh: "原生视频连接无法启动", en: "Native video couldn't start", ja: "ネイティブ映像の接続を開始できません"))
    }

    // Wire all callbacks strictly BEFORE `receiverConnectOffer` so no early local candidate or
    // immediate handshake state transition can be lost; serial `self.queue` ensures trickled
    // `native.candidate` messages always leave strictly AFTER `native.answer`.
    session.onLocalCandidate = { [weak self, weak session] candidateJson in
      self?.queue.async { [weak self, weak session] in
        guard let self, let session, !self.closed, self.transport === session, self.ready else { return }
        self.signal(["t": "native.candidate", "candidate": candidateJson])
      }
    }

    session.onStateChanged = { [weak self, weak session] state, _, _ in
      self?.queue.async { [weak self, weak session] in
        guard let self, let session, !self.closed, self.transport === session else { return }
        switch state {
        case .connected:
          self.connected = true
          self.disconnectedAt = nil
          if !self.audioAvailable {
            self.audioAvailable = true
            self.onAudioAvailable?(true)
          }
          if !self.micAvailable {
            self.micAvailable = true
            self.onMicAvailable?(true)
          }
          if let st = session.stats() {
            self.syncRelayPath(stats: st)
          }
          if !self.receivedPicture {
            self.onReceiving?()
          }
        case .disconnected:
          self.connected = false
          if self.disconnectedAt == nil { self.disconnectedAt = CACurrentMediaTime() }
        case .failed:
          self.diagnoseThenFail(
            self.receivedPicture ? screenText(zh: "视频直连已中断，请重新连接", en: "The video connection dropped. Reconnect", ja: "映像の直接接続が切れました。再接続してください") : screenText(zh: "当前网络无法建立视频直连", en: "Can't make a direct video connection on this network", ja: "このネットワークでは映像の直接接続を確立できません"),
            reason: "native UDP failed"
          )
        default:
          break
        }
      }
    }

    session.onVideoFrame = { [weak self, weak session] meta, data in
      self?.enqueueDecodeFrame(meta: meta, data: data, session: session)
    }

    session.onCursorEvent = { [weak self, weak session] seq, x, y, _ in
      self?.queue.async { [weak self, weak session] in
        guard let self, let session, !self.closed, self.transport === session, seq > self.lastCursorSeq else { return }
        self.lastCursorSeq = seq
        self.onMessage?(["t": "cursor", "x": x, "y": y, "i": Int(seq)])
      }
    }

    session.onControlMessage = { [weak self, weak session] data in
      guard data.count <= 256_000 else { return }
      self?.queue.async { [weak self, weak session] in
        guard let self, let session, !self.closed, self.transport === session else { return }
        guard let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
        if let msgType = message["t"] as? String {
          // Route Live high-frequency overlay & audio control directly to native layers —
          // NEVER forward through WebView `evaluateJavaScript`!
          if msgType == "live.overlay" {
            self.onLiveOverlayMessage?(message)
            return
          }
          if msgType == "live.audioFlush" {
            self.audioPlayer.flushLiveAiAudio()
            if let audioEpoch = (message["audioEpoch"] as? NSNumber)?.intValue {
              self.onLiveAudioFlush?(audioEpoch)
            }
            return
          }
          if msgType == "live.voice" {
            self.onLiveVoiceMessage?(message)
            return
          }
        }
        self.onMessage?(message)
      }
    }

    session.onAudioPacket = { [weak self, weak session] channel, data in
      guard data.count >= ScreenAudioConstants.headerBytes,
            data.count <= ScreenAudioConstants.maxPacketBytes else { return }
      if channel == LiveAudioChannel.liveAi.rawValue {
        self?.queue.async { [weak self, weak session] in
          guard let self, let session, !self.closed, self.session.active,
                self.transport === session else { return }
          self.audioPlayer.enqueueLiveAi(data)
        }
        return
      }
      guard channel == LiveAudioChannel.desktop.rawValue else { return }
      self?.queue.async { [weak self, weak session] in
        guard let self, let session, !self.closed, self.session.active, self.audioEnabled,
              self.transport === session else { return }
        self.audioPlayer.enqueue(data)
      }
    }

    if configuredFastRelay {
      session.enableRelayFastStart()
    }
    guard let answerJson = session.receiverConnectOffer(json: offerJson) else {
      session.close()
      return fail(screenText(zh: "无法应答电脑的视频连接", en: "Couldn't answer the computer's video connection", ja: "コンピュータの映像接続に応答できません"))
    }
    self.transport = session
    signal(["t": "native.answer", "answer": answerJson])
    answerSent = true

    // Drain any remote trickled candidates that arrived before `native.offer` AFTER
    // `receiverConnectOffer` initialized Rust's `PathTable`.
    for candidate in pendingRemoteCandidates.drainAll() {
      session.addRemoteCandidate(json: candidate)
    }
  }

  private var effectiveRelayed: Bool { localRelayed || remoteRelayed }

  private func publishPathIfChanged() {
    let relayed = effectiveRelayed
    let path = NativeScreenPath.resolve(isLan: localIsLan, isRelayed: relayed)
    if lastReportedPath != path || lastReportedRelayed != relayed {
      lastReportedPath = path
      lastReportedRelayed = relayed
      onPathChanged?(path, relayed)
    }
  }

  private func syncRelayPath(stats: NativeTransportStatsIOS) {
    localIsLan = stats.isLan
    localRelayed = stats.isRelayed
    // Send ONLY our local relay observation to the host so asymmetric TURN never echoes back.
    if pathTracker.observe(relayed: stats.isRelayed), ready {
      signal(["t": "native.path", "relayed": stats.isRelayed])
    }
    publishPathIfChanged()
  }

  private func setDecodePaused(_ paused: Bool) {
    var shouldStartReset = false
    decodeMailboxLock.lock()
    decodePaused = paused
    if paused {
      shouldStartReset = decodeMailbox.requestReset()
    }
    decodeMailboxLock.unlock()
    if shouldStartReset {
      decodeQueue.async { [weak self] in
        self?.drainDecodeQueue()
      }
    }
  }

  private func requestDecoderReset() {
    decodeMailboxLock.lock()
    let shouldStart = decodeMailbox.requestReset()
    decodeMailboxLock.unlock()
    if shouldStart {
      decodeQueue.async { [weak self] in
        self?.drainDecodeQueue()
      }
    }
  }

  private func enqueueDecodeFrame(meta: NativeFrameMeta, data: Data, session: NativeTransportSessionIOS?) {
    let now = ProcessInfo.processInfo.systemUptime
    decodeMailboxLock.lock()
    if decodePaused {
      decodeMailboxLock.unlock()
      return
    }
    let outcome = decodeMailbox.enqueue(meta: meta, payload: (data: data, session: session), now: now)
    decodeMailboxLock.unlock()

    if let shedFrameId = outcome.shedFrameId {
      session?.notifyFrameDiscontinuity(frameId: shedFrameId, ltrToken: 0)
    }
    if outcome.shouldStartConsumer {
      decodeQueue.async { [weak self] in
        self?.drainDecodeQueue()
      }
    }
  }

  private func drainDecodeQueue() {
    while true {
      decodeMailboxLock.lock()
      let isPaused = decodePaused
      let outcome = decodeMailbox.dequeueNext(now: ProcessInfo.processInfo.systemUptime)
      decodeMailboxLock.unlock()

      switch outcome {
      case .idle:
        return
      case .reset:
        decoder.reset()
        continue
      case .markRecovery:
        if !isPaused { decoder.markNeedsRecovery() }
        continue
      case .staleShed(let frameId, let payload, let markRecovery):
        guard !isPaused else { continue }
        if markRecovery { decoder.markNeedsRecovery() }
        payload.session?.notifyFrameDiscontinuity(frameId: frameId, ltrToken: 0)
        continue
      case .frame(let entry, let resetBefore, let markRecoveryBefore):
        if resetBefore {
          decoder.reset()
        } else if markRecoveryBefore && !isPaused {
          decoder.markNeedsRecovery()
        }
        guard !isPaused else { continue }
        let meta = entry.meta
        let timestamp = meta.frameId
        metrics.decoding(timestamp)
        let result = decoder.decodeResult(
          annexB: entry.payload.data,
          codec: meta.codec,
          chroma: meta.chroma,
          isLtrRefresh: meta.isLtrRefresh,
          frameId: meta.frameId,
          refFrameId: meta.refFrameId
        )
        switch result {
        case .decoded(let pixelBuffer):
          metrics.decoded(timestamp)
          entry.payload.session?.notifyFrameDecoded(frameId: meta.frameId, ltrToken: meta.ltrToken, ok: true)
          let actualChroma = NativeVideoDecoderIOS.decodedChroma(of: pixelBuffer)
          let width = CVPixelBufferGetWidth(pixelBuffer)
          let height = CVPixelBufferGetHeight(pixelBuffer)
          telemetryLock.lock()
          decodedFramesTotal &+= 1
          lastDecodedWidth = width
          lastDecodedHeight = height
          lastDecodedCodec = meta.codec
          lastDecodedChroma = actualChroma
          telemetryLock.unlock()
          renderer.renderFrame(pixelBuffer, rotation: 0, timestamp: timestamp)
        case .parameterSetsOnly:
          entry.payload.session?.notifyFrameDecoded(frameId: meta.frameId, ltrToken: 0, ok: true)
        case .discontinuity:
          entry.payload.session?.notifyFrameDiscontinuity(frameId: meta.frameId, ltrToken: 0)
        case .error:
          entry.payload.session?.notifyFrameDecoded(frameId: meta.frameId, ltrToken: 0, ok: false)
          if decoder.hasTerminalFailure {
            queue.async { [weak self] in
              self?.fail(screenText(zh: "原生视频解码失败，正在切换兼容模式", en: "Native video decoding failed. Switching to compatibility mode", ja: "ネイティブ映像のデコードに失敗しました。互換モードに切り替えています"))
            }
          }
        }
      }
    }
  }

  private func report(requested: Bool = false) {
    guard !closed else { return }
    let now = CACurrentMediaTime()
    // A phone on a cellular network can need well over ten seconds to complete signalling and
    // TURN allocation; fall back only after patience expires.
    if session.active, !receivedPicture, now - startedAt > Self.patience {
      return diagnoseThenFail(ScreenMessages.directTimeout, reason: "no picture within \(Int(Self.patience)) s")
    }
    if session.active, let disconnectedAt, now - disconnectedAt > 4 {
      return fail(screenText(zh: "视频直连已中断，请重新连接", en: "The video connection dropped. Reconnect", ja: "映像の直接接続が切れました。再接続してください"))
    }
    guard let st = transport?.stats() else { return }
    if connected {
      syncRelayPath(stats: st)
    }
    guard session.active, metrics.enabled || requested, now - previousAt >= (requested ? 1 : 5) else { return }

    let elapsed = now - previousAt
    previousAt = now
    telemetryLock.lock()
    let totalFrames = decodedFramesTotal
    let width = lastDecodedWidth
    let height = lastDecodedHeight
    let codec = lastDecodedCodec
    let chroma = lastDecodedChroma
    telemetryLock.unlock()

    let deltaFrames = totalFrames >= previousDecodedFrames ? (totalFrames - previousDecodedFrames) : 0
    previousDecodedFrames = totalFrames

    var stats = metrics.snapshot(seconds: elapsed)
    #if targetEnvironment(simulator)
    stats["presentationTimingAvailable"] = false
    #else
    stats["presentationTimingAvailable"] = true
    #endif
    stats["decodedFps"] = Double(deltaFrames) / max(0.001, elapsed)
    stats["requestedFps"] = maxFps
    stats["replacedFrames"] = renderer.takeReplacements()
    stats["decoder"] = "VideoToolbox"
    stats["transport"] = "native-udp"
    stats["codec"] = chroma == .yuv444 ? "\(codec.label) 4:4:4" : codec.label
    stats["chroma"] = chroma.label
    let relayed = effectiveRelayed
    stats["path"] = NativeScreenPath.resolve(isLan: st.isLan, isRelayed: relayed).rawValue
    stats["relayed"] = relayed
    if width > 0 { stats["width"] = width }
    if height > 0 { stats["height"] = height }
    if st.rttUs > 0 { stats["rttMs"] = Double(st.rttUs) / 1000.0 }
    stats["nack"] = Double(st.nackRetransmits)
    stats["fecRecovered"] = Double(st.fecRecoveredShards)
    stats["ltrRecoveries"] = Double(st.ltrRecoveries)
    stats["pli"] = Double(st.keyframeRecoveries)
    if let peer = transport?.activePeerAddr() { stats["peer"] = peer }
    stats["sender"] = senderStats
    onStats?(stats)
    if metrics.enabled {
      var measured = stats
      measured.removeValue(forKey: "trace")
      measured["t"] = "measure"
      measured["mode"] = "native"
      signal(measured)
    }
  }
}
