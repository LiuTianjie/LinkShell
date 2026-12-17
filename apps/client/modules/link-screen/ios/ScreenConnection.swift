import Foundation
import Network
import QuartzCore
import WebRTC

/// Signalling uses the existing authenticated, encrypted loopback forwarder. Only video and
/// input use the peer connection; no second account, pairing or media-relay protocol is added.
final class ScreenConnection: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
  var onMessage: (([String: Any]) -> Void)?
  var onReceiving: (() -> Void)?
  var onFailure: ((String) -> Void)?
  var onStats: (([String: Any]) -> Void)?
  var onAudioAvailable: ((Bool) -> Void)?
  var onMicAvailable: ((Bool) -> Void)?
  var onMicStatus: (([String: Any]) -> Void)?
  var onMicLevel: ((Double) -> Void)?
  var onMicPermissionDenied: (() -> Void)?

  private let audioPlayer: ScreenAudioPlayer
  private var audioEnabled: Bool
  private var audioAvailable = false
  private var audioSyncPending = false
  private var micEnabled = false
  private var micMode = "ptt"
  private var micTalking = false
  private var micAutoSwitch = true
  private var micAvailable = false
  private var micSyncPending = false
  private var micHostInstalled = false
  private let queue = DispatchQueue(label: "linkshell.screen.connection", qos: .userInteractive)
  private let renderer: ScreenMetalView
  private let metrics: ScreenMetrics
  private let url: URL
  private var maxFps: Int
  private var session = ScreenSessionState()
  private var pendingConfiguration: [String: Any]?
  private var socket: NWConnection?
  private var factory: RTCPeerConnectionFactory?
  private var peer: RTCPeerConnection?
  private var track: RTCVideoTrack?
  private var channels: [String: RTCDataChannel] = [:]
  private var candidates: [RTCIceCandidate] = []
  private var closed = false
  private var trusted = false
  private var controlRequested = false
  private var controlMessage: [String: Any] = ["t": "control"]
  private var ready = false
  private var eventNumber = 0
  private var lastHardwareActivityAt = -Double.infinity
  private var timer: DispatchSourceTimer?
  private var startedAt = CACurrentMediaTime()
  private var previousAt = CACurrentMediaTime()
  private var previousFrames: Double?
  private var jitterBufferTime = ScreenCounterAverage()
  private var decoderTime = ScreenCounterAverage()
  private var statsPending = false
  private var senderStats: [String: Any] = [:]
  private var disconnectedAt: Double?
  private var receivedPicture = false
  private var diagnosing = false
  /// Declines the sender's playout-delay header (0/0): libwebrtc's adaptive jitter buffer then paces the
  /// frames evenly, about +50 ms on Wi-Fi (apps/mac ScreenPacing.swift has the measurements).
  private let smooth: Bool
  private static let playoutDelayURI = "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"
  private static let initialize: Void = { RTCInitializeSSL() }()

  init?(url: String, maxFps: Int, renderer: ScreenMetalView, metrics: ScreenMetrics, audio: Bool = false) {
    guard var target = URLComponents(string: url), target.scheme == "http", target.host == "127.0.0.1", target.port != nil else { return nil }
    target.scheme = "ws"
    target.path = "/stream"
    target.fragment = nil
    target.queryItems = (target.queryItems ?? []).filter { !["video", "maxFps", "diagnostics", "codec", "turn", "audio"].contains($0.name) }
      + [URLQueryItem(name: "video", value: "1"), URLQueryItem(name: "maxFps", value: String(maxFps)), URLQueryItem(name: "diagnostics", value: metrics.enabled ? "1" : "0"),
         URLQueryItem(name: "audio", value: audio ? "1" : "0"),
         // This receiver passes a TURN server's login on to WebRTC: the host may give it one.
         URLQueryItem(name: "turn", value: "1")]
      // The same picture in fewer bits; a host or Mac app that doesn't know it sends H.264.
      + (HEVCDecoder.available ? [URLQueryItem(name: "codec", value: "hevc")] : [])
    guard let address = target.url else { return nil }
    // The viewer's choice (`pacing=smooth` in the page's address): even pacing over the lowest latency.
    smooth = target.queryItems?.contains { $0.name == "pacing" && $0.value == "smooth" } == true
    self.url = address; self.maxFps = maxFps; self.renderer = renderer; self.metrics = metrics
    self.audioEnabled = audio
    self.audioPlayer = ScreenAudioPlayer(muted: !audio)
    super.init()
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
    queue.async {
      guard !self.closed else { return }
      _ = Self.initialize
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
            self.fail("屏幕连接失败")
          }
        case .failed: self.fail("屏幕连接失败")
        default: break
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
      self.micMode = mode == "handsfree" ? "handsfree" : "ptt"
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

  private func sendMicPacket(_ data: Data) {
    queue.async { [weak self] in
      guard let self, !self.closed, self.session.active, self.micEnabled,
            let channel = self.channels["mic"], channel.readyState == .open else { return }
      guard channel.bufferedAmount < 65_536 else { return }
      _ = channel.sendData(RTCDataBuffer(data: data, isBinary: true))
    }
  }

  func setActive(_ active: Bool) {
    queue.async {
      guard !self.closed, self.session.active != active else { return }
      self.session.setActive(active)
      self.audioPlayer.setMuted(!(active && self.audioEnabled))
      if !active && self.micEnabled {
        self.micEnabled = false
        self.micTalking = false
        self.audioPlayer.setMic(enabled: false, mode: self.micMode, talking: false)
        if self.ready { self.signal(["t": "mic", "enabled": false, "autoSwitch": self.micAutoSwitch]) }
      }
      if !active {
        self.trusted = false
        self.controlRequested = false
        // This immediate native signal releases held input even before WebKit processes
        // its matching full configuration. The page owns the resume and its request ID.
        if self.session.supportsPause { self.signal(["t": "hidden"]) }
      } else {
        self.startedAt = CACurrentMediaTime()
        if let peer = self.peer {
          switch peer.iceConnectionState {
          case .failed, .closed:
            self.fail("视频直连已中断，请重新连接")
            return
          case .disconnected:
            self.disconnectedAt = CACurrentMediaTime()
          default:
            self.disconnectedAt = nil
          }
        } else {
          self.disconnectedAt = nil
        }
        self.flushConfiguration()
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

  private func flushConfiguration() {
    guard ready, session.supportsConfiguration, let configuration = pendingConfiguration,
          session.active || configuration["paused"] as? Bool == true else { return }
    pendingConfiguration = nil
    signal(configuration)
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
      guard !self.closed, self.session.acceptsInput(message), self.trusted || message["t"] as? String == "prompt" else { return }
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
      let now = CACurrentMediaTime()
      if self.ready, now - self.lastHardwareActivityAt >= 15 {
        self.lastHardwareActivityAt = now
        self.signal(["t": "activity"])
      }
    }
  }

  private func sendInputOnQueue(_ message: [String: Any], replaceable: Bool) {
    // A full reliable queue means the old input is no longer safe to act on. Closing the
    // peer also releases held keys on the host, instead of leaving a delayed mouse-up behind.
    let channel = self.channels[replaceable ? "pointer" : "input"]
    guard let channel, channel.readyState == .open else { return }
    // A deliberate paste can be larger than pointer traffic; it still has a strict bound.
    if channel.bufferedAmount > (replaceable ? 16_384 : 262_144) {
      if !replaceable { self.fail("控制连接拥堵，请重新连接") }
      return
    }
    self.eventNumber += 1
    var event = message
    event["i"] = self.eventNumber
    guard let data = try? JSONSerialization.data(withJSONObject: event), data.count <= 64_000 else { return }
    if !channel.sendData(RTCDataBuffer(data: data, isBinary: false)), !replaceable {
      self.fail("控制连接已中断，请重新连接")
    }
  }

  private func close() {
    guard !closed else { return }
    closed = true
    audioAvailable = false
    micAvailable = false
    micEnabled = false
    micTalking = false
    audioPlayer.stop()
    timer?.cancel(); timer = nil
    track?.remove(renderer); track = nil
    for channel in channels.values { channel.delegate = nil }
    channels.removeAll()
    peer?.delegate = nil
    peer?.close(); peer = nil
    factory = nil
    candidates.removeAll()
    socket?.stateUpdateHandler = nil
    socket?.cancel(); socket = nil
  }

  private func fail(_ message: String) {
    guard !closed else { return }
    close()
    onFailure?(message)
  }

  /// Seconds a path may take to be found before the relay takes over.
  static let patience: Double = 25

  /// Tells the host what ICE gathered and tried (for its log), then fails.
  private func diagnoseThenFail(_ message: String, reason: String) {
    guard !closed, !diagnosing else { return }
    // Signalling may stall before config creates the peer; diagnostics must never prevent fallback.
    guard let peer else { return fail(message) }
    diagnosing = true
    // Statistics are best-effort. Even a stalled callback must release the native receiver.
    queue.asyncAfter(deadline: .now() + 1) { [weak self] in self?.fail(message) }
    peer.statistics { [weak self] report in
      self?.queue.async { [weak self] in
        guard let self, !self.closed else { return }
        self.signal(["t": "rtc.diagnosis", "reason": reason, "ice": Self.iceSummary(report, peer: peer)])
        // The message has to leave before the socket closes.
        self.queue.asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.fail(message) }
      }
    }
  }

  static func iceSummary(_ report: RTCStatisticsReport, peer: RTCPeerConnection) -> String {
    var local: [String: Int] = [:], remote: [String: Int] = [:], pairs: [String: Int] = [:]
    for record in report.statistics.values {
      switch record.type {
      case "local-candidate": local[record.values["candidateType"] as? String ?? "?", default: 0] += 1
      case "remote-candidate": remote[record.values["candidateType"] as? String ?? "?", default: 0] += 1
      case "candidate-pair": pairs[record.values["state"] as? String ?? "?", default: 0] += 1
      default: break
      }
    }
    func list(_ counts: [String: Int]) -> String { counts.isEmpty ? "none" : counts.sorted { $0.key < $1.key }.map { "\($0.key)×\($0.value)" }.joined(separator: ",") }
    return "local \(list(local)); remote \(list(remote)); pairs \(list(pairs)); ice \(peer.iceConnectionState.rawValue)/\(peer.iceGatheringState.rawValue) (native)"
  }

  private func signal(_ message: [String: Any]) {
    guard !closed, let data = try? JSONSerialization.data(withJSONObject: message) else { return }
    let context = NWConnection.ContentContext(identifier: "screen-signal", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
    socket?.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] error in
      if error != nil { self?.fail("屏幕信令连接已中断") }
    })
  }

  private func receive() {
    socket?.receiveMessage { [weak self] data, context, _, error in
      guard let self, !self.closed else { return }
      if error != nil { self.fail("屏幕连接已中断"); return }
      let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
      if metadata?.opcode == .close { self.fail("屏幕连接已结束"); return }
      if metadata?.opcode == .binary { self.fail("当前链路不支持原生视频"); return }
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
      trusted = state["available"] as? Bool == true && state["trusted"] as? Bool == true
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
    guard let rtc = message["rtc"] as? [String: Any], let type = rtc["t"] as? String else { return }
    switch type {
    case "config":
      guard peer == nil else { return }
      let configuration = RTCConfiguration()
      configuration.sdpSemantics = .unifiedPlan
      configuration.bundlePolicy = .maxBundle
      configuration.rtcpMuxPolicy = .require
      configuration.continualGatheringPolicy = .gatherContinually
      // Link-local interfaces (awdl, 169.254, fe80) reach no computer: not worth a candidate pair.
      configuration.disableLinkLocalNetworks = true
      configuration.iceServers = ((rtc["iceServers"] as? [[String: Any]]) ?? []).compactMap { server in
        guard let urls = server["urls"] as? [String], !urls.isEmpty else { return nil }
        return RTCIceServer(urlStrings: urls, username: server["username"] as? String, credential: server["credential"] as? String)
      }
      let factory = RTCPeerConnectionFactory(encoderFactory: nil, decoderFactory: ScreenDecoderFactory(metrics: metrics))
      self.factory = factory
      peer = factory.peerConnection(with: configuration, constraints: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil), delegate: self)
      if peer == nil { fail("原生视频连接无法启动") }
    case "offer":
      guard let peer, let sdp = rtc["sdp"] as? String, sdp.utf8.count < 128_000 else { return fail("电脑返回了无效的视频协商信息") }
      peer.setRemoteDescription(RTCSessionDescription(type: .offer, sdp: sdp)) { [weak self, weak peer] error in
        self?.queue.async { [weak self, weak peer] in
          guard let self, let peer, !self.closed, self.peer === peer else { return }
          if error != nil { return self.fail("视频格式协商失败") }
          for candidate in self.candidates { peer.add(candidate) { _ in } }
          self.candidates.removeAll()
          self.attachTrack(peer)
          if let video = peer.transceivers.first(where: { $0.mediaType == .video }) {
            self.preferCodecs(video)
            if self.smooth { self.declinePlayoutDelay(video) }
          }
          peer.answer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { [weak self, weak peer] answer, error in
            guard let self, let peer else { return }
            self.queue.async {
              guard !self.closed, self.peer === peer else { return }
              guard error == nil, let answer else { return self.fail("无法应答电脑的视频连接") }
              peer.setLocalDescription(answer) { [weak self, weak peer] error in
                self?.queue.async { [weak self, weak peer] in
                  guard let self, let peer, !self.closed, self.peer === peer else { return }
                  if error != nil { return self.fail("视频连接应答失败") }
                  self.attachTrack(peer)
                  self.signal(["t": "rtc.answer", "sdp": answer.sdp])
                }
              }
            }
          }
        }
      }
    case "ice":
      guard let line = rtc["candidate"] as? String, line.utf8.count < 8192 else { return }
      let candidate = RTCIceCandidate(sdp: line, sdpMLineIndex: Int32(clamping: (rtc["sdpMLineIndex"] as? Int) ?? 0), sdpMid: rtc["sdpMid"] as? String)
      if let peer, peer.remoteDescription != nil { peer.add(candidate) { _ in } }
      else if candidates.count < 256 { candidates.append(candidate) }
    case "stats": senderStats = rtc
    case "off": fail("当前网络无法建立视频直连")
    default: break
    }
  }

  /// Prefer hardware HEVC/H.264 and strip FlexFEC-03 so repair packets never steal video bitrate even against older hosts.
  private func preferCodecs(_ transceiver: RTCRtpTransceiver) {
    guard let factory else { return }
    let available = factory.rtpReceiverCapabilities(forKind: kRTCMediaStreamTrackKindVideo).codecs.filter {
      $0.name.uppercased() != "FLEXFEC-03"
    }
    let preferHEVC = HEVCDecoder.available
    func rank(_ codec: RTCRtpCodecCapability) -> Int {
      switch codec.name.uppercased() {
      case "H265": return preferHEVC ? 0 : 2
      case "H264": return preferHEVC ? 1 : 0
      case "RTX", "RED", "ULPFEC": return 9
      default: return 4
      }
    }
    let ordered = available.enumerated().sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }.map(\.element)
    guard !ordered.isEmpty else { return }
    try? transceiver.setCodecPreferences(ordered)
  }

  /// After the offer is set and before the answer is made. An older sender offers no such header: nothing to decline.
  private func declinePlayoutDelay(_ transceiver: RTCRtpTransceiver) {
    let extensions = transceiver.headerExtensionsToNegotiate
    guard let offered = extensions.first(where: { $0.uri == Self.playoutDelayURI }), offered.direction != .stopped else { return }
    offered.direction = .stopped
    try? transceiver.setHeaderExtensionsToNegotiate(extensions)
  }

  private func attachTrack(_ peer: RTCPeerConnection) {
    guard let incoming = peer.transceivers.first(where: { $0.mediaType == .video })?.receiver.track as? RTCVideoTrack, incoming !== track else { return }
    track?.remove(renderer)
    track = incoming
    incoming.add(renderer)
  }

  private func report(requested: Bool = false) {
    guard !closed else { return }
    let now = CACurrentMediaTime()
    // A phone on a cellular network can need well over ten seconds to find a path through
    // the gateway's signalling; the picture falls back to the relay only after this.
    if session.active, !receivedPicture, now - startedAt > Self.patience { return diagnoseThenFail("视频直连超时", reason: "no picture within \(Int(Self.patience)) s") }
    if session.active, let disconnectedAt, now - disconnectedAt > 4 { return fail("视频直连已中断，请重新连接") }
    guard session.active, metrics.enabled || requested, !statsPending, now - previousAt >= (requested ? 1 : 5), let peer else { return }
    statsPending = true
    peer.statistics { [weak self, weak peer] report in
      self?.queue.async { [weak self, weak peer] in
        guard let self, let peer, !self.closed, self.peer === peer else { return }
        self.statsPending = false
        let elapsed = now - self.previousAt
        self.previousAt = now
        let records = Array(report.statistics.values)
        let inbound = records.first { $0.type == "inbound-rtp" && (($0.values["kind"] as? String ?? $0.values["mediaType"] as? String) == "video") }
        let transport = records.first { $0.type == "transport" }
        let pairID = transport?.values["selectedCandidatePairId"] as? String
        let pair = records.first { $0.type == "candidate-pair" && $0.id == pairID }
          ?? records.first { $0.type == "candidate-pair" && ($0.values["nominated"] as? NSNumber)?.boolValue == true && $0.values["state"] as? String == "succeeded" }
        func number(_ record: RTCStatistics?, _ key: String) -> Double? { (record?.values[key] as? NSNumber)?.doubleValue }
        var stats = self.metrics.snapshot(seconds: elapsed)
        #if targetEnvironment(simulator)
        stats["presentationTimingAvailable"] = false
        #else
        stats["presentationTimingAvailable"] = true
        #endif
        if let frames = number(inbound, "framesDecoded") {
          if let previous = self.previousFrames { stats["decodedFps"] = max(0, frames - previous) / max(0.001, elapsed) }
          else { stats["decodedFps"] = number(inbound, "framesPerSecond") }
          self.previousFrames = frames
        }
        stats["requestedFps"] = self.maxFps
        stats["jitterBufferMs"] = self.jitterBufferTime.milliseconds(seconds: number(inbound, "jitterBufferDelay"), count: number(inbound, "jitterBufferEmittedCount"))
        stats["webrtcDecodeMeanMs"] = self.decoderTime.milliseconds(seconds: number(inbound, "totalDecodeTime"), count: number(inbound, "framesDecoded"))
        stats["framesDropped"] = number(inbound, "framesDropped")
        stats["freezeCount"] = number(inbound, "freezeCount")
        stats["replacedFrames"] = self.renderer.takeReplacements()
        stats["decoder"] = inbound?.values["decoderImplementation"] as? String
        stats["codec"] = (records.first { $0.type == "codec" && $0.id == inbound?.values["codecId"] as? String }?.values["mimeType"] as? String)?.replacingOccurrences(of: "video/", with: "")
        stats["width"] = number(inbound, "frameWidth")
        stats["height"] = number(inbound, "frameHeight")
        stats["rttMs"] = number(pair, "currentRoundTripTime").map { $0 * 1000 }
        stats["packetsLost"] = number(inbound, "packetsLost")
        stats["nack"] = number(inbound, "nackCount")
        stats["pli"] = number(inbound, "pliCount")
        stats["sender"] = self.senderStats
        self.onStats?(stats)
        var measured = stats
        measured.removeValue(forKey: "trace")
        measured["t"] = "measure"; measured["mode"] = "native"
        if self.metrics.enabled { self.signal(measured) }
      }
    }
  }

  func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
    queue.async {
      guard !self.closed, self.peer === peerConnection else { return }
      self.signal(["t": "rtc.ice", "candidate": candidate.sdp, "sdpMid": candidate.sdpMid ?? NSNull(), "sdpMLineIndex": candidate.sdpMLineIndex])
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
    queue.async {
      guard !self.closed, self.peer === peerConnection else { return }
      switch newState {
      case .connected, .completed:
        self.disconnectedAt = nil
        self.attachTrack(peerConnection)
        if !self.receivedPicture { self.onReceiving?() }
      case .disconnected: if self.disconnectedAt == nil { self.disconnectedAt = CACurrentMediaTime() }
      case .failed: self.diagnoseThenFail("当前网络无法建立视频直连", reason: "ICE failed")
      default: break
      }
    }
  }
  private func updateAudioAvailabilityIfNeeded() {
    let available = channels["audio"]?.readyState == .open
    guard available != audioAvailable else { return }
    audioAvailable = available
    onAudioAvailable?(available)
  }

  private func updateMicAvailabilityIfNeeded() {
    let available = channels["mic"]?.readyState == .open
    guard available != micAvailable else { return }
    micAvailable = available
    onMicAvailable?(available)
  }

  func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
    queue.async {
      guard !self.closed, self.peer === peerConnection else { return }
      self.channels[dataChannel.label] = dataChannel
      dataChannel.delegate = self
      if dataChannel.label == "audio" {
        self.updateAudioAvailabilityIfNeeded()
      } else if dataChannel.label == "mic" {
        self.updateMicAvailabilityIfNeeded()
      }
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
    guard dataChannel.label == "audio" || dataChannel.label == "mic" else { return }
    queue.async {
      guard !self.closed, self.channels[dataChannel.label] === dataChannel else { return }
      if dataChannel.label == "audio" {
        self.updateAudioAvailabilityIfNeeded()
      } else if dataChannel.label == "mic" {
        self.updateMicAvailabilityIfNeeded()
      }
    }
  }
  func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    if dataChannel.label == "audio" {
      guard buffer.isBinary,
            buffer.data.count >= ScreenAudioConstants.headerBytes,
            buffer.data.count <= ScreenAudioConstants.maxPacketBytes else { return }
      let data = buffer.data
      queue.async {
        guard !self.closed,
              self.session.active,
              self.audioEnabled,
              self.channels["audio"] === dataChannel else { return }
        self.audioPlayer.enqueue(data)
      }
      return
    }
    guard !buffer.isBinary, buffer.data.count <= 256_000 else { return }
    let data = buffer.data
    queue.async {
      guard !self.closed, self.channels[dataChannel.label] === dataChannel else { return }
      guard let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
      self.onMessage?(message)
    }
  }
}
