import CoreVideo
import Darwin
import Foundation
import LinkShellTransportShim

/// In-process single-process native receiver running directly inside `LinkShellNative.node` (Electron).
/// Links the Rust UDP transport (`LinkShellTransportShim`) + Apple VideoToolbox hardware decode
/// (`NativeVideoDecoder`) + direct Metal `DesktopScreenFrameSink` — ZERO `WebRTC.framework` symbols,
/// ZERO `--desktop-media` subprocess, ZERO Mach IOSurface IPC, ZERO stdin/stdout pipe JSON hops!
public final class NativeDirectReceiver {
  public var onSignal: (([String: Any]) -> Void)?
  public var onStatus: (([String: Any]) -> Void)?
  public var onCursor: (([String: Any]) -> Void)?
  public var onControlChanged: ((Bool, Bool) -> Void)?
  public var onAudioPacket: ((Data) -> Void)?
  public var onFallbackToWebRTC: ((String) -> Void)?
  public var onTerminalError: (([String: Any]) -> Void)?

  private let frameSink: DesktopScreenFrameSink
  private let queue = DispatchQueue(label: "linkshell.native.direct.receiver", qos: .userInteractive)
  private let decodeQueue = DispatchQueue(label: "linkshell.native.direct.decode", qos: .userInteractive)
  private let decoder = NativeVideoDecoder()
  private var transport: NativeTransportSession?
  private var statsTimer: DispatchSourceTimer?

  private let smoothLock = NSLock()
  private var smooth: Bool
  private var preferH264: Bool
  private var closed = false
  private var visible = true
  private var connected = false
  private var receivedFirstFrame = false
  private var fellBack = false

  // Input gating & generation state (mirrors `DesktopScreenInputState`)
  private var capabilitiesKnown = false
  private var configurable = false
  private var activeGeneration: UInt32 = 0
  private var pendingConfigRequestId: Int?
  private var paused = false
  private var controlRequested = false
  private var controlAsked = false
  private var controlTrusted = false
  private var physicalKeys = false
  private var publishedControl: Bool?
  private var lastLocalMoveAt: Double = -10
  private var lastCursorSeq: UInt32 = 0

  // Live telemetry counters
  private var decodedFramesSincePoll: UInt64 = 0
  private var lastStatsBytes: UInt64 = 0
  private var lastStatsAt: Double = 0
  private var lastWidth = 0
  private var lastHeight = 0
  private var lastCodec: NativeVideoCodec = .hevc
  private var lastChroma: NativeChromaMode = .yuv420
  private var lastIsLan = false
  private var lastRttUs: UInt32 = 0

  public init(frameSink: DesktopScreenFrameSink, smooth: Bool = false, preferH264: Bool = false) {
    self.frameSink = frameSink
    self.smooth = smooth
    self.preferH264 = preferH264
    if !preferH264 {
      NativeVideoDecoder.warmCapabilities()
    }
  }

  deinit {
    stop()
  }

  public func setSmooth(_ enabled: Bool) {
    smoothLock.lock()
    smooth = enabled
    smoothLock.unlock()
    queue.async { [weak self] in
      guard let self, !self.closed else { return }
      self.onStatus?(["pacing": enabled ? "smooth" : "immediate"])
    }
  }

  public func setVisible(_ enabled: Bool) {
    queue.async { [weak self] in
      guard let self, !self.closed else { return }
      self.visible = enabled
      self.updateControl()
    }
  }

  public func setControl(_ enabled: Bool) {
    queue.async { [weak self] in
      guard let self, !self.closed else { return }
      self.controlRequested = enabled
      if !enabled {
        self.controlAsked = false
        self.sendReleaseAll()
      }
      self.requestControlIfReady()
      self.updateControl()
    }
  }

  public func sendPointerMove(x: Double, y: Double, replaceable: Bool) {
    queue.async { [weak self] in
      guard let self, !self.closed, self.canSendInput, let transport = self.transport else { return }
      self.lastLocalMoveAt = ProcessInfo.processInfo.systemUptime
      transport.sendPointer(generation: self.activeGeneration, x: x, y: y, replaceable: replaceable)
    }
  }

  public func sendInput(_ command: [String: Any], replaceable: Bool) {
    queue.async { [weak self] in
      guard let self, !self.closed, self.canSendInput, let transport = self.transport else { return }
      if command["t"] as? String == "move",
         let x = (command["x"] as? NSNumber)?.doubleValue,
         let y = (command["y"] as? NSNumber)?.doubleValue {
        self.lastLocalMoveAt = ProcessInfo.processInfo.systemUptime
        transport.sendPointer(generation: self.activeGeneration, x: x, y: y, replaceable: replaceable)
        return
      }
      guard let packed = NativeCompactInput.pack(command: command) else { return }
      transport.sendInputEvent(generation: self.activeGeneration, kind: packed.kind, payload: packed.payload)
    }
  }

