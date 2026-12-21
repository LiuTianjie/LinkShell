import AVFoundation
import AudioToolbox
import Foundation

/// Real-time far-end playback RMS envelope follower with fast attack (~5 ms) and smooth room-reverb
/// decay (~140 ms). Drives adaptive loudspeaker echo-guard thresholds in `ScreenMicVAD` so human
/// voice barges in near `0.006` during pauses between AI syllables while loud loudspeaker peaks
/// scale cleanly (`max(floor, farEndRms * k)`) to eliminate self-interruption.
struct LiveFarEndEchoEnvelope: Equatable {
  static let defaultAttackTauSeconds: Double = 0.005
  static let defaultDecayTauSeconds: Double = 0.140
  static let defaultFrameDurationSeconds: Double = Double(ScreenAudioConstants.frameMs) / 1000.0
  static let defaultLoudspeakerFloor: Float = 0.006
  static let defaultVpioScale: Float = 0.16
  static let defaultNonVpioScale: Float = 0.42
  static let defaultMaxVpioThreshold: Float = 0.075
  static let defaultMaxNonVpioThreshold: Float = 0.140
  static let silenceFloorRms: Float = 0.0001

  let attackTauSeconds: Double
  let decayTauSeconds: Double
  let frameDurationSeconds: Double
  let loudspeakerFloor: Float
  let vpioScale: Float
  let nonVpioScale: Float
  let maxVpioThreshold: Float
  let maxNonVpioThreshold: Float

  private(set) var envelope: Float = 0
  private(set) var lastUpdateAt: Double = -Double.infinity

  init(
    attackTauSeconds: Double = defaultAttackTauSeconds,
    decayTauSeconds: Double = defaultDecayTauSeconds,
    frameDurationSeconds: Double = defaultFrameDurationSeconds,
    loudspeakerFloor: Float = defaultLoudspeakerFloor,
    vpioScale: Float = defaultVpioScale,
    nonVpioScale: Float = defaultNonVpioScale,
    maxVpioThreshold: Float = defaultMaxVpioThreshold,
    maxNonVpioThreshold: Float = defaultMaxNonVpioThreshold
  ) {
    self.attackTauSeconds = max(0.0, attackTauSeconds)
    self.decayTauSeconds = max(0.005, decayTauSeconds)
    self.frameDurationSeconds = max(0.001, frameDurationSeconds)
    self.loudspeakerFloor = max(0.0, loudspeakerFloor)
    self.vpioScale = max(0.0, vpioScale)
    self.nonVpioScale = max(0.0, nonVpioScale)
    self.maxVpioThreshold = max(loudspeakerFloor, maxVpioThreshold)
    self.maxNonVpioThreshold = max(loudspeakerFloor, maxNonVpioThreshold)
  }

  static func computeRms(samples: UnsafeBufferPointer<Float>) -> Float {
    guard !samples.isEmpty else { return 0 }
    var sumSq: Float = 0
    for sample in samples {
      sumSq += sample * sample
    }
    return sqrt(sumSq / Float(samples.count))
  }

  static func computeRms(buffer: AVAudioPCMBuffer) -> Float {
    let frameLen = Int(buffer.frameLength)
    guard frameLen > 0 else { return 0 }
    let stride = buffer.format.isInterleaved ? max(1, Int(buffer.format.channelCount)) : 1
    if let ch = buffer.floatChannelData {
      if stride == 1 {
        return computeRms(samples: UnsafeBufferPointer(start: ch[0], count: frameLen))
      }
      var sumSq: Float = 0
      for i in 0..<frameLen {
        let s = ch[0][i * stride]
        sumSq += s * s
      }
      return sqrt(sumSq / Float(frameLen))
    }
    if let ch = buffer.int16ChannelData {
      var sumSq: Float = 0
      let inv: Float = 1.0 / 32768.0
      for i in 0..<frameLen {
        let s = Float(ch[0][i * stride]) * inv
        sumSq += s * s
      }
      return sqrt(sumSq / Float(frameLen))
    }
    if let ch = buffer.int32ChannelData {
      var sumSq: Float = 0
      let inv: Float = 1.0 / 2_147_483_648.0
      for i in 0..<frameLen {
        let s = Float(ch[0][i * stride]) * inv
        sumSq += s * s
      }
      return sqrt(sumSq / Float(frameLen))
    }
    return 0
  }

