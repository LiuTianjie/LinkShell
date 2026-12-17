import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import LinkShellScreen

/// Direct UDP native screen sender backed by the Rust `linkshell_transport` core:
///   ScreenCaptureKit (BGRA 4:4:4 or NV12 4:2:0 + dirtyRects)
///   → DirtyRegionTracker
///   → VideoCompressor (low-latency hardware HEVC Main44410 / HEVC / H.264 + EnableLTR)
///   → NativeTransportSession (0-RTT XChaCha20-Poly1305 UDP + Cauchy RS-FEC + Desktop CC + LTR ACK)
///   ← Direct compact binary pointer / piggybacked reliable input → Control (CGEvent on inputQueue)
///
/// Zero WebRTC involvement on the media/control path; WebRTC remains untouched for fallback.
final class NativeScreenSender {
  let viewer: String

  private let link: Link
  private let initialScreen: Int
  private let initialMaxWidth: Int
  private let initialMaxFps: Int
  private let initialCodec: String
  private let initialChromaPref: String
  private let matchWanted: ScreenMatch.Wanted?
  private var audioEnabled: Bool
  private var excludesCurrentProcessAudio: Bool

  private let encodeQueue = DispatchQueue(label: "linkshell.native.encode", qos: .userInteractive)
  private let inputQueue = DispatchQueue(label: "linkshell.native.input", qos: .userInteractive)

  private var transport: NativeTransportSession?
  private var capturer: ScreenCapturer?
  private var display = Display.main
  private var match: ScreenMatch?
  private var matching = false
  private var awake: Awake?
  private var audioEncoder: ScreenAudioEncoder?

  // Encode-queue owned state
  private var compressor: VideoCompressor?
  private let dirtyTracker = DirtyRegionTracker()
  private var targetWidth = 0
  private var targetHeight = 0
  private var targetFps = 60
  private var activeCodec: NativeVideoCodec = .hevc
  private var activeChroma: NativeChromaMode = .yuv420
  private var lastBitrateBps: Int = 16_000_000
  private var lastKeyBudgetBytes: Int = 0
  private var forceNextKey = true
  private var transportConnected = false
  private var encodePaused = false
  private var nextFrameId: UInt32 = 1
  private let ltrLock = NSLock()
  private var ltrTokenMap: [UInt32: UInt64] = [:]
  private var ltrTokenOrder: [UInt32] = []
  private var lastAckedLtrToken: UInt32 = 0
  private var encodePeerSupportsLtr = true
  private var lastRecoveryTriggerAt: Double = 0

  // Input-queue owned state
  private var control: Control?
  private var inputClosed = false
  private var inputGate = ScreenInputGate()
  private var cachedBounds: (id: CGDirectDisplayID, rect: CGRect, at: TimeInterval) = (0, .zero, 0)
  private var cursorSeq: UInt32 = 1
  private var cursorTimer: DispatchSourceTimer?

  // Main-queue owned state
  private var closed = false
  private var answerReceived = false
  private var peerSupportsHevc = true
  private var peerSupportsYuv444 = false
  private var peerSupportsLtr = true
  private var configurations = ScreenConfigurationQueue()
  private var appliedConfiguration: ScreenConfiguration?
  private var heldConfiguration: [String: Any]?
  private var captureGeneration = 0
  private var shapeTimer: DispatchSourceTimer?
  private var statsTimer: DispatchSourceTimer?
  private var shapesSent: Set<String> = []
  private var shapeShown: String?

  init(viewer: String, command: [String: Any], link: Link) {
    self.viewer = viewer
    self.link = link
    self.initialScreen = (command["screen"] as? Int) ?? 0
    self.initialMaxWidth = min(max((command["maxWidth"] as? Int) ?? Tuning.defaultMaxWidth, Tuning.narrowestPicture), Tuning.widestPicture)
    let ceiling = (command["maxFps"] as? Int) ?? Tuning.fullFps
    self.initialMaxFps = [30, 60, 120].contains(ceiling) ? ceiling : Tuning.fullFps
    self.initialCodec = (command["codec"] as? String) == "h264" ? "h264" : "hevc"
    let rawChroma = (command["chroma"] as? String)?.lowercased() ?? "auto"
    self.initialChromaPref = ["444", "420", "auto"].contains(rawChroma) ? rawChroma : "auto"
    self.matchWanted = ScreenMatch.Wanted(command["match"])
    self.audioEnabled = (command["audio"] as? Bool) ?? false
    self.excludesCurrentProcessAudio = (command["excludesCurrentProcessAudio"] as? Bool) ?? false
    self.targetFps = self.initialMaxFps
  }

