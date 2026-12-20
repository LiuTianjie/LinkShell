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
  private static let queueSpecificKey = DispatchSpecificKey<UInt8>()
  private static let screenAudioSessionChangedNotification = Notification.Name("com.bd.linkshell.screenAudioSessionChanged")
  private static let audioSessionReleasedNotification = Notification.Name("com.bd.linkshell.audioSessionReleased")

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
  private var vpioDisabled = false
  private var vpioConfigChangeTimes: [CFAbsoluteTime] = []
  private var configuredInputFormat: AVAudioFormat?
  private var configuredOutputFormat: AVAudioFormat?
  private var pendingConfigRestart: DispatchWorkItem?
  private var configObserver: NSObjectProtocol?
  private var interruptionObserver: NSObjectProtocol?
  private var sessionReleaseObserver: NSObjectProtocol?
  private var pendingBuffers = 0
  private var consecutiveBacklogDrops = 0
  private var playbackGeneration: UInt64 = 0
  private var sessionActive = false
  private var sessionDuplex = false
  private var sessionVoiceProcessing = false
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
  private var micMode = "handsfree"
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
    self.queue.setSpecific(key: Self.queueSpecificKey, value: 1)
  }

  deinit {
    let alreadyStopped: Bool = {
      pendingLock.lock()
      defer { pendingLock.unlock() }
      return stopped
    }()
    guard !alreadyStopped else { return }
    if DispatchQueue.getSpecific(key: Self.queueSpecificKey) != nil {
      stopSync()
    } else {
      queue.sync { self.stopSync() }
    }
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
      let modeNormalized = mode == "ptt" ? "ptt" : "handsfree"
      let shouldTransmit = enabled && (modeNormalized == "handsfree" || talking)
      let shouldDuck = enabled && modeNormalized == "ptt" && talking
      let wasEnabled = self.micEnabled
      self.micMode = modeNormalized
      self.micTransmitting = shouldTransmit
      self.downlinkDucked = shouldDuck
      self.playerNode?.volume = self.effectivePlaybackVolume
      if !shouldTransmit {
        self.micVAD.reset()
        self.micEncoder?.resetStreamState()
        self.onMicLevel?(0)
      }
      if enabled == wasEnabled {
        if enabled && (!self.micTapInstalled || self.engine?.isRunning != true) {
          self.requestPermissionAndStartMic()
        }
        return
      }
      self.micEnabled = enabled
      if enabled {
        self.requestPermissionAndStartMic()
      } else {
        self.vpioDisabled = false
        self.vpioConfigChangeTimes.removeAll()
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
    if !engineConfiguredForMic || engine == nil || !micTapInstalled || engine?.isRunning != true {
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

    // Soft-drop packets on mild jitter instead of bulk-flushing 160ms of audio,
    // but force a flush if pendingBuffers stays pinned at the cap (e.g. missed CoreAudio
    // playback callbacks after a route change) so playback can never permanently stall.
    if queued >= Self.hardFlushBuffers {
      consecutiveBacklogDrops = 0
      flushPlayback()
    } else if queued >= Self.maxQueuedBuffers {
      consecutiveBacklogDrops += 1
      if consecutiveBacklogDrops >= Self.hardFlushBuffers {
        consecutiveBacklogDrops = 0
        flushPlayback()
      } else {
        return
      }
    } else {
      consecutiveBacklogDrops = 0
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
    let wantVPIO = wantDuplex && !vpioDisabled
    if sessionActive && sessionDuplex == wantDuplex && sessionVoiceProcessing == wantVPIO { return }
#if os(iOS) || os(tvOS)
    let session = AVAudioSession.sharedInstance()
    do {
      if wantDuplex {
        // .voiceChat enables Apple's hardware VoiceProcessingIO AEC + NS + AGC; falling back to
        // .default when VPIO is disabled prevents OS voice-processing from breaking Bluetooth/USB routes.
        try session.setCategory(
          .playAndRecord,
          mode: wantVPIO ? .voiceChat : .default,
          options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP]
        )
        try? session.setPreferredSampleRate(Double(ScreenAudioConstants.sampleRate))
        try? session.setPreferredIOBufferDuration(0.01)
      } else {
        try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
      }
      try session.setActive(true)
      sessionActive = true
      sessionDuplex = wantDuplex
      sessionVoiceProcessing = wantVPIO
      installSessionReleaseObserverIfNeeded()
      postAudioSessionState()
    } catch {
      // Allow playback attempt even if simulator or route setup ignores session activation.
    }
#else
    sessionActive = true
    sessionDuplex = wantDuplex
    sessionVoiceProcessing = wantVPIO
    postAudioSessionState()
#endif
  }

  private func installSessionReleaseObserverIfNeeded() {
    guard sessionReleaseObserver == nil else { return }
    sessionReleaseObserver = NotificationCenter.default.addObserver(
      forName: Self.audioSessionReleasedNotification,
      object: nil,
      queue: nil
    ) { [weak self] _ in
      self?.queue.async { [weak self] in
        guard let self, !self.stopped, (!self.isMuted || self.micEnabled) else { return }
        self.sessionActive = false
        _ = self.ensureStartedIfNeeded()
      }
    }
  }

  private func postAudioSessionState() {
    NotificationCenter.default.post(
      name: Self.screenAudioSessionChangedNotification,
      object: nil,
      userInfo: ["active": sessionActive, "duplex": sessionDuplex]
    )
  }

  private func deactivateSessionIfNeeded() {
    if let observer = sessionReleaseObserver {
      NotificationCenter.default.removeObserver(observer)
      sessionReleaseObserver = nil
    }
    guard sessionActive else { return }
    sessionActive = false
    sessionDuplex = false
    sessionVoiceProcessing = false
    postAudioSessionState()
#if os(iOS) || os(tvOS)
    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
#endif
  }

  private static func sameAudioFormat(_ lhs: AVAudioFormat?, _ rhs: AVAudioFormat?) -> Bool {
    guard let lhs, let rhs else { return lhs == nil && rhs == nil }
    return lhs.sampleRate == rhs.sampleRate
      && lhs.channelCount == rhs.channelCount
      && lhs.commonFormat == rhs.commonFormat
      && lhs.isInterleaved == rhs.isInterleaved
  }

  private func ensureStartedIfNeeded() -> Bool {
    guard outputEnabled, !stopped else { return false }
    activateSessionIfNeeded()
    let wantMic = micEnabled
    if let engine, let playerNode, engineConfiguredForMic == wantMic, (!wantMic || micTapInstalled) {
      if !engine.isRunning {
        do {
          try engine.start()
          if !isMuted { playerNode.play() }
        } catch {
          teardownEngine()
        }
      }
      if self.engine?.isRunning == true {
        return true
      }
    }

    let allowVPIO = wantMic && !vpioDisabled
    if buildAndStartEngine(wantMic: wantMic, allowVPIO: allowVPIO) {
      return true
    }
    if allowVPIO {
      // Retry once without VoiceProcessingIO (and switch AVAudioSession out of .voiceChat) so
      // mic capture still works on devices/routes that reject VPIO.
      vpioDisabled = true
      vpioConfigChangeTimes.removeAll()
      activateSessionIfNeeded()
      return buildAndStartEngine(wantMic: wantMic, allowVPIO: false)
    }
    return false
  }

  private func buildAndStartEngine(wantMic: Bool, allowVPIO: Bool) -> Bool {
    teardownEngine()

    let engine = AVAudioEngine()
    let playerNode = AVAudioPlayerNode()
    engine.attach(playerNode)

    // Connect the playback graph BEFORE enabling VoiceProcessingIO so outputNode is initialized
    // before VPIO configures the I/O unit — reversing this causes iOS to stop the engine and
    // fire an infinite `.AVAudioEngineConfigurationChange` loop with zero input taps.
    engine.connect(playerNode, to: engine.mainMixerNode, format: canonicalFormat)
    playerNode.volume = effectivePlaybackVolume

    var vpioEnabled = false
    if wantMic && allowVPIO {
      do {
        try engine.inputNode.setVoiceProcessingEnabled(true)
        vpioEnabled = true
      } catch {
        // Fall back to standard capture if the simulator/device rejects VPIO.
      }
    }

    if wantMic {
      let encoder = micEncoder ?? ScreenMicEncoder(preferOpus: true)
      encoder.resetStreamState()
      encoder.onPacket = { [weak self] packet in
        self?.onMicPacket?(packet)
      }
      micEncoder = encoder
      micVAD.reset()

      let inputNode = engine.inputNode
      let inputFormat = inputNode.outputFormat(forBus: 0)
      if inputFormat.sampleRate > 0 && inputFormat.channelCount > 0 {
        // Pass `format: nil` so Bluetooth HFP / route switches never throw an NSException on format mismatch.
        inputNode.installTap(onBus: 0, bufferSize: 960, format: nil) { [weak self] buffer, _ in
          self?.handleMicInputBuffer(buffer)
        }
        micTapInstalled = true
      } else {
        // Invalid 0 Hz / 0 ch input node format: clean up and return false so caller retries without VPIO
        // or on the next route/config event instead of running a deaf mic engine.
        if vpioEnabled {
          try? inputNode.setVoiceProcessingEnabled(false)
        }
        engine.detach(playerNode)
        return false
      }
    }

    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: nil
    ) { [weak self, weak engine] _ in
      self?.queue.async {
        guard let self, !self.stopped, let observed = engine, self.engine === observed else { return }
        self.pendingConfigRestart?.cancel()
        let work = DispatchWorkItem { [weak self, weak observed] in
          guard let self, !self.stopped, let observed, self.engine === observed else { return }
          self.pendingConfigRestart = nil
          let currentOutput = observed.outputNode.outputFormat(forBus: 0)
          let currentInput = self.engineConfiguredForMic ? observed.inputNode.outputFormat(forBus: 0) : nil
          let formatsUnchanged = Self.sameAudioFormat(currentOutput, self.configuredOutputFormat)
            && (!self.engineConfiguredForMic || (self.micTapInstalled && Self.sameAudioFormat(currentInput, self.configuredInputFormat)))
          if observed.isRunning && formatsUnchanged {
            return
          }
          if self.engineVoiceProcessing {
            let now = CFAbsoluteTimeGetCurrent()
            self.vpioConfigChangeTimes = self.vpioConfigChangeTimes.filter { now - $0 <= 2.0 }
            self.vpioConfigChangeTimes.append(now)
            if self.vpioConfigChangeTimes.count >= 2 {
              self.vpioDisabled = true
              self.vpioConfigChangeTimes.removeAll()
            }
          }
          self.resetJitterBuffer()
          self.teardownEngine()
          self.sessionActive = false
          guard !self.isMuted || self.micEnabled else { return }
          _ = self.ensureStartedIfNeeded()
        }
        self.pendingConfigRestart = work
        self.queue.asyncAfter(deadline: .now() + 0.15, execute: work)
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
      self.engineConfiguredForMic = wantMic
      self.engineVoiceProcessing = wantMic && vpioEnabled
      self.configuredInputFormat = wantMic ? engine.inputNode.outputFormat(forBus: 0) : nil
      self.configuredOutputFormat = engine.outputNode.outputFormat(forBus: 0)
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

  private static func copyPCMBuffer(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    guard buffer.frameLength > 0,
          let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else {
      return nil
    }
    copy.frameLength = buffer.frameLength
    // Copy via AudioBufferList so both non-interleaved and interleaved Bluetooth/USB formats are safe.
    let srcList = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
    let dstList = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
    let bufferCount = min(srcList.count, dstList.count)
    for idx in 0..<bufferCount {
      guard let srcData = srcList[idx].mData, let dstData = dstList[idx].mData else { continue }
      let byteCount = min(Int(srcList[idx].mDataByteSize), Int(dstList[idx].mDataByteSize))
      if byteCount > 0 {
        memcpy(dstData, srcData, byteCount)
        dstList[idx].mDataByteSize = UInt32(byteCount)
      }
    }
    return copy
  }

  private func evaluateMicVAD(_ copy: AVAudioPCMBuffer, now: Double, bypassVAD: Bool) -> (rms: Float, transmit: Bool) {
    let frameLen = Int(copy.frameLength)
    guard frameLen > 0 else { return (0, bypassVAD) }
    let stride = copy.format.isInterleaved ? max(1, Int(copy.format.channelCount)) : 1
    if let ch = copy.floatChannelData {
      if stride == 1 {
        return micVAD.evaluate(
          samples: UnsafeBufferPointer(start: ch[0], count: frameLen),
          nowSeconds: now,
          bypassGate: bypassVAD
        )
      }
      var floats = [Float](repeating: 0, count: frameLen)
      for i in 0..<frameLen { floats[i] = ch[0][i * stride] }
      return floats.withUnsafeBufferPointer {
        micVAD.evaluate(samples: $0, nowSeconds: now, bypassGate: bypassVAD)
      }
    }
    if let ch = copy.int16ChannelData {
      var floats = [Float](repeating: 0, count: frameLen)
      for i in 0..<frameLen { floats[i] = Float(ch[0][i * stride]) / 32768.0 }
      return floats.withUnsafeBufferPointer {
        micVAD.evaluate(samples: $0, nowSeconds: now, bypassGate: bypassVAD)
      }
    }
    if let ch = copy.int32ChannelData {
      var floats = [Float](repeating: 0, count: frameLen)
      for i in 0..<frameLen { floats[i] = Float(ch[0][i * stride]) / 2147483648.0 }
      return floats.withUnsafeBufferPointer {
        micVAD.evaluate(samples: $0, nowSeconds: now, bypassGate: bypassVAD)
      }
    }
    return (0, bypassVAD)
  }

  private func handleMicInputBuffer(_ buffer: AVAudioPCMBuffer) {
    guard let copy = Self.copyPCMBuffer(buffer) else { return }
    queue.async { [weak self] in
      guard let self, !self.stopped, self.micEnabled else { return }
      guard self.micTransmitting else { return }
      let now = CFAbsoluteTimeGetCurrent()
      let bypassVAD = self.micMode == "ptt"
      let eval = self.evaluateMicVAD(copy, now: now, bypassVAD: bypassVAD)
      if now - self.lastMicLevelAt >= 0.06 {
        self.lastMicLevelAt = now
        let normalized = min(1.0, Double(eval.rms) * 8.0)
        self.onMicLevel?(eval.transmit ? normalized : 0.0)
      }
      if eval.transmit {
        self.micEncoder?.append(pcmBuffer: copy)
      }
    }
  }

  private func teardownEngine() {
    pendingConfigRestart?.cancel()
    pendingConfigRestart = nil
    consecutiveBacklogDrops = 0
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
    configuredInputFormat = nil
    configuredOutputFormat = nil
  }

  private func flushPlayback() {
    resetJitterBuffer()
    consecutiveBacklogDrops = 0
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
    vpioDisabled = false
    vpioConfigChangeTimes.removeAll()
    micEncoder?.onPacket = nil
    micEncoder = nil
    teardownEngine()
    opusDecoder = nil
    deactivateSessionIfNeeded()
  }
}