  mutating func reset() {
    envelope = 0
    lastUpdateAt = -Double.infinity
  }

  /// Updates the far-end envelope with one scheduled AI playback frame RMS.
  /// Optional `leadSeconds` accounts for audio queued ahead on `AVAudioPlayerNode` so the
  /// room-reverb decay tail begins once the frame reaches the speaker rather than prematurely.
  @discardableResult
  mutating func record(rms: Float, now: Double, leadSeconds: Double = 0.0) -> Float {
    let clampedRms = rms.isFinite ? max(0, rms) : 0
    let effectiveNow = now + max(0.0, leadSeconds)
    if lastUpdateAt.isFinite && effectiveNow < lastUpdateAt - 2.0 {
      reset()
    }
    if !lastUpdateAt.isFinite {
      let alpha = attackCoefficient(dt: frameDurationSeconds)
      envelope = clampedRms * alpha
      lastUpdateAt = effectiveNow
    } else {
      let dt = max(0.0, effectiveNow - lastUpdateAt)
      let decayed = decayValue(envelope, dt: dt)
      if clampedRms > decayed {
        let alpha = attackCoefficient(dt: max(dt, frameDurationSeconds))
        envelope = decayed + alpha * (clampedRms - decayed)
      } else {
        envelope = decayed
      }
      lastUpdateAt = max(lastUpdateAt, effectiveNow)
    }
    if envelope < Self.silenceFloorRms {
      envelope = 0
    }
    return envelope
  }

  @discardableResult
  mutating func record(buffer: AVAudioPCMBuffer, now: Double, leadSeconds: Double = 0.0) -> Float {
    record(rms: Self.computeRms(buffer: buffer), now: now, leadSeconds: leadSeconds)
  }

  /// Returns the instantaneous far-end envelope level at `now` after applying room-reverb decay.
  func level(at now: Double) -> Float {
    guard lastUpdateAt.isFinite, envelope > 0 else { return 0 }
    if now < lastUpdateAt - 2.0 {
      return 0
    }
    let dt = max(0.0, now - lastUpdateAt)
    let value = decayValue(envelope, dt: dt)
    return value < Self.silenceFloorRms ? 0 : value
  }

  /// Computes the adaptive mic VAD threshold for the current acoustic route and AEC state.
  /// Headphones / AirPods (`isLoudspeaker == false`) keep `baseThreshold` for instant barge-in;
  /// loudspeaker playback scales proportionally with the live far-end envelope and drops back
  /// near `0.006` during silent pauses between AI syllables.
  func adaptiveThreshold(
    now: Double,
    farEndActive: Bool,
    isLoudspeaker: Bool,
    vpioEnabled: Bool,
    baseThreshold: Float = ScreenMicVAD.defaultThreshold
  ) -> Float {
    let safeBase = max(0, baseThreshold)
    guard isLoudspeaker else { return safeBase }
    let currentEnv = level(at: now)
    guard farEndActive || currentEnv > Self.silenceFloorRms else { return safeBase }
    let floor = farEndActive ? max(safeBase, loudspeakerFloor) : safeBase
    let scale = vpioEnabled ? vpioScale : nonVpioScale
    let cap = max(floor, vpioEnabled ? maxVpioThreshold : maxNonVpioThreshold)
    return min(cap, max(floor, currentEnv * scale))
  }

  private func attackCoefficient(dt: Double) -> Float {
    guard attackTauSeconds > 0 else { return 1.0 }
    return Float(1.0 - exp(-dt / attackTauSeconds))
  }

