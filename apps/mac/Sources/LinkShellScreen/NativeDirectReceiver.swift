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
  /// Live AI downlink voice packet (`NativeAudioChannel.liveAi = 2`).
  public var onLiveAiAudioPacket: ((Data) -> Void)?
  /// Live vector overlay control message (`t == "live.overlay"`).
  public var onLiveOverlay: (([String: Any]) -> Void)?
  /// Instant Live AI audio flush control message (`t == "live.audioFlush"`).
  public var onLiveAudioFlush: ((UInt16) -> Void)?
  /// Live voice session hint (`t == "live.voice"`).
  public var onLiveVoiceHint: (([String: Any]) -> Void)?
  public var onFallbackToWebRTC: ((String) -> Void)?
  public var onWarmFallbackNeeded: (() -> Void)?
  public var onTerminalError: (([String: Any]) -> Void)?

  private static let queueKey = DispatchSpecificKey<UInt8>()
  private let frameSink: DesktopScreenFrameSink
  private let queue = DispatchQueue(label: "linkshell.native.direct.receiver", qos: .userInteractive)
  private let decodeQueue = DispatchQueue(label: "linkshell.native.direct.decode", qos: .userInteractive)
  private let decoder = NativeVideoDecoder()
  private var transport: NativeTransportSession?
  private var statsTimer: DispatchSourceTimer?

  // Bounded single-consumer decode mailbox: absorbs 3–16 frame Wi-Fi aggregation / `take_ready()`
  // bursts (hardware VT drains 16 HEVC frames in ~15–25 ms with zero recovery) while shedding
  // genuinely backed-up delta queues (> 24 frames or > 400 ms old, aligned with 400 ms transport
  // frame deadline so 150–332 ms Wi-Fi radio pauses never trigger false discontinuity storms).
  public static let maxPendingDecodeFrames = 24
  public static let maxPendingDecodeAgeSeconds: Double = 0.400

  public enum DecodeFeedback: Equatable, Sendable {
    /// Hardware decode succeeded (or stored parameter sets) -> `decode_ok = 1`.
    case ok
    /// Non-VT queue shed or continuity gap with intact DPB -> `decode_ok = 2` (`RECOVERY_EXPIRED`).
    case discontinuity
    /// Cold start, parameter-set mismatch, or actual VT failure -> `decode_ok = 0` (`RECOVERY_DECODE_ERR`).
    case error
  }

  private struct PendingDecodeFrame {
    let meta: NativeFrameMeta
    let data: Data
    let session: NativeTransportSession?
    let enqueuedAt: Double
  }

  private let decodeMailboxLock = NSLock()
  private var pendingDecodeFrames: [PendingDecodeFrame] = []
  private var decodeConsumerRunning = false
  private var pendingDecoderRecovery = false
  private var pendingDecoderReset = false
  private var decodeShedCount: UInt64 = 0
  internal var nowUptime: () -> Double = { ProcessInfo.processInfo.systemUptime }
  internal var onDecodeFeedbackForTesting: ((UInt32, UInt32, DecodeFeedback) -> Void)?
  internal var beforeDecodeFrameForTesting: ((NativeFrameMeta) -> Void)?

  public var shedCount: UInt64 {
    decodeMailboxLock.lock()
    defer { decodeMailboxLock.unlock() }
    return decodeShedCount
  }

  private let smoothLock = NSLock()
  private var smooth: Bool
  private var preferH264: Bool
  private var closed = false
  private var visible = true
  private var connected = false
  private var receivedFirstFrame = false
  private var fellBack = false
  private var audioAvailable = false
  private var audioMuted: Bool

  // Input gating & generation state (mirrors `DesktopScreenInputState`)
  private var capabilitiesKnown = false
  private var configurable = false
  private var activeGeneration: UInt32 = 0
  private var pendingConfigRequestId: Int?
  private var paused = false
  private var lastConfirmedPaused = false
  private var controlRequested = false
  private var controlAsked = false
  private var controlTrusted = false
  private var physicalKeys = false
  private var publishedControl: Bool?
  private var lastLocalMoveAt: Double = -10
  private var lastCursorSeq: UInt32 = 0
  private var lastPointerX: Double = 0.5
  private var lastPointerY: Double = 0.5
  private var hasLastPointer = false
  private var scrollAccumDx: Double = 0
  private var scrollAccumDy: Double = 0
  private var scrollAccumMods: UInt8 = 0
  private var lastScrollPointerSentAt: Double = -10
  private var scrollFlushTimer: DispatchSourceTimer?

  // Live telemetry counters (updated lock-only on `decodeQueue` hot path so steady-state 120 Hz
  // decoded frames never dispatch closures onto the shared control/stats `queue`).
  private let frameTelemetryLock = NSLock()
  private var decodedFramesSincePoll: UInt64 = 0
  private var hotReceivedFirstFrame = false
  private var lastStatsBytes: UInt64 = 0
  private var lastStatsAt: Double = 0
  private var lastWidth = 0
  private var lastHeight = 0
  private var lastCodec: NativeVideoCodec = .hevc
  private var lastChroma: NativeChromaMode = .yuv420
  private var lastIsLan = false
  private var lastIsRelayed = false
  private var lastReportedRelayed: Bool?
  private var lastRttUs: UInt32 = 0

  // Phase 6B TURN credentials & early remote trickle candidate buffer (owned by `queue`)
  private static let maxPendingRemoteCandidates = 64
  private var configuredTurnServersJson: String?
  private var configuredTurnMaxKbps: UInt32?
  private var configuredFastRelay = false
  private var pendingRemoteCandidates: [String] = []
  internal var stunServersOverride: String?

  public init(
    frameSink: DesktopScreenFrameSink,
    smooth: Bool = false,
    preferH264: Bool = false,
    audioMuted: Bool = false
  ) {
    self.frameSink = frameSink
    self.smooth = smooth
    self.preferH264 = preferH264
    self.audioMuted = audioMuted
    queue.setSpecific(key: Self.queueKey, value: 1)
    if !preferH264 {
      NativeVideoDecoder.warmCapabilities()
    }
  }

  deinit {
    // Never call `queue.sync` from `deinit`: if a closure on `queue` held the last strong reference
    // to `self`, `deinit` executes on `queue` and `queue.sync` triggers a GCD self-deadlock crash.
    // Once `deinit` begins, no `[weak self]` closure can be running concurrently on `queue` or `decodeQueue`.
    closed = true
    resetScrollAccumulator()
    statsTimer?.cancel()
    statsTimer = nil
    transport?.close()
    transport = nil
    pendingRemoteCandidates.removeAll(keepingCapacity: false)
    configuredTurnServersJson = nil
    configuredTurnMaxKbps = nil
    lastIsRelayed = false
    lastReportedRelayed = nil
    clearPendingDecodeFrames()
    decoder.reset()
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

  public func setAudioMuted(_ muted: Bool) {
    queue.async { [weak self] in
      guard let self, !self.closed else { return }
      self.audioMuted = muted
      self.onStatus?([
        "audioAvailable": self.audioAvailable,
        "audioMuted": self.audioMuted,
      ])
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
        self.resetScrollAccumulator()
        self.sendReleaseAll()
      }
      self.requestControlIfReady()
      self.updateControl()
    }
  }

  public func sendPointerMove(x: Double, y: Double, replaceable: Bool) {
    queue.async { [weak self] in
      guard let self, !self.closed, self.canSendInput, let transport = self.transport else { return }
      self.sendPointerWithPendingScroll(transport: transport, x: x, y: y, replaceable: replaceable)
    }
  }

  /// Sends a 48 kHz mono Live microphone packet on `NativeAudioChannel.liveMic = 3`.
  public func sendLiveMicPacket(_ data: Data) {
    guard !data.isEmpty else { return }
    queue.async { [weak self] in
      guard let self, !self.closed, let transport = self.transport else { return }
      transport.sendAudio(channel: NativeAudioChannel.liveMic, data: data)
    }
  }

  /// Sends an instant Priority-0 `LIVE_BARGE_IN` (`kind = 10`) event to the controlled Mac.
  public func sendLiveBargeIn(reason: UInt8) {
    queue.async { [weak self] in
      guard let self, !self.closed, let transport = self.transport else { return }
      transport.sendInputEvent(
        generation: self.activeGeneration,
        kind: NativeCompactInput.liveBargeInKind,
        payload: Data([reason])
      )
    }
  }

  public func sendInput(_ command: [String: Any], replaceable: Bool) {
    queue.async { [weak self] in
      guard let self, !self.closed, self.canSendInput, let transport = self.transport else { return }
      guard let kind = command["t"] as? String else { return }
      if kind == "move",
         let x = (command["x"] as? NSNumber)?.doubleValue,
         let y = (command["y"] as? NSNumber)?.doubleValue {
        self.sendPointerWithPendingScroll(transport: transport, x: x, y: y, replaceable: replaceable)
        return
      }
      // Route continuous mid-stream trackpad scroll via lossy `CompactPointerState` (with sub-pixel
      // accumulation + 4 ms coalescing) so 120 Hz trackpad bursts never HoL-block reliable input.
      if kind == "scroll", replaceable,
         let dx = (command["dx"] as? NSNumber)?.doubleValue,
         let dy = (command["dy"] as? NSNumber)?.doubleValue,
         dx.isFinite, dy.isFinite {
        if let x = (command["x"] as? NSNumber)?.doubleValue,
           let y = (command["y"] as? NSNumber)?.doubleValue,
           x.isFinite, y.isFinite {
          self.lastPointerX = x
          self.lastPointerY = y
          self.hasLastPointer = true
        }
        if self.hasLastPointer {
          let mods = NativeCompactInput.encodeModifiers(command["m"] as? [String])
          self.enqueueContinuousScroll(transport: transport, dx: dx, dy: dy, mods: mods)
          return
        }
        // Without a known pointer coordinate (e.g. momentum scroll before first move), avoid
        // teleporting the cursor to (0.5, 0.5) by falling through to reliable `LS_INPUT_SCROLL`.
      }
      // Flush any accumulated continuous scroll before ordering-sensitive reliable events.
      self.flushAccumulatedScroll(transport: transport)
      if kind == "scroll" {
        let phase = (command["p"] as? NSNumber)?.intValue ?? 0
        let momentum = (command["mp"] as? NSNumber)?.intValue ?? 0
        if phase == 4 || phase == 8 || momentum == 3 {
          self.resetScrollAccumulator()
        }
      } else if kind == "releaseAll" {
        self.resetScrollAccumulator()
      }

      var outgoing = command
      if kind == "down" || kind == "up" {
        if let x = (command["x"] as? NSNumber)?.doubleValue,
           let y = (command["y"] as? NSNumber)?.doubleValue,
           x.isFinite, y.isFinite {
          self.lastPointerX = x
          self.lastPointerY = y
          self.hasLastPointer = true
        } else if self.hasLastPointer {
          outgoing["x"] = self.lastPointerX
          outgoing["y"] = self.lastPointerY
        }
      }
      let packets = NativeCompactInput.packAll(command: outgoing)
      guard !packets.isEmpty else { return }
      for packed in packets {
        transport.sendInputEvent(generation: self.activeGeneration, kind: packed.kind, payload: packed.payload)
      }
    }
  }

  /// Processes a signaling message from `/stream`. Returns `true` if handled natively.
  public func receiveSignal(_ message: [String: Any]) {
    queue.async { [weak self] in
      self?.handleSignal(message)
    }
  }

  public func stop() {
    let performStop = {
      guard !self.closed else { return }
      self.closed = true
      self.resetScrollAccumulator()
      self.statsTimer?.cancel()
      self.statsTimer = nil
      self.transport?.close()
      self.transport = nil
      self.pendingRemoteCandidates.removeAll(keepingCapacity: false)
      self.configuredTurnServersJson = nil
      self.configuredTurnMaxKbps = nil
      self.lastIsRelayed = false
      self.lastReportedRelayed = nil
    }
    if DispatchQueue.getSpecific(key: Self.queueKey) != nil {
      performStop()
    } else {
      queue.sync(execute: performStop)
    }
    requestDecoderReset()
  }

  private func sendPointerWithPendingScroll(
    transport: NativeTransportSession,
    x: Double,
    y: Double,
    replaceable: Bool
  ) {
    lastLocalMoveAt = ProcessInfo.processInfo.systemUptime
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
      lastScrollPointerSentAt = lastLocalMoveAt
      scrollFlushTimer?.cancel()
      scrollFlushTimer = nil
    }
    transport.sendPointer(
      generation: activeGeneration,
      x: x,
      y: y,
      modsMask: mods,
      scrollDx: dxi,
      scrollDy: dyi,
      replaceable: replaceable
    )
  }

  private func enqueueContinuousScroll(
    transport: NativeTransportSession,
    dx: Double,
    dy: Double,
    mods: UInt8
  ) {
    if mods != scrollAccumMods,
       NativeCompactInput.encodeScrollDelta(scrollAccumDx) != 0 || NativeCompactInput.encodeScrollDelta(scrollAccumDy) != 0 {
      flushAccumulatedScroll(transport: transport)
    }
    scrollAccumMods = mods
    scrollAccumDx += dx
    scrollAccumDy += dy

    let now = ProcessInfo.processInfo.systemUptime
    if now - lastScrollPointerSentAt >= 0.002 {
      flushAccumulatedScroll(transport: transport)
      return
    }
    guard scrollFlushTimer == nil else { return }
    let remaining = max(0.0005, 0.002 - (now - lastScrollPointerSentAt))
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + remaining)
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      self.scrollFlushTimer?.cancel()
      self.scrollFlushTimer = nil
      guard !self.closed, self.canSendInput, let transport = self.transport else { return }
      self.flushAccumulatedScroll(transport: transport)
    }
    timer.resume()
    scrollFlushTimer = timer
  }

  private func flushAccumulatedScroll(transport: NativeTransportSession) {
    scrollFlushTimer?.cancel()
    scrollFlushTimer = nil
    let dxi = NativeCompactInput.encodeScrollDelta(scrollAccumDx)
    let dyi = NativeCompactInput.encodeScrollDelta(scrollAccumDy)
    guard dxi != 0 || dyi != 0 else { return }
    scrollAccumDx -= Double(dxi) / 10.0
    scrollAccumDy -= Double(dyi) / 10.0
    lastScrollPointerSentAt = ProcessInfo.processInfo.systemUptime
    transport.sendPointer(
      generation: activeGeneration,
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

  private func clearPendingDecodeFrames() {
    decodeMailboxLock.lock()
    pendingDecodeFrames.removeAll()
    pendingDecoderRecovery = false
    decodeMailboxLock.unlock()
  }

  /// Atomically clears queued frames and schedules `decoder.reset()` ahead of any subsequent
  /// frames on the single decode consumer so a newly arriving frame can never race a reset.
  private func requestDecoderReset() {
    var shouldStartConsumer = false
    decodeMailboxLock.lock()
    pendingDecodeFrames.removeAll(keepingCapacity: true)
    pendingDecoderRecovery = false
    pendingDecoderReset = true
    if !decodeConsumerRunning {
      decodeConsumerRunning = true
      shouldStartConsumer = true
    }
    decodeMailboxLock.unlock()
    if shouldStartConsumer {
      decodeQueue.async { [weak self] in
        self?.drainDecodeQueue()
      }
    }
  }

  /// Dispatches decode feedback to the Rust transport:
  /// - `.ok` -> `decode_ok = 1` (acknowledges `ltrToken`)
  /// - `.discontinuity` -> `decode_ok = 2` (LTR-preserving `RECOVERY_EXPIRED`, keeps `confirmed_ltr_token`)
  /// - `.error` -> `decode_ok = 0` (`RECOVERY_DECODE_ERR`, reserved for cold-start / actual VT failure)
  private func reportDecodeFeedback(
    session: NativeTransportSession?,
    frameId: UInt32,
    ltrToken: UInt32,
    feedback: DecodeFeedback
  ) {
    onDecodeFeedbackForTesting?(frameId, ltrToken, feedback)
    guard let session else { return }
    switch feedback {
    case .ok:
      session.notifyFrameDecoded(frameId: frameId, ltrToken: ltrToken, ok: true)
    case .discontinuity:
      session.notifyFrameDiscontinuity(frameId: frameId, ltrToken: 0)
    case .error:
      session.notifyFrameDecoded(frameId: frameId, ltrToken: 0, ok: false)
    }
  }

  internal func enqueueDecodeFrame(meta: NativeFrameMeta, data: Data, session: NativeTransportSession?) {
    let now = nowUptime()
    var shedFrameId: UInt32?
    var shouldStartConsumer = false

    decodeMailboxLock.lock()
    let entry = PendingDecodeFrame(meta: meta, data: data, session: session, enqueuedAt: now)
    if meta.isKey || meta.isLtrRefresh {
      // Independent frame supersedes any queued stale backlog immediately.
      pendingDecodeFrames.removeAll(keepingCapacity: true)
      pendingDecodeFrames.append(entry)
    } else {
      let oldestDeltaAge = pendingDecodeFrames.first(where: { !$0.meta.isKey && !$0.meta.isLtrRefresh })
        .map { now - $0.enqueuedAt } ?? 0
      let countOverflow = pendingDecodeFrames.count >= Self.maxPendingDecodeFrames
      let ageOverflow = oldestDeltaAge > Self.maxPendingDecodeAgeSeconds
      if !countOverflow && !ageOverflow {
        pendingDecodeFrames.append(entry)
      } else {
        // True saturation (> 24 frames or > 400 ms delta backlog): shed stale deltas cleanly via
        // LTR-preserving soft recovery instead of wiping confirmed LTR and triggering an IDR storm.
        // Never discard an unread front IDR/LTR anchor when deltas overflow behind it.
        let frontAnchor = pendingDecodeFrames.first.flatMap { ($0.meta.isKey || $0.meta.isLtrRefresh) ? $0 : nil }
        pendingDecodeFrames.removeAll(keepingCapacity: true)
        if let frontAnchor {
          pendingDecodeFrames.append(frontAnchor)
        } else {
          pendingDecoderRecovery = true
        }
        decodeShedCount += 1
        shedFrameId = meta.frameId
      }
    }
    if !decodeConsumerRunning && (!pendingDecodeFrames.isEmpty || pendingDecoderRecovery) {
      decodeConsumerRunning = true
      shouldStartConsumer = true
    }
    decodeMailboxLock.unlock()

    if let shedFrameId {
      onDecodeFeedbackForTesting?(shedFrameId, 0, .discontinuity)
      if let session {
        // Dispatch off the Rust FFI callback thread so `onVideoFrame` never re-enters
        // `NativeTransportSession.lock` or Rust FFI synchronously.
        queue.async { [weak self, weak session] in
          guard let self, let session, !self.closed, self.transport === session else { return }
          session.notifyFrameDiscontinuity(frameId: shedFrameId, ltrToken: 0)
        }
      }
    }
    if shouldStartConsumer {
      decodeQueue.async { [weak self] in
        self?.drainDecodeQueue()
      }
    }
  }

  private func drainDecodeQueue() {
    while true {
      var staleShed: (frameId: UInt32, session: NativeTransportSession?)?
      decodeMailboxLock.lock()
      let shouldReset = pendingDecoderReset
      pendingDecoderReset = false
      var markRecovery = !shouldReset && pendingDecoderRecovery
      pendingDecoderRecovery = false
      let next: PendingDecodeFrame?
      if !pendingDecodeFrames.isEmpty {
        let head = pendingDecodeFrames.removeFirst()
        let now = nowUptime()
        if !shouldReset,
           !head.meta.isKey && !head.meta.isLtrRefresh,
           !pendingDecodeFrames.isEmpty,
           now - head.enqueuedAt > Self.maxPendingDecodeAgeSeconds {
          // Stale multi-frame delta backlog still backed up past 400 ms at dequeue time:
          // shed remaining queued deltas via LTR-preserving soft discontinuity.
          let newestShedId = pendingDecodeFrames.last?.meta.frameId ?? head.meta.frameId
          let newestSession = pendingDecodeFrames.last?.session ?? head.session
          pendingDecodeFrames.removeAll(keepingCapacity: true)
          decodeShedCount += 1
          markRecovery = true
          staleShed = (frameId: newestShedId, session: newestSession)
          next = nil
        } else {
          next = head
        }
      } else {
        decodeConsumerRunning = false
        next = nil
      }
      decodeMailboxLock.unlock()

      if shouldReset {
        decoder.reset()
      } else if markRecovery {
        decoder.markNeedsRecovery()
      }
      if let staleShed {
        reportDecodeFeedback(session: staleShed.session, frameId: staleShed.frameId, ltrToken: 0, feedback: .discontinuity)
        continue
      }
      guard let item = next else { return }

      beforeDecodeFrameForTesting?(item.meta)
      let meta = item.meta
      let result = decoder.decodeResult(
        annexB: item.data,
        codec: meta.codec,
        chroma: meta.chroma,
        isLtrRefresh: meta.isLtrRefresh,
        frameId: meta.frameId,
        refFrameId: meta.refFrameId
      )
      let frame: DesktopScreenFrame?
      let feedback: DecodeFeedback
      switch result {
      case .decoded(let decoded):
        frame = decoded
        feedback = .ok
      case .parameterSetsOnly:
        frame = nil
        feedback = .ok
      case .discontinuity:
        frame = nil
        feedback = .discontinuity
      case .error:
        frame = nil
        feedback = .error
      }
      // Only acknowledge an LTR token when hardware decode actually produced a decoded frame.
      reportDecodeFeedback(
        session: item.session,
        frameId: meta.frameId,
        ltrToken: frame != nil ? meta.ltrToken : 0,
        feedback: feedback
      )
      if let frame {
        let actualChroma = NativeVideoDecoder.decodedChroma(of: frame.buffer)
        smoothLock.lock()
        let useSmooth = smooth
        smoothLock.unlock()
        if useSmooth {
          frameSink.receive(frame)
        } else {
          frameSink.receiveImmediate(frame)
        }
        frameTelemetryLock.lock()
        decodedFramesSincePoll &+= 1
        let wasFirstHot = !hotReceivedFirstFrame
        let formatChanged = lastWidth != frame.width
          || lastHeight != frame.height
          || lastCodec != meta.codec
          || lastChroma != actualChroma
        if wasFirstHot || formatChanged {
          hotReceivedFirstFrame = true
          lastWidth = frame.width
          lastHeight = frame.height
          lastCodec = meta.codec
          lastChroma = actualChroma
        }
        frameTelemetryLock.unlock()

        if wasFirstHot || formatChanged {
          let frameWidth = frame.width
          let frameHeight = frame.height
          let frameCodec = meta.codec
          queue.async { [weak self] in
            guard let self, !self.closed else { return }
            let wasFirst = !self.receivedFirstFrame
            self.receivedFirstFrame = true
            let isRelayed = self.transport?.stats()?.isRelayed ?? self.lastIsRelayed
            self.syncLocalRelayPath(isRelayed)
            var status: [String: Any] = [
              "live": true,
              "hardware": true,
              "transport": "native-udp",
              "renderer": "Metal",
              "codec": actualChroma == .yuv444 ? "\(frameCodec.label) 4:4:4" : frameCodec.label,
              "chroma": actualChroma.label,
              "width": frameWidth,
              "height": frameHeight,
              "path": self.currentPathLabel(isLan: self.lastIsLan, relayed: isRelayed),
              "relayed": isRelayed,
              "rttMs": Int((Double(self.lastRttUs) / 1000.0).rounded()),
              "audioAvailable": self.audioAvailable,
              "audioMuted": self.audioMuted,
            ]
            if let peer = self.transport?.activePeerAddr() {
              status["peer"] = peer
            }
            self.onStatus?(status)
            if wasFirst {
              self.updateControl()
            }
          }
        }
      } else if decoder.hasTerminalFailure {
        queue.async { [weak self] in
          self?.triggerFallback("native_decoder_failure")
        }
      }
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
      let wasPaused = paused
      if let reqId = DesktopScreenBridge.integer(message["requestId"]) {
        pendingConfigRequestId = reqId
      }
      if let isPaused = DesktopScreenBridge.boolean(message["paused"]) {
        paused = isPaused
      }
      resetScrollAccumulator()
      hasLastPointer = false
      sendReleaseAll()
      controlAsked = false
      controlTrusted = false
      transport?.resetRecovery()
      if wasPaused && !paused && lastIsRelayed {
        _ = transport?.reprobeDirect()
        onSignal?(["t": "native.reprobe"])
      }
      requestDecoderReset()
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
          lastConfirmedPaused = isPaused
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
            lastConfirmedPaused = isPaused
          }
        }
      } else if kind == "configure.error" {
        let reqId = DesktopScreenBridge.integer(session["requestId"])
        if reqId == nil || pendingConfigRequestId == reqId {
          pendingConfigRequestId = nil
          paused = DesktopScreenBridge.boolean(session["paused"]) ?? lastConfirmedPaused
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
        resetScrollAccumulator()
        sendReleaseAll()
        controlRequested = false
        controlAsked = false
        let reason = control["reason"] as? String ?? "远程电脑尚未允许控制，请在该电脑授予辅助功能权限后重试"
        onStatus?(["control": false, "controlRequested": false, "controlError": String(reason.prefix(2048))])
      } else if wasTrusted && !controlTrusted {
        resetScrollAccumulator()
        sendReleaseAll()
      }
      updateControl()
    }
    if let native = message["native"] as? [String: Any], let kind = native["t"] as? String {
      switch kind {
      case "config":
        let parsed = Self.parseTurnConfig(from: native)
        if let json = parsed.turnServersJson {
          configuredTurnServersJson = json
        } else if native["turnServers"] != nil {
          configuredTurnServersJson = nil
        }
        if let maxKbps = parsed.turnMaxKbps {
          configuredTurnMaxKbps = maxKbps
        }
        if let fast = DesktopScreenBridge.boolean(native["fastRelay"]) {
          configuredFastRelay = fast
        }
      case "offer":
        if let fast = DesktopScreenBridge.boolean(native["fastRelay"]) {
          configuredFastRelay = fast
        }
        acceptNativeOffer(native)
      case "candidate":
        guard !fellBack, let candidate = native["candidate"] as? String, !candidate.isEmpty else { break }
        if let transport {
          _ = transport.addRemoteCandidateJson(candidate)
        } else {
          if pendingRemoteCandidates.count >= Self.maxPendingRemoteCandidates {
            pendingRemoteCandidates.removeFirst()
          }
          pendingRemoteCandidates.append(candidate)
        }
      case "configure.error":
        let reqId = DesktopScreenBridge.integer(native["requestId"])
        if reqId == nil || pendingConfigRequestId == reqId {
          pendingConfigRequestId = nil
          paused = DesktopScreenBridge.boolean(native["paused"]) ?? lastConfirmedPaused
          requestControlIfReady()
          updateControl()
        }
      case "off":
        triggerFallback(native["reason"] as? String ?? "native_unsupported")
      default:
        break
      }
    }
  }

  /// Parses optional `turnServers` (ICE server array or pre-serialized JSON string) and
  /// `relayKbps` (`turn_max_kbps`) from `{ native: { t: "config" | "offer" } }` signaling payloads.
  public static func parseTurnConfig(from native: [String: Any]) -> (turnServersJson: String?, turnMaxKbps: UInt32?) {
    var json: String? = nil
    if let raw = native["turnServers"] as? String {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty { json = trimmed }
    } else if let list = native["turnServers"] as? [[String: Any]], !list.isEmpty,
              let data = try? JSONSerialization.data(withJSONObject: list),
              let str = String(data: data, encoding: .utf8), !str.isEmpty {
      json = str
    } else if let list = native["turnServers"] as? [Any], !list.isEmpty,
              JSONSerialization.isValidJSONObject(list),
              let data = try? JSONSerialization.data(withJSONObject: list),
              let str = String(data: data, encoding: .utf8), !str.isEmpty {
      json = str
    }

    var maxKbps: UInt32? = nil
    if let num = native["relayKbps"] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() {
      let v = num.intValue
      if v > 0 { maxKbps = UInt32(min(v, Int(UInt32.max))) }
    }
    return (json, maxKbps)
  }

  /// Returns `true` when `turnServersJson` contains at least one usable authenticated UDP `turn:`
  /// entry (non-empty `username` and `credential`, ignoring STUN-only entries, `turns:`, and
  /// `?transport=tcp` per coturn `--no-tcp-relay`).
  public static func hasUdpTurnUrl(in turnServersJson: String?) -> Bool {
    guard let turnServersJson, !turnServersJson.isEmpty,
          let data = turnServersJson.data(using: .utf8),
          let entries = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
      return false
    }
    for entry in entries {
      let username = (entry["username"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let credential = (entry["credential"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      guard !username.isEmpty, !credential.isEmpty else { continue }
      let urls: [String]
      if let list = entry["urls"] as? [String] {
        urls = list
      } else if let single = entry["urls"] as? String {
        urls = [single]
      } else {
        continue
      }
      for url in urls {
        let lower = url.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower.hasPrefix("turn:") && !lower.contains("transport=tcp") {
          return true
        }
      }
    }
    return false
  }

  /// Extracts ordered, deduplicated UDP `stun:` entries from `turnServersJson` (preserving the
  /// gateway's low-latency regional `stun:<coturn>:3478` and `LINKSHELL_ICE_SERVERS`) as
  /// comma-separated `"host:port,..."` for `NativeTransportConfig.stunServers`.
  public static func extractStunServersCsv(from turnServersJson: String?) -> String? {
    guard let turnServersJson, !turnServersJson.isEmpty,
          let data = turnServersJson.data(using: .utf8),
          let entries = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
      return nil
    }
    var seen: Set<String> = []
    var ordered: [String] = []
    for entry in entries {
      let urls: [String]
      if let list = entry["urls"] as? [String] {
        urls = list
      } else if let single = entry["urls"] as? String {
        urls = [single]
      } else {
        continue
      }
      for rawUrl in urls {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        guard lower.hasPrefix("stun:"), !lower.contains("transport=tcp") else { continue }
        var hostPort = String(trimmed.dropFirst(5))
        if let qIdx = hostPort.firstIndex(of: "?") {
          hostPort = String(hostPort[..<qIdx])
        }
        hostPort = hostPort.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !hostPort.isEmpty else { continue }
        let key = hostPort.lowercased()
        if seen.insert(key).inserted {
          ordered.append(hostPort)
        }
      }
    }
    return ordered.isEmpty ? nil : ordered.joined(separator: ",")
  }

  public enum OfferReachability: Equatable {
    case localLan
    case directWanOrOverlay
    case privateUnmatched
  }

  /// Classifies whether an offer's advertised UDP endpoints share our local LAN subnet, include a
  /// public/overlay NAT-traversal candidate, or contain only unmatched private LAN addresses so
  /// WAN fallback avoids an unnecessary 1.8 s stall + cold WebRTC spawn.
  public static func classifyOfferReachability(offerJson: String, localIPs: [String]) -> OfferReachability {
    guard let data = offerJson.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let endpoints = obj["endpoints"] as? [String],
          !endpoints.isEmpty else {
      return .directWanOrOverlay
    }
    let offerIPs = endpoints.compactMap(extractHostIP)
    guard !offerIPs.isEmpty else { return .directWanOrOverlay }

    let localLanSubnets = Set(localIPs.filter(isRFC1918).compactMap(lanSubnetKey))
    let localHasOverlay = localIPs.contains(where: isCGNATOverlay)

    var sawPublicOrOverlay = false
    for ip in offerIPs {
      if ip == "127.0.0.1" || ip == "::1" {
        return .localLan
      }
      if isRFC1918(ip) {
        if let subnet = lanSubnetKey(ip), localLanSubnets.contains(subnet) {
          return .localLan
        }
      } else if isCGNATOverlay(ip) || isIpv6ULA(ip) {
        if localHasOverlay {
          sawPublicOrOverlay = true
        }
      } else if !ip.hasPrefix("169.254.") && !ip.lowercased().hasPrefix("fe80:") {
        sawPublicOrOverlay = true
      }
    }
    return sawPublicOrOverlay ? .directWanOrOverlay : .privateUnmatched
  }

  public static func handshakeTimeoutMs(for reachability: OfferReachability, hasTurn: Bool = false) -> UInt32 {
    if hasTurn {
      // Real symmetric-NAT / cellular TURN (or AP-isolated Wi-Fi) needs room for the 380 ms
      // direct-first head-start + DNS + Allocate/401/200 + E2E trickle + ChannelBind + HELLO + RTO.
      return 6000
    }
    switch reachability {
    case .localLan: return 900
    case .directWanOrOverlay: return 1100
    case .privateUnmatched: return 400
    }
  }

  private static func extractHostIP(_ rawEndpoint: String) -> String? {
    var endpoint = rawEndpoint
    if endpoint.hasPrefix("turn:") {
      endpoint = String(endpoint.dropFirst(5))
    } else if endpoint.hasPrefix("pred:") {
      endpoint = String(endpoint.dropFirst(5))
    }
    if endpoint.hasPrefix("["), let end = endpoint.firstIndex(of: "]") {
      return String(endpoint[endpoint.index(after: endpoint.startIndex)..<end])
    }
    guard let colon = endpoint.lastIndex(of: ":") else { return endpoint.isEmpty ? nil : endpoint }
    let host = String(endpoint[..<colon])
    return host.isEmpty ? nil : host
  }

  private static func isIpv6ULA(_ ip: String) -> Bool {
    guard ip.contains(":") else { return false }
    let lower = ip.lowercased()
    return lower.hasPrefix("fc") || lower.hasPrefix("fd")
  }

  private static func isRFC1918(_ ip: String) -> Bool {
    if ip.hasPrefix("10.") || ip.hasPrefix("192.168.") { return true }
    let parts = ip.split(separator: ".")
    if parts.count == 4, parts[0] == "172", let second = Int(parts[1]), (16...31).contains(second) {
      return true
    }
    return false
  }

  private static func isCGNATOverlay(_ ip: String) -> Bool {
    let parts = ip.split(separator: ".")
    guard parts.count == 4, parts[0] == "100", let second = Int(parts[1]) else { return false }
    return (64...127).contains(second)
  }

  private static func lanSubnetKey(_ ip: String) -> String? {
    let parts = ip.split(separator: ".")
    guard parts.count == 4 else { return nil }
    // `192.168.x.y` networks are almost universally /24 (distinct home/office sites differ in
    // the third octet), while `10.x` and `172.16-31.x` commonly span /16.
    if parts[0] == "192" && parts[1] == "168" {
      return "192.168.\(parts[2])"
    }
    return "\(parts[0]).\(parts[1])"
  }

  private func syncLocalRelayPath(_ relayed: Bool) {
    lastIsRelayed = relayed
    guard lastReportedRelayed != relayed else { return }
    lastReportedRelayed = relayed
    onSignal?(["t": "native.path", "relayed": relayed])
  }

  private func currentPathLabel(isLan: Bool, relayed: Bool) -> String {
    relayed ? "relay" : (isLan ? "lan" : "direct")
  }

  private func acceptNativeOffer(_ native: [String: Any]) {
    guard transport == nil, !fellBack else { return }
    guard let offerJson = native["offer"] as? String, !offerJson.isEmpty else {
      triggerFallback("invalid_native_offer")
      return
    }
    let offerTurn = Self.parseTurnConfig(from: native)
    let turnServersJson = offerTurn.turnServersJson ?? configuredTurnServersJson
    let turnMaxKbps = offerTurn.turnMaxKbps ?? configuredTurnMaxKbps ?? 0
    let hasTurn = Self.hasUdpTurnUrl(in: turnServersJson)
    let stunServersCsv = Self.extractStunServersCsv(from: turnServersJson)

    let localIPs = Self.localCandidateIPv4s()
    let reachability = Self.classifyOfferReachability(offerJson: offerJson, localIPs: localIPs)
    if !hasTurn && reachability != .localLan {
      onWarmFallbackNeeded?()
    }

    var cfg = NativeTransportConfig()
    cfg.bindAddr = "0.0.0.0:0"
    cfg.advertisedIPs = localIPs
    cfg.handshakeTimeoutMs = Self.handshakeTimeoutMs(for: reachability, hasTurn: hasTurn)
    cfg.frameDeadlineMs = 400
    cfg.supportsHevc = !preferH264 && NativeVideoDecoder.supportsHardwareHevc
    cfg.supportsYuv444 = !preferH264 && NativeVideoDecoder.supportsHardware444
    cfg.supportsLtr = true
    cfg.stunServers = stunServersOverride ?? stunServersCsv
    cfg.turnServersJson = hasTurn ? turnServersJson : nil
    cfg.turnMaxKbps = turnMaxKbps

    guard let session = NativeTransportSession(sender: false, config: cfg, configure: { [weak self] session in
      // Register ALL Rust FFI callbacks strictly BEFORE the Rust I/O thread starts.
      session.onLocalCandidate = { [weak self, weak session] candJson in
        self?.queue.async { [weak self, weak session] in
          guard let self, let session, !self.closed, !self.fellBack, self.transport === session, !candJson.isEmpty else {
            return
          }
          self.onSignal?(["t": "native.candidate", "candidate": candJson])
        }
      }

      session.onStateChanged = { [weak self, weak session] state, rttUs, isLan in
        self?.queue.async { [weak self, weak session] in
          guard let self, let session, !self.closed, self.transport === session else { return }
          self.lastRttUs = rttUs
          self.lastIsLan = isLan
          switch state {
          case .connected:
            self.connected = true
            self.audioAvailable = true
            let isRelayed = session.stats()?.isRelayed ?? false
            self.syncLocalRelayPath(isRelayed)
            self.startStatsTimerIfNeeded()
            self.requestControlIfReady()
            self.updateControl()
            var connectedStatus: [String: Any] = [
              "transport": "native-udp",
              "renderer": "Metal",
              "path": self.currentPathLabel(isLan: isLan, relayed: isRelayed),
              "relayed": isRelayed,
              "rttMs": Int((Double(rttUs) / 1000.0).rounded()),
              "audioAvailable": true,
              "audioMuted": self.audioMuted,
            ]
            if let peer = session.activePeerAddr() {
              connectedStatus["peer"] = peer
            }
            self.onStatus?(connectedStatus)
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
        self?.enqueueDecodeFrame(meta: meta, data: data, session: session)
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

      session.onControlMessage = { [weak self, weak session] data in
        guard let msg = DesktopMediaIPC.message(data), let kind = msg["t"] as? String else { return }
        self?.queue.async { [weak self, weak session] in
          guard let self, let session, !self.closed, self.transport === session else { return }
          switch kind {
          case "shape":
            self.onCursor?(msg)
          case "live.overlay":
            self.onLiveOverlay?(msg)
          case "live.audioFlush":
            let epoch = UInt16(clamping: (msg["audioEpoch"] as? NSNumber)?.intValue ?? 0)
            self.onLiveAudioFlush?(epoch)
          case "live.voice":
            self.onLiveVoiceHint?(msg)
          default:
            break
          }
        }
      }

      session.onAudioChannelPacket = { [weak self] channel, data in
        guard let self else { return }
        if channel == NativeAudioChannel.desktop {
          self.onAudioPacket?(data)
        } else if channel == NativeAudioChannel.liveAi {
          self.onLiveAiAudioPacket?(data)
        }
      }
    }) else {
      triggerFallback("udp_socket_create_failed")
      return
    }

    if configuredFastRelay {
      _ = session.enableRelayFastStart()
    }
    guard let answerJson = session.receiverConnectOffer(json: offerJson) else {
      session.close()
      triggerFallback("native_offer_rejected")
      return
    }
    self.transport = session
    onSignal?(["t": "native.answer", "answer": answerJson])

    // Flush any early remote trickle candidates received before `transport` existed in FIFO order.
    if !pendingRemoteCandidates.isEmpty {
      let early = pendingRemoteCandidates
      pendingRemoteCandidates.removeAll(keepingCapacity: false)
      for candidateJson in early {
        _ = session.addRemoteCandidateJson(candidateJson)
      }
    }
  }

  private func triggerFallback(_ reason: String) {
    guard !fellBack, !closed else { return }
    fellBack = true
    resetScrollAccumulator()
    statsTimer?.cancel()
    statsTimer = nil
    transport?.close()
    transport = nil
    pendingRemoteCandidates.removeAll(keepingCapacity: false)
    configuredTurnServersJson = nil
    configuredTurnMaxKbps = nil
    lastIsRelayed = false
    lastReportedRelayed = nil
    clearPendingDecodeFrames()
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
    syncLocalRelayPath(stats.isRelayed)
    let now = ProcessInfo.processInfo.systemUptime
    let dt = max(0.1, now - lastStatsAt)
    lastStatsAt = now
    frameTelemetryLock.lock()
    let frames = decodedFramesSincePoll
    decodedFramesSincePoll = 0
    let liveWidth = lastWidth
    let liveHeight = lastHeight
    let liveCodec = lastCodec
    let liveChroma = lastChroma
    frameTelemetryLock.unlock()
    let fps = Int((Double(frames) / dt).rounded())
    let deltaBytes = stats.bytesReceived >= lastStatsBytes ? (stats.bytesReceived - lastStatsBytes) : 0
    lastStatsBytes = stats.bytesReceived
    let mbps = (Double(deltaBytes) * 8.0 / dt / 1_000_000.0 * 10.0).rounded() / 10.0
    var status: [String: Any] = [
      "live": receivedFirstFrame,
      "hardware": true,
      "transport": "native-udp",
      "renderer": "Metal",
      "path": currentPathLabel(isLan: stats.isLan, relayed: stats.isRelayed),
      "relayed": stats.isRelayed,
      "rttMs": Int((Double(stats.rttUs) / 1000.0).rounded()),
      "fps": fps,
      "bitrateMbps": mbps,
      "width": liveWidth,
      "height": liveHeight,
      "codec": liveChroma == .yuv444 ? "\(liveCodec.label) 4:4:4" : liveCodec.label,
      "chroma": liveChroma.label,
      "audioAvailable": audioAvailable,
      "audioMuted": audioMuted,
      "fecRecovered": stats.fecRecoveredShards,
      "ltrRecoveries": stats.ltrRecoveries,
    ]
    if let peer = transport?.activePeerAddr() {
      status["peer"] = peer
    }
    onStatus?(status)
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
