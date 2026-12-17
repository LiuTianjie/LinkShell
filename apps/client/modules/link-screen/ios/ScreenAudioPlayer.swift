import AVFoundation
import AudioToolbox
import Foundation

private enum ScreenAudioFormats {
  static let canonicalPCM: AVAudioFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(ScreenAudioConstants.sampleRate),
    channels: AVAudioChannelCount(ScreenAudioConstants.channels),
    interleaved: false
  )!

  static func makeOpusFormat() -> AVAudioFormat? {
    var asbd = AudioStreamBasicDescription(
      mSampleRate: Double(ScreenAudioConstants.sampleRate),
      mFormatID: kAudioFormatOpus,
      mFormatFlags: 0,
      mBytesPerPacket: 0,
      mFramesPerPacket: UInt32(ScreenAudioConstants.frameSamples),
      mBytesPerFrame: 0,
      mChannelsPerFrame: UInt32(ScreenAudioConstants.channels),
      mBitsPerChannel: 0,
      mReserved: 0
    )
    return AVAudioFormat(streamDescription: &asbd)
  }
}

/// Decodes incoming `ScreenAudioPacket` frames (`Opus` or `PCM16`) and plays low-latency stereo
/// 48kHz audio via `AVAudioEngine` + `AVAudioPlayerNode`.
final class ScreenAudioPlayer {
  private static let maxQueuedBuffers = 6
  private static let hardFlushBuffers = 12
  private static let maxReorderWaitPackets = 3
  private static let maxReorderBufferSize = 12
  private static let reorderDrainDelay: TimeInterval = 0.030

  private let queue = DispatchQueue(label: "com.bd.linkshell.screen.audio.player", qos: .userInteractive)
  private let pendingLock = NSLock()
  private let canonicalFormat = ScreenAudioFormats.canonicalPCM
  private let opusFormat = ScreenAudioFormats.makeOpusFormat()
  private let outputEnabled: Bool

  private var opusDecoder: AVAudioConverter?
  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private var engineConfiguredForMic = false
  private var engineVoiceProcessing = false
  private var micTapInstalled = false
  private var configObserver: NSObjectProtocol?
  private var interruptionObserver: NSObjectProtocol?
  private var pendingBuffers = 0
  private var playbackGeneration: UInt64 = 0
  private var sessionActive = false
  private var sessionDuplex = false
  private var muted: Bool
  private var stopped = false
  private var nextExpectedSeq: UInt16?
  private var reorderBuffer: [UInt16: ScreenAudioPacket] = [:]
  private var reorderDrainWorkItem: DispatchWorkItem?

  // Full-duplex microphone uplink state (shares this AVAudioEngine so Apple's VoiceProcessingIO
  // hardware AEC receives the exact downlink playerNode output as its echo reference).
  var onMicPacket: ((Data) -> Void)?
  var onMicLevel: ((Double) -> Void)?
  var onMicPermissionDenied: (() -> Void)?

  private var micEnabled = false
  private var micTransmitting = false
  private var micMode = "ptt"
  private var downlinkDucked = false
  private var micEncoder: ScreenMicEncoder?
  private var micVAD = ScreenMicVAD()
  private var lastMicLevelAt: CFAbsoluteTime = 0
  private var micPermissionRequested = false

  var isMuted: Bool {
    pendingLock.lock()
    defer { pendingLock.unlock() }
    return muted
  }

  init(muted: Bool = false, outputEnabled: Bool = true) {
    self.muted = muted
    self.outputEnabled = outputEnabled
  }

  deinit {
    stopSync()
  }

  private var effectivePlaybackVolume: Float {
    if isMuted { return 0 }
    return downlinkDucked ? 0.25 : 1.0
  }

  func setMuted(_ value: Bool) {
    pendingLock.lock()
    muted = value
    pendingLock.unlock()
    queue.async { [weak self] in
      guard let self, !self.stopped else { return }
      if value {
        self.flushPlayback()
        self.playerNode?.volume = 0
        self.opusDecoder?.reset()
        if !self.micEnabled {
          self.deactivateSessionIfNeeded()
        }
      } else {
        self.playerNode?.volume = self.effectivePlaybackVolume
        _ = self.ensureStartedIfNeeded()
      }
    }
  }