  private func decayValue(_ value: Float, dt: Double) -> Float {
    guard dt > 0, value > 0 else { return value }
    return value * Float(exp(-dt / decayTauSeconds))
  }
}

/// Click-free boundary edge ramps (3 ms raised-cosine Hann half-window) and mirrored cosine-decay
/// packet-loss concealment tails so dropped Wi-Fi audio packets never produce audible clicks/pops.
enum LiveAudioEdgeSmoother {
  static let defaultRampDurationMs: Double = 3.0
  static let defaultConcealmentSamples: Int = 480 // 10 ms at 48 kHz

  static func rampSamples(sampleRate: Double, durationMs: Double = defaultRampDurationMs) -> Int {
    guard sampleRate > 0, durationMs > 0 else { return 0 }
    return max(1, Int((sampleRate * durationMs / 1000.0).rounded()))
  }

  /// Smoothly ramps the first `rampSamples` samples from 0.0 -> 1.0 using a raised-cosine curve.
  static func applyFadeIn(_ samples: inout [Float], rampSamples: Int) {
    let n = min(rampSamples, samples.count)
    guard n > 0 else { return }
    if n == 1 {
      samples[0] = 0
      return
    }
    let denom = Float(n)
    for i in 0..<n {
      let gain = 0.5 * (1.0 - cos(Float.pi * Float(i) / denom))
      samples[i] *= gain
    }
  }

  /// Smoothly ramps the final `rampSamples` samples from 1.0 -> 0.0 using a raised-cosine curve.
  static func applyFadeOut(_ samples: inout [Float], rampSamples: Int) {
    let n = min(rampSamples, samples.count)
    guard n > 0 else { return }
    let start = samples.count - n
    if n == 1 {
      samples[start] = 0
      return
    }
    let denom = Float(n)
    for k in 0..<n {
      let gain = 0.5 * (1.0 + cos(Float.pi * Float(k + 1) / denom))
      samples[start + k] *= gain
    }
    samples[samples.count - 1] = 0
  }

  /// Applies an in-place raised-cosine fade-in across all channels of a Float32 `AVAudioPCMBuffer`.
  static func applyFadeIn(buffer: AVAudioPCMBuffer, durationMs: Double = defaultRampDurationMs) {
    let frameLen = Int(buffer.frameLength)
    guard frameLen > 0, let channels = buffer.floatChannelData else { return }
    let n = min(rampSamples(sampleRate: buffer.format.sampleRate, durationMs: durationMs), frameLen)
    guard n > 0 else { return }
    let channelCount = Int(buffer.format.channelCount)
    guard channelCount > 0 else { return }
    if buffer.format.isInterleaved {
      let ptr = channels[0]
      if n == 1 {
        for c in 0..<channelCount { ptr[c] = 0 }
        return
      }
      let denom = Float(n)
      for i in 0..<n {
        let gain = 0.5 * (1.0 - cos(Float.pi * Float(i) / denom))
        let base = i * channelCount
        for c in 0..<channelCount {
          ptr[base + c] *= gain
        }
      }
    } else {
      if n == 1 {
        for c in 0..<channelCount { channels[c][0] = 0 }
        return
      }
      let denom = Float(n)
      for i in 0..<n {
        let gain = 0.5 * (1.0 - cos(Float.pi * Float(i) / denom))
        for c in 0..<channelCount {
          channels[c][i] *= gain
        }
      }
    }
  }

