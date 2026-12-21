import AVFoundation
import AudioToolbox
import Foundation
import LinkShellScreen

/// Bidirectional low-latency Live voice bridge between `NativeScreenSender` (channels 2 & 3) and
/// `LiveBinaryPipe` (`0x02 MIC_UPLINK`, `0x03 AI_AUDIO`, `0x04 AI_AUDIO_FLUSH`).
///
/// - **Uplink**: Taps `AUDIO_CH_LIVE_MIC` (`channel = 3`) directly off `NativeScreenSender` without
///   touching CoreAudio HAL `LinkShellMic.driver` or `micHostInstalled`; decodes 48 kHz Mono Opus
///   (`codec = 3`) or PCM16 (`codec = 4`), downsamples to `targetSampleRate` (16/24 kHz) PCM16 LE,
///   and forwards via `LiveBinaryPipe` (`0x02`).
/// - **Downlink**: Receives `0x03 AI_AUDIO` (16/24/48 kHz PCM16 LE mono) from Host, upsamples to
///   48 kHz Mono, encodes Opus Mono (`codec = 3`) via `ScreenMicEncoder`, and pushes to
///   `AUDIO_CH_LIVE_AI` (`channel = 2`). On `0x04 AI_AUDIO_FLUSH`, immediately flushes encoder state
///   and notifies `onAudioFlush(audioEpoch)` for `<1ms` client playback interruption.
final class LiveAudioBridge {
  private let callbackLock = NSLock()
  private var _onDownlinkPacket: ((Data) -> Void)?
  private var _onAudioFlush: ((UInt16) -> Void)?

  var onDownlinkPacket: ((Data) -> Void)? {
    get { callbackLock.lock(); defer { callbackLock.unlock() }; return _onDownlinkPacket }
    set { callbackLock.lock(); _onDownlinkPacket = newValue; callbackLock.unlock() }
  }

  var onAudioFlush: ((UInt16) -> Void)? {
    get { callbackLock.lock(); defer { callbackLock.unlock() }; return _onAudioFlush }
    set { callbackLock.lock(); _onAudioFlush = newValue; callbackLock.unlock() }
  }

  private let pipe: LiveBinaryPipe
  private let targetSampleRate: UInt32
  private let uplinkQueue = DispatchQueue(label: "com.bd.linkshell.live.audio.up", qos: .userInteractive)
  private let downlinkQueue = DispatchQueue(label: "com.bd.linkshell.live.audio.down", qos: .userInteractive)