  /// Processes a signaling message from `/stream`. Returns `true` if handled natively.
  public func receiveSignal(_ message: [String: Any]) {
    queue.async { [weak self] in
      self?.handleSignal(message)
    }
  }

  public func stop() {
    queue.sync {
      guard !closed else { return }
      closed = true
      statsTimer?.cancel()
      statsTimer = nil
      transport?.close()
      transport = nil
    }
    decodeQueue.async { [decoder] in
      decoder.reset()
    }
  }

  private var canSendInput: Bool {
    !closed && visible && connected && receivedFirstFrame && controlRequested && controlTrusted
      && !paused && pendingConfigRequestId == nil && (!configurable || activeGeneration > 0)
  }

  private func handleSignal(_ message: [String: Any]) {
    guard !closed else { return }
    if message["error"] is String {
      onTerminalError?(message)
      return
    }
    if message["t"] as? String == "screen.configure" {
      if let reqId = DesktopScreenBridge.integer(message["requestId"]) {
        pendingConfigRequestId = reqId
      }
      if let isPaused = DesktopScreenBridge.boolean(message["paused"]) {
        paused = isPaused
      }
      sendReleaseAll()
      controlAsked = false
      controlTrusted = false
      transport?.resetRecovery()
      decodeQueue.async { [decoder] in decoder.reset() }
      updateControl()
      return
    }
    if let session = message["session"] as? [String: Any] {
      let kind = session["t"] as? String
      if kind == "error" {
        onTerminalError?(session)
        return
      }
      if kind == "capabilities" {
        capabilitiesKnown = true
        configurable = DesktopScreenBridge.boolean(session["configure"]) == true
        if let gen = DesktopScreenBridge.integer(session["generation"]), gen >= 0 {
          activeGeneration = UInt32(gen)
        }
        if let isPaused = DesktopScreenBridge.boolean(session["paused"]) {
          paused = isPaused
        }
        if DesktopScreenBridge.boolean(session["keys"]) == true {
          physicalKeys = true
        }
      } else if kind == "configured" {
        if let reqId = DesktopScreenBridge.integer(session["requestId"]),
           pendingConfigRequestId == nil || pendingConfigRequestId == reqId {
          pendingConfigRequestId = nil
          if let gen = DesktopScreenBridge.integer(session["generation"]), gen >= 0 {
            activeGeneration = UInt32(gen)
          }
          if let isPaused = DesktopScreenBridge.boolean(session["paused"]) {
            paused = isPaused
          }
        }
      }
      requestControlIfReady()
      updateControl()
    }
    if let control = message["control"] as? [String: Any] {
      let wasTrusted = controlTrusted
      controlTrusted = DesktopScreenBridge.boolean(control["available"]) == true
        && DesktopScreenBridge.boolean(control["trusted"]) == true
      if controlRequested && !controlTrusted && (controlAsked || capabilitiesKnown || connected) {
        sendReleaseAll()
        controlRequested = false
        controlAsked = false
        let reason = control["reason"] as? String ?? "远程电脑尚未允许控制，请在该电脑授予辅助功能权限后重试"
        onStatus?(["control": false, "controlRequested": false, "controlError": String(reason.prefix(2048))])
      } else if wasTrusted && !controlTrusted {
        sendReleaseAll()
      }
      updateControl()
    }
    if let native = message["native"] as? [String: Any], let kind = native["t"] as? String {
      switch kind {
      case "offer":
        acceptNativeOffer(native)
      case "off":
        triggerFallback(native["reason"] as? String ?? "native_unsupported")
      default:
        break
      }
    }
  }