  /// Applies an in-place raised-cosine fade-out across all channels of a Float32 `AVAudioPCMBuffer`.
  static func applyFadeOut(buffer: AVAudioPCMBuffer, durationMs: Double = defaultRampDurationMs) {
    let frameLen = Int(buffer.frameLength)
    guard frameLen > 0, let channels = buffer.floatChannelData else { return }
    let n = min(rampSamples(sampleRate: buffer.format.sampleRate, durationMs: durationMs), frameLen)
    guard n > 0 else { return }
    let channelCount = Int(buffer.format.channelCount)
    guard channelCount > 0 else { return }
    let start = frameLen - n
    if buffer.format.isInterleaved {
      let ptr = channels[0]
      if n == 1 {
        for c in 0..<channelCount { ptr[start * channelCount + c] = 0 }
        return
      }
      let denom = Float(n)
      for k in 0..<n {
        let gain = k == n - 1 ? 0.0 : 0.5 * (1.0 + cos(Float.pi * Float(k + 1) / denom))
        let base = (start + k) * channelCount
        for c in 0..<channelCount {
          ptr[base + c] *= gain
        }
      }
    } else {
      if n == 1 {
        for c in 0..<channelCount { channels[c][start] = 0 }
        return
      }
      let denom = Float(n)
      for k in 0..<n {
        let gain = k == n - 1 ? 0.0 : 0.5 * (1.0 + cos(Float.pi * Float(k + 1) / denom))
        for c in 0..<channelCount {
          channels[c][start + k] *= gain
        }
      }
    }
  }

  /// Builds a click-free mirrored cosine-attenuated decay tail continuing directly from the final
  /// sample of `previousTail` (zero boundary discontinuity) and smoothly decaying to exact 0.0.
  static func makeConcealmentSamples(
    fromPreviousTail previousTail: [Float],
    outputSamples: Int = defaultConcealmentSamples
  ) -> [Float] {
    let tailCount = previousTail.count
    guard tailCount > 0, outputSamples > 0 else { return [] }
    var out = [Float](repeating: 0, count: outputSamples)
    if outputSamples == 1 {
      out[0] = 0
      return out
    }
    let period = tailCount > 1 ? 2 * (tailCount - 1) : 1
    let denom = Float(outputSamples - 1)
    for i in 0..<outputSamples {
      let srcIndex: Int
      if tailCount == 1 {
        srcIndex = 0
      } else {
        let pos = i % period
        srcIndex = pos < tailCount ? (tailCount - 1 - pos) : (pos - (tailCount - 1))
      }
      let weight = i == outputSamples - 1 ? 0.0 : 0.5 * (1.0 + cos(Float.pi * Float(i) / denom))
      out[i] = previousTail[srcIndex] * weight
    }
    return out
  }

  /// Wraps a mirrored cosine-decay concealment tail into a non-interleaved stereo `AVAudioPCMBuffer`.
  static func makeConcealmentStereoBuffer(
    fromPreviousTail previousTail: [Float],
    format: AVAudioFormat,
    outputSamples: Int = defaultConcealmentSamples
  ) -> AVAudioPCMBuffer? {
    let mono = makeConcealmentSamples(fromPreviousTail: previousTail, outputSamples: outputSamples)
    guard !mono.isEmpty,
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(mono.count)),
          let dst = buffer.floatChannelData else {
      return nil
    }
    buffer.frameLength = AVAudioFrameCount(mono.count)
    let channels = Int(format.channelCount)
    mono.withUnsafeBufferPointer { ptr in
      guard let base = ptr.baseAddress else { return }
      if format.isInterleaved {
        for i in 0..<mono.count {
          let v = base[i]
          let offset = i * channels
          for c in 0..<channels {
            dst[0][offset + c] = v
          }
        }
      } else {
        for c in 0..<channels {
          dst[c].update(from: base, count: mono.count)
        }
      }
    }
    return buffer
  }
}

/// Lightweight energy VAD with hangover used in Hands-Free mode so silent room noise
/// does not waste bandwidth or trigger false barge-in on OpenAI Skydive.
struct ScreenMicVAD {
  static let defaultThreshold: Float = 0.005
  static let defaultHangoverSeconds: Double = 0.40

  let threshold: Float
  let hangoverSeconds: Double
  private var hangoverUntil: Double = -Double.infinity

  init(threshold: Float = defaultThreshold, hangoverSeconds: Double = defaultHangoverSeconds) {
    self.threshold = threshold
    self.hangoverSeconds = hangoverSeconds
  }

  mutating func reset() {
    hangoverUntil = -Double.infinity
  }

