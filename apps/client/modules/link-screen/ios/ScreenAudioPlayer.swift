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

  static func makeMonoOpusFormat() -> AVAudioFormat? {
    var asbd = AudioStreamBasicDescription(
      mSampleRate: Double(ScreenAudioConstants.sampleRate),
      mFormatID: kAudioFormatOpus,
      mFormatFlags: 0,
      mBytesPerPacket: 0,
      mFramesPerPacket: UInt32(ScreenAudioConstants.frameSamples),
      mBytesPerFrame: 0,
      mChannelsPerFrame: 1,
      mBitsPerChannel: 0,
      mReserved: 0
    )
    return AVAudioFormat(streamDescription: &asbd)
  }

  static let monoPCM: AVAudioFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(ScreenAudioConstants.sampleRate),
    channels: 1,
    interleaved: false
  )!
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
  private let monoFormat = ScreenAudioFormats.monoPCM
  private let opusFormat = ScreenAudioFormats.makeOpusFormat()
  private let monoOpusFormat = ScreenAudioFormats.makeMonoOpusFormat()
  private let outputEnabled: Bool

  private var opusDecoder: AVAudioConverter?
  private var opusConsecutiveErrors = 0
  private var liveAiOpusDecoder: AVAudioConverter?
  private var liveAiOpusConsecutiveErrors = 0
  private static let maxOpusDecodeErrors = 3
  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private var liveAiPlayerNode: AVAudioPlayerNode?
  private var engineConfiguredForMic = false
  private var engineVoiceProcessing = false
  private var micTapInstalled = false
  private var micSinkNode: AnyObject?
  private var micSinkDrainTimer: DispatchSourceTimer?
  private let micRing = LiveFloatSPSCRing(capacityPow2: 16_384)
  private var micSinkSampleRate: Double = Double(ScreenAudioConstants.sampleRate)
  private var micPreRoll = LiveMicPreRollBuffer(maxFrames: 6, frameSamples: ScreenAudioConstants.frameSamples)
  private var micWasTransmitting = false
  private var vpioDisabled = false
  private var vpioConfigChangeTimes: [CFAbsoluteTime] = []
  private var configuredInputFormat: AVAudioFormat?
  private var configuredOutputFormat: AVAudioFormat?
  private var pendingConfigRestart: DispatchWorkItem?
  private var pendingMicTeardownWork: DispatchWorkItem?
  private static let micTeardownGraceDelay: TimeInterval = 1.5
  private var configObserver: NSObjectProtocol?
  private var interruptionObserver: NSObjectProtocol?
  private var sessionReleaseObserver: NSObjectProtocol?
  private var pendingBuffers = 0
  private var liveAiPendingBuffers = 0
  private var liveAiGeneration: UInt64 = 0
  private var liveAiDuckHoldUntil: CFAbsoluteTime = 0
  private var liveAiEchoEnvelope = LiveFarEndEchoEnvelope()
  private var liveAiLastMonoTail: [Float] = []
  private var liveAiNeedsFadeIn = true
  private var desktopNeedsFadeIn = false
  private var liveAiDuckRestoreWork: DispatchWorkItem?
  private var liveAiNextExpectedSeq: UInt16?
  private var liveAiReorderBuffer: [UInt16: ScreenAudioPacket] = [:]
  private var liveAiReorderDrainWorkItem: DispatchWorkItem?
  private var liveAiPreRoll = LiveAiPreRollGate(preRollPackets: 2, freshUtteranceGapSeconds: 0.35)
  private var liveAiPreRollWorkItem: DispatchWorkItem?
  private static let liveAiPreRollTimeout: TimeInterval = 0.045
  private var liveVoiceEnabled = false
  private var liveVoiceMode = "handsfree"
  private var liveVoiceTalking = false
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
  private var micTalking = false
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

  private var isLiveAiSpeaking: Bool {
    pendingLock.lock()
    let speaking = liveAiPendingBuffers > 0 || CFAbsoluteTimeGetCurrent() < liveAiDuckHoldUntil
    pendingLock.unlock()
    return speaking
  }

  private var effectivePlaybackVolume: Float {
    if isMuted { return 0 }
    if isLiveAiSpeaking { return 0.20 } // -14 dB ducking while AI speaks
    return downlinkDucked ? 0.25 : 1.0
  }

  private var anyMicActive: Bool {
    micEnabled || liveVoiceEnabled
  }

  /// Keeps the VPIO duplex `AVAudioEngine` warm across rapid Dive ON/OFF toggles during the
  /// short deferred-teardown grace window so toggling Dive never causes an audio glitch/rebuild.
  private var keepDuplexEngineAlive: Bool {
    anyMicActive || pendingMicTeardownWork != nil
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
        if !self.keepDuplexEngineAlive && !self.isLiveAiSpeaking {
          self.deactivateSessionIfNeeded()
        }
      } else {
        self.playerNode?.volume = self.effectivePlaybackVolume
        _ = self.ensureStartedIfNeeded()
      }
    }
  }

  /// Configures Live full-duplex voice (`ch=3` uplink, `ch=2` AI downlink) independently of
  /// desktop `audioEnabled` and `micHostInstalled`. Keeps `.playAndRecord` steady between PTT presses
  /// so Bluetooth AirPods never bounce between A2DP and HFP profiles.
  func setLiveVoice(enabled: Bool, mode: String, talking: Bool) {
    queue.async { [weak self] in
      guard let self, !self.stopped else { return }
      let modeNormalized = mode == "ptt" ? "ptt" : "handsfree"
      let wasActive = self.anyMicActive
      self.liveVoiceEnabled = enabled
      self.liveVoiceMode = modeNormalized
      self.liveVoiceTalking = talking
      self.syncEffectiveMicState(wasActive: wasActive)
    }
  }

  /// Configures full-duplex phone microphone capture with hardware VoiceProcessingIO AEC and
  /// optional PTT downlink audio ducking.
  func setMic(enabled: Bool, mode: String, talking: Bool) {
    queue.async { [weak self] in
      guard let self, !self.stopped else { return }
      let modeNormalized = mode == "ptt" ? "ptt" : "handsfree"
      let wasActive = self.anyMicActive
      self.micEnabled = enabled
      self.micMode = modeNormalized
      self.micTalking = talking
      self.syncEffectiveMicState(wasActive: wasActive)
    }
  }

  private func syncEffectiveMicState(wasActive: Bool) {
    let activeNow = anyMicActive
    let effectiveMode = liveVoiceEnabled ? liveVoiceMode : micMode
    let effectiveTalking = liveVoiceEnabled ? liveVoiceTalking : micTalking
    let shouldTransmit = activeNow && (effectiveMode == "handsfree" || effectiveTalking)
    let shouldDuck = activeNow && effectiveMode == "ptt" && effectiveTalking
    let wasTransmitting = self.micTransmitting
    // Flush the final ~10 ms still in the SPSC ring before gating off PTT so last syllables aren't clipped.
    if wasTransmitting && !shouldTransmit {
      self.drainMicSinkRing()
    }
    if !wasTransmitting && shouldTransmit {
      self.micRing.clear()
    }
    self.micTransmitting = shouldTransmit
    self.downlinkDucked = shouldDuck
    self.playerNode?.volume = self.effectivePlaybackVolume
    if !shouldTransmit {
      self.micVAD.reset()
      self.micPreRoll.clear()
      self.micRing.clear()
      self.micWasTransmitting = false
      self.micEncoder?.resetForSpeechEnd()
      self.onMicLevel?(0)
    }
    if activeNow {
      self.cancelPendingMicTeardown()
      if self.engine != nil && self.engineConfiguredForMic && self.micTapInstalled {
        if !wasActive {
          self.micRing.clear()
          self.micEncoder?.resetStreamState()
        }
        if self.micSinkNode != nil && self.micSinkDrainTimer == nil {
          self.startMicSinkDrainTimer()
        }
        if self.engine?.isRunning != true {
          _ = self.ensureStartedIfNeeded()
        }
        return
      }
      self.requestPermissionAndStartMic()
      return
    }
    if wasActive {
      self.stopMicSinkDrainTimer()
      if self.engineConfiguredForMic {
        self.scheduleDeferredMicTeardown()
      } else if self.isMuted && !self.isLiveAiSpeaking {
        self.deactivateSessionIfNeeded()
      }
    }
  }

  private func cancelPendingMicTeardown() {
    pendingMicTeardownWork?.cancel()
    pendingMicTeardownWork = nil
  }

  private func scheduleDeferredMicTeardown(delay: TimeInterval = ScreenAudioPlayer.micTeardownGraceDelay) {
    cancelPendingMicTeardown()
    let work = DispatchWorkItem { [weak self] in
      guard let self, !self.stopped, !self.anyMicActive else { return }
      if self.isLiveAiSpeaking {
        // Let the AI finish its final audible syllable before releasing the duplex graph.
        self.scheduleDeferredMicTeardown(delay: 0.35)
        return
      }
      self.pendingMicTeardownWork = nil
      self.vpioDisabled = false
      self.vpioConfigChangeTimes.removeAll()
      guard self.engineConfiguredForMic else {
        if self.isMuted {
          self.deactivateSessionIfNeeded()
        }
        return
      }
      self.teardownEngine()
      if !self.isMuted {
        _ = self.ensureStartedIfNeeded()
      } else {
        self.deactivateSessionIfNeeded()
      }
    }
    pendingMicTeardownWork = work
    queue.asyncAfter(deadline: .now() + delay, execute: work)
  }

  private func requestPermissionAndStartMic() {
    guard !stopped, anyMicActive, outputEnabled else { return }
#if os(iOS) || os(tvOS)
    let session = AVAudioSession.sharedInstance()
    switch session.recordPermission {
    case .granted:
      startMicEngineIfNeeded()
    case .denied:
      micEnabled = false
      liveVoiceEnabled = false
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
          guard self.anyMicActive else { return }
          if granted {
            self.startMicEngineIfNeeded()
          } else {
            self.micEnabled = false
            self.liveVoiceEnabled = false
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
    guard !stopped, anyMicActive, outputEnabled else { return }
    cancelPendingMicTeardown()
    if engine != nil && (!engineConfiguredForMic || !micTapInstalled) {
      teardownEngine()
    }
    _ = ensureStartedIfNeeded()
    if micSinkNode != nil && micSinkDrainTimer == nil && engine?.isRunning == true {
      startMicSinkDrainTimer()
    }
  }

  func enqueue(_ packetData: Data) {
    queue.async { [weak self] in
      self?.handlePacket(packetData)
    }
  }

  /// Enqueues an AI speech packet (`ch=2`, `codec=3/4` 48 kHz mono) independently of desktop mute.
  func enqueueLiveAi(_ packetData: Data) {
    pendingLock.lock()
    let enqueuedGen = liveAiGeneration
    pendingLock.unlock()
    queue.async { [weak self] in
      self?.handleLiveAiPacket(packetData, enqueuedGen: enqueuedGen)
    }
  }

  /// Immediately cuts AI speech playback (<1 ms) without touching desktop audio or AVAudioEngine.
  /// All AVAudioPlayerNode mutations happen strictly on `self.queue` (no cross-thread ARC race),
  /// while bumping `liveAiGeneration` synchronously guarantees packets already queued on `self.queue`
  /// from before the flush are dropped before decoding or scheduling.
  func flushLiveAiAudio() {
    pendingLock.lock()
    liveAiGeneration &+= 1
    liveAiPendingBuffers = 0
    liveAiDuckHoldUntil = 0
    liveAiEchoEnvelope.reset()
    pendingLock.unlock()
    queue.async { [weak self] in
      guard let self else { return }
      self.resetLiveAiStateOnQueue(resumePlayer: true)
    }
  }

  private func resetLiveAiStateOnQueue(resumePlayer: Bool) {
    self.liveAiDuckRestoreWork?.cancel()
    self.liveAiDuckRestoreWork = nil
    self.liveAiReorderDrainWorkItem?.cancel()
    self.liveAiReorderDrainWorkItem = nil
    self.liveAiPreRollWorkItem?.cancel()
    self.liveAiPreRollWorkItem = nil
    self.liveAiPreRoll.reset()
    self.liveAiNextExpectedSeq = nil
    self.liveAiReorderBuffer.removeAll(keepingCapacity: true)
    self.liveAiLastMonoTail.removeAll(keepingCapacity: true)
    self.liveAiNeedsFadeIn = true
    self.liveAiOpusDecoder?.reset()
    self.liveAiOpusConsecutiveErrors = 0
    self.liveAiPlayerNode?.stop()
    self.playerNode?.volume = self.effectivePlaybackVolume
    if resumePlayer, !self.stopped, self.engine?.isRunning == true {
      self.liveAiPlayerNode?.play()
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
    case .pcm16Mono:
      return decodePCM16MonoToStereo(packet.payload)
    case .opusMono:
      return decodeOpusMonoToStereo(packet.payload)
    }
  }

  private func decodePCM16MonoToStereo(_ payload: Data) -> AVAudioPCMBuffer? {
    let bytesPerSample = MemoryLayout<Int16>.size
    guard payload.count >= bytesPerSample, payload.count % bytesPerSample == 0 else { return nil }
    let frameCount = payload.count / bytesPerSample
    guard let buffer = AVAudioPCMBuffer(pcmFormat: canonicalFormat, frameCapacity: AVAudioFrameCount(frameCount)),
          let dst = buffer.floatChannelData else { return nil }
    buffer.frameLength = AVAudioFrameCount(frameCount)
    payload.withUnsafeBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for i in 0..<frameCount {
        let v = Float(Int16(littleEndian: samples[i])) / 32768.0
        dst[0][i] = v
        dst[1][i] = v
      }
    }
    return buffer
  }

  private func decodeOpusMonoToStereo(_ payload: Data) -> AVAudioPCMBuffer? {
    guard let monoOpusFormat else { return nil }
    if liveAiOpusDecoder == nil {
      liveAiOpusDecoder = AVAudioConverter(from: monoOpusFormat, to: monoFormat)
    }
    guard let decoder = liveAiOpusDecoder else { return nil }
    let compressed = AVAudioCompressedBuffer(
      format: monoOpusFormat,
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
    guard let monoOut = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: 2880) else { return nil }
    var err: NSError?
    var provided = false
    let status = decoder.convert(to: monoOut, error: &err) { _, outStatus in
      if provided {
        outStatus.pointee = .noDataNow
        return nil
      }
      provided = true
      outStatus.pointee = .haveData
      return compressed
    }
    guard err == nil, status == .haveData || status == .inputRanDry,
          monoOut.frameLength > 0, let src = monoOut.floatChannelData else {
      decoder.reset()
      liveAiOpusConsecutiveErrors += 1
      if liveAiOpusConsecutiveErrors >= Self.maxOpusDecodeErrors {
        liveAiOpusConsecutiveErrors = 0
        liveAiOpusDecoder = nil
      }
      return nil
    }
    liveAiOpusConsecutiveErrors = 0
    let frameCount = Int(monoOut.frameLength)
    guard let stereo = AVAudioPCMBuffer(pcmFormat: canonicalFormat, frameCapacity: AVAudioFrameCount(frameCount)),
          let dst = stereo.floatChannelData else { return nil }
    stereo.frameLength = AVAudioFrameCount(frameCount)
    dst[0].update(from: src[0], count: frameCount)
    dst[1].update(from: src[0], count: frameCount)
    return stereo
  }

  private func handleLiveAiPacket(_ data: Data, enqueuedGen: UInt64) {
    guard !stopped, outputEnabled else { return }
    pendingLock.lock()
    let currentGen = liveAiGeneration
    pendingLock.unlock()
    guard enqueuedGen == currentGen else { return }
    guard let packet = ScreenAudioPacket.decode(data),
          !packet.payload.isEmpty,
          packet.payload.count <= ScreenAudioConstants.maxPacketBytes else { return }

    guard let expected = liveAiNextExpectedSeq else {
      liveAiNextExpectedSeq = packet.seq &+ 1
      enqueueLiveAiOrdered(packet)
      return
    }
    let diff = Self.seqDiff(packet.seq, expected)
    if diff == 0 {
      liveAiNextExpectedSeq = expected &+ 1
      enqueueLiveAiOrdered(packet)
      drainLiveAiConsecutive()
      if liveAiReorderBuffer.isEmpty {
        liveAiReorderDrainWorkItem?.cancel()
        liveAiReorderDrainWorkItem = nil
      }
      return
    }
    if diff < -300 || diff > 300 {
      liveAiReorderDrainWorkItem?.cancel()
      liveAiReorderDrainWorkItem = nil
      liveAiReorderBuffer.removeAll(keepingCapacity: true)
      liveAiLastMonoTail.removeAll(keepingCapacity: true)
      liveAiNeedsFadeIn = true
      liveAiOpusDecoder?.reset()
      liveAiOpusConsecutiveErrors = 0
      liveAiNextExpectedSeq = packet.seq &+ 1
      enqueueLiveAiOrdered(packet)
      return
    }
    if diff > 0 {
      if liveAiReorderBuffer.count < Self.maxReorderBufferSize {
        liveAiReorderBuffer[packet.seq] = packet
      }
      if diff > Self.maxReorderWaitPackets || liveAiReorderBuffer.count > Self.maxReorderWaitPackets {
        flushEarliestLiveAiBuffered()
      } else {
        scheduleLiveAiReorderDrain()
      }
    }
  }

  private func drainLiveAiConsecutive() {
    while let next = liveAiNextExpectedSeq, let buffered = liveAiReorderBuffer.removeValue(forKey: next) {
      liveAiNextExpectedSeq = next &+ 1
      enqueueLiveAiOrdered(buffered)
    }
  }

  private func flushEarliestLiveAiBuffered() {
    liveAiReorderDrainWorkItem?.cancel()
    liveAiReorderDrainWorkItem = nil
    guard let expected = liveAiNextExpectedSeq, !liveAiReorderBuffer.isEmpty else { return }
    let sorted = liveAiReorderBuffer.keys.sorted { Self.seqDiff($0, expected) < Self.seqDiff($1, expected) }
    guard let earliest = sorted.first else { return }
    let missingPackets = Int(Self.seqDiff(earliest, expected))
    if missingPackets > 0 {
      if missingPackets <= 3 && !liveAiLastMonoTail.isEmpty && !liveAiPreRoll.isPreRolling {
        scheduleLiveAiConcealmentTail()
      } else {
        liveAiLastMonoTail.removeAll(keepingCapacity: true)
      }
      liveAiNeedsFadeIn = true
    }
    liveAiNextExpectedSeq = earliest
    drainLiveAiConsecutive()
    if !liveAiReorderBuffer.isEmpty {
      scheduleLiveAiReorderDrain()
    }
  }

  private func scheduleLiveAiConcealmentTail() {
    guard !stopped, outputEnabled, !liveAiLastMonoTail.isEmpty else { return }
    let tail = liveAiLastMonoTail
    liveAiLastMonoTail.removeAll(keepingCapacity: true)
    guard ensureStartedIfNeeded(),
          let plcBuffer = LiveAudioEdgeSmoother.makeConcealmentStereoBuffer(
            fromPreviousTail: tail,
            format: canonicalFormat
          ) else { return }
    scheduleLiveAiPCMBuffer(plcBuffer)
  }

  private func scheduleLiveAiReorderDrain() {
    guard liveAiReorderDrainWorkItem == nil else { return }
    let item = DispatchWorkItem { [weak self] in
      guard let self, !self.stopped else { return }
      self.liveAiReorderDrainWorkItem = nil
      self.flushEarliestLiveAiBuffered()
    }
    liveAiReorderDrainWorkItem = item
    queue.asyncAfter(deadline: .now() + Self.reorderDrainDelay, execute: item)
  }

  /// Short 40 ms jitter pre-roll ONLY at the start of a genuinely fresh utterance (`>= 350 ms` idle
  /// or after flush) so brief mid-sentence pauses between words never falsely stall or stutter.
  private func enqueueLiveAiOrdered(_ packet: ScreenAudioPacket) {
    pendingLock.lock()
    let activeQueued = liveAiPendingBuffers
    pendingLock.unlock()

    switch liveAiPreRoll.enqueue(packet, activeQueuedBuffers: activeQueued, now: CFAbsoluteTimeGetCurrent()) {
    case .startPreRollTimer:
      let timer = DispatchWorkItem { [weak self] in
        guard let self, !self.stopped else { return }
        self.flushLiveAiPreRoll()
      }
      liveAiPreRollWorkItem = timer
      queue.asyncAfter(deadline: .now() + Self.liveAiPreRollTimeout, execute: timer)
    case .bufferedWaiting:
      break
    case .play(let packets):
      liveAiPreRollWorkItem?.cancel()
      liveAiPreRollWorkItem = nil
      for pkt in packets {
        playLiveAiPacket(pkt)
      }
    }
  }

  private func flushLiveAiPreRoll() {
    liveAiPreRollWorkItem?.cancel()
    liveAiPreRollWorkItem = nil
    for pkt in liveAiPreRoll.flush() {
      playLiveAiPacket(pkt)
    }
  }

  private func playLiveAiPacket(_ packet: ScreenAudioPacket) {
    guard !stopped, outputEnabled else { return }
    guard ensureStartedIfNeeded() else { return }
    guard let pcmBuffer = decodePacketPayload(packet), pcmBuffer.frameLength > 0 else {
      if !liveAiLastMonoTail.isEmpty && !liveAiPreRoll.isPreRolling {
        scheduleLiveAiConcealmentTail()
      }
      liveAiNeedsFadeIn = true
      return
    }

    if liveAiNeedsFadeIn {
      LiveAudioEdgeSmoother.applyFadeIn(buffer: pcmBuffer)
      liveAiNeedsFadeIn = false
    }
    captureLiveAiMonoTail(from: pcmBuffer)
    scheduleLiveAiPCMBuffer(pcmBuffer)
  }

  private func captureLiveAiMonoTail(from pcmBuffer: AVAudioPCMBuffer) {
    let frameLen = Int(pcmBuffer.frameLength)
    guard frameLen > 0, let channels = pcmBuffer.floatChannelData else { return }
    let tailCount = min(LiveAudioEdgeSmoother.defaultConcealmentSamples, frameLen)
    let start = frameLen - tailCount
    let src = channels[0].advanced(by: start)
    liveAiLastMonoTail = Array(UnsafeBufferPointer(start: src, count: tailCount))
  }

  private func scheduleLiveAiPCMBuffer(_ pcmBuffer: AVAudioPCMBuffer) {
    guard !stopped, outputEnabled, let aiNode = liveAiPlayerNode, pcmBuffer.frameLength > 0 else { return }
    let now = CFAbsoluteTimeGetCurrent()
    let frameRms = LiveFarEndEchoEnvelope.computeRms(buffer: pcmBuffer)

    pendingLock.lock()
    let queuedBefore = liveAiPendingBuffers
    let leadSeconds = min(0.10, Double(queuedBefore) * LiveFarEndEchoEnvelope.defaultFrameDurationSeconds)
    liveAiEchoEnvelope.record(rms: frameRms, now: now, leadSeconds: leadSeconds)
    liveAiPendingBuffers += 1
    let gen = liveAiGeneration
    liveAiDuckHoldUntil = now + 0.28
    pendingLock.unlock()

    // Immediately duck desktop playback (-14 dB) on the same AVAudioEngine mixer.
    playerNode?.volume = effectivePlaybackVolume
    liveAiDuckRestoreWork?.cancel()
    let restore = DispatchWorkItem { [weak self] in
      guard let self, !self.stopped else { return }
      self.playerNode?.volume = self.effectivePlaybackVolume
    }
    liveAiDuckRestoreWork = restore
    queue.asyncAfter(deadline: .now() + 0.32, execute: restore)

    aiNode.scheduleBuffer(pcmBuffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      guard let self else { return }
      var shouldRestore = false
      self.pendingLock.lock()
      if self.liveAiGeneration == gen, self.liveAiPendingBuffers > 0 {
        self.liveAiPendingBuffers -= 1
        if self.liveAiPendingBuffers == 0 {
          // Hold ducking & speaker echo-guard across the true 260 ms post-playback acoustic tail.
          self.liveAiDuckHoldUntil = max(self.liveAiDuckHoldUntil, CFAbsoluteTimeGetCurrent() + 0.26)
          shouldRestore = true
        }
      }
      self.pendingLock.unlock()
      if shouldRestore {
        self.queue.asyncAfter(deadline: .now() + 0.28) { [weak self] in
          guard let self, !self.stopped else { return }
          self.playerNode?.volume = self.effectivePlaybackVolume
        }
      }
    }
    if !aiNode.isPlaying {
      aiNode.play()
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
        desktopNeedsFadeIn = true
        nextExpectedSeq = packet.seq &+ 1
        playOrderedPacket(packet)
      }
      return
    }

    if diff > 300 {
      resetJitterBuffer()
      opusDecoder?.reset()
      desktopNeedsFadeIn = true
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
    if Self.seqDiff(earliest, expected) > 0 {
      desktopNeedsFadeIn = true
    }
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

    guard let pcmBuffer = decodePacketPayload(packet), pcmBuffer.frameLength > 0 else {
      desktopNeedsFadeIn = true
      return
    }
    if desktopNeedsFadeIn {
      LiveAudioEdgeSmoother.applyFadeIn(buffer: pcmBuffer)
      desktopNeedsFadeIn = false
    }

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
    guard err == nil, status == .haveData || status == .inputRanDry, output.frameLength > 0 else {
      opusDecoder.reset()
      opusConsecutiveErrors += 1
      if opusConsecutiveErrors >= Self.maxOpusDecodeErrors {
        opusConsecutiveErrors = 0
        self.opusDecoder = nil
      }
      return nil
    }
    opusConsecutiveErrors = 0
    return output
  }

  private func activateSessionIfNeeded() {
    guard outputEnabled else { return }
    let wantDuplex = keepDuplexEngineAlive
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
        guard let self, !self.stopped, (!self.isMuted || self.keepDuplexEngineAlive || self.isLiveAiSpeaking) else { return }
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
    let wantMic = keepDuplexEngineAlive
    if let engine, let playerNode, engineConfiguredForMic == wantMic, (!wantMic || micTapInstalled) {
      if !engine.isRunning {
        do {
          try engine.start()
          if !isMuted { playerNode.play() }
          liveAiPlayerNode?.play()
        } catch {
          teardownEngine()
        }
      }
      if self.engine?.isRunning == true {
        return true
      }
    }

    let rebuildWantMic = keepDuplexEngineAlive
    let allowVPIO = rebuildWantMic && !vpioDisabled
    if buildAndStartEngine(wantMic: rebuildWantMic, allowVPIO: allowVPIO) {
      return true
    }
    if allowVPIO {
      // Retry once without VoiceProcessingIO (and switch AVAudioSession out of .voiceChat) so
      // mic capture still works on devices/routes that reject VPIO.
      vpioDisabled = true
      vpioConfigChangeTimes.removeAll()
      activateSessionIfNeeded()
      return buildAndStartEngine(wantMic: rebuildWantMic, allowVPIO: false)
    }
    return false
  }

  private func buildAndStartEngine(wantMic: Bool, allowVPIO: Bool) -> Bool {
    teardownEngine()

    let engine = AVAudioEngine()
    let playerNode = AVAudioPlayerNode()
    let aiPlayerNode = AVAudioPlayerNode()
    engine.attach(playerNode)
    engine.attach(aiPlayerNode)

    // Connect both playback graphs BEFORE enabling VoiceProcessingIO so outputNode is initialized
    // before VPIO configures the I/O unit, and Apple's hardware AEC receives BOTH desktop audio and
    // Live AI voice as its exact far-end echo reference.
    engine.connect(playerNode, to: engine.mainMixerNode, format: canonicalFormat)
    engine.connect(aiPlayerNode, to: engine.mainMixerNode, format: canonicalFormat)
    playerNode.volume = effectivePlaybackVolume
    aiPlayerNode.volume = 1.0

    var vpioEnabled = false
    if wantMic && allowVPIO {
      do {
        try engine.inputNode.setVoiceProcessingEnabled(true)
        vpioEnabled = true
      } catch {
        // Fall back to standard capture if the simulator/device rejects VPIO.
      }
    }

    var connectedInputFormat: AVAudioFormat?
    if wantMic {
      let encoder = micEncoder ?? ScreenMicEncoder(preferOpus: true)
      encoder.resetStreamState()
      encoder.onPacket = { [weak self] packet in
        self?.onMicPacket?(packet)
      }
      micEncoder = encoder
      micVAD.reset()
      micPreRoll.clear()
      micRing.clear()
      micWasTransmitting = false

      let inputNode = engine.inputNode
      let inputFormat = inputNode.outputFormat(forBus: 0)
      if inputFormat.sampleRate > 0 && inputFormat.channelCount > 0 {
        connectedInputFormat = inputFormat
        micSinkSampleRate = inputFormat.sampleRate
        micPreRoll.reconfigure(sampleRate: inputFormat.sampleRate)
        var attachedSink = false
        if #available(iOS 13.0, *),
           inputFormat.commonFormat == .pcmFormatFloat32
            || inputFormat.commonFormat == .pcmFormatInt16
            || inputFormat.commonFormat == .pcmFormatInt32 {
          let ring = self.micRing
          let commonFormat = inputFormat.commonFormat
          let sink = AVAudioSinkNode { _, frameCount, audioBufferList -> OSStatus in
            let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: audioBufferList))
            guard let first = list.first, let mData = first.mData, frameCount > 0 else { return noErr }
            let stride = list.count == 1 ? max(1, Int(first.mNumberChannels)) : 1
            let byteSize = Int(first.mDataByteSize)
            switch commonFormat {
            case .pcmFormatFloat32:
              let maxFrames = byteSize / (stride * MemoryLayout<Float>.size)
              let count = min(Int(frameCount), maxFrames)
              if count > 0 {
                ring.write(mData.assumingMemoryBound(to: Float.self), count: count, stride: stride)
              }
            case .pcmFormatInt16:
              let maxFrames = byteSize / (stride * MemoryLayout<Int16>.size)
              let count = min(Int(frameCount), maxFrames)
              if count > 0 {
                ring.writeInt16(mData.assumingMemoryBound(to: Int16.self), count: count, stride: stride)
              }
            case .pcmFormatInt32:
              let maxFrames = byteSize / (stride * MemoryLayout<Int32>.size)
              let count = min(Int(frameCount), maxFrames)
              if count > 0 {
                ring.writeInt32(mData.assumingMemoryBound(to: Int32.self), count: count, stride: stride)
              }
            default:
              break
            }
            return noErr
          }
          engine.attach(sink)
          engine.connect(inputNode, to: sink, format: inputFormat)
          micSinkNode = sink
          startMicSinkDrainTimer()
          attachedSink = true
          micTapInstalled = true
        }
        if !attachedSink {
          // Fallback if AVAudioSinkNode is unavailable or hardware exposes an uncommon PCM layout.
          inputNode.installTap(onBus: 0, bufferSize: 960, format: nil) { [weak self] buffer, _ in
            self?.handleMicInputBuffer(buffer)
          }
          micTapInstalled = true
        }
      } else {
        if vpioEnabled {
          try? inputNode.setVoiceProcessingEnabled(false)
        }
        engine.detach(aiPlayerNode)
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
          if formatsUnchanged {
            if observed.isRunning {
              return
            }
            do {
              try observed.start()
              if !self.isMuted { self.playerNode?.play() }
              self.liveAiPlayerNode?.play()
              return
            } catch {
              // Fall through to clean rebuild if CoreAudio requires a fresh graph.
            }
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
          let shouldRestartAfterTeardown = !self.isMuted || self.keepDuplexEngineAlive || self.isLiveAiSpeaking
          self.resetJitterBuffer()
          self.teardownEngine()
          self.sessionActive = false
          guard shouldRestartAfterTeardown else { return }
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
          self.pendingLock.lock()
          self.liveAiGeneration &+= 1
          self.liveAiPendingBuffers = 0
          self.liveAiDuckHoldUntil = 0
          self.liveAiEchoEnvelope.reset()
          self.pendingLock.unlock()
          self.resetLiveAiStateOnQueue(resumePlayer: false)
        } else if type == .ended, (!self.isMuted || self.keepDuplexEngineAlive || self.isLiveAiSpeaking) {
          _ = self.ensureStartedIfNeeded()
        }
      }
    }