  private func acceptNativeOffer(_ native: [String: Any]) {
    guard transport == nil, !fellBack else { return }
    guard let offerJson = native["offer"] as? String, !offerJson.isEmpty else {
      triggerFallback("invalid_native_offer")
      return
    }
    var cfg = NativeTransportConfig()
    cfg.bindAddr = "0.0.0.0:0"
    cfg.advertisedIPs = Self.localCandidateIPv4s()
    cfg.handshakeTimeoutMs = 1800
    cfg.frameDeadlineMs = 150
    cfg.supportsHevc = !preferH264 && NativeVideoDecoder.supportsHardwareHevc
    cfg.supportsYuv444 = !preferH264 && NativeVideoDecoder.supportsHardware444
    cfg.supportsLtr = true

    guard let session = NativeTransportSession(sender: false, config: cfg) else {
      triggerFallback("udp_socket_create_failed")
      return
    }

    session.onStateChanged = { [weak self] state, rttUs, isLan in
      self?.queue.async { [weak self] in
        guard let self, !self.closed else { return }
        self.lastRttUs = rttUs
        self.lastIsLan = isLan
        switch state {
        case .connected:
          self.connected = true
          self.startStatsTimerIfNeeded()
          self.requestControlIfReady()
          self.updateControl()
          self.onStatus?([
            "transport": "native-udp",
            "renderer": "Metal",
            "path": isLan ? "lan" : "direct",
            "relayed": false,
            "rttMs": Int((Double(rttUs) / 1000.0).rounded()),
          ])
        case .failed:
          if !self.receivedFirstFrame {
            self.triggerFallback("native_udp_handshake_timeout")
          } else {
            self.onTerminalError?([
              "error": "原生 UDP 直连中断，请重新连接",
              "code": "transport_disconnected",
              "recoverable": true,
            ])
          }
        case .disconnected:
          self.onTerminalError?([
            "error": "原生 UDP 直连已断开，请重新连接",
            "code": "transport_disconnected",
            "recoverable": true,
          ])
        default:
          break
        }
      }
    }

    session.onVideoFrame = { [weak self, weak session] meta, data in
      guard let self else { return }
      self.decodeQueue.async { [weak self, weak session] in
        guard let self else { return }
        let (frame, ok) = self.decoder.decode(annexB: data, codec: meta.codec, chroma: meta.chroma)
        // Only acknowledge an LTR token when hardware decode actually produced a decoded frame.
        session?.notifyFrameDecoded(frameId: meta.frameId, ltrToken: frame != nil ? meta.ltrToken : 0, ok: ok)
        if let frame {
          self.smoothLock.lock()
          let useSmooth = self.smooth
          self.smoothLock.unlock()
          if useSmooth {
            self.frameSink.receive(frame)
          } else {
            self.frameSink.receiveImmediate(frame)
          }
          self.queue.async { [weak self] in
            guard let self, !self.closed else { return }
            self.decodedFramesSincePoll += 1
            let formatChanged = self.lastWidth != frame.width
              || self.lastHeight != frame.height
              || self.lastCodec != meta.codec
              || self.lastChroma != meta.chroma
            self.lastWidth = frame.width
            self.lastHeight = frame.height
            self.lastCodec = meta.codec
            self.lastChroma = meta.chroma
            if !self.receivedFirstFrame || formatChanged {
              let wasFirst = !self.receivedFirstFrame
              self.receivedFirstFrame = true
              self.onStatus?([
                "live": true,
                "hardware": true,
                "transport": "native-udp",
                "renderer": "Metal",
                "codec": meta.isYuv444 ? "\(meta.codec.label) 4:4:4" : meta.codec.label,
                "chroma": meta.chroma.label,
                "width": frame.width,
                "height": frame.height,
                "path": self.lastIsLan ? "lan" : "direct",
                "relayed": false,
                "rttMs": Int((Double(self.lastRttUs) / 1000.0).rounded()),
              ])
              if wasFirst {
                self.updateControl()
              }
            }
          }
        } else if self.decoder.hasTerminalFailure {
          self.queue.async { [weak self] in
            self?.triggerFallback("native_decoder_failure")
          }
        }
      }
    }

    session.onCursorEvent = { [weak self] seq, x, y, _ in
      self?.queue.async { [weak self] in
        guard let self, !self.closed, seq > self.lastCursorSeq else { return }
        self.lastCursorSeq = seq
        if self.publishedControl == true,
           ProcessInfo.processInfo.systemUptime - self.lastLocalMoveAt < 0.25 {
          return
        }
        self.onCursor?(["t": "cursor", "x": x, "y": y, "i": Int(seq)])
      }
    }

    session.onControlMessage = { [weak self] data in
      guard let self, let msg = DesktopMediaIPC.message(data) else { return }
      if msg["t"] as? String == "shape" {
        self.onCursor?(msg)
      }
    }

    session.onAudioPacket = { [weak self] isMic, data in
      guard let self, !isMic else { return }
      self.onAudioPacket?(data)
    }

    guard let answerJson = session.receiverConnectOffer(json: offerJson) else {
      session.close()
      triggerFallback("native_offer_rejected")
      return
    }
    self.transport = session
    onSignal?(["t": "native.answer", "answer": answerJson])
  }