  /// Evaluates a block of mono samples and returns `(rms, shouldTransmit)`.
  /// Optional `thresholdOverride` raises the onset/hangover gate (e.g. while AI speaks on
  /// loudspeaker) without letting residual echo falsely extend `hangoverUntil`.
  mutating func evaluate(
    samples: UnsafeBufferPointer<Float>,
    nowSeconds: Double,
    bypassGate: Bool,
    thresholdOverride: Float? = nil
  ) -> (rms: Float, transmit: Bool) {
    guard !samples.isEmpty else { return (0, false) }
    let rms = LiveFarEndEchoEnvelope.computeRms(samples: samples)
    if bypassGate {
      return (rms, true)
    }
    let effectiveThreshold = max(threshold, thresholdOverride ?? threshold)
    if rms >= effectiveThreshold {
      hangoverUntil = nowSeconds + hangoverSeconds
    }
    return (rms, nowSeconds <= hangoverUntil)
  }

  /// Evaluates a block of mono samples using the real-time far-end echo envelope so loudspeaker
  /// echo protection tracks instantaneous AI speech loudness while dropping rapidly near `0.006`
  /// during pauses between AI syllables.
  mutating func evaluate(
    samples: UnsafeBufferPointer<Float>,
    nowSeconds: Double,
    bypassGate: Bool,
    farEndEnvelope: LiveFarEndEchoEnvelope,
    farEndActive: Bool,
    isLoudspeaker: Bool,
    vpioEnabled: Bool
  ) -> (rms: Float, transmit: Bool, effectiveThreshold: Float) {
    let adaptive = farEndEnvelope.adaptiveThreshold(
      now: nowSeconds,
      farEndActive: farEndActive,
      isLoudspeaker: isLoudspeaker,
      vpioEnabled: vpioEnabled,
      baseThreshold: threshold
    )
    let res = evaluate(
      samples: samples,
      nowSeconds: nowSeconds,
      bypassGate: bypassGate,
      thresholdOverride: adaptive
    )
    return (res.rms, res.transmit, max(threshold, adaptive))
  }
}

/// Converts arbitrary hardware mic PCM buffers into 48 kHz mono 20 ms Opus packets
/// (`codec = 3`, falling back to mono PCM16 `codec = 4`) framed per `screen-audio.ts`.
final class ScreenMicEncoder {
  var onPacket: ((Data) -> Void)?

