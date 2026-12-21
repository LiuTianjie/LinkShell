import AVFoundation
import AudioToolbox
import Foundation

/// Compact 48 kHz mono Opus/PCM16 voice encoder used by the macOS Desktop Viewer for
/// Mac-to-Mac Live voice uplink (`NativeAudioChannel.liveMic = 3`).
public final class ScreenLiveVoiceEncoder {
  private let lock = NSLock()
  private var _onPacket: ((Data) -> Void)?
  public var onPacket: ((Data) -> Void)? {
    get { lock.lock(); defer { lock.unlock() }; return _onPacket }
    set { lock.lock(); _onPacket = newValue; lock.unlock() }
  }

  private let canonicalMono = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(ScreenAudioConstants.sampleRate),
    channels: 1,
    interleaved: false
  )!
  private let opusFormat: AVAudioFormat?
  private var opusEncoder: AVAudioConverter?
  private var resampler: AVAudioConverter?
  private var resamplerSourceFormat: AVAudioFormat?
  private var fifo: [Float] = []
  private var seq: UInt16 = 0
  private var timestampMs: UInt32 = 0
  private var consecutiveOpusFailures = 0

  public init(preferOpus: Bool = true, onPacket: ((Data) -> Void)? = nil) {
    self._onPacket = onPacket
    if preferOpus {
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
         let conv = AVAudioConverter(from: canonicalMono, to: fmt) {
        conv.bitRate = ScreenAudioConstants.micOpusBitrate
        self.opusFormat = fmt
        self.opusEncoder = conv
        return
      }
    }
    self.opusFormat = nil
    self.opusEncoder = nil
  }

  public func resetStreamState() {
    lock.lock()
    fifo.removeAll(keepingCapacity: true)
    timestampMs &+= UInt32(ScreenAudioConstants.frameMs)
    consecutiveOpusFailures = 0
    opusEncoder?.reset()
    resampler?.reset()
    lock.unlock()
  }

  public func append(pcmBuffer: AVAudioPCMBuffer) {
    guard pcmBuffer.frameLength > 0 else { return }
    var emitted: [Data] = []
    let handler: ((Data) -> Void)?

    lock.lock()
    handler = _onPacket
    if let mono = convertToCanonicalMono(pcmBuffer),
       let ch = mono.floatChannelData,
       mono.frameLength > 0 {
      fifo.append(contentsOf: UnsafeBufferPointer(start: ch[0], count: Int(mono.frameLength)))
      let frameSamples = ScreenAudioConstants.frameSamples
      while fifo.count >= frameSamples {
        let slice = Array(fifo[0..<frameSamples])
        fifo.removeFirst(frameSamples)
        if let pkt = encode20msFrame(slice, seq: seq, timestampMs: timestampMs) {
          emitted.append(pkt)
          seq &+= 1
          timestampMs &+= UInt32(ScreenAudioConstants.frameMs)
        }
      }
    }
    lock.unlock()

    if let handler {
      for pkt in emitted { handler(pkt) }
    }
  }

  private func convertToCanonicalMono(_ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    let fmt = input.format
    if fmt.sampleRate == canonicalMono.sampleRate,
       fmt.channelCount == 1,
       fmt.commonFormat == .pcmFormatFloat32,
       !fmt.isInterleaved {
      return input
    }
    if resampler == nil || resamplerSourceFormat != fmt {
      guard let made = AVAudioConverter(from: fmt, to: canonicalMono) else { return nil }
      resampler = made
      resamplerSourceFormat = fmt
    }
    guard let resampler else { return nil }
    let ratio = canonicalMono.sampleRate / max(fmt.sampleRate, 1)
    let outCap = AVAudioFrameCount(ceil(Double(input.frameLength) * ratio) + 64)
    guard let out = AVAudioPCMBuffer(pcmFormat: canonicalMono, frameCapacity: outCap) else { return nil }
    var err: NSError?
    var provided = false
    let status = resampler.convert(to: out, error: &err) { _, outStatus in
      if provided {
        outStatus.pointee = .noDataNow
        return nil
      }
      provided = true
      outStatus.pointee = .haveData
      return input
    }
    guard err == nil, status == .haveData || status == .inputRanDry, out.frameLength > 0 else { return nil }
    return out
  }

  private func encode20msFrame(_ samples: [Float], seq: UInt16, timestampMs: UInt32) -> Data? {
    if let opusEncoder, let opusFormat,
       let pcm = AVAudioPCMBuffer(pcmFormat: canonicalMono, frameCapacity: AVAudioFrameCount(ScreenAudioConstants.frameSamples)),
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
      consecutiveOpusFailures += 1
      if consecutiveOpusFailures >= 3 {
        self.opusEncoder = nil
      } else {
        opusEncoder.reset()
      }
    }

    var pcmPayload = Data(count: ScreenAudioConstants.micPCM16FrameBytes)
    pcmPayload.withUnsafeMutableBytes { raw in
      guard let out = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
      for i in 0..<ScreenAudioConstants.frameSamples {
        let clamped = max(-1.0, min(1.0, samples[i]))
        let val: Int16 = clamped >= 0
          ? Int16(min(32767.0, (clamped * 32767.0).rounded()))
          : Int16(max(-32768.0, (clamped * 32768.0).rounded()))
        out[i] = val.littleEndian
      }
    }
    return ScreenAudioPacket(codec: .pcm16Mono, seq: seq, timestampMs: timestampMs, payload: pcmPayload).encode()
  }
}

/// Copies raw AudioBufferList bytes out of an `AVAudioSinkNode` real-time render callback into an
/// owned `AVAudioPCMBuffer` so encoding runs strictly off the CoreAudio IO thread.
internal func copyAudioBufferList(_ abl: UnsafePointer<AudioBufferList>, frameCount: AVAudioFrameCount, format: AVAudioFormat) -> AVAudioPCMBuffer? {
  guard frameCount > 0,
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount) else { return nil }
  buffer.frameLength = frameCount
  let src = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: abl))
  let dst = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
  let n = min(src.count, dst.count)
  for i in 0..<n {
    guard let s = src[i].mData, let d = dst[i].mData else { continue }
    let bytes = min(Int(src[i].mDataByteSize), Int(dst[i].mDataByteSize))
    if bytes > 0 {
      memcpy(d, s, bytes)
      dst[i].mDataByteSize = UInt32(bytes)
    }
  }
  return buffer
}