  /// Configures full-duplex phone microphone capture with hardware VoiceProcessingIO AEC and
  /// optional PTT downlink audio ducking.
  func setMic(enabled: Bool, mode: String, talking: Bool) {
    queue.async { [weak self] in
      guard let self, !self.stopped else { return }
      let modeNormalized = mode == "handsfree" ? "handsfree" : "ptt"
      let shouldTransmit = enabled && (modeNormalized == "handsfree" || talking)
      let shouldDuck = enabled && modeNormalized == "ptt" && talking
      let wasEnabled = self.micEnabled
      self.micMode = modeNormalized
      self.micTransmitting = shouldTransmit
      self.downlinkDucked = shouldDuck
      self.playerNode?.volume = self.effectivePlaybackVolume
      if !shouldTransmit {
        self.micVAD.reset()
        self.micEncoder?.reset()
        self.onMicLevel?(0)
      }
      if enabled == wasEnabled {
        if enabled && !self.micTapInstalled {
          self.requestPermissionAndStartMic()
        }
        return
      }
      self.micEnabled = enabled
      if enabled {
        self.requestPermissionAndStartMic()
      } else {
        self.teardownEngine()
        if !self.isMuted {
          _ = self.ensureStartedIfNeeded()
        } else {
          self.deactivateSessionIfNeeded()
        }
      }
    }
  }

  private func requestPermissionAndStartMic() {
    guard !stopped, micEnabled, outputEnabled else { return }
#if os(iOS) || os(tvOS)
    let session = AVAudioSession.sharedInstance()
    switch session.recordPermission {
    case .granted:
      startMicEngineIfNeeded()
    case .denied:
      micEnabled = false
      micTransmitting = false
      downlinkDucked = false
      playerNode?.volume = effectivePlaybackVolume
      onMicPermissionDenied?()
    case .undetermined:
      guard !micPermissionRequested else { return }
      micPermissionRequested = true
      session.requestRecordPermission { [weak self] granted in
        self?.queue.async { [weak self] in
          guard let self, !self.stopped else { return }
          self.micPermissionRequested = false
          guard self.micEnabled else { return }
          if granted {
            self.startMicEngineIfNeeded()
          } else {
            self.micEnabled = false
            self.micTransmitting = false
            self.downlinkDucked = false
            self.playerNode?.volume = self.effectivePlaybackVolume
            self.onMicPermissionDenied?()
          }
        }
      }
    @unknown default:
      break
    }
#else
    startMicEngineIfNeeded()
#endif
  }

  private func startMicEngineIfNeeded() {
    guard !stopped, micEnabled, outputEnabled else { return }
    if !engineConfiguredForMic || engine == nil || !micTapInstalled {
      teardownEngine()
    }
    _ = ensureStartedIfNeeded()
  }

  func enqueue(_ packetData: Data) {
    queue.async { [weak self] in
      self?.handlePacket(packetData)
    }
  }

  func stop() {
    queue.async { [weak self] in
      self?.stopSync()
    }
  }

  func decodePacket(_ data: Data) -> AVAudioPCMBuffer? {
    guard let packet = ScreenAudioPacket.decode(data),
          !packet.payload.isEmpty,
          packet.payload.count <= ScreenAudioConstants.maxPacketBytes else {
      return nil
    }
    return decodePacketPayload(packet)
  }

  private func decodePacketPayload(_ packet: ScreenAudioPacket) -> AVAudioPCMBuffer? {
    switch packet.codec {
    case .pcm16:
      return decodePCM16(packet.payload)
    case .opus:
      return decodeOpus(packet.payload)
    case .opusMono, .pcm16Mono:
      return nil
    }
  }

  private static func seqDiff(_ a: UInt16, _ b: UInt16) -> Int32 {
    Int32(Int16(bitPattern: a &- b))
  }

  private func handlePacket(_ data: Data) {
    guard !stopped, !isMuted else { return }
    guard let packet = ScreenAudioPacket.decode(data),
          !packet.payload.isEmpty,
          packet.payload.count <= ScreenAudioConstants.maxPacketBytes else {
      return
    }
    guard outputEnabled else { return }

    // Order packets coming over the unordered audio DataChannel before decoding/scheduling.
    guard let expected = nextExpectedSeq else {
      nextExpectedSeq = packet.seq &+ 1
      playOrderedPacket(packet)
      return
    }

    let diff = Self.seqDiff(packet.seq, expected)
    if diff == 0 {
      nextExpectedSeq = expected &+ 1
      playOrderedPacket(packet)
      drainConsecutiveBuffered()
      return
    }

    if diff < 0 {
      // Large backwards jump indicates a fresh stream; otherwise drop late duplicates cleanly.
      if diff < -300 {
        resetJitterBuffer()
        opusDecoder?.reset()
        nextExpectedSeq = packet.seq &+ 1
        playOrderedPacket(packet)
      }
      return
    }

    if diff > 300 {
      resetJitterBuffer()
      opusDecoder?.reset()
      nextExpectedSeq = packet.seq &+ 1
      playOrderedPacket(packet)
      return
    }

    if reorderBuffer.count < Self.maxReorderBufferSize {
      reorderBuffer[packet.seq] = packet
    }
    if diff > Self.maxReorderWaitPackets || reorderBuffer.count > Self.maxReorderWaitPackets {
      advancePastGap()
    } else {
      scheduleReorderDrain()
    }
  }