  private let lock = NSLock()
  private let monoFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(ScreenAudioConstants.sampleRate),
    channels: 1,
    interleaved: false
  )!
  private let preferOpus: Bool
  private let opusFormat: AVAudioFormat?
  private var opusEncoder: AVAudioConverter?
  private var consecutiveOpusFailures = 0
  private var opusRecreations = 0
  private var resampler: AVAudioConverter?
  private var resamplerSourceFormat: AVAudioFormat?
  private var fifo: [Float] = []
  private var seq: UInt16 = 0
  private var timestampMs: UInt32 = 0

  private static let maxConsecutiveOpusFailures = 5
  private static let maxOpusRecreations = 2

  var activeCodec: ScreenAudioCodec {
    lock.lock()
    defer { lock.unlock() }
    return opusEncoder != nil ? .opusMono : .pcm16Mono
  }

  init(preferOpus: Bool = true, onPacket: ((Data) -> Void)? = nil) {
    self.preferOpus = preferOpus
    self.onPacket = onPacket
    if preferOpus, let fmt = Self.makeOpusFormat(),
       let converter = Self.makeOpusConverter(from: monoFormat, to: fmt) {
      self.opusFormat = fmt
      self.opusEncoder = converter
    } else {
      self.opusFormat = nil
      self.opusEncoder = nil
    }
  }

  private static func makeOpusConverter(from source: AVAudioFormat, to target: AVAudioFormat) -> AVAudioConverter? {
    guard let converter = AVAudioConverter(from: source, to: target) else { return nil }
    converter.bitRate = ScreenAudioConstants.micOpusBitrate
    return converter
  }

  private static func makeOpusFormat() -> AVAudioFormat? {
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

  /// Clears buffered PCM, resampler, and Opus encoder state across PTT releases or audio route
  /// reconfigurations while keeping `seq` monotonic and advancing `timestampMs` so the receiver
  /// never drops the next utterance as a late duplicate.
  func resetStreamState() {
    lock.lock()
    fifo.removeAll(keepingCapacity: true)
    resampler = nil
    resamplerSourceFormat = nil
    consecutiveOpusFailures = 0
    opusRecreations = 0
    if let opusEncoder {
      opusEncoder.reset()
    } else if preferOpus, let opusFormat {
      self.opusEncoder = Self.makeOpusConverter(from: monoFormat, to: opusFormat)
    }
    if seq > 0 || timestampMs > 0 {
      timestampMs &+= UInt32(ScreenAudioConstants.frameMs)
    }
    lock.unlock()
  }

  /// Drops any partial trailing PCM samples at a VAD speech-end edge while preserving
  /// the resampler and Opus converter warm for the next utterance.
  func resetForSpeechEnd() {
    lock.lock()
    fifo.removeAll(keepingCapacity: true)
    if let opusEncoder {
      opusEncoder.reset()
    }
    if seq > 0 || timestampMs > 0 {
      timestampMs &+= UInt32(ScreenAudioConstants.frameMs)
    }
    lock.unlock()
  }

  func reset() {
    lock.lock()
    fifo.removeAll(keepingCapacity: true)
    seq = 0
    timestampMs = 0
    resampler = nil
    resamplerSourceFormat = nil
    consecutiveOpusFailures = 0
    opusRecreations = 0
    if let opusEncoder {
      opusEncoder.reset()
    } else if preferOpus, let opusFormat {
      self.opusEncoder = Self.makeOpusConverter(from: monoFormat, to: opusFormat)
    }
    lock.unlock()
  }

  func append(pcmBuffer: AVAudioPCMBuffer) {
    guard pcmBuffer.frameLength > 0 else { return }
    var emitted: [Data] = []
    let handler: ((Data) -> Void)?

    lock.lock()
    handler = onPacket
    guard let canonical = convertToCanonicalMono(pcmBuffer),
          let channels = canonical.floatChannelData,
          canonical.frameLength > 0 else {
      lock.unlock()
      return
    }
    let count = Int(canonical.frameLength)
    fifo.append(contentsOf: UnsafeBufferPointer(start: channels[0], count: count))
    drainFramesLocked(&emitted)
    lock.unlock()

    if let handler {
      for pkt in emitted { handler(pkt) }
    }
  }

  func append(monoSamples: [Float]) {
    guard !monoSamples.isEmpty else { return }
    var emitted: [Data] = []
    let handler: ((Data) -> Void)?

    lock.lock()
    handler = onPacket
    fifo.append(contentsOf: monoSamples)
    drainFramesLocked(&emitted)
    lock.unlock()

    if let handler {
      for pkt in emitted { handler(pkt) }
    }
  }

  private func drainFramesLocked(_ emitted: inout [Data]) {
    let frameSamples = ScreenAudioConstants.frameSamples
    while fifo.count >= frameSamples {
      let slice = Array(fifo[0..<frameSamples])
      fifo.removeFirst(frameSamples)
      if let packet = encode20msFrame(slice, seq: seq, timestampMs: timestampMs) {
        emitted.append(packet)
        seq &+= 1
        timestampMs &+= UInt32(ScreenAudioConstants.frameMs)
      }
    }
  }

  private func convertToCanonicalMono(_ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    let fmt = input.format
    if fmt.sampleRate == monoFormat.sampleRate,
       fmt.channelCount == 1,
       fmt.commonFormat == .pcmFormatFloat32,
       !fmt.isInterleaved {
      return input
    }
    if resampler == nil || resamplerSourceFormat != fmt {
      guard let made = AVAudioConverter(from: fmt, to: monoFormat) else { return nil }
      resampler = made
      resamplerSourceFormat = fmt
    }
    guard let resampler else { return nil }
    let ratio = monoFormat.sampleRate / max(fmt.sampleRate, 1)
    let outCapacity = AVAudioFrameCount(ceil(Double(input.frameLength) * ratio) + 64)
    guard let output = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: outCapacity) else { return nil }
    var err: NSError?
    var provided = false
    let status = resampler.convert(to: output, error: &err) { _, outStatus in
      if provided {
        outStatus.pointee = .noDataNow
        return nil
      }
      provided = true
      outStatus.pointee = .haveData
      return input
    }
    guard err == nil, status == .haveData || status == .inputRanDry, output.frameLength > 0 else { return nil }
    return output
  }

  private func encode20msFrame(_ samples: [Float], seq: UInt16, timestampMs: UInt32) -> Data? {
    if let opusEncoder, let opusFormat,
       let pcm = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: AVAudioFrameCount(ScreenAudioConstants.frameSamples)),
       let dst = pcm.floatChannelData {
      pcm.frameLength = AVAudioFrameCount(ScreenAudioConstants.frameSamples)
      samples.withUnsafeBufferPointer { ptr in
        if let base = ptr.baseAddress { dst[0].update(from: base, count: ScreenAudioConstants.frameSamples) }
      }
      let outBuffer = AVAudioCompressedBuffer(
        format: opusFormat,
        packetCapacity: 1,
        maximumPacketSize: max(2048, opusEncoder.maximumOutputPacketSize)
      )
      var error: NSError?
      var provided = false
      let status = opusEncoder.convert(to: outBuffer, error: &error) { _, outStatus in
        if provided {
          outStatus.pointee = .noDataNow
          return nil
        }
        provided = true
        outStatus.pointee = .haveData
        return pcm
      }
      if error == nil, (status == .haveData || status == .inputRanDry),
         outBuffer.packetCount > 0, outBuffer.byteLength > 0 {
        let totalBytes = Int(outBuffer.byteLength)
        let desc = outBuffer.packetDescriptions?[0]
        let offset = max(0, min(totalBytes, Int(desc?.mStartOffset ?? 0)))
        let length = max(0, min(totalBytes - offset, Int(desc?.mDataByteSize ?? outBuffer.byteLength)))
        if length > 0 {
          consecutiveOpusFailures = 0
          let payload = Data(bytes: outBuffer.data.advanced(by: offset), count: length)
          return ScreenAudioPacket(codec: .opusMono, seq: seq, timestampMs: timestampMs, payload: payload).encode()
        }
      }
      // Do not permanently abandon Opus on a single transient AudioConverter glitch or priming miss;
      // fall back to PCM16 for this frame, reset/recreate on repeated errors, and allow recovery on resetStreamState().
      opusEncoder.reset()
      consecutiveOpusFailures += 1
      if consecutiveOpusFailures >= Self.maxConsecutiveOpusFailures {
        consecutiveOpusFailures = 0
        if opusRecreations < Self.maxOpusRecreations {
          opusRecreations += 1
          self.opusEncoder = Self.makeOpusConverter(from: monoFormat, to: opusFormat)
        } else {
          self.opusEncoder = nil
        }
      }
    }

    var pcmPayload = Data(count: ScreenAudioConstants.micPCM16FrameBytes)
    pcmPayload.withUnsafeMutableBytes { raw in
      guard let out = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
      for i in 0..<ScreenAudioConstants.frameSamples {
        let clamped = max(-1.0, min(1.0, samples[i]))
        let value: Int16 = clamped >= 0
          ? Int16(min(32767.0, (clamped * 32767.0).rounded()))
          : Int16(max(-32768.0, (clamped * 32768.0).rounded()))
        out[i] = value.littleEndian
      }
    }
    return ScreenAudioPacket(codec: .pcm16Mono, seq: seq, timestampMs: timestampMs, payload: pcmPayload).encode()
  }
}
