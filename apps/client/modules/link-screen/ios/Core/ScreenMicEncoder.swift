import AVFoundation
import AudioToolbox
import Foundation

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
  mutating func evaluate(samples: UnsafeBufferPointer<Float>, nowSeconds: Double, bypassGate: Bool) -> (rms: Float, transmit: Bool) {
    guard !samples.isEmpty else { return (0, false) }
    var sumSq: Float = 0
    for sample in samples {
      sumSq += sample * sample
    }
    let rms = sqrt(sumSq / Float(samples.count))
    if bypassGate {
      return (rms, true)
    }
    if rms >= threshold {
      hangoverUntil = nowSeconds + hangoverSeconds
    }
    return (rms, nowSeconds <= hangoverUntil)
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