  private func drainConsecutiveBuffered() {
    while let expected = nextExpectedSeq, let buffered = reorderBuffer.removeValue(forKey: expected) {
      nextExpectedSeq = expected &+ 1
      playOrderedPacket(buffered)
    }
    if reorderBuffer.isEmpty {
      cancelReorderDrain()
    } else {
      scheduleReorderDrain()
    }
  }

  private func advancePastGap() {
    cancelReorderDrain()
    guard let expected = nextExpectedSeq, !reorderBuffer.isEmpty else { return }
    let sortedKeys = reorderBuffer.keys.sorted { Self.seqDiff($0, expected) < Self.seqDiff($1, expected) }
    guard let earliest = sortedKeys.first else { return }
    nextExpectedSeq = earliest
    drainConsecutiveBuffered()
  }

  private func scheduleReorderDrain() {
    guard reorderDrainWorkItem == nil, !reorderBuffer.isEmpty else { return }
    let item = DispatchWorkItem { [weak self] in
      guard let self, !self.stopped, !self.isMuted else { return }
      self.reorderDrainWorkItem = nil
      self.advancePastGap()
    }
    reorderDrainWorkItem = item
    queue.asyncAfter(deadline: .now() + Self.reorderDrainDelay, execute: item)
  }

  private func cancelReorderDrain() {
    reorderDrainWorkItem?.cancel()
    reorderDrainWorkItem = nil
  }

  private func resetJitterBuffer() {
    cancelReorderDrain()
    nextExpectedSeq = nil
    reorderBuffer.removeAll(keepingCapacity: true)
  }

  private func playOrderedPacket(_ packet: ScreenAudioPacket) {
    guard !stopped, !isMuted, outputEnabled else { return }
    guard ensureStartedIfNeeded(), let playerNode else { return }

    pendingLock.lock()
    let queued = pendingBuffers
    pendingLock.unlock()

    // Soft-drop a single packet on mild jitter instead of bulk-flushing 160ms of audio;
    // only flush the entire playout queue if backlog truly runs away.
    if queued >= Self.hardFlushBuffers {
      flushPlayback()
    } else if queued >= Self.maxQueuedBuffers {
      return
    }

    guard let pcmBuffer = decodePacketPayload(packet), pcmBuffer.frameLength > 0 else { return }

    pendingLock.lock()
    pendingBuffers += 1
    let generation = playbackGeneration
    pendingLock.unlock()

    playerNode.scheduleBuffer(pcmBuffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      guard let self else { return }
      self.pendingLock.lock()
      if self.playbackGeneration == generation, self.pendingBuffers > 0 {
        self.pendingBuffers -= 1
      }
      self.pendingLock.unlock()
    }
    if !playerNode.isPlaying {
      playerNode.play()
    }
  }