  private func triggerFallback(_ reason: String) {
    guard !fellBack, !closed else { return }
    fellBack = true
    statsTimer?.cancel()
    statsTimer = nil
    transport?.close()
    transport = nil
    onFallbackToWebRTC?(reason)
  }

  private func requestControlIfReady() {
    guard controlRequested, !controlAsked, !paused, pendingConfigRequestId == nil else { return }
    guard capabilitiesKnown || connected else { return }
    if configurable && activeGeneration == 0 { return }
    if controlTrusted {
      controlAsked = true
      return
    }
    controlAsked = true
    var msg: [String: Any] = ["t": "control"]
    if activeGeneration > 0 { msg["screenGeneration"] = Int(activeGeneration) }
    onSignal?(msg)
  }

  private func updateControl() {
    let enabled = canSendInput
    if publishedControl != enabled {
      publishedControl = enabled
      onControlChanged?(enabled, physicalKeys)
      onStatus?(["control": enabled, "controlRequested": controlRequested])
    }
  }

  private func sendReleaseAll() {
    transport?.sendInputEvent(generation: activeGeneration, kind: UInt8(LS_INPUT_RELEASE_ALL.rawValue), payload: Data())
  }

  private func startStatsTimerIfNeeded() {
    guard statsTimer == nil else { return }
    lastStatsAt = ProcessInfo.processInfo.systemUptime
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + 1, repeating: 1)
    timer.setEventHandler { [weak self] in
      self?.publishStats()
    }
    timer.resume()
    statsTimer = timer
  }

  private func publishStats() {
    guard !closed, connected, let stats = transport?.stats() else { return }
    let now = ProcessInfo.processInfo.systemUptime
    let dt = max(0.1, now - lastStatsAt)
    lastStatsAt = now
    let fps = Int((Double(decodedFramesSincePoll) / dt).rounded())
    decodedFramesSincePoll = 0
    let deltaBytes = stats.bytesReceived >= lastStatsBytes ? (stats.bytesReceived - lastStatsBytes) : 0
    lastStatsBytes = stats.bytesReceived
    let mbps = (Double(deltaBytes) * 8.0 / dt / 1_000_000.0 * 10.0).rounded() / 10.0
    onStatus?([
      "live": receivedFirstFrame,
      "hardware": true,
      "transport": "native-udp",
      "renderer": "Metal",
      "path": stats.isLan ? "lan" : "direct",
      "relayed": false,
      "rttMs": Int((Double(stats.rttUs) / 1000.0).rounded()),
      "fps": fps,
      "bitrateMbps": mbps,
      "width": lastWidth,
      "height": lastHeight,
      "codec": lastChroma == .yuv444 ? "\(lastCodec.label) 4:4:4" : lastCodec.label,
      "chroma": lastChroma.label,
      "fecRecovered": stats.fecRecoveredShards,
      "ltrRecoveries": stats.ltrRecoveries,
    ])
  }

  /// Enumerates active local IPv4 addresses (prioritizing `en*`, then Tailscale/VPN `utun*`,
  /// excluding loopback/link-local/proxy/container bridges) so the receiver advertises reachable
  /// UDP endpoints in `NativeAnswerTicket` for bidirectional hole-punching.
  private static func localCandidateIPv4s() -> [String] {
    let virtualPrefixes = ["bridge", "awdl", "llw", "anpi", "ap", "vmenet", "vnic", "vmnet", "gif", "stf", "lo"]
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0, let first = list else { return [] }
    defer { freeifaddrs(first) }
    var primary: [String] = []
    var secondary: [String] = []
    var seen: Set<String> = []
    var current: UnsafeMutablePointer<ifaddrs>? = first
    while let entry = current {
      let flags = Int32(entry.pointee.ifa_flags)
      let isUp = (flags & IFF_UP) != 0 && (flags & IFF_RUNNING) != 0
      let isLoopback = (flags & IFF_LOOPBACK) != 0
      if isUp && !isLoopback, let addr = entry.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) {
        let name = String(cString: entry.pointee.ifa_name)
        if virtualPrefixes.contains(where: { name.hasPrefix($0) }) {
          current = entry.pointee.ifa_next
          continue
        }
        var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
          let ip = String(cString: host)
          if !ip.hasPrefix("169.254.") && !ip.hasPrefix("198.18.") && !ip.hasPrefix("198.19.") && !ip.hasPrefix("127.") && seen.insert(ip).inserted {
            if name.hasPrefix("en") {
              primary.append(ip)
            } else {
              secondary.append(ip)
            }
          }
        }
      }
      current = entry.pointee.ifa_next
    }
    return Array((primary + secondary).prefix(8))
  }
}