#endif

    do {
      engine.prepare()
      try engine.start()
      if !isMuted { playerNode.play() }
      aiPlayerNode.play()
      self.engine = engine
      self.playerNode = playerNode
      self.liveAiPlayerNode = aiPlayerNode
      self.engineConfiguredForMic = wantMic
      self.engineVoiceProcessing = wantMic && vpioEnabled
      self.configuredInputFormat = connectedInputFormat ?? (wantMic ? engine.inputNode.outputFormat(forBus: 0) : nil)
      self.configuredOutputFormat = engine.outputNode.outputFormat(forBus: 0)
      return true
    } catch {
      stopMicSinkDrainTimer()
      if micSinkNode != nil, #available(iOS 13.0, *), let sink = micSinkNode as? AVAudioSinkNode {
        engine.detach(sink)
        micSinkNode = nil
        micTapInstalled = false
      } else if micTapInstalled {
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
      engine.detach(aiPlayerNode)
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

  private func startMicSinkDrainTimer() {
    stopMicSinkDrainTimer()
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + .milliseconds(10), repeating: .milliseconds(10), leeway: .milliseconds(2))
    timer.setEventHandler { [weak self] in
      self?.drainMicSinkRing()
    }
    timer.resume()
    micSinkDrainTimer = timer
  }

  private func stopMicSinkDrainTimer() {
    micSinkDrainTimer?.cancel()
    micSinkDrainTimer = nil
  }

  private func drainMicSinkRing() {
    guard !stopped, anyMicActive else {
      micRing.clear()
      return
    }
    let available = micRing.availableToRead
    guard available >= 256 else { return }
    let chunkSize = min(available, 4096)
    var samples = [Float](repeating: 0, count: chunkSize)
    let readCount = micRing.read(into: &samples, maxCount: chunkSize)
    guard readCount > 0 else { return }
    if readCount < samples.count { samples.removeSubrange(readCount..<samples.count) }
    processMonoMicSamples(samples, sampleRate: micSinkSampleRate)
  }

  private func isLoudspeakerRoute() -> Bool {
#if os(iOS) || os(tvOS)
    let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
    return outputs.contains { $0.portType == .builtInSpeaker }
#else
    return false
#endif
  }

  private func appendMonoSamplesToEncoder(_ samples: [Float], sampleRate: Double) {
    guard !samples.isEmpty, let encoder = micEncoder else { return }
    let needsResample = abs(sampleRate - Double(ScreenAudioConstants.sampleRate)) > 1.0
    if needsResample,
       let srcFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false),
       let buf = AVAudioPCMBuffer(pcmFormat: srcFmt, frameCapacity: AVAudioFrameCount(samples.count)),
       let dst = buf.floatChannelData {
      buf.frameLength = AVAudioFrameCount(samples.count)
      samples.withUnsafeBufferPointer { ptr in
        if let base = ptr.baseAddress { dst[0].update(from: base, count: samples.count) }
      }
      encoder.append(pcmBuffer: buf)
    } else {
      encoder.append(monoSamples: samples)
    }
  }

  private func processMonoMicSamples(_ samples: [Float], sampleRate: Double) {
    guard micTransmitting else {
      if micWasTransmitting {
        micWasTransmitting = false
        micPreRoll.clear()
        micEncoder?.resetForSpeechEnd()
      }
      return
    }
    micPreRoll.reconfigure(sampleRate: sampleRate)
    let now = CFAbsoluteTimeGetCurrent()
    let effectiveMode = liveVoiceEnabled ? liveVoiceMode : micMode
    let bypassVAD = effectiveMode == "ptt"
    // Adaptive Far-End Echo-Envelope VAD: tracks real-time AI speaker RMS with a 5 ms attack and
    // 140 ms room-reverb decay tail. During silent pauses between AI syllables the gate drops near
    // 0.006 for instant <50 ms human barge-in; during loud loudspeaker peaks it scales cleanly
    // (`max(floor, farEndRms * k)` for VPIO vs non-VPIO), eliminating loudspeaker self-interruption.
    pendingLock.lock()
    let farEndEnvelope = liveAiEchoEnvelope
    let aiSpeaking = liveAiPendingBuffers > 0 || now < liveAiDuckHoldUntil
    pendingLock.unlock()

    let rawEval = samples.withUnsafeBufferPointer {
      micVAD.evaluate(
        samples: $0,
        nowSeconds: now,
        bypassGate: bypassVAD,
        farEndEnvelope: farEndEnvelope,
        farEndActive: aiSpeaking,
        isLoudspeaker: isLoudspeakerRoute(),
        vpioEnabled: !vpioDisabled
      )
    }
    let shouldTransmit = rawEval.transmit

    if now - lastMicLevelAt >= 0.06 {
      lastMicLevelAt = now
      let normalized = min(1.0, Double(rawEval.rms) * 8.0)
      onMicLevel?(shouldTransmit ? normalized : 0.0)
    }

    if shouldTransmit {
      if !micWasTransmitting {
        let preRoll = micPreRoll.drain()
        if !preRoll.isEmpty {
          appendMonoSamplesToEncoder(preRoll, sampleRate: sampleRate)
        }
        micWasTransmitting = true
      }
      appendMonoSamplesToEncoder(samples, sampleRate: sampleRate)
    } else {
      if micWasTransmitting {
        micWasTransmitting = false
        micEncoder?.resetForSpeechEnd()
      }
      micPreRoll.push(samples)
    }
  }

  private func handleMicInputBuffer(_ buffer: AVAudioPCMBuffer) {
    guard let copy = Self.copyPCMBuffer(buffer) else { return }
    queue.async { [weak self] in
      guard let self, !self.stopped, self.anyMicActive else { return }
      guard self.micTransmitting else { return }
      let frameLen = Int(copy.frameLength)
      guard frameLen > 0 else { return }
      let stride = copy.format.isInterleaved ? max(1, Int(copy.format.channelCount)) : 1
      var floats = [Float](repeating: 0, count: frameLen)
      if let ch = copy.floatChannelData {
        for i in 0..<frameLen { floats[i] = ch[0][i * stride] }
      } else if let ch = copy.int16ChannelData {
        for i in 0..<frameLen { floats[i] = Float(ch[0][i * stride]) / 32768.0 }
      } else if let ch = copy.int32ChannelData {
        for i in 0..<frameLen { floats[i] = Float(ch[0][i * stride]) / 2147483648.0 }
      } else {
        return
      }
      self.processMonoMicSamples(floats, sampleRate: copy.format.sampleRate)
    }
  }

  private func teardownEngine() {
    cancelPendingMicTeardown()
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
    stopMicSinkDrainTimer()
    liveAiDuckRestoreWork?.cancel()
    liveAiDuckRestoreWork = nil
    if micSinkNode != nil, #available(iOS 13.0, *), let sink = micSinkNode as? AVAudioSinkNode {
      engine?.detach(sink)
      micSinkNode = nil
      micTapInstalled = false
    } else if micTapInstalled {
      engine?.inputNode.removeTap(onBus: 0)
      micTapInstalled = false
    }
    micRing.clear()
    micPreRoll.clear()
    micWasTransmitting = false
    liveAiPreRollWorkItem?.cancel()
    liveAiPreRollWorkItem = nil
    liveAiPreRoll.reset()
    liveAiLastMonoTail.removeAll(keepingCapacity: true)
    liveAiNeedsFadeIn = true
    desktopNeedsFadeIn = false
    pendingLock.lock()
    liveAiGeneration &+= 1
    liveAiPendingBuffers = 0
    liveAiDuckHoldUntil = 0
    liveAiEchoEnvelope.reset()
    pendingLock.unlock()
    liveAiPlayerNode?.stop()
    playerNode?.stop()
    engine?.stop()
    if let engine, let liveAiPlayerNode {
      engine.detach(liveAiPlayerNode)
    }
    if let engine, let playerNode {
      engine.detach(playerNode)
    }
    liveAiPlayerNode = nil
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
    desktopNeedsFadeIn = true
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
    liveVoiceEnabled = false
    micTransmitting = false
    downlinkDucked = false
    vpioDisabled = false
    vpioConfigChangeTimes.removeAll()
    liveAiReorderDrainWorkItem?.cancel()
    liveAiReorderDrainWorkItem = nil
    liveAiPreRollWorkItem?.cancel()
    liveAiPreRollWorkItem = nil
    liveAiPreRoll.reset()
    liveAiReorderBuffer.removeAll()
    liveAiNextExpectedSeq = nil
    liveAiOpusConsecutiveErrors = 0
    opusConsecutiveErrors = 0
    micEncoder?.onPacket = nil
    micEncoder = nil
    teardownEngine()
    liveAiOpusDecoder = nil
    opusDecoder = nil
    deactivateSessionIfNeeded()
  }
}