  func start() {
    guard !closed else { return }
    let localHardware444 = VideoCompressor.supportsHardware444()
    let want444 = initialCodec != "h264" && initialChromaPref != "420" && localHardware444
    let ips = Networks.localCandidateIPs(includeLoopback: Launch.has("--loopback") || Launch.dryRun)
    let advertised = ips.isEmpty ? ["127.0.0.1"] : ips

    var cfg = NativeTransportConfig()
    cfg.bindAddr = "0.0.0.0:0"
    cfg.advertisedIPs = advertised
    cfg.initialBitrateBps = 20_000_000
    cfg.minBitrateBps = 350_000
    cfg.maxBitrateBps = 65_000_000
    cfg.handshakeTimeoutMs = 2000
    cfg.frameDeadlineMs = 150
    cfg.supportsHevc = initialCodec != "h264"
    cfg.supportsYuv444 = want444
    cfg.supportsLtr = true

    guard let session = NativeTransportSession(sender: true, config: cfg),
          let offerJson = session.senderOfferJSON() else {
      emit(["t": "native.state", "state": "failed", "reason": "native_udp_init_failed"])
      close()
      return
    }
    transport = session
    wireTransportCallbacks(session)

    // Emit offer immediately before ScreenCaptureKit finishes warming up (saves 40-150 ms).
    emit([
      "t": "native.offer",
      "offer": offerJson,
      "codec": cfg.supportsHevc ? "hevc" : "h264",
      "chroma": want444 ? "444" : "420",
      "ltr": true,
    ])

    awake = Awake()
    resolveInitialDisplay()
  }

  func acceptAnswer(_ answerJson: String) {
    guard !closed, let transport else { return }
    // Read peer codec/chroma/LTR capabilities from the JSON answer ticket.
    if let data = answerJson.data(using: .utf8),
       let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
      let peerHevc = (obj["hevc"] as? Bool) ?? false
      let peer444 = (obj["yuv444"] as? Bool) ?? false
      let peerLtr = (obj["ltr"] as? Bool) ?? false
      self.answerReceived = true
      self.peerSupportsHevc = peerHevc
      self.peerSupportsYuv444 = peer444
      self.peerSupportsLtr = peerLtr
      let local444 = VideoCompressor.supportsHardware444()
      let chosenCodec: NativeVideoCodec = (initialCodec != "h264" && peerHevc) ? .hevc : .h264
      let chosenChroma: NativeChromaMode = (chosenCodec == .hevc && initialChromaPref != "420" && local444 && peer444) ? .yuv444 : .yuv420
      self.capturer?.setChroma444(chosenChroma == .yuv444)

      encodeQueue.async { [weak self] in
        guard let self else { return }
        self.encodePeerSupportsLtr = peerLtr
        let changed = self.activeCodec != chosenCodec || self.activeChroma != chosenChroma
        self.activeCodec = chosenCodec
        self.activeChroma = chosenChroma
        if changed {
          self.compressor = nil
          self.clearLtrTokens()
          self.lastAckedLtrToken = 0
          self.forceNextKey = true
        }
      }
    }

