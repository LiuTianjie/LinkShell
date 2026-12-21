import AppKit
import CoreFoundation
import Foundation
import LinkShellScreen
import QuartzCore
import VideoToolbox
import WebRTC

/// Structured failure emitted by the native macOS screen receiver (S2).
/// `code` matches `@linkshell/client-core`'s `ScreenFailureCode` verbatim so Desktop UI
/// can choose retry, immediate compatible-stream fallback, or terminal display without
/// matching Chinese error copy.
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
  static let defaultMessage = "原生屏幕连接失败"
  static let defaultRtcOffMessage = "此电脑或网络暂不支持原生视频直连，请检查网络后重新连接"
  static let defaultConfigMessage = "电脑未能应用画面设置，请重新连接"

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

  /// Fields merged into `linkshell-native-screen` error events (preserves `"error": String`).
  var ipcPayload: [String: Any] {
    [
      "error": message,
      "code": code,
      "recoverable": recoverable,
      "fallbackImmediately": fallbackImmediately,
    ]
  }

  /// Full IPC error event emitted by `DesktopMedia` over stdout pipe.
  var ipcEvent: [String: Any] {
    [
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

  static func fromRtcOff(_ rtc: [String: Any]) -> DesktopScreenFailure {
    let rawMessage = (rtc["message"] as? String) ?? (rtc["error"] as? String)
    let trimmed = rawMessage?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let message = trimmed.isEmpty ? Self.defaultRtcOffMessage : String(trimmed.prefix(2048))
    let recoverable = DesktopScreenBridge.boolean(rtc["recoverable"]) ?? true
    let fallbackImmediately = DesktopScreenBridge.boolean(rtc["fallbackImmediately"]) ?? true
    return DesktopScreenFailure(
      code: Code.rtcUnsupportedFallback,
      recoverable: recoverable,
      fallbackImmediately: fallbackImmediately,
      message: message
    )
  }

  static func fromHostError(_ payload: [String: Any]) -> DesktopScreenFailure {
    let rawMessage = (payload["error"] as? String) ?? (payload["message"] as? String) ?? Self.defaultMessage
    let trimmed = rawMessage.trimmingCharacters(in: .whitespacesAndNewlines)
    let message = trimmed.isEmpty ? Self.defaultMessage : String(trimmed.prefix(2048))
    if let rawCode = (payload["code"] as? String) ?? (payload["reason"] as? String), Code.all.contains(rawCode) {
      let defaults = Self.defaults(for: rawCode)
      return DesktopScreenFailure(
        code: rawCode,
        recoverable: DesktopScreenBridge.boolean(payload["recoverable"]) ?? defaults.recoverable,
        fallbackImmediately: DesktopScreenBridge.boolean(payload["fallbackImmediately"]) ?? defaults.fallbackImmediately,
        message: message
      )
    }
    return classifyLegacyMessage(message)
  }

  static func fromSessionError(_ session: [String: Any]) -> DesktopScreenFailure {
    let rawMessage = (session["error"] as? String) ?? (session["message"] as? String) ?? Self.defaultConfigMessage
    let trimmed = rawMessage.trimmingCharacters(in: .whitespacesAndNewlines)
    let message = trimmed.isEmpty ? Self.defaultConfigMessage : String(trimmed.prefix(2048))
    if let rawCode = (session["code"] as? String) ?? (session["reason"] as? String), Code.all.contains(rawCode) {
      let defaults = Self.defaults(for: rawCode)
      return DesktopScreenFailure(
        code: rawCode,
        recoverable: DesktopScreenBridge.boolean(session["recoverable"]) ?? defaults.recoverable,
        fallbackImmediately: DesktopScreenBridge.boolean(session["fallbackImmediately"]) ?? defaults.fallbackImmediately,
        message: message
      )
    }
    return DesktopScreenFailure(
      code: Code.configFailed,
      recoverable: true,
      fallbackImmediately: false,
      message: message
    )
  }

  static func fromDecoderError(_ message: String) -> DesktopScreenFailure {
    DesktopScreenFailure(
      code: Code.decoderUnsupported,
      recoverable: true,
      fallbackImmediately: true,
      message: message
    )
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

  static func fromIpcPayload(_ payload: [String: Any]) -> DesktopScreenFailure {
    fromHostError(payload)
  }

  static func classifyLegacyMessage(_ rawMessage: String) -> DesktopScreenFailure {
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

/// Only negotiation crosses WebKit. The peer owns native media and input for one screen mount.
final class DesktopScreenReceiver: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
  private let queue = DispatchQueue(label: "linkshell.desktop.screen", qos: .userInteractive)
  private let surface: DesktopScreenOutput
  private let onSignal: ([String: Any]) -> Void
  private let onStatus: ([String: Any]) -> Void
  private let onFailure: (DesktopScreenFailure) -> Void
  private var factory: RTCPeerConnectionFactory?
  private var peer: RTCPeerConnection?
  private var track: RTCVideoTrack?
  private var channels: [String: RTCDataChannel] = [:]
  private var candidates: [RTCIceCandidate] = []
  private var answerSent = false
  private var pendingLocalCandidates: [[String: Any]] = []
  private let cursorSuppressLock = NSLock()
  private var _suppressCursorControl = false
  private var _suppressCursorMoveAt: Double = -10
  private var inputState = DesktopScreenInputState()
  private var controlRequested = false
  private var controlAsked = false
  private var controlTrusted = false
  private var heldButtons: [String: [String: Any]] = [:]
  private var heldKeys: Set<String> = []
  private var eventNumber = 0
  private var cursorNumber = 0
  private var lastLocalMoveAt: Double = -10
  private var publishedControl: Bool?
  private var publishedControlRequested: Bool?
  private var publishedAudioAvailable: Bool?
  private var publishedPath: String?
  private var publishedRelayed: Bool?
  private var publishedRttMs: Int?
  private var inboundFrames = Rate()
  private var inboundBytes = Rate()
  private var virtualAddresses: Set<String> = []
  private var lastStatsPoll: Double = 0
  private var negotiating = false
  private var closed = false
  private var receivedPicture = false
  private var presentationVisible = true
  private var startedAt = CACurrentMediaTime()
  private var disconnectedAt: Double?
  private var timer: DispatchSourceTimer?
  /// Even pacing over the lowest latency (`ScreenPacing`): chosen by the viewer, adjustable in-band.
  private var smooth: Bool
  private let preferH264: Bool
  private let audioPlayer: ScreenAudioPlayer
  private var audioMuted: Bool

  /// Create on the main thread, where the surface lives. All supplied callbacks return there.
  init(surface: DesktopScreenOutput, smooth: Bool = false, preferH264: Bool = false, audioMuted: Bool = false,
       audioOutputEnabled: Bool = true, onSignal: @escaping ([String: Any]) -> Void,
       onStatus: @escaping ([String: Any]) -> Void, onScreenFailure: @escaping (DesktopScreenFailure) -> Void) {
    self.surface = surface; self.smooth = smooth; self.preferH264 = preferH264
    self.audioMuted = audioMuted
    self.audioPlayer = ScreenAudioPlayer(muted: audioMuted, outputEnabled: audioOutputEnabled)
    self.onSignal = onSignal; self.onStatus = onStatus; self.onFailure = onScreenFailure
    super.init()
    surface.onInput = { [weak self] message, replaceable in self?.input(message, replaceable: replaceable) }
    surface.onFirstFrame = { [weak self] in self?.pictureArrived() }
    surface.onFailure = { [weak self] message in
      self?.queue.async { [weak self] in self?.fail(DesktopScreenFailure.fromSurfaceError(message)) }
    }
    queue.async { [self] in
      let timer = DispatchSource.makeTimerSource(queue: self.queue)
      timer.schedule(deadline: .now() + 1, repeating: 1)
      timer.setEventHandler { [weak self] in self?.checkConnection() }
      timer.resume()
      self.timer = timer
    }
  }

  convenience init(surface: DesktopScreenOutput, smooth: Bool = false, preferH264: Bool = false, audioMuted: Bool = false,
                   audioOutputEnabled: Bool = true, onSignal: @escaping ([String: Any]) -> Void,
                   onStatus: @escaping ([String: Any]) -> Void, onFailure: @escaping (String) -> Void) {
    self.init(surface: surface, smooth: smooth, preferH264: preferH264, audioMuted: audioMuted,
              audioOutputEnabled: audioOutputEnabled, onSignal: onSignal, onStatus: onStatus,
              onScreenFailure: { onFailure($0.message) })
  }

  func receive(_ message: [String: Any]) {
    guard DesktopScreenBridge.validMessage(message) else { return }
    queue.async { [weak self] in self?.message(message) }
  }

  func setControl(_ enabled: Bool) {
    queue.async {
      guard !self.closed else { return }
      if !enabled { self.releaseHeldInputs() }
      self.controlRequested = enabled
      if !enabled { self.controlAsked = false }
      self.requestControlIfReady()
      self.updateControl()
    }
  }

  func pictureArrived() {
    queue.async {
      guard !self.closed, self.presentationVisible, !self.receivedPicture else { return }
      self.receivedPicture = true
      var payload: [String: Any] = ["live": true, "transport": "native-webrtc", "renderer": "Metal"]
      if let path = self.publishedPath { payload["path"] = path }
      if let relayed = self.publishedRelayed { payload["relayed"] = relayed }
      if let rttMs = self.publishedRttMs { payload["rttMs"] = rttMs }
      self.status(payload)
      self.pollTransportStats(force: true)
      self.updateControl()
    }
  }

  func setPresentationVisible(_ visible: Bool) {
    queue.async {
      guard !self.closed, self.presentationVisible != visible else { return }
      if !visible { self.releaseHeldInputs() }
      self.presentationVisible = visible
      // Once a picture has arrived on an active peer, transient visibility toggles must never
      // reset `receivedPicture` or flash `live: false` ("正在建立远程画面连接").
      if !(self.receivedPicture && self.peer != nil) {
        self.receivedPicture = false
        if visible { self.startedAt = CACurrentMediaTime() }
        self.status(["live": false])
      }
      self.updateControl()
    }
  }

  func setSmooth(_ enabled: Bool) {
    queue.async {
      guard !self.closed else { return }
      self.smooth = enabled
      let declined = ScreenPacing.declinePlayoutDelay(on: self.peer, enabled: enabled)
      self.status(["pacing": (enabled && declined) ? "smooth" : "immediate"])
    }
  }

  func setAudioMuted(_ muted: Bool) {
    queue.async {
      guard !self.closed else { return }
      self.audioMuted = muted
      self.audioPlayer.setMuted(muted)
      self.status(["audioMuted": muted])
    }
  }

  func stop() { queue.async { self.close() } }

  private func message(_ message: [String: Any]) {
    guard !closed else { return }
    if message["error"] is String { return fail(DesktopScreenFailure.fromHostError(message)) }
    if message["t"] as? String == "screen.configure" {
      // The web controller owns request IDs, but native input must observe the same barrier.
      // A new display, width or rate is applied in-band, as on the phone: the peer, track and
      // channels stay. Input waits for the matching acknowledgement (its generation), so a click
      // meant for the old display can't land on the new one; the few frames from the old display
      // still in flight are only shown.
      guard inputState.configure(message) else { return }
      releaseHeldInputs()
      controlAsked = false; controlTrusted = false
      updateControl()
      return
    }
    if let session = message["session"] as? [String: Any] {
      if session["t"] as? String == "error" { return fail(DesktopScreenFailure.fromSessionError(session)) }
      inputState.receive(session)
      // The host's helper takes held keys and the middle button: the view sends them that way.
      if session["t"] as? String == "capabilities", DesktopScreenBridge.boolean(session["keys"]) == true {
        DispatchQueue.main.async { [weak self] in self?.surface.physicalKeys = true }
      }
      requestControlIfReady()
      updateControl()
    }
    if let control = message["control"] as? [String: Any] {
      controlTrusted = DesktopScreenBridge.boolean(control["available"]) == true && DesktopScreenBridge.boolean(control["trusted"]) == true
      if controlRequested, !controlTrusted, (controlAsked || inputState.allowsInput) {
        releaseHeldInputs()
        controlRequested = false; controlAsked = false
        let reason = control["reason"] as? String ?? "远程电脑尚未允许控制，请在该电脑授予辅助功能权限后重试"
        status(["control": false, "controlRequested": false, "controlError": String(reason.prefix(2048))])
      }
      updateControl()
    }
    if let cursor = message["cursor"] as? [String: Any] { cursorMessage(cursor.merging(["t": "cursor"]) { _, new in new }) }
    if let audio = message["audio"] as? [String: Any] {
      if let muted = DesktopScreenBridge.boolean(audio["muted"]) {
        audioMuted = muted
        audioPlayer.setMuted(muted)
        status(["audioMuted": muted])
      } else if let enabled = DesktopScreenBridge.boolean(audio["enabled"]) {
        audioMuted = !enabled
        audioPlayer.setMuted(audioMuted)
        status(["audioMuted": audioMuted])
      }
    }
    guard let rtc = message["rtc"] as? [String: Any], let type = rtc["t"] as? String else { return }
    switch type {
    case "config": createPeer(rtc)
    case "offer": acceptOffer(rtc)
    case "ice": addCandidate(rtc)
    case "off": fail(DesktopScreenFailure.fromRtcOff(rtc))
    default: break
    }
  }

  /// Pre-initializes WebRTC SSL/field-trials, a reusable ECDSA DTLS certificate, and hardware
  /// decoder capability checks in a warm standby `--desktop-media` child without constructing an
  /// unused sender `RTCPeerConnectionFactory`.
  static func warmUp() {
    Engine.initialize()
    _ = Engine.certificate
    _ = VTIsHardwareDecodeSupported(kCMVideoCodecType_H264)
    _ = VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC)
  }

  private func createPeer(_ rtc: [String: Any]) {
    guard peer == nil else { return }
    Engine.initialize() // Share one-time SSL and field-trial init without creating a sender factory.
    virtualAddresses = Networks.virtualAddresses()
    let configuration = RTCConfiguration()
    configuration.sdpSemantics = .unifiedPlan
    configuration.bundlePolicy = .maxBundle
    configuration.rtcpMuxPolicy = .require
    configuration.continualGatheringPolicy = .gatherContinually
    configuration.disableLinkLocalNetworks = true
    configuration.shouldPruneTurnPorts = true
    configuration.shouldPresumeWritableWhenFullyRelayed = true
    configuration.enableDscp = true
    configuration.iceCandidatePoolSize = 2
    configuration.iceCheckMinInterval = NSNumber(value: 10)
    configuration.iceCheckIntervalWeakConnectivity = NSNumber(value: 15)
    configuration.rtcpVideoReportIntervalMs = 200
    if let certificate = Engine.certificate {
      configuration.certificate = certificate
    }
    configuration.iceServers = ((rtc["iceServers"] as? [[String: Any]]) ?? []).prefix(16).compactMap { server in
      let urls = (server["urls"] as? [String]) ?? (server["urls"] as? String).map { [$0] } ?? []
      let allowed = urls.prefix(8).filter { value in
        value.utf8.count <= 1024 && ["stun:", "stuns:", "turn:", "turns:"].contains(where: value.hasPrefix)
      }
      guard !allowed.isEmpty else { return nil }
      return RTCIceServer(urlStrings: allowed, username: String((server["username"] as? String ?? "").prefix(512)), credential: String((server["credential"] as? String ?? "").prefix(512)))
    }
    let decoder = DesktopScreenDecoderFactory(onStatus: { [weak self] status in
      self?.queue.async { [weak self] in self?.status(status) }
    }, onFailure: { [weak self] message in
      self?.queue.async { [weak self] in self?.fail(DesktopScreenFailure.fromDecoderError(message)) }
    })
    guard !decoder.supportedCodecs().isEmpty else {
      return fail(DesktopScreenFailure(
        code: DesktopScreenFailure.Code.decoderUnsupported,
        recoverable: true,
        fallbackImmediately: true,
        message: "此 Mac 不支持远程桌面硬件解码"
      ))
    }
    let factory = RTCPeerConnectionFactory(encoderFactory: nil, decoderFactory: decoder)
    self.factory = factory
    peer = factory.peerConnection(with: configuration, constraints: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil), delegate: self)
    if peer == nil {
      fail(DesktopScreenFailure(
        code: DesktopScreenFailure.Code.nativeUnavailable,
        recoverable: true,
        fallbackImmediately: true,
        message: "原生视频连接无法启动"
      ))
    }
  }

  private func acceptOffer(_ rtc: [String: Any]) {
    guard let peer, !negotiating, let sdp = rtc["sdp"] as? String, sdp.utf8.count < 128_000 else {
      return fail(DesktopScreenFailure(
        code: DesktopScreenFailure.Code.negotiationFailed,
        recoverable: true,
        fallbackImmediately: false,
        message: "电脑返回了无效的视频协商信息"
      ))
    }
    negotiating = true
    answerSent = false
    peer.setRemoteDescription(RTCSessionDescription(type: .offer, sdp: DesktopScreenCodec.canonicalNames(inOffer: sdp))) { [weak self, weak peer] error in
      self?.queue.async { [weak self, weak peer] in
        guard let self, let peer, !self.closed, self.peer === peer else { return }
        if error != nil {
          return self.fail(DesktopScreenFailure(
            code: DesktopScreenFailure.Code.negotiationFailed,
            recoverable: true,
            fallbackImmediately: false,
            message: "视频格式协商失败"
          ))
        }
        for candidate in self.candidates { peer.add(candidate) { _ in } }
        self.candidates.removeAll()
        self.attachTrack(peer)
        self.preferReceiveCodecs(peer)
        if self.smooth, let video = peer.transceivers.first(where: { $0.mediaType == .video }) {
          let declined = ScreenPacing.declinePlayoutDelay(video)
          self.status(["pacing": declined ? "smooth" : "immediate"])
        }
        peer.answer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { [weak self, weak peer] answer, error in
          self?.queue.async { [weak self, weak peer] in
            guard let self, let peer, !self.closed, self.peer === peer else { return }
            guard error == nil, let answer else {
              return self.fail(DesktopScreenFailure(
                code: DesktopScreenFailure.Code.negotiationFailed,
                recoverable: true,
                fallbackImmediately: false,
                message: "无法应答电脑的视频连接"
              ))
            }
            peer.setLocalDescription(answer) { [weak self, weak peer] error in
              self?.queue.async { [weak self, weak peer] in
                guard let self, let peer, !self.closed, self.peer === peer else { return }
                if error != nil {
                  return self.fail(DesktopScreenFailure(
                    code: DesktopScreenFailure.Code.negotiationFailed,
                    recoverable: true,
                    fallbackImmediately: false,
                    message: "视频连接应答失败"
                  ))
                }
                self.negotiating = false
                self.attachTrack(peer)
                self.signal(["t": "rtc.answer", "sdp": answer.sdp])
                self.answerSent = true
                if !self.pendingLocalCandidates.isEmpty {
                  let queued = self.pendingLocalCandidates
                  self.pendingLocalCandidates.removeAll()
                  for candidate in queued { self.signal(candidate) }
                }
              }
            }
          }
        }
      }
    }
  }

  private func addCandidate(_ rtc: [String: Any]) {
    guard let candidate = rtc["candidate"] as? String, candidate.utf8.count < 8192,
          let index = DesktopScreenBridge.integer(rtc["sdpMLineIndex"]), (0...65535).contains(index) else { return }
    let mid = (rtc["sdpMid"] as? String).map { String($0.prefix(256)) }
    let value = RTCIceCandidate(sdp: candidate, sdpMLineIndex: Int32(index), sdpMid: mid)
    if let peer, peer.remoteDescription != nil { peer.add(value) { _ in } }
    else if candidates.count < 256 { candidates.append(value) }
  }

  /// Intel prioritizes its broadly supported H.264 hardware path. Apple silicon prefers HEVC.
  /// Only codecs accepted by the hardware decoder factory are offered; neither uses FlexFEC,
  /// and auxiliary RTX/RED/ULPFEC payload types stay ordered after video codecs (matching iOS).
  private func preferReceiveCodecs(_ peer: RTCPeerConnection) {
    guard let factory, let transceiver = peer.transceivers.first(where: { $0.mediaType == .video }) else { return }
    let available = factory.rtpReceiverCapabilities(forKind: kRTCMediaStreamTrackKindVideo).codecs
      .filter { $0.name.uppercased() != "FLEXFEC-03" }
    #if arch(x86_64)
    let preferred = "H264"
    #else
    let preferred = preferH264 ? "H264" : "H265"
    #endif
    let auxiliary: Set<String> = ["RTX", "RED", "ULPFEC"]
    func rank(_ codec: RTCRtpCodecCapability) -> Int {
      let name = codec.name.uppercased()
      if name == preferred { return 0 }
      if name == "H265" || name == "H264" { return 1 }
      if auxiliary.contains(name) { return 3 }
      return 2
    }
    let codecs = available.enumerated()
      .sorted { a, b in
        let ra = rank(a.element), rb = rank(b.element)
        return ra != rb ? ra < rb : a.offset < b.offset
      }
      .map(\.element)
    guard codecs.contains(where: { ["H264", "H265"].contains($0.name.uppercased()) }) else { return }
    try? transceiver.setCodecPreferences(codecs, error: ())
  }

  private func attachTrack(_ peer: RTCPeerConnection) {
    guard let incoming = peer.transceivers.first(where: { $0.mediaType == .video })?.receiver.track as? RTCVideoTrack, incoming !== track else { return }
    track?.remove(surface)
    track = incoming
    incoming.add(surface)
  }

  private func requestControlIfReady() {
    guard controlRequested, !controlAsked, inputState.allowsInput else { return }
    if controlTrusted {
      // Pre-armed via `/stream?control=1` on updated hosts: control is already granted.
      controlAsked = true
      return
    }
    controlAsked = true
    var message: [String: Any] = ["t": "control"]
    message["screenGeneration"] = inputState.generation
    signal(message)
  }

  private func updateControl() {
    let enabled = !closed && presentationVisible && receivedPicture && inputState.allowsInput && controlRequested && controlTrusted && channels["input"]?.readyState == .open
    cursorSuppressLock.lock()
    _suppressCursorControl = enabled
    cursorSuppressLock.unlock()
    DispatchQueue.main.async { [weak self] in self?.surface.controlEnabled = enabled }
    if publishedControl != enabled || publishedControlRequested != controlRequested {
      publishedControl = enabled; publishedControlRequested = controlRequested
      status(["control": enabled, "controlRequested": controlRequested])
    }
  }

  /// Locale-independent fast JSON formatter for DataChannel `"move"` events (never uses `String(format:)`
  /// which emits `,` decimals on European locales and silently drops all pointer motion).
  static func moveJSON(x: Double, y: Double, sequence: Int, generation: Int?) -> String {
    let xs = DesktopMediaPipe.formatUnitFraction(x)
    let ys = DesktopMediaPipe.formatUnitFraction(y)
    if let generation {
      return "{\"t\":\"move\",\"x\":\(xs),\"y\":\(ys),\"i\":\(sequence),\"screenGeneration\":\(generation)}"
    }
    return "{\"t\":\"move\",\"x\":\(xs),\"y\":\(ys),\"i\":\(sequence)}"
  }

  /// Zero-allocation fast path for high-frequency pointer moves coming over `DesktopMediaPipe`.
  func inputMove(x: Double, y: Double, replaceable: Bool) {
    guard x.isFinite, y.isFinite, (0...1).contains(x), (0...1).contains(y) else { return }
    queue.async {
      guard !self.closed, self.presentationVisible, self.receivedPicture,
            self.inputState.allowsInput, self.controlRequested, self.controlTrusted else { return }
      self.sendMove(x: x, y: y, replaceable: replaceable)
    }
  }

  private func sendMove(x: Double, y: Double, replaceable: Bool) {
    guard let channel = channels[replaceable ? "pointer" : "input"], channel.readyState == .open else { return }
    if channel.bufferedAmount > (replaceable ? 16_384 : 262_144) {
      if !replaceable {
        fail(DesktopScreenFailure(
          code: DesktopScreenFailure.Code.transportDisconnected,
          recoverable: true,
          fallbackImmediately: false,
          message: "控制连接拥堵，请重新连接"
        ))
      }
      return
    }
    eventNumber += 1
    let line = Self.moveJSON(x: x, y: y, sequence: eventNumber, generation: inputState.generation)
    if !channel.sendData(RTCDataBuffer(data: Data(line.utf8), isBinary: false)) {
      if !replaceable {
        fail(DesktopScreenFailure(
          code: DesktopScreenFailure.Code.transportDisconnected,
          recoverable: true,
          fallbackImmediately: false,
          message: "控制连接已中断，请重新连接"
        ))
      }
      return
    }
    let now = CACurrentMediaTime()
    lastLocalMoveAt = now
    cursorSuppressLock.lock()
    _suppressCursorMoveAt = now
    cursorSuppressLock.unlock()
  }

  private func input(_ message: [String: Any], replaceable: Bool) {
    queue.async {
      guard !self.closed,
            let type = message["t"] as? String,
            ["move", "down", "up", "scroll", "key", "text", "keydown", "keyup"].contains(type) else { return }
      let gateOpen = self.presentationVisible && self.receivedPicture && self.inputState.allowsInput && self.controlRequested && self.controlTrusted
      if !gateOpen {
        // Always let releases for currently held keys/buttons pass so closing the input gate
        // right before a physical key-up/button-up never leaves stuck input on the remote host.
        let isHeldKeyUp = type == "keyup" && (message["c"] as? String).map { self.heldKeys.contains($0) } == true
        let isHeldMouseUp = type == "up" && (message["b"] as? String).map { self.heldButtons[$0] != nil } == true
        guard isHeldKeyUp || isHeldMouseUp else { return }
      }
      self.sendInput(message, replaceable: replaceable)
    }
  }

  private func sendInput(_ message: [String: Any], replaceable: Bool, failOnError: Bool = true) {
    guard let channel = channels[replaceable ? "pointer" : "input"], channel.readyState == .open else { return }
    if channel.bufferedAmount > (replaceable ? 16_384 : 262_144) {
      if !replaceable, failOnError {
        fail(DesktopScreenFailure(
          code: DesktopScreenFailure.Code.transportDisconnected,
          recoverable: true,
          fallbackImmediately: false,
          message: "控制连接拥堵，请重新连接"
        ))
      }
      return
    }
    eventNumber += 1
    let data: Data
    if message["t"] as? String == "move",
       let x = (message["x"] as? NSNumber)?.doubleValue, x.isFinite,
       let y = (message["y"] as? NSNumber)?.doubleValue, y.isFinite {
      // Fast-path high-frequency pointer moves without ObjC dictionary + JSONSerialization churn.
      data = Data(Self.moveJSON(x: x, y: y, sequence: eventNumber, generation: inputState.generation).utf8)
    } else {
      var event = message
      event["screenGeneration"] = inputState.generation
      event["i"] = eventNumber
      guard let encoded = try? JSONSerialization.data(withJSONObject: event), encoded.count <= 64_000 else { return }
      data = encoded
    }
    if !channel.sendData(RTCDataBuffer(data: data, isBinary: false)) {
      if !replaceable, failOnError {
        fail(DesktopScreenFailure(
          code: DesktopScreenFailure.Code.transportDisconnected,
          recoverable: true,
          fallbackImmediately: false,
          message: "控制连接已中断，请重新连接"
        ))
      }
      return
    }
    if message["t"] as? String == "move" {
      let now = CACurrentMediaTime()
      lastLocalMoveAt = now
      cursorSuppressLock.lock()
      _suppressCursorMoveAt = now
      cursorSuppressLock.unlock()
    }
    if let button = message["b"] as? String, ["left", "right", "middle"].contains(button) {
      if message["t"] as? String == "down" { heldButtons[button] = message }
      if message["t"] as? String == "up" { heldButtons.removeValue(forKey: button) }
    }
    if let code = message["c"] as? String {
      if message["t"] as? String == "keydown" { heldKeys.insert(code) }
      if message["t"] as? String == "keyup" { heldKeys.remove(code) }
    }
  }

  private static let modifierKeyCodes: Set<String> = [
    "ShiftLeft", "ShiftRight",
    "ControlLeft", "ControlRight",
    "AltLeft", "AltRight",
    "MetaLeft", "MetaRight",
    "CapsLock",
  ]

  private func releaseHeldInputs(failOnError: Bool = true) {
    let buttons = Array(heldButtons.values)
    heldButtons.removeAll()
    for var message in buttons {
      message["t"] = "up"
      sendInput(message, replaceable: false, failOnError: failOnError)
    }
    let keys = heldKeys
    heldKeys.removeAll()
    // Release regular keys before modifier keys so the remote host never sees bare characters
    // after modifiers lift or leaves modifiers stuck after closing the input gate.
    let regular = keys.filter { !Self.modifierKeyCodes.contains($0) }.sorted()
    let modifiers = keys.filter { Self.modifierKeyCodes.contains($0) }.sorted()
    for code in regular + modifiers {
      sendInput(["t": "keyup", "c": code], replaceable: false, failOnError: failOnError)
    }
  }

  private func cursorMessage(_ message: [String: Any]) {
    if message["t"] as? String == "cursor" {
      if let number = DesktopScreenBridge.integer(message["i"]) {
        guard number > cursorNumber else { return }
        cursorNumber = number
      }
      // While actively controlling, the local hardware NSCursor is authoritative and `cursorView`
      // is hidden; suppress high-rate position echoes so Electron's main thread stays completely idle.
      if publishedControl == true, CACurrentMediaTime() - lastLocalMoveAt < 0.25 {
        return
      }
    }
    DispatchQueue.main.async { [weak self] in self?.surface.updateCursor(message) }
  }

  private func checkConnection() {
    guard !closed else { return }
    let now = CACurrentMediaTime()
    if now - startedAt >= 10, inputState.finishCapabilitiesWait() { requestControlIfReady(); updateControl() }
    if presentationVisible, !receivedPicture, now - startedAt > 25 {
      return fail(DesktopScreenFailure(
        code: DesktopScreenFailure.Code.transportTimeout,
        recoverable: true,
        fallbackImmediately: false,
        message: "原生视频直连超时，请检查网络后重新连接"
      ))
    }
    if let disconnectedAt, now - disconnectedAt > 4 {
      fail(DesktopScreenFailure(
        code: DesktopScreenFailure.Code.transportDisconnected,
        recoverable: true,
        fallbackImmediately: false,
        message: "原生视频直连已中断，请重新连接"
      ))
    }
    if now - lastStatsPoll >= 2 { pollTransportStats(force: false) }
  }

  /// Classifies the selected ICE candidate pair into `relay`, `lan`, or `direct`.
  static func candidatePath(localType: String?, remoteType: String?, localAddress: String?, remoteAddress: String?) -> String? {
    let types = [localType, remoteType].compactMap { $0?.lowercased() }
    guard !types.isEmpty else { return nil }
    if types.contains("relay") { return "relay" }
    if let localAddress, let remoteAddress, isPrivateAddress(localAddress), isPrivateAddress(remoteAddress) {
      return "lan"
    }
    return "direct"
  }

  private static func isPrivateAddress(_ address: String) -> Bool {
    let lower = address.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lower.isEmpty { return false }
    if lower == "::1" || lower.hasPrefix("fc") || lower.hasPrefix("fd") || lower.hasPrefix("fe80:") { return true }
    if lower.hasPrefix("10.") || lower.hasPrefix("127.") || lower.hasPrefix("192.168.") || lower.hasPrefix("169.254.") { return true }
    if lower.hasPrefix("172.") {
      let parts = lower.split(separator: ".")
      if parts.count >= 2, let second = Int(parts[1]), (16...31).contains(second) { return true }
    }
    return false
  }

  private func pollTransportStats(force: Bool) {
    guard !closed, let peer, peer.iceConnectionState == .connected || peer.iceConnectionState == .completed else { return }
    let now = CACurrentMediaTime()
    if !force && now - lastStatsPoll < 2 { return }
    lastStatsPoll = now
    peer.statistics { [weak self, weak peer] report in
      self?.queue.async { [weak self, weak peer] in
        guard let self, let peer, !self.closed, self.peer === peer else { return }
        let reader = StatsReader(report: report)
        let pair = reader.pair ?? report.statistics.values.first {
          $0.type == "candidate-pair"
            && (($0.values["nominated"] as? Bool) == true || ($0.values["nominated"] as? NSNumber)?.boolValue == true)
            && ($0.values["state"] as? String == "succeeded")
        }
        guard let pair else { return }
        let local = reader.linked(pair, "localCandidateId")
        let remote = reader.linked(pair, "remoteCandidateId")
        let localType = StatsReader.text(local, "candidateType")
        let remoteType = StatsReader.text(remote, "candidateType")
        let localAddress = StatsReader.text(local, "address") ?? StatsReader.text(local, "ip")
        let remoteAddress = StatsReader.text(remote, "address") ?? StatsReader.text(remote, "ip")
        var update: [String: Any] = [:]
        if let path = Self.candidatePath(localType: localType, remoteType: remoteType, localAddress: localAddress, remoteAddress: remoteAddress) {
          let relayed = path == "relay"
          if self.publishedPath != path || self.publishedRelayed != relayed {
            self.publishedPath = path
            self.publishedRelayed = relayed
            update["path"] = path
            update["relayed"] = relayed
          }
        }
        if let rttSeconds = StatsReader.number(pair, "currentRoundTripTime"), rttSeconds.isFinite, rttSeconds >= 0 {
          let rttMs = Int((rttSeconds * 1000).rounded())
          if self.publishedRttMs != rttMs {
            self.publishedRttMs = rttMs
            update["rttMs"] = rttMs
          }
        }
        let sampleTime = CACurrentMediaTime()
        if let inbound = reader.first("inbound-rtp", kind: "video") {
          if let w = StatsReader.number(inbound, "frameWidth"), let h = StatsReader.number(inbound, "frameHeight"), w > 0, h > 0 {
            update["width"] = Int(w.rounded())
            update["height"] = Int(h.rounded())
          }
          if let decodedRate = self.inboundFrames.per(second: StatsReader.number(inbound, "framesDecoded"), at: sampleTime),
             decodedRate.isFinite, decodedRate >= 0 {
            update["fps"] = Int(decodedRate.rounded())
          } else if let reportedFps = StatsReader.number(inbound, "framesPerSecond"), reportedFps.isFinite, reportedFps >= 0 {
            update["fps"] = Int(reportedFps.rounded())
          }
          if let bytesPerSec = self.inboundBytes.per(second: StatsReader.number(inbound, "bytesReceived"), at: sampleTime),
             bytesPerSec.isFinite, bytesPerSec >= 0 {
            update["bitrateMbps"] = ((bytesPerSec * 8 / 1_000_000) * 10).rounded() / 10
          }
          if let codecRecord = reader.linked(inbound, "codecId"),
             let mime = StatsReader.text(codecRecord, "mimeType") {
            let short = mime.replacingOccurrences(of: "video/", with: "").uppercased()
            if !short.isEmpty { update["codec"] = short == "H265" ? "HEVC" : short }
          }
        }
        if !update.isEmpty {
          self.status(update)
        }
      }
    }
  }

  private func signal(_ message: [String: Any]) {
    guard !closed else { return }
    DispatchQueue.main.async { [weak self] in self?.onSignal(message) }
  }

  private func status(_ status: [String: Any]) {
    guard !closed else { return }
    DispatchQueue.main.async { [weak self] in self?.onStatus(status) }
  }

  private func fail(_ failure: DesktopScreenFailure) {
    guard !closed else { return }
    close()
    DispatchQueue.main.async { [weak self] in self?.onFailure(failure) }
  }

  private func close() {
    guard !closed else { return }
    // Release any held mouse buttons and physical keys BEFORE tearing down DataChannels/PeerConnection.
    releaseHeldInputs(failOnError: false)
    closed = true
    timer?.cancel(); timer = nil
    audioPlayer.stop()
    track?.remove(surface); track = nil
    for channel in channels.values { channel.delegate = nil }
    channels.removeAll(); candidates.removeAll(); pendingLocalCandidates.removeAll(); heldButtons.removeAll(); heldKeys.removeAll()
    answerSent = false
    cursorSuppressLock.lock()
    _suppressCursorControl = false
    cursorSuppressLock.unlock()
    peer?.delegate = nil
    peer?.close(); peer = nil; factory = nil
    DispatchQueue.main.async { [weak self] in self?.surface.stop() }
  }

  func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
    queue.async {
      guard !self.closed, self.peer === peerConnection else { return }
      // Drop host candidates on container bridges or virtual interfaces (OrbStack/Docker/etc.)
      // so LAN pairing stays fast and never competes against unreachable private subnets.
      if Networks.isUselessHost(candidate.sdp, virtual: self.virtualAddresses) { return }
      let payload: [String: Any] = ["t": "rtc.ice", "candidate": candidate.sdp, "sdpMid": candidate.sdpMid ?? NSNull(), "sdpMLineIndex": candidate.sdpMLineIndex]
      // Pooled ICE candidates (`iceCandidatePoolSize = 2`) can fire during `setLocalDescription`
      // before `rtc.answer` is emitted; hold them until `rtc.answer` is sent so senders never drop LAN host pairs.
      if self.answerSent {
        self.signal(payload)
      } else if self.pendingLocalCandidates.count < 128 {
        self.pendingLocalCandidates.append(payload)
      }
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
    queue.async {
      guard !self.closed, self.peer === peerConnection else { return }
      switch newState {
      case .connected, .completed:
        self.disconnectedAt = nil; self.attachTrack(peerConnection)
        self.status(["connected": true])
        self.pollTransportStats(force: true)
      case .disconnected: if self.disconnectedAt == nil { self.disconnectedAt = CACurrentMediaTime() }
      case .failed, .closed:
        self.fail(DesktopScreenFailure(
          code: DesktopScreenFailure.Code.transportDisconnected,
          recoverable: true,
          fallbackImmediately: false,
          message: "当前网络无法保持原生视频直连，请重新连接"
        ))
      default: break
      }
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
    queue.async {
      guard !self.closed, self.peer === peerConnection,
            ["input", "pointer", "cursor", "shape", "audio"].contains(dataChannel.label), self.channels[dataChannel.label] == nil else {
        dataChannel.close(); return
      }
      self.channels[dataChannel.label] = dataChannel
      dataChannel.delegate = self
      if dataChannel.label == "audio" {
        self.updateAudioStatus()
      } else {
        self.updateControl()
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
    queue.async {
      guard !self.closed, self.channels[dataChannel.label] === dataChannel else { return }
      if dataChannel.label == "audio" {
        self.updateAudioStatus()
        return
      }
      if dataChannel.label == "input", dataChannel.readyState == .closed {
        return self.fail(DesktopScreenFailure(
          code: DesktopScreenFailure.Code.transportDisconnected,
          recoverable: true,
          fallbackImmediately: false,
          message: "控制连接已中断，请重新连接"
        ))
      }
      self.updateControl()
    }
  }
  func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    if dataChannel.label == "audio" {
      guard buffer.isBinary,
            buffer.data.count >= ScreenAudioConstants.headerBytes,
            buffer.data.count <= ScreenAudioConstants.maxPacketBytes else { return }
      let data = buffer.data
      queue.async { [weak self] in
        guard let self, !self.closed, self.channels["audio"] === dataChannel else { return }
        self.audioPlayer.enqueue(data)
      }
      return
    }
    if dataChannel.label == "cursor" {
      // Skip 120 Hz JSONSerialization and queue dispatch while local hardware cursor is authoritative.
      cursorSuppressLock.lock()
      let suppress = _suppressCursorControl && (CACurrentMediaTime() - _suppressCursorMoveAt < 0.25)
      cursorSuppressLock.unlock()
      if suppress { return }
    }
    guard !buffer.isBinary, buffer.data.count <= 262_144,
          let message = (try? JSONSerialization.jsonObject(with: buffer.data)) as? [String: Any] else { return }
    queue.async {
      guard !self.closed, self.channels[dataChannel.label] === dataChannel,
            ["cursor", "shape"].contains(dataChannel.label), message["t"] as? String == dataChannel.label else { return }
      self.cursorMessage(message)
    }
  }

  private func updateAudioStatus() {
    let available = channels["audio"]?.readyState == .open
    guard publishedAudioAvailable != available else { return }
    publishedAudioAvailable = available
    status(["audioAvailable": available, "audioMuted": audioMuted])
  }
}

/// Shared validation keeps malformed bridge values and stale display acknowledgments inert.
struct DesktopScreenInputState {
  private(set) var generation: Int?
  var display: Int? { requestedDisplay }
  private var capabilitiesKnown = false
  private var supportsConfiguration = false
  private var requestID: Int?
  private var requestedDisplay: Int?
  private var requestedPaused = false
  private var awaitingConfiguration = false
  var allowsInput: Bool { capabilitiesKnown && !awaitingConfiguration && (!supportsConfiguration || generation != nil) }

  mutating func configure(_ message: [String: Any]) -> Bool {
    guard message["t"] as? String == "screen.configure", let request = DesktopScreenBridge.integer(message["requestId"]),
          request >= 0, request > (requestID ?? -1), let display = DesktopScreenBridge.integer(message["display"]), display >= 0,
          let paused = DesktopScreenBridge.boolean(message["paused"]) else { return false }
    requestID = request; requestedDisplay = display; requestedPaused = paused
    awaitingConfiguration = true
    return true
  }

  mutating func receive(_ message: [String: Any]) {
    switch message["t"] as? String {
    case "capabilities":
      guard DesktopScreenBridge.integer(message["version"]) == 1 else { return }
      guard let configure = DesktopScreenBridge.boolean(message["configure"]) else { return }
      capabilitiesKnown = true
      supportsConfiguration = configure
      if supportsConfiguration {
        if requestID == nil,
           let initialGeneration = DesktopScreenBridge.integer(message["generation"]),
           initialGeneration >= 0,
           let initialDisplay = DesktopScreenBridge.integer(message["display"]),
           initialDisplay >= 0,
           let initialPaused = DesktopScreenBridge.boolean(message["paused"]) {
          self.generation = initialGeneration
          self.requestedDisplay = initialDisplay
          self.requestedPaused = initialPaused
          self.awaitingConfiguration = initialPaused
        } else if generation == nil {
          awaitingConfiguration = true
        }
      }
    case "configured":
      guard supportsConfiguration, let request = DesktopScreenBridge.integer(message["requestId"]), request == requestID,
            let display = DesktopScreenBridge.integer(message["display"]), display == requestedDisplay,
            let generation = DesktopScreenBridge.integer(message["generation"]), generation >= 0,
            let paused = DesktopScreenBridge.boolean(message["paused"]), paused == requestedPaused else { return }
      self.generation = generation
      awaitingConfiguration = paused
    default: break
    }
  }

  mutating func finishCapabilitiesWait() -> Bool {
    guard !capabilitiesKnown else { return false }
    capabilitiesKnown = true
    return true
  }
}