  private func decodePCM16(_ payload: Data) -> AVAudioPCMBuffer? {
    let bytesPerFrame = ScreenAudioConstants.channels * MemoryLayout<Int16>.size
    guard payload.count >= bytesPerFrame, payload.count % bytesPerFrame == 0 else { return nil }
    let frameCount = payload.count / bytesPerFrame
    guard let buffer = AVAudioPCMBuffer(pcmFormat: canonicalFormat, frameCapacity: AVAudioFrameCount(frameCount)),
          let dst = buffer.floatChannelData else {
      return nil
    }
    buffer.frameLength = AVAudioFrameCount(frameCount)
    payload.withUnsafeBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for i in 0..<frameCount {
        let left = Int16(littleEndian: samples[i * 2])
        let right = Int16(littleEndian: samples[i * 2 + 1])
        dst[0][i] = Float(left) / 32768.0
        dst[1][i] = Float(right) / 32768.0
      }
    }
    return buffer
  }

  private func decodeOpus(_ payload: Data) -> AVAudioPCMBuffer? {
    guard let opusFormat else { return nil }
    if opusDecoder == nil {
      opusDecoder = AVAudioConverter(from: opusFormat, to: canonicalFormat)
    }
    guard let opusDecoder else { return nil }

    let compressed = AVAudioCompressedBuffer(
      format: opusFormat,
      packetCapacity: 1,
      maximumPacketSize: max(4096, payload.count)
    )
    payload.withUnsafeBytes { raw in
      if let base = raw.baseAddress {
        memcpy(compressed.data, base, payload.count)
      }
    }
    compressed.byteLength = UInt32(payload.count)
    compressed.packetCount = 1
    compressed.packetDescriptions?[0] = AudioStreamPacketDescription(
      mStartOffset: 0,
      mVariableFramesInPacket: 0,
      mDataByteSize: UInt32(payload.count)
    )

    // 2880 samples covers up to 60ms Opus packets at 48kHz.
    guard let output = AVAudioPCMBuffer(pcmFormat: canonicalFormat, frameCapacity: 2880) else { return nil }
    var err: NSError?
    var provided = false
    let status = opusDecoder.convert(to: output, error: &err) { _, outStatus in
      if provided {
        outStatus.pointee = .noDataNow
        return nil
      }
      provided = true
      outStatus.pointee = .haveData
      return compressed
    }
    guard err == nil, status == .haveData || status == .inputRanDry, output.frameLength > 0 else { return nil }
    return output
  }

  private func activateSessionIfNeeded() {
    guard outputEnabled else { return }
    let wantDuplex = micEnabled
    if sessionActive && sessionDuplex == wantDuplex { return }
#if os(iOS) || os(tvOS)
    let session = AVAudioSession.sharedInstance()
    do {
      if wantDuplex {
        // .voiceChat enables Apple's hardware VoiceProcessingIO AEC + NS + AGC;
        // .defaultToSpeaker keeps output on the main speaker instead of the earpiece.
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP])
        try? session.setPreferredSampleRate(Double(ScreenAudioConstants.sampleRate))
        try? session.setPreferredIOBufferDuration(0.01)
      } else {
        try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
      }
      try session.setActive(true)
      sessionActive = true
      sessionDuplex = wantDuplex
    } catch {
      // Allow playback attempt even if simulator or route setup ignores session activation.
    }
#else
    sessionActive = true
    sessionDuplex = wantDuplex
#endif
  }

  private func deactivateSessionIfNeeded() {
    guard sessionActive else { return }
    sessionActive = false
    sessionDuplex = false
#if os(iOS) || os(tvOS)
    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
#endif
  }

  private func ensureStartedIfNeeded() -> Bool {
    guard outputEnabled, !stopped else { return false }
    activateSessionIfNeeded()
    let wantVPIO = micEnabled
    if let engine, let playerNode, engineConfiguredForMic == wantVPIO {
      if !engine.isRunning {
        do {
          try engine.start()
          if !isMuted { playerNode.play() }
        } catch {
          return false
        }
      }
      return true
    }

    teardownEngine()

    let engine = AVAudioEngine()
    let playerNode = AVAudioPlayerNode()
    engine.attach(playerNode)

    var vpioEnabled = false
    if wantVPIO {
      do {
        try engine.inputNode.setVoiceProcessingEnabled(true)
        vpioEnabled = true
      } catch {
        // Fall back to standard capture if the simulator/device rejects VPIO.
      }
    }

    engine.connect(playerNode, to: engine.mainMixerNode, format: canonicalFormat)
    playerNode.volume = effectivePlaybackVolume

    if wantVPIO {
      let encoder = micEncoder ?? ScreenMicEncoder(preferOpus: true)
      encoder.reset()
      encoder.onPacket = { [weak self] packet in
        self?.onMicPacket?(packet)
      }
      micEncoder = encoder
      micVAD.reset()

      let inputNode = engine.inputNode
      let inputFormat = inputNode.outputFormat(forBus: 0)
      if inputFormat.sampleRate > 0 && inputFormat.channelCount > 0 {
        inputNode.installTap(onBus: 0, bufferSize: 960, format: inputFormat) { [weak self] buffer, _ in
          self?.handleMicInputBuffer(buffer)
        }
        micTapInstalled = true
      }
    }

    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: nil
    ) { [weak self] _ in
      self?.queue.async {
        guard let self, !self.stopped else { return }
        self.resetJitterBuffer()
        self.teardownEngine()
        self.sessionActive = false
        guard !self.isMuted || self.micEnabled else { return }
        _ = self.ensureStartedIfNeeded()
      }
    }

#if os(iOS) || os(tvOS)
    interruptionObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: AVAudioSession.sharedInstance(),
      queue: nil
    ) { [weak self] notification in
      let typeValue = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
      let type = typeValue.flatMap { AVAudioSession.InterruptionType(rawValue: $0) }
      self?.queue.async {
        guard let self, !self.stopped else { return }
        if type == .began {
          self.sessionActive = false
          self.flushPlayback()
        } else if type == .ended, (!self.isMuted || self.micEnabled) {
          _ = self.ensureStartedIfNeeded()
        }
      }
    }