  private let mono48kFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(ScreenAudioConstants.sampleRate),
    channels: 1,
    interleaved: false
  )!
  private var opusMonoFormat: AVAudioFormat?
  private var opusDecoder: AVAudioConverter?
  private var uplinkSeq: UInt16 = 0
  private var lastUplinkPacketSeq: UInt16?
  private var lastUplinkPacketAt: CFAbsoluteTime = 0
  private var uplinkHadSpeech = false
  private var uplinkBurstPackets = 0
  private var uplinkVoicedPackets = 0
  private var uplinkEndOfSpeechWork: DispatchWorkItem?
  /// In continuous (handsfree) mode, waiting 480 ms after UDP speech packets stop avoids chopping
  /// natural mid-sentence pauses between clauses while still closing turns cleanly; requiring 3 voiced
  /// packets filters single transient coughs/clicks. Explicit PTT `sendSpeechEnd()` stays instant (0 ms).
  static let uplinkEndOfSpeechGapMs = 480
  static let uplinkMinBurstPackets = 5
  static let uplinkMinVoicedPackets = 3

  private let epochLock = NSLock()
  private var latestAcceptedEpoch: UInt16 = 0

  private let downlinkEncoder: ScreenMicEncoder
  private var minAudioEpoch: UInt16 = 0
  private var upsampleHistory: (Float, Float, Float) = (0, 0, 0)
  private var hasUpsampleHistory = false

  // Deadline-tracked 20 ms downlink pacer matching the exact 20 ms Opus frame cadence.
  // Cloud Live APIs deliver 100-1000 ms PCM bursts irregularly; bursting 3 frames (60 ms) ONCE
  // at the start of a fresh utterance primes the receiver jitter buffer cleanly without ever
  // re-bursting mid-utterance when a chunk drains, eliminating periodic 64 ms silence stalls.
  static let initialPreBurstPackets = 3
  static let nominalPaceIntervalSeconds: Double = 0.020
  static let catchupPaceIntervalSeconds: Double = 0.019
  static let catchupBacklogThreshold = 14 // > 280 ms queued -> gentle 5% catch-up
  static let freshUtteranceSilenceSeconds: Double = 0.250
  private static let maxPacedQueuePackets = 600 // 12s safety ceiling

  private var downlinkQueuePackets: [Data] = []
  private var downlinkQueueHead = 0
  private var downlinkPaceTimer: DispatchSourceTimer?
  private var downlinkIdleCleanupWork: DispatchWorkItem?
  private var downlinkLastSentAt: CFAbsoluteTime = 0
  private var downlinkNextSendAt: CFAbsoluteTime = 0
  private var downlinkBurstSent = 0

  init(pipe: LiveBinaryPipe, targetSampleRate: UInt32 = 16_000) {
    self.pipe = pipe
    self.targetSampleRate = [8_000, 16_000, 24_000, 48_000].contains(targetSampleRate) ? targetSampleRate : 16_000
    self.downlinkEncoder = ScreenMicEncoder(preferOpus: true)
    self.downlinkEncoder.onPacket = { [weak self] packet in
      self?.enqueueDownlinkPacketLocked(packet)
    }
    setupOpusDecoder()
  }

  deinit {
    uplinkEndOfSpeechWork?.cancel()
    uplinkEndOfSpeechWork = nil
    downlinkPaceTimer?.cancel()
    downlinkPaceTimer = nil
    downlinkIdleCleanupWork?.cancel()
    downlinkIdleCleanupWork = nil
  }

  private func setupOpusDecoder() {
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
    if let fmt = AVAudioFormat(streamDescription: &asbd),
       let dec = AVAudioConverter(from: fmt, to: mono48kFormat) {
      opusMonoFormat = fmt
      opusDecoder = dec
    }
  }

  /// Accepts raw `ScreenAudioPacket` bytes arriving on `AUDIO_CH_LIVE_MIC` (`channel = 3`).
  func handleClientMicPacket(_ packetData: Data) {
    uplinkQueue.async { [weak self] in
      self?.processUplinkPacketLocked(packetData)
    }
  }

  /// Sends an explicit `speechEnd` marker (`0x02 MIC_UPLINK`, `flags = micSpeechEnd`) on PTT release.
  func sendSpeechEnd() {
    uplinkQueue.async { [weak self] in
      guard let self else { return }
      self.uplinkEndOfSpeechWork?.cancel()
      self.uplinkEndOfSpeechWork = nil
      self.uplinkHadSpeech = false
      self.uplinkBurstPackets = 0
      self.uplinkVoicedPackets = 0
      self.lastUplinkPacketSeq = nil
      self.lastUplinkPacketAt = 0
      self.opusDecoder?.reset()
      let seq = self.uplinkSeq
      self.uplinkSeq &+= 1
      self.pipe.sendMicUplink(
        pcm16: Data(),
        sampleRate: self.targetSampleRate,
        seq: seq,
        voiceActive: false,
        speechEnd: true
      )
    }
  }

  /// Processes inbound `0x03 AI_AUDIO` and `0x04 AI_AUDIO_FLUSH` frames from Host on `LiveBinaryPipe`.
  func handleHostFrame(_ frame: LiveBinaryFrame) {
    switch frame.kind {
    case .aiAudioFlush:
      guard let header = LiveAudioHeader.decode(frame.meta) else { return }
      // Advance atomic epoch gate immediately on the pipe reader thread so any stale `.aiAudio`
      // blocks still queued in `downlinkQueue` skip encoding/transmission in <0.1 ms.
      epochLock.lock()
      if Self.isEpochNewer(header.epoch, than: latestAcceptedEpoch) {
        latestAcceptedEpoch = header.epoch
      }
      epochLock.unlock()

      downlinkQueue.async { [weak self] in
        guard let self else { return }
        if Self.isEpochNewer(header.epoch, than: self.minAudioEpoch) {
          self.minAudioEpoch = header.epoch
        }
        self.resetUpsampleHistoryLocked()
        self.clearDownlinkPacerLocked()
        self.downlinkEncoder.resetStreamState()
        self.onAudioFlush?(header.epoch)
      }
    case .aiAudio:
      guard let header = LiveAudioHeader.decode(frame.meta), !frame.payload.isEmpty else { return }
      epochLock.lock()
      let staleAtArrival = !Self.isEpochAtLeast(header.epoch, min: latestAcceptedEpoch)
      epochLock.unlock()
      if staleAtArrival { return }

      downlinkQueue.async { [weak self] in
        guard let self else { return }
        self.epochLock.lock()
        let atomicMin = self.latestAcceptedEpoch
        self.epochLock.unlock()
        guard Self.isEpochAtLeast(header.epoch, min: self.minAudioEpoch),
              Self.isEpochAtLeast(header.epoch, min: atomicMin) else { return }
        self.downlinkIdleCleanupWork?.cancel()
        self.downlinkIdleCleanupWork = nil
        let inputSamples = Self.pcm16LEToFloatMono(frame.payload, channels: max(1, Int(header.channels)))
        guard !inputSamples.isEmpty else { return }
        let resampled = self.upsampleTo48k(inputSamples, fromRate: Int(header.sampleRate))
        self.downlinkEncoder.append(samples: resampled)
        self.scheduleUtteranceIdleCleanupLocked()
      }
    default:
      break
    }
  }

  func reset() {
    epochLock.lock()
    latestAcceptedEpoch = 0
    epochLock.unlock()
    downlinkQueue.async { [weak self] in
      guard let self else { return }
      self.minAudioEpoch = 0
      self.resetUpsampleHistoryLocked()
      self.clearDownlinkPacerLocked()
      self.downlinkEncoder.reset()
    }
    uplinkQueue.async { [weak self] in
      guard let self else { return }
      self.uplinkEndOfSpeechWork?.cancel()
      self.uplinkEndOfSpeechWork = nil
      self.uplinkHadSpeech = false
      self.uplinkBurstPackets = 0
      self.uplinkVoicedPackets = 0
      self.opusDecoder?.reset()
      self.uplinkSeq = 0
      self.lastUplinkPacketSeq = nil
      self.lastUplinkPacketAt = 0
    }
  }

  private var pendingDownlinkCount: Int {
    max(0, downlinkQueuePackets.count - downlinkQueueHead)
  }

  private func popDownlinkPacketLocked() -> Data? {
    guard downlinkQueueHead < downlinkQueuePackets.count else { return nil }
    let pkt = downlinkQueuePackets[downlinkQueueHead]
    downlinkQueueHead += 1
    if downlinkQueueHead >= downlinkQueuePackets.count {
      downlinkQueuePackets.removeAll(keepingCapacity: true)
      downlinkQueueHead = 0
    } else if downlinkQueueHead >= 64 {
      downlinkQueuePackets.removeFirst(downlinkQueueHead)
      downlinkQueueHead = 0
    }
    return pkt
  }

  private func enqueueDownlinkPacketLocked(_ packet: Data) {
    if pendingDownlinkCount >= Self.maxPacedQueuePackets {
      let overflow = pendingDownlinkCount - Self.maxPacedQueuePackets + 1
      downlinkQueueHead = min(downlinkQueuePackets.count, downlinkQueueHead + overflow)
      if downlinkQueueHead >= 64 {
        downlinkQueuePackets.removeFirst(downlinkQueueHead)
        downlinkQueueHead = 0
      }
    }
    downlinkQueuePackets.append(packet)

    let now = CFAbsoluteTimeGetCurrent()
    let isFreshUtterance = downlinkLastSentAt == 0 || (now - downlinkLastSentAt) > Self.freshUtteranceSilenceSeconds
    if isFreshUtterance && downlinkPaceTimer == nil {
      downlinkBurstSent = 0
      downlinkNextSendAt = now
    }

    // Prime the receiver jitter buffer once per fresh utterance (up to 3 frames = 60 ms).
    while downlinkBurstSent < Self.initialPreBurstPackets, let next = popDownlinkPacketLocked() {
      downlinkBurstSent += 1
      downlinkLastSentAt = now
      downlinkNextSendAt = now + currentPaceIntervalLocked()
      onDownlinkPacket?(next)
    }

    // Mid-utterance arrival after >= 1 frame interval since last transmit: emit 1 packet
    // immediately so we never add an artificial 20 ms wait between consecutive model chunks.
    if pendingDownlinkCount > 0 && downlinkPaceTimer == nil && now >= downlinkNextSendAt {
      if let next = popDownlinkPacketLocked() {
        downlinkLastSentAt = now
        downlinkNextSendAt = now + currentPaceIntervalLocked()
        onDownlinkPacket?(next)
      }
    }

    if pendingDownlinkCount > 0 && downlinkPaceTimer == nil {
      scheduleNextPaceTickLocked(now: now)
    }
  }

  private func currentPaceIntervalLocked() -> Double {
    pendingDownlinkCount > Self.catchupBacklogThreshold
      ? Self.catchupPaceIntervalSeconds
      : Self.nominalPaceIntervalSeconds
  }

  private func scheduleNextPaceTickLocked(now: CFAbsoluteTime) {
    downlinkPaceTimer?.cancel()
    let delaySec = max(0.001, downlinkNextSendAt - now)
    let timer = DispatchSource.makeTimerSource(queue: downlinkQueue)
    timer.schedule(
      deadline: .now() + .microseconds(Int((delaySec * 1_000_000.0).rounded())),
      leeway: .milliseconds(1)
    )
    timer.setEventHandler { [weak self] in
      self?.drainOnePacedPacketLocked()
    }
    downlinkPaceTimer = timer
    timer.resume()
  }

  private func drainOnePacedPacketLocked() {
    downlinkPaceTimer?.cancel()
    downlinkPaceTimer = nil

    guard let next = popDownlinkPacketLocked() else { return }
    let now = CFAbsoluteTimeGetCurrent()
    downlinkLastSentAt = now
    // Anchor next deadline to target schedule (clamped so sleep/stall bursts never fire back-to-back).
    let interval = currentPaceIntervalLocked()
    let scheduledTarget = downlinkNextSendAt + interval
    downlinkNextSendAt = max(now + 0.004, min(scheduledTarget, now + interval))
    onDownlinkPacket?(next)

    if pendingDownlinkCount > 0 {
      scheduleNextPaceTickLocked(now: now)
    }
    // Intentionally keep `downlinkBurstSent` intact when the queue drains naturally so subsequent
    // chunks within the same utterance continue smooth 20 ms pacing instead of re-bursting!
  }

  private func scheduleUtteranceIdleCleanupLocked() {
    downlinkIdleCleanupWork?.cancel()
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.downlinkIdleCleanupWork = nil
      guard self.pendingDownlinkCount == 0 else { return }
      // After genuine inter-utterance silence, flush any <20ms leftover tail inside the encoder
      // (preserving monotonic `seq`) and clear upsampler history so the next utterance starts clean.
      self.resetUpsampleHistoryLocked()
      self.downlinkEncoder.resetStreamState()
    }
    downlinkIdleCleanupWork = work
    downlinkQueue.asyncAfter(deadline: .now() + .milliseconds(320), execute: work)
  }

  private func clearDownlinkPacerLocked() {
    downlinkPaceTimer?.cancel()
    downlinkPaceTimer = nil
    downlinkIdleCleanupWork?.cancel()
    downlinkIdleCleanupWork = nil
    downlinkQueuePackets.removeAll(keepingCapacity: true)
    downlinkQueueHead = 0
    downlinkBurstSent = 0
    downlinkLastSentAt = 0
    downlinkNextSendAt = 0
  }

  private func resetUpsampleHistoryLocked() {
    upsampleHistory = (0, 0, 0)
    hasUpsampleHistory = false
  }

  // MARK: - Uplink Decode & Downsample

  private func processUplinkPacketLocked(_ data: Data) {
    guard let pkt = ScreenAudioPacket.decode(data), !pkt.payload.isEmpty else { return }
    let now = CFAbsoluteTimeGetCurrent()
    if let prevSeq = lastUplinkPacketSeq {
      let diff = Int(Int16(bitPattern: pkt.seq &- prevSeq))
      if diff <= 0 && diff > -64 {
        // Drop late duplicate or out-of-order UDP mic packet so stateful Opus never corrupts.
        return
      }
      if diff > 3 || diff <= -64 || (now - lastUplinkPacketAt) > 0.25 {
        opusDecoder?.reset()
      }
    }
    lastUplinkPacketSeq = pkt.seq
    lastUplinkPacketAt = now

    let samples48k: [Float]
    switch pkt.codec {
    case .opusMono:
      guard let decoded = decodeOpusMono(pkt.payload) else {
        opusDecoder?.reset()
        return
      }
      samples48k = decoded
    case .pcm16Mono:
      samples48k = Self.pcm16LEToFloatMono(pkt.payload, channels: 1)
    case .pcm16:
      samples48k = Self.pcm16LEToFloatMono(pkt.payload, channels: 2)
    case .opus:
      return
    }
    guard !samples48k.isEmpty else { return }

    let downsampled = Self.downsampleFrom48k(samples48k, toRate: Int(targetSampleRate))
    let rms = Self.computeRMS(downsampled)
    let pcm16 = Self.floatToPCM16LE(downsampled)
    let seq = uplinkSeq
    uplinkSeq &+= 1
    let voiceActive = rms > 0.004
    uplinkBurstPackets += 1
    if voiceActive { uplinkVoicedPackets += 1 }
    if uplinkVoicedPackets >= Self.uplinkMinVoicedPackets && uplinkBurstPackets >= Self.uplinkMinBurstPackets {
      uplinkHadSpeech = true
    }
    pipe.sendMicUplink(
      pcm16: pcm16,
      sampleRate: targetSampleRate,
      seq: seq,
      voiceActive: voiceActive,
      speechEnd: false
    )
    scheduleUplinkEndOfSpeechLocked()
  }

  private func scheduleUplinkEndOfSpeechLocked() {
    uplinkEndOfSpeechWork?.cancel()
    guard uplinkHadSpeech else {
      uplinkEndOfSpeechWork = nil
      return
    }
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.uplinkHadSpeech else { return }
      self.uplinkEndOfSpeechWork = nil
      self.uplinkHadSpeech = false
      self.uplinkBurstPackets = 0
      self.uplinkVoicedPackets = 0
      self.lastUplinkPacketSeq = nil
      self.lastUplinkPacketAt = 0
      self.opusDecoder?.reset()
      let seq = self.uplinkSeq
      self.uplinkSeq &+= 1
      self.pipe.sendMicUplink(
        pcm16: Data(),
        sampleRate: self.targetSampleRate,
        seq: seq,
        voiceActive: false,
        speechEnd: true
      )
    }
    uplinkEndOfSpeechWork = work
    uplinkQueue.asyncAfter(deadline: .now() + .milliseconds(Self.uplinkEndOfSpeechGapMs), execute: work)
  }

  private func decodeOpusMono(_ payload: Data) -> [Float]? {
    guard let decoder = opusDecoder, let opusFmt = opusMonoFormat else { return nil }
    let compressed = AVAudioCompressedBuffer(
      format: opusFmt,
      packetCapacity: 1,
      maximumPacketSize: max(2048, payload.count)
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
    guard let out = AVAudioPCMBuffer(pcmFormat: mono48kFormat, frameCapacity: 2880) else { return nil }
    var err: NSError?
    var provided = false
    let status = decoder.convert(to: out, error: &err) { _, outStatus in
      if provided {
        outStatus.pointee = .noDataNow
        return nil
      }
      provided = true
      outStatus.pointee = .haveData
      return compressed
    }
    guard err == nil, status == .haveData || status == .inputRanDry,
          out.frameLength > 0, let ptr = out.floatChannelData else { return nil }
    return Array(UnsafeBufferPointer(start: ptr[0], count: Int(out.frameLength)))
  }

  // MARK: - Pure Testable DSP Helpers

  static func isEpochNewer(_ candidate: UInt16, than current: UInt16) -> Bool {
    Int16(bitPattern: candidate &- current) > 0
  }

  static func isEpochAtLeast(_ candidate: UInt16, min: UInt16) -> Bool {
    Int16(bitPattern: candidate &- min) >= 0
  }

  static func pcm16LEToFloatMono(_ data: Data, channels: Int) -> [Float] {
    let ch = max(1, channels)
    let bytesPerFrame = ch * 2
    let frameCount = data.count / bytesPerFrame
    guard frameCount > 0 else { return [] }
    var out = [Float](repeating: 0, count: frameCount)
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
      let inv: Float = 1.0 / 32768.0
      for f in 0..<frameCount {
        var sum: Float = 0
        for c in 0..<ch {
          let off = (f * ch + c) * 2
          let lo = UInt16(base[off])
          let hi = UInt16(base[off + 1]) << 8
          let sample = Int16(bitPattern: lo | hi)
          sum += Float(sample) * inv
        }
        out[f] = sum / Float(ch)
      }
    }
    return out
  }

  static func floatToPCM16LE(_ samples: [Float]) -> Data {
    var out = Data(count: samples.count * 2)
    out.withUnsafeMutableBytes { raw in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
      for (i, s) in samples.enumerated() {
        let clamped = max(-1.0, min(1.0, s))
        let val = Int16(clamped >= 1.0 ? 32767 : Int((clamped * 32768.0).rounded()))
        let bits = UInt16(bitPattern: val)
        base[i * 2] = UInt8(truncatingIfNeeded: bits & 0xFF)
        base[i * 2 + 1] = UInt8(truncatingIfNeeded: bits >> 8)
      }
    }
    return out
  }

  /// Zero-latency anti-aliased decimation for exact 48k -> 24k (`2:1`) and 48k -> 16k (`3:1`).
  static func downsampleFrom48k(_ input: [Float], toRate: Int) -> [Float] {
    guard !input.isEmpty else { return [] }
    if toRate == 48_000 { return input }
    if toRate == 24_000 || toRate == 16_000 || toRate == 8_000 {
      let factor = 48_000 / toRate
      let count = input.count / factor
      guard count > 0 else { return [] }
      var out = [Float](repeating: 0, count: count)
      let inv = 1.0 / Float(factor)
      for i in 0..<count {
        var acc: Float = 0
        let base = i * factor
        for k in 0..<factor { acc += input[base + k] }
        out[i] = acc * inv
      }
      return out
    }
    let ratio = 48_000.0 / Double(max(8_000, toRate))
    let count = max(1, Int(Double(input.count) / ratio))
    var out = [Float](repeating: 0, count: count)
    for i in 0..<count {
      let idx = min(input.count - 1, Int(Double(i) * ratio))
      out[i] = input[idx]
    }
    return out
  }

  /// Smooth 4-tap Catmull-Rom cubic upsampling from 16k/24k/48k mono to 48k mono with continuous
  /// chunk-boundary history (eliminates high-frequency aliasing hiss and chunk-edge clicks).
  func upsampleTo48k(_ input: [Float], fromRate: Int) -> [Float] {
    guard !input.isEmpty else { return [] }
    let n = input.count
    if fromRate == 48_000 {
      updateUpsampleHistory(from: input)
      return input
    }
    let safeRate = max(8_000, fromRate)
    let ratio = Double(safeRate) / 48_000.0
    let outCount = Int((Double(n) / ratio).rounded())
    guard outCount > 0 else { return [] }

    let (h0, h1, h2) = hasUpsampleHistory ? upsampleHistory : (input[0], input[0], input[0])
    @inline(__always)
    func sampleAt(_ idx: Int) -> Float {
      if idx >= 0 {
        return input[min(idx, n - 1)]
      }
      switch idx {
      case -1: return h2
      case -2: return h1
      default: return h0
      }
    }

    var out = [Float](repeating: 0, count: outCount)
    for i in 0..<outCount {
      let pos = (Double(i) + 0.5) * ratio - 0.5
      let base = Int(floor(pos))
      let t = Float(pos - Double(base))
      let y0 = sampleAt(base - 1)
      let y1 = sampleAt(base)
      let y2 = sampleAt(base + 1)
      let y3 = sampleAt(base + 2)
      let t2 = t * t
      let t3 = t2 * t
      let c0 = 2.0 * y1
      let c1 = (-y0 + y2) * t
      let c2 = (2.0 * y0 - 5.0 * y1 + 4.0 * y2 - y3) * t2
      let c3 = (-y0 + 3.0 * y1 - 3.0 * y2 + y3) * t3
      out[i] = max(-1.0, min(1.0, 0.5 * (c0 + c1 + c2 + c3)))
    }
    updateUpsampleHistory(from: input)
    return out
  }

  private func updateUpsampleHistory(from input: [Float]) {
    let n = input.count
    guard n > 0 else { return }
    let (h0, h1, h2) = hasUpsampleHistory ? upsampleHistory : (input[0], input[0], input[0])
    if n >= 3 {
      upsampleHistory = (input[n - 3], input[n - 2], input[n - 1])
    } else if n == 2 {
      upsampleHistory = (h2, input[0], input[1])
    } else {
      upsampleHistory = (h1, h2, input[0])
    }
    _ = h0
    hasUpsampleHistory = true
  }

  private static func computeRMS(_ samples: [Float]) -> Float {
    guard !samples.isEmpty else { return 0 }
    var sum: Float = 0
    for s in samples { sum += s * s }
    return (sum / Float(samples.count)).squareRoot()
  }
}