    if !transport.senderAcceptAnswer(json: answerJson) {
      emit(["t": "native.state", "state": "failed", "reason": "invalid_native_answer"])
      close()
    }
  }

  func configure(_ message: [String: Any]) {
    guard !closed else { return }
    if matching {
      heldConfiguration = message
      return
    }
    guard let config = ScreenConfiguration(message, defaultMaxFps: initialMaxFps) else { return }
    // Suspend input immediately before async capture transition completes.
    inputQueue.async { [weak self] in
      guard let self, !self.inputClosed else { return }
      self.inputGate.suspended = true
      self.control?.releaseAll()
    }
    configurations.enqueue(config)
    drainConfigurationQueue()
  }

  func setAudio(_ enabled: Bool, excludesCurrentProcessAudio: Bool? = nil) {
    guard !closed else { return }
    audioEnabled = enabled
    if let excludesCurrentProcessAudio {
      self.excludesCurrentProcessAudio = excludesCurrentProcessAudio
    }
    if enabled {
      let encoder = ensureAudioEncoder()
      capturer?.onAudio = { [weak encoder] sample in
        encoder?.append(sampleBuffer: sample)
      }
    } else {
      capturer?.onAudio = nil
      audioEncoder?.reset()
    }
    capturer?.setAudio(enabled, excludesCurrentProcessAudio: excludesCurrentProcessAudio)
  }

  func close() {
    guard !closed else { return }
    closed = true
    configurations.cancel()
    shapeTimer?.cancel()
    shapeTimer = nil
    statsTimer?.cancel()
    statsTimer = nil

    let cap = capturer
    capturer = nil
    cap?.onDirtyFrame = nil
    cap?.onAudio = nil
    cap?.onStop = nil
    cap?.stop()

    let tr = transport
    transport = nil
    tr?.close()

    inputQueue.async { [weak self] in
      guard let self else { return }
      self.inputClosed = true
      self.cursorTimer?.cancel()
      self.cursorTimer = nil
      self.control?.releaseAll()
      self.control = nil
    }

    encodeQueue.async { [weak self] in
      self?.compressor = nil
      self?.clearLtrTokens()
    }

    match?.end()
    match = nil
    awake = nil
    audioEncoder = nil
  }

  // MARK: - Transport Callbacks

  private func wireTransportCallbacks(_ session: NativeTransportSession) {
    session.onStateChanged = { [weak self] state, rttUs, isLan in
      guard let self else { return }
      let stateStr: String
      switch state {
      case .connecting: stateStr = "connecting"
      case .connected: stateStr = "connected"
      case .disconnected: stateStr = "disconnected"
      case .failed: stateStr = "failed"
      case .idle: stateStr = "idle"
      }
      self.encodeQueue.async { [weak self] in
        guard let self else { return }
        let wasConnected = self.transportConnected
        self.transportConnected = (state == .connected)
        if state == .connected && !wasConnected {
          self.forceNextKey = true
          self.dirtyTracker.reset()
        }
      }
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed else { return }
        self.emit([
          "t": "native.state",
          "state": stateStr,
          "rttMs": Double(rttUs) / 1000.0,
          "isLan": isLan,
        ])
        if state == .connected {
          self.capturer?.resendLatest()
          self.startCursorAndShapeTimers()
          self.startStatsTimer()
        } else if state == .failed || state == .disconnected {
          self.close()
        }
      }
    }

    session.onEncoderAdvice = { [weak self] advice in
      guard let self, advice.requestKeyframe || advice.requestLtrRefresh else { return }
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.closed else { return }
        let now = CACurrentMediaTime()
        // Immediately re-feed the last captured IOSurface when a recovery frame is requested
        // on a still desktop instead of waiting 1-2s for ScreenCapturer's idle repeat timer!
        guard now - self.lastRecoveryTriggerAt >= 0.03 else { return }
        self.lastRecoveryTriggerAt = now
        self.capturer?.resendLatest()
      }
    }

    session.onPointerEvent = { [weak self] event in
      self?.inputQueue.async { [weak self] in
        guard let self, !self.inputClosed, !self.inputGate.suspended else { return }
        if let expectedGen = self.inputGate.generation, Int(event.generation) != expectedGen {
          return
        }
        self.control?.handleMove(x: event.x, y: event.y)
      }
    }

    session.onInputEvent = { [weak self] event in
      self?.inputQueue.async { [weak self] in
        guard let self, !self.inputClosed, !self.inputGate.suspended else { return }
        if let expectedGen = self.inputGate.generation, Int(event.generation) != expectedGen {
          return
        }
        guard let command = NativeCompactInput.unpack(event: event) else { return }
        if command["t"] as? String == "releaseAll" {
          self.control?.releaseAll()
          return
        }
        self.control?.handle(command)
      }
    }
  }

  // MARK: - Display Resolution & Capture Lifecycle

  private func resolveInitialDisplay() {
    let chosen = Display.at(initialScreen) ?? Display.main
    display = chosen
    let defaultConfig = ScreenConfiguration(
      requestId: 0,
      screen: initialScreen,
      maxWidth: initialMaxWidth,
      maxFps: initialMaxFps,
      paused: false,
      inputGeneration: nil
    )

    if !Launch.dryRun, let wanted = matchWanted,
       let size = ScreenMatch.size(for: wanted, watching: chosen.bounds.size) {
      matching = true
      ScreenMatch.begin(watching: chosen.id, size: size, hz: Double(initialMaxFps), log: { _ in }) { [weak self] created in
        guard let self, !self.closed else { created?.end(); return }
        self.matching = false
        if let created {
          self.match = created
          self.display = Display(id: created.displayID)
        }
        self.setupControlForCurrentDisplay()
        if let held = self.heldConfiguration {
          self.heldConfiguration = nil
          self.configure(held)
        } else {
          self.applyCaptureConfiguration(defaultConfig, work: nil)
        }
      }
    } else {
      setupControlForCurrentDisplay()
      applyCaptureConfiguration(defaultConfig, work: nil)
    }
  }

  private func setupControlForCurrentDisplay() {
    let displayID = display.id
    let fallbackBounds = display.bounds
    inputQueue.async { [weak self] in
      guard let self, !self.inputClosed else { return }
      self.cachedBounds = (displayID, fallbackBounds, CACurrentMediaTime())
      self.control = Control(
        id: nil,
        link: self.link,
        bounds: { [weak self] in
          guard let self else { return fallbackBounds }
          let now = CACurrentMediaTime()
          if self.cachedBounds.id == displayID && now - self.cachedBounds.at < 0.25 {
            return self.cachedBounds.rect
          }
          let rect = CGDisplayBounds(displayID)
          let resolved = (rect.width > 1 && rect.height > 1) ? rect : fallbackBounds
          self.cachedBounds = (displayID, resolved, now)
          return resolved
        },
        everyPosition: { [weak self] x, y in
          guard let self, !self.inputClosed, let transport = self.transport else { return }
          let seq = self.cursorSeq
          self.cursorSeq &+= 1
          transport.sendCursor(seq: seq, x: x, y: y)
        }
      )
      self.control?.reportAfresh()
    }
  }

  private func drainConfigurationQueue() {
    guard let work = configurations.begin() else { return }
    let config = work.configuration
    if let applied = appliedConfiguration, applied.sameCapture(as: config) {
      finishConfiguration(work, ok: true, error: nil)
      return
    }
    if let applied = appliedConfiguration, applied.sameStream(as: config), !config.paused, let capturer {
      let nextFps = config.maxFps
      encodeQueue.async { [weak self] in
        guard let self else { return }
        let prevFps = self.targetFps
        self.targetFps = nextFps
        let prevSpeedFirst = self.activeChroma == .yuv420 && (self.targetWidth * self.targetHeight >= 2560 * 1440 || prevFps > 60)
        let nextSpeedFirst = self.activeChroma == .yuv420 && (self.targetWidth * self.targetHeight >= 2560 * 1440 || nextFps > 60)
        if prevSpeedFirst != nextSpeedFirst {
          self.compressor = nil
          self.clearLtrTokens()
          self.lastAckedLtrToken = 0
          self.forceNextKey = true
        } else if let compressor = self.compressor {
          let ceiling = Int(Double(self.lastBitrateBps) * 1.45)
          compressor.setRates(bitrate: self.lastBitrateBps, ceiling: ceiling, fps: nextFps)
        }
      }
      capturer.setRate(nextFps) { [weak self] err in
        DispatchQueue.main.async {
          guard let self, !self.closed else { return }
          if err == nil { self.appliedConfiguration = config }
          self.finishConfiguration(work, ok: err == nil, error: err)
        }
      }
      return
    }
    applyCaptureConfiguration(config, work: work)
  }

  private func applyCaptureConfiguration(_ config: ScreenConfiguration, work: ScreenConfigurationQueue.Work?) {
    captureGeneration += 1
    let gen = captureGeneration
    let previous = capturer
    capturer = nil
    previous?.onDirtyFrame = nil
    previous?.onAudio = nil
    previous?.onStop = nil

    let proceed = { [weak self] in
      guard let self, !self.closed, self.captureGeneration == gen else { return }
      if config.paused {
        self.encodeQueue.async { [weak self] in
          self?.encodePaused = true
          self?.compressor = nil
          self?.clearLtrTokens()
        }
        self.transport?.resetRecovery()
        self.appliedConfiguration = config
        if let work { self.finishConfiguration(work, ok: true, error: nil) }
        return
      }

      if config.screen != self.initialScreen || self.match == nil {
        if let nextDisplay = Display.at(config.screen) {
          self.display = nextDisplay
          self.setupControlForCurrentDisplay()
        }
      }

      let pixels = self.display.pictureSize(maxWidth: config.maxWidth)
      let allow444 = self.initialCodec != "h264" && self.initialChromaPref != "420" && VideoCompressor.supportsHardware444()
      let chosenCodec: NativeVideoCodec = (self.initialCodec != "h264" && self.peerSupportsHevc) ? .hevc : .h264
      let chosenChroma: NativeChromaMode = (chosenCodec == .hevc && allow444 && self.peerSupportsYuv444) ? .yuv444 : .yuv420
      let want444Capture = self.answerReceived ? (chosenChroma == .yuv444) : allow444

      self.encodeQueue.async { [weak self] in
        guard let self else { return }
        self.encodePaused = false
        self.targetWidth = pixels.width
        self.targetHeight = pixels.height
        self.targetFps = config.maxFps
        self.activeCodec = chosenCodec
        self.activeChroma = chosenChroma
        self.compressor = nil
        self.dirtyTracker.reset()
        self.clearLtrTokens()
        self.lastAckedLtrToken = 0
        self.forceNextKey = true
      }
      self.transport?.resetRecovery()

      let newCapturer = ScreenCapturer()
      newCapturer.onStop = { [weak self] reason in
        DispatchQueue.main.async {
          guard let self, !self.closed, self.capturer === newCapturer else { return }
          self.emit(["t": "native.state", "state": "failed", "reason": reason])
          self.close()
        }
      }
      newCapturer.onDirtyFrame = { [weak self] pixelBuffer, stampNs, displayedSec, dirtyRects, isRepeat in
        self?.handleCapturedFrame(pixelBuffer: pixelBuffer, stampNs: stampNs, displayedSec: displayedSec, dirtyRects: dirtyRects, isRepeat: isRepeat)
      }
      if self.audioEnabled {
        let encoder = self.ensureAudioEncoder()
        newCapturer.onAudio = { [weak encoder] sample in
          encoder?.append(sampleBuffer: sample)
        }
      }
      self.capturer = newCapturer
      newCapturer.start(
        display: self.display,
        width: pixels.width,
        height: pixels.height,
        fps: config.maxFps,
        audio: self.audioEnabled,
        excludesCurrentProcessAudio: self.excludesCurrentProcessAudio,
        allowCachedContent: true,
        chroma444: want444Capture
      ) { [weak self] error in
        DispatchQueue.main.async {
          guard let self, !self.closed, self.captureGeneration == gen else { return }
          if let error {
            if let work {
              self.finishConfiguration(work, ok: false, error: error)
            } else {
              self.emit(["t": "native.state", "state": "failed", "reason": error])
              self.close()
            }
            return
          }
          self.appliedConfiguration = config
          if let work {
            self.finishConfiguration(work, ok: true, error: nil)
          }
        }
      }
    }

    if let previous {
      previous.stop { _ in
        DispatchQueue.main.async { proceed() }
      }
    } else {
      proceed()
    }
  }

  private func finishConfiguration(_ work: ScreenConfigurationQueue.Work, ok: Bool, error: String?) {
    let config = work.configuration
    let isLatest = configurations.isCurrent(work)
    configurations.finish(work)
    if ok && isLatest {
      inputQueue.async { [weak self] in
        guard let self, !self.inputClosed else { return }
        self.inputGate.apply(config)
      }
      if let gen = config.inputGeneration {
        transport?.setInputGeneration(UInt32(gen), enabled: !config.paused)
      }
      shapesSent.removeAll()
      shapeShown = nil
    }
    if !ok {
      emit([
        "t": "native.configure.error",
        "requestId": config.requestId,
        "message": error ?? "屏幕设置未能应用，请重试",
      ])
    } else {
      let pixels = display.pictureSize(maxWidth: config.maxWidth)
      var reply: [String: Any] = [
        "t": "native.configured",
        "requestId": config.requestId,
        "ok": true,
        "paused": config.paused,
        "screen": config.screen,
        "width": pixels.width,
        "height": pixels.height,
        "maxFps": config.maxFps,
      ]
      if let gen = config.inputGeneration { reply["generation"] = gen }
      emit(reply)
    }
    drainConfigurationQueue()
  }

  @discardableResult
  private func ensureAudioEncoder() -> ScreenAudioEncoder {
    if let existing = audioEncoder { return existing }
    let created = ScreenAudioEncoder(preferOpus: true) { [weak self] packet in
      self?.transport?.sendAudio(isMic: false, data: packet)
    }
    audioEncoder = created
    return created
  }

  // MARK: - Hardware Encode + LTR + Dirty-Region Pipeline

  private func handleCapturedFrame(
    pixelBuffer: CVPixelBuffer,
    stampNs: Int64,
    displayedSec: Double,
    dirtyRects: [CGRect]?,
    isRepeat: Bool
  ) {
    encodeQueue.async { [weak self] in
      guard let self, !self.encodePaused, self.transportConnected, let transport = self.transport else { return }
      let width = CVPixelBufferGetWidth(pixelBuffer)
      let height = CVPixelBufferGetHeight(pixelBuffer)
      guard width > 0, height > 0 else { return }

      let decision = self.dirtyTracker.evaluate(
        dirtyRects: dirtyRects,
        frameSize: CGSize(width: width, height: height),
        nowSeconds: displayedSec,
        isRepeat: isRepeat
      )
      guard let advice = transport.queryEncoderAdvice(dirtyPct: decision.dirtyPct) else { return }

      let needKey = self.forceNextKey || advice.requestKeyframe
      let needLtrRefresh = !needKey && advice.requestLtrRefresh && self.encodePeerSupportsLtr
      if decision.shouldSkipDuplicate && !needKey && !needLtrRefresh && !decision.shouldRefineStill {
        return
      }
      if !advice.admitFrame && !needKey && !needLtrRefresh {
        return
      }

      guard let compressor = self.ensureCompressor(width: width, height: height, advice: advice) else { return }

      // Track bitrate & keyframe budget smoothly without churning VT properties on every frame.
      let scaledBitrate = max(350_000, min(65_000_000, Int(Double(advice.targetBitrateBps) * decision.bitrateScale)))
      if abs(scaledBitrate - self.lastBitrateBps) * 10 >= max(1, self.lastBitrateBps) {
        self.lastBitrateBps = scaledBitrate
        let ceiling = Int(Double(scaledBitrate) * 1.45)
        compressor.setRates(bitrate: scaledBitrate, ceiling: ceiling, fps: self.targetFps)
      }
      let keyBudget = Int(advice.keyframeBudgetBytes)
      if keyBudget > 0 && keyBudget != self.lastKeyBudgetBytes {
        self.lastKeyBudgetBytes = keyBudget
        compressor.keyPlan = VideoCompressor.KeyPlan(
          budget: keyBudget,
          finest: decision.shouldRefineStill ? 20 : nil
        )
      }

      var ackedTokens: [UInt64] = []
      if compressor.longTermReferences, advice.hasAckedLtr, advice.ackedLtrToken != 0,
         advice.ackedLtrToken != self.lastAckedLtrToken {
        self.lastAckedLtrToken = advice.ackedLtrToken
        let fullToken = self.lookupLtrToken(advice.ackedLtrToken) ?? UInt64(advice.ackedLtrToken)
        ackedTokens.append(fullToken)
      }

      let pts = CMTime(value: stampNs, timescale: 1_000_000_000)
      let wantKey = needKey
      let wantRefresh = needLtrRefresh && compressor.longTermReferences
      if wantKey { self.forceNextKey = false }

      let capturedUs = UInt64(max(0, stampNs / 1000))
      let activeCodec = self.activeCodec
      let activeChroma = compressor.actualChroma == .yuv444 ? NativeChromaMode.yuv444 : NativeChromaMode.yuv420
      let dirtyPct = decision.dirtyPct
      let frameId = self.nextFrameId
      self.nextFrameId &+= 1

      compressor.encode(
        pixelBuffer,
        at: pts,
        key: wantKey,
        refresh: wantRefresh,
        acknowledged: ackedTokens
      ) { [weak self] result in
        guard let self, case .success(let frame?) = result else { return }
        guard let annexB = frame.accessUnit(), !annexB.isEmpty else { return }
        var flags: UInt8 = 0
        if frame.key { flags |= NativeFrameFlags.key }
        if wantRefresh && !frame.key { flags |= NativeFrameFlags.ltrRefresh }
        if activeChroma == .yuv444 { flags |= NativeFrameFlags.yuv444 }

        var ltrToken32: UInt32 = 0
        if let token64 = frame.referenceToken {
          ltrToken32 = UInt32(truncatingIfNeeded: token64)
          if ltrToken32 == 0 { ltrToken32 = 1 }
          flags |= NativeFrameFlags.ltrMark
          // Record synchronously BEFORE sending over UDP so a fast LAN ACK can never race ahead!
          self.recordLtrToken(token32: ltrToken32, token64: token64)
        }

        let meta = NativeFrameMeta(
          frameId: frameId,
          refFrameId: 0,
          ltrToken: ltrToken32,
          capturedUs: capturedUs,
          width: UInt16(min(width, Int(UInt16.max))),
          height: UInt16(min(height, Int(UInt16.max))),
          codec: activeCodec,
          chroma: activeChroma,
          flags: flags,
          dirtyPct: dirtyPct
        )
        transport.sendVideoFrame(meta: meta, data: annexB)
      }
    }
  }

  private func recordLtrToken(token32: UInt32, token64: UInt64) {
    ltrLock.lock()
    defer { ltrLock.unlock() }
    if ltrTokenMap[token32] == nil {
      ltrTokenOrder.append(token32)
    }
    ltrTokenMap[token32] = token64
    while ltrTokenOrder.count > 64 {
      let oldest = ltrTokenOrder.removeFirst()
      ltrTokenMap.removeValue(forKey: oldest)
    }
  }

  private func lookupLtrToken(_ token32: UInt32) -> UInt64? {
    ltrLock.lock()
    defer { ltrLock.unlock() }
    return ltrTokenMap[token32]
  }

  private func clearLtrTokens() {
    ltrLock.lock()
    ltrTokenMap.removeAll(keepingCapacity: true)
    ltrTokenOrder.removeAll(keepingCapacity: true)
    ltrLock.unlock()
  }

  private func ensureCompressor(width: Int, height: Int, advice: NativeEncoderAdvice) -> VideoCompressor? {
    if let existing = compressor, existing.width == width, existing.height == height {
      return existing
    }
    let earlier = compressor
    let bitrate = max(500_000, Int(advice.targetBitrateBps))
    let codecType: CMVideoCodecType = activeCodec == .hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
    let chromaMode: VideoCompressor.ChromaMode = (activeCodec == .hevc && activeChroma == .yuv444) ? .yuv444 : .yuv420
    let highResOrHighFps = width * height >= 2560 * 1440 || targetFps > 60
    var setup = VideoCompressor.Setup(
      width: width,
      height: height,
      fps: targetFps,
      bitrate: bitrate,
      ceiling: Int(Double(bitrate) * 1.45),
      profile: .high,
      lowLatency: true,
      longTermReferences: encodePeerSupportsLtr,
      codec: codecType,
      chroma: chromaMode,
      speedFirst: chromaMode == .yuv420 && highResOrHighFps
    )
    if let created = try? VideoCompressor(setup) {
      if let earlier { created.learn(from: earlier) }
      compressor = created
      activeChroma = created.actualChroma == .yuv444 ? .yuv444 : .yuv420
      lastBitrateBps = bitrate
      return created
    }
    // Fallback to H.264 4:2:0 if HEVC initialization failed on this Mac.
    setup.codec = kCMVideoCodecType_H264
    setup.chroma = .yuv420
    setup.speedFirst = highResOrHighFps
    if let fallback = try? VideoCompressor(setup) {
      if let earlier { fallback.learn(from: earlier) }
      compressor = fallback
      activeCodec = .h264
      activeChroma = .yuv420
      lastBitrateBps = bitrate
      return fallback
    }
    return nil
  }

  // MARK: - Cursor, Shape, and Telemetry Timers

  private func startCursorAndShapeTimers() {
    inputQueue.async { [weak self] in
      guard let self, !self.inputClosed, self.cursorTimer == nil else { return }
      let timer = DispatchSource.makeTimerSource(queue: self.inputQueue)
      timer.schedule(deadline: .now(), repeating: .milliseconds(8), leeway: .milliseconds(2))
      timer.setEventHandler { [weak self] in
        guard let self, !self.inputClosed else { return }
        self.control?.report()
      }
      timer.resume()
      self.cursorTimer = timer
    }

    if shapeTimer == nil {
      let timer = DispatchSource.makeTimerSource(queue: .main)
      timer.schedule(deadline: .now(), repeating: .milliseconds(200), leeway: .milliseconds(40))
      timer.setEventHandler { [weak self] in
        self?.pollCursorShape()
      }
      timer.resume()
      shapeTimer = timer
    }
  }

  private func pollCursorShape() {
    guard !closed, let transport, let shape = PointerShape.current() else { return }
    guard shape.id != shapeShown else { return }
    shapeShown = shape.id
    let bounds = display.bounds
    let payload: [String: Any]
    if shapesSent.insert(shape.id).inserted {
      payload = [
        "t": "shape",
        "id": shape.id,
        "png": shape.png.base64EncodedString(),
        "w": shape.width,
        "h": shape.height,
        "hotX": shape.hotX,
        "hotY": shape.hotY,
        "scale": shape.scale,
        "displayW": Double(bounds.width),
        "displayH": Double(bounds.height),
      ]
    } else {
      payload = ["t": "shape", "id": shape.id]
    }
    if let data = try? JSONSerialization.data(withJSONObject: payload) {
      transport.sendControl(data)
    }
  }

  private func startStatsTimer() {
    guard statsTimer == nil else { return }
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(100))
    timer.setEventHandler { [weak self] in
      guard let self, !self.closed, let stats = self.transport?.stats() else { return }
      self.emit([
        "t": "native.stats",
        "rttMs": Double(stats.rttUs) / 1000.0,
        "owdExcessMs": Double(stats.owdExcessUs) / 1000.0,
        "targetKbps": Int(stats.targetBitrateBps / 1000),
        "deliveredKbps": Int(stats.deliveredBitrateBps / 1000),
        "fecPct": Int(stats.fecOverheadPct),
        "randomLoss": Double(stats.randomLossRate),
        "congestionLoss": Double(stats.congestionLossRate),
        "ltrRecoveries": Int(stats.ltrRecoveries),
        "keyframeRecoveries": Int(stats.keyframeRecoveries),
        "nackRetransmits": Int(stats.nackRetransmits),
        "fecRecovered": Int(stats.fecRecoveredShards),
        "framesSent": Int(stats.framesSent),
        "isLan": stats.isLan,
      ])
    }
    timer.resume()
    statsTimer = timer
  }

  private func emit(_ payload: [String: Any]) {
    var msg = payload
    msg["v"] = viewer
    link.emit(msg)
  }
}