#endif

    do {
      engine.prepare()
      try engine.start()
      if !isMuted { playerNode.play() }
      self.engine = engine
      self.playerNode = playerNode
      self.engineConfiguredForMic = wantVPIO
      self.engineVoiceProcessing = wantVPIO && vpioEnabled
      return true
    } catch {
      if micTapInstalled {
        engine.inputNode.removeTap(onBus: 0)
        micTapInstalled = false
      }
      if let observer = configObserver {
        NotificationCenter.default.removeObserver(observer)
        configObserver = nil
      }
      if let observer = interruptionObserver {
        NotificationCenter.default.removeObserver(observer)
        interruptionObserver = nil
      }
      engine.detach(playerNode)
      return false
    }
  }

  private func handleMicInputBuffer(_ buffer: AVAudioPCMBuffer) {
    guard buffer.frameLength > 0 else { return }
    // Copy samples off the real-time audio render callback onto our serial audio queue.
    let count = Int(buffer.frameLength)
    guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return }
    copy.frameLength = buffer.frameLength
    if let src = buffer.floatChannelData, let dst = copy.floatChannelData {
      for ch in 0..<Int(buffer.format.channelCount) {
        dst[ch].update(from: src[ch], count: count)
      }
    } else if let src = buffer.int16ChannelData, let dst = copy.int16ChannelData {
      for ch in 0..<Int(buffer.format.channelCount) {
        dst[ch].update(from: src[ch], count: count)
      }
    }
    queue.async { [weak self] in
      guard let self, !self.stopped, self.micEnabled else { return }
      guard self.micTransmitting else { return }
      let now = CFAbsoluteTimeGetCurrent()
      let bypassVAD = self.micMode == "ptt"
      var shouldSend = bypassVAD
      var rms: Float = 0
      if let ch = copy.floatChannelData {
        let eval = self.micVAD.evaluate(
          samples: UnsafeBufferPointer(start: ch[0], count: Int(copy.frameLength)),
          nowSeconds: now,
          bypassGate: bypassVAD
        )
        rms = eval.rms
        shouldSend = eval.transmit
      } else if let ch = copy.int16ChannelData {
        let frameLen = Int(copy.frameLength)
        var floats = [Float](repeating: 0, count: frameLen)
        for i in 0..<frameLen { floats[i] = Float(ch[0][i]) / 32768.0 }
        let eval = floats.withUnsafeBufferPointer {
          self.micVAD.evaluate(samples: $0, nowSeconds: now, bypassGate: bypassVAD)
        }
        rms = eval.rms
        shouldSend = eval.transmit
      }
      if now - self.lastMicLevelAt >= 0.06 {
        self.lastMicLevelAt = now
        let normalized = min(1.0, Double(rms) * 8.0)
        self.onMicLevel?(shouldSend ? normalized : 0.0)
      }
      if shouldSend {
        self.micEncoder?.append(pcmBuffer: copy)
      }
    }
  }

  private func teardownEngine() {
    pendingLock.lock()
    playbackGeneration &+= 1
    pendingBuffers = 0
    pendingLock.unlock()
    if let observer = configObserver {
      NotificationCenter.default.removeObserver(observer)
      configObserver = nil
    }
    if let observer = interruptionObserver {
      NotificationCenter.default.removeObserver(observer)
      interruptionObserver = nil
    }
    if micTapInstalled {
      engine?.inputNode.removeTap(onBus: 0)
      micTapInstalled = false
    }
    playerNode?.stop()
    engine?.stop()
    if let engine, let playerNode {
      engine.detach(playerNode)
    }
    playerNode = nil
    engine = nil
    engineConfiguredForMic = false
    engineVoiceProcessing = false
  }

  private func flushPlayback() {
    resetJitterBuffer()
    pendingLock.lock()
    playbackGeneration &+= 1
    pendingBuffers = 0
    pendingLock.unlock()
    playerNode?.stop()
    if !stopped, !isMuted, engine?.isRunning == true {
      playerNode?.play()
    }
  }

  private func stopSync() {
    cancelReorderDrain()
    reorderBuffer.removeAll()
    nextExpectedSeq = nil
    pendingLock.lock()
    let alreadyStopped = stopped
    stopped = true
    playbackGeneration &+= 1
    pendingBuffers = 0
    pendingLock.unlock()
    guard !alreadyStopped else { return }

    micEnabled = false
    micTransmitting = false
    downlinkDucked = false
    micEncoder?.onPacket = nil
    micEncoder = nil
    teardownEngine()
    opusDecoder = nil
    deactivateSessionIfNeeded()
  }
}
