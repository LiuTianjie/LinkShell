import AVFoundation
import AudioToolbox
import CoreMedia
import Foundation

/// Wire constants matching `packages/wire/src/screen-audio.ts`:
/// `[u8 version=1][u8 codec][u16 seq BE][u32 timestampMs BE][payload]`
public enum ScreenAudioConstants {
  public static let version: UInt8 = 1
  public static let codecOpus: UInt8 = 1
  public static let codecPCM16: UInt8 = 2
  public static let codecOpusMono: UInt8 = 3
  public static let codecPCM16Mono: UInt8 = 4
  public static let sampleRate: Int = 48_000
  public static let channels: Int = 2
  public static let micChannels: Int = 1
  public static let frameMs: Int = 20
  public static let frameSamples: Int = sampleRate * frameMs / 1000 // 960 frames
  public static let headerBytes: Int = 8
  public static let pcm16FrameBytes: Int = frameSamples * channels * MemoryLayout<Int16>.size // 3840 bytes
  public static let micPCM16FrameBytes: Int = frameSamples * micChannels * MemoryLayout<Int16>.size // 1920 bytes
  public static let opusBitrate: Int = 96_000
  public static let micOpusBitrate: Int = 32_000
  public static let maxPacketBytes: Int = 65_536
}

public enum ScreenAudioCodec: UInt8, Equatable {
  case opus = 1
  case pcm16 = 2
  case opusMono = 3
  case pcm16Mono = 4
}

public struct ScreenAudioPacket: Equatable {
  public let version: UInt8
  public let codec: ScreenAudioCodec
  public let seq: UInt16
  public let timestampMs: UInt32
  public let payload: Data

  public init(version: UInt8 = ScreenAudioConstants.version, codec: ScreenAudioCodec, seq: UInt16, timestampMs: UInt32, payload: Data) {
    self.version = version
    self.codec = codec
    self.seq = seq
    self.timestampMs = timestampMs
    self.payload = payload
  }

  public func encode() -> Data {
    var out = Data(capacity: ScreenAudioConstants.headerBytes + payload.count)
    out.append(version)
    out.append(codec.rawValue)
    out.append(UInt8(truncatingIfNeeded: seq >> 8))
    out.append(UInt8(truncatingIfNeeded: seq))
    out.append(UInt8(truncatingIfNeeded: timestampMs >> 24))
    out.append(UInt8(truncatingIfNeeded: timestampMs >> 16))
    out.append(UInt8(truncatingIfNeeded: timestampMs >> 8))
    out.append(UInt8(truncatingIfNeeded: timestampMs))
    out.append(payload)
    return out
  }

  public static func decode(_ data: Data) -> ScreenAudioPacket? {
    guard data.count >= ScreenAudioConstants.headerBytes else { return nil }
    let start = data.startIndex
    let version = data[start]
    guard version == ScreenAudioConstants.version,
          let codec = ScreenAudioCodec(rawValue: data[start + 1]) else {
      return nil
    }
    let seq = (UInt16(data[start + 2]) << 8) | UInt16(data[start + 3])
    let timestampMs = (UInt32(data[start + 4]) << 24)
      | (UInt32(data[start + 5]) << 16)
      | (UInt32(data[start + 6]) << 8)
      | UInt32(data[start + 7])
    let payload = Data(data[(start + ScreenAudioConstants.headerBytes)...])
    return ScreenAudioPacket(version: version, codec: codec, seq: seq, timestampMs: timestampMs, payload: payload)
  }
}

private enum ScreenAudioFormats {
  static let canonicalPCM: AVAudioFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(ScreenAudioConstants.sampleRate),
    channels: AVAudioChannelCount(ScreenAudioConstants.channels),
    interleaved: false
  )!

  static let canonicalMonoPCM: AVAudioFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(ScreenAudioConstants.sampleRate),
    channels: AVAudioChannelCount(ScreenAudioConstants.micChannels),
    interleaved: false
  )!

  static func makeOpusFormat(channels: Int = ScreenAudioConstants.channels) -> AVAudioFormat? {
    var asbd = AudioStreamBasicDescription(
      mSampleRate: Double(ScreenAudioConstants.sampleRate),
      mFormatID: kAudioFormatOpus,
      mFormatFlags: 0,
      mBytesPerPacket: 0,
      mFramesPerPacket: UInt32(ScreenAudioConstants.frameSamples),
      mBytesPerFrame: 0,
      mChannelsPerFrame: UInt32(channels),
      mBitsPerChannel: 0,
      mReserved: 0
    )
    return AVAudioFormat(streamDescription: &asbd)
  }
}

/// Converts ScreenCaptureKit audio `CMSampleBuffer`s into 20ms stereo 48kHz Opus packets
/// (falling back to PCM16 when Opus `AVAudioConverter` is unavailable) framed per `screen-audio.ts`.
public final class ScreenAudioEncoder {
  private static let maxConsecutiveOpusErrors = 5

  private let lock = NSLock()
  private var _onPacket: ((Data) -> Void)?
  public var onPacket: ((Data) -> Void)? {
    get {
      lock.lock()
      defer { lock.unlock() }
      return _onPacket
    }
    set {
      lock.lock()
      _onPacket = newValue
      lock.unlock()
    }
  }

  private let preferOpus: Bool
  private let canonicalFormat = ScreenAudioFormats.canonicalPCM
  private let opusFormat: AVAudioFormat?
  private var opusEncoder: AVAudioConverter?
  private var consecutiveOpusErrors = 0
  private var resampler: AVAudioConverter?
  private var resamplerSourceFormat: AVAudioFormat?
  private var leftFIFO: [Float] = []
  private var rightFIFO: [Float] = []
  private var seq: UInt16 = 0
  private var firstPtsSeconds: Double?
  private var nextTimestampMs: Double?

  public var activeCodec: ScreenAudioCodec {
    lock.lock()
    defer { lock.unlock() }
    return opusEncoder != nil ? .opus : .pcm16
  }

  public init(preferOpus: Bool = true, onPacket: ((Data) -> Void)? = nil) {
    self.preferOpus = preferOpus
    self._onPacket = onPacket
    if preferOpus, let opusFormat = ScreenAudioFormats.makeOpusFormat(),
       let converter = AVAudioConverter(from: ScreenAudioFormats.canonicalPCM, to: opusFormat) {
      converter.bitRate = ScreenAudioConstants.opusBitrate
      self.opusFormat = opusFormat
      self.opusEncoder = converter
    } else {
      self.opusFormat = nil
      self.opusEncoder = nil
    }
  }

  public func reset() {
    lock.lock()
    leftFIFO.removeAll(keepingCapacity: true)
    rightFIFO.removeAll(keepingCapacity: true)
    seq = 0
    firstPtsSeconds = nil
    nextTimestampMs = nil
    resampler = nil
    resamplerSourceFormat = nil
    consecutiveOpusErrors = 0
    if let opusEncoder {
      opusEncoder.reset()
    } else if preferOpus, let opusFormat,
              let converter = AVAudioConverter(from: canonicalFormat, to: opusFormat) {
      converter.bitRate = ScreenAudioConstants.opusBitrate
      self.opusEncoder = converter
    }
    lock.unlock()
  }

  public func append(sampleBuffer: CMSampleBuffer) {
    guard sampleBuffer.isValid,
          CMSampleBufferDataIsReady(sampleBuffer),
          let formatDescription = CMSampleBufferGetFormatDescription(sampleBuffer),
          CMFormatDescriptionGetMediaType(formatDescription) == kCMMediaType_Audio else {
      return
    }
    let frameCount = CMSampleBufferGetNumSamples(sampleBuffer)
    guard frameCount > 0 else { return }

    let sourceFormat = AVAudioFormat(cmAudioFormatDescription: formatDescription)
    guard let rawBuffer = AVAudioPCMBuffer(pcmFormat: sourceFormat, frameCapacity: AVAudioFrameCount(frameCount)) else {
      return
    }
    rawBuffer.frameLength = AVAudioFrameCount(frameCount)
    let copyStatus = CMSampleBufferCopyPCMDataIntoAudioBufferList(
      sampleBuffer,
      at: 0,
      frameCount: Int32(frameCount),
      into: rawBuffer.mutableAudioBufferList
    )
    guard copyStatus == noErr else { return }

    let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let ptsSeconds = pts.isNumeric ? CMTimeGetSeconds(pts) : nil
    append(pcmBuffer: rawBuffer, ptsSeconds: ptsSeconds)
  }

  public func append(pcmBuffer: AVAudioPCMBuffer, ptsSeconds: Double? = nil) {
    guard pcmBuffer.frameLength > 0 else { return }

    var emittedPackets: [Data] = []
    let handler: ((Data) -> Void)?

    lock.lock()
    handler = _onPacket

    guard let canonical = convertToCanonical(pcmBuffer),
          let channels = canonical.floatChannelData,
          canonical.frameLength > 0 else {
      lock.unlock()
      return
    }

    let count = Int(canonical.frameLength)
    let bufferedBeforeMs = Double(leftFIFO.count) * 1000.0 / Double(ScreenAudioConstants.sampleRate)
    if let ptsSeconds {
      if firstPtsSeconds == nil { firstPtsSeconds = ptsSeconds }
      let relMs = max(0.0, (ptsSeconds - (firstPtsSeconds ?? ptsSeconds)) * 1000.0)
      if let expectedStart = nextTimestampMs {
        let expectedEnd = expectedStart + bufferedBeforeMs
        if abs(expectedEnd - relMs) > 60.0 {
          nextTimestampMs = max(0.0, relMs - bufferedBeforeMs)
        }
      } else {
        nextTimestampMs = relMs
      }
    } else if nextTimestampMs == nil {
      nextTimestampMs = 0.0
    }

    leftFIFO.append(contentsOf: UnsafeBufferPointer(start: channels[0], count: count))
    rightFIFO.append(contentsOf: UnsafeBufferPointer(start: channels[1], count: count))

    let frameSamples = ScreenAudioConstants.frameSamples
    while leftFIFO.count >= frameSamples, rightFIFO.count >= frameSamples {
      let leftSlice = Array(leftFIFO[0..<frameSamples])
      let rightSlice = Array(rightFIFO[0..<frameSamples])
      leftFIFO.removeFirst(frameSamples)
      rightFIFO.removeFirst(frameSamples)

      let tsMs = UInt32(truncatingIfNeeded: Int64((nextTimestampMs ?? 0.0).rounded()))
      nextTimestampMs = (nextTimestampMs ?? 0.0) + Double(ScreenAudioConstants.frameMs)

      if let packet = encode20msFrame(left: leftSlice, right: rightSlice, seq: seq, timestampMs: tsMs) {
        emittedPackets.append(packet)
        seq &+= 1
      }
    }
    lock.unlock()

    if let handler {
      for packet in emittedPackets { handler(packet) }
    }
  }

  private func convertToCanonical(_ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    let fmt = input.format
    if fmt.sampleRate == canonicalFormat.sampleRate,
       fmt.channelCount == canonicalFormat.channelCount,
       fmt.commonFormat == .pcmFormatFloat32,
       !fmt.isInterleaved {
      return input
    }
    if resampler == nil || resamplerSourceFormat != fmt {
      guard let made = AVAudioConverter(from: fmt, to: canonicalFormat) else { return nil }
      if fmt.channelCount == 1 {
        made.channelMap = [0, 0]
      }
      resampler = made
      resamplerSourceFormat = fmt
    }
    guard let resampler else { return nil }
    let ratio = canonicalFormat.sampleRate / max(fmt.sampleRate, 1)
    let outCapacity = AVAudioFrameCount(ceil(Double(input.frameLength) * ratio) + 64)
    guard let output = AVAudioPCMBuffer(pcmFormat: canonicalFormat, frameCapacity: outCapacity) else { return nil }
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

  private func encode20msFrame(left: [Float], right: [Float], seq: UInt16, timestampMs: UInt32) -> Data? {
    if let opusEncoder, let opusFormat,
       let pcm = AVAudioPCMBuffer(pcmFormat: canonicalFormat, frameCapacity: AVAudioFrameCount(ScreenAudioConstants.frameSamples)),
       let dst = pcm.floatChannelData {
      pcm.frameLength = AVAudioFrameCount(ScreenAudioConstants.frameSamples)
      left.withUnsafeBufferPointer { ptr in
        if let base = ptr.baseAddress { dst[0].update(from: base, count: ScreenAudioConstants.frameSamples) }
      }
      right.withUnsafeBufferPointer { ptr in
        if let base = ptr.baseAddress { dst[1].update(from: base, count: ScreenAudioConstants.frameSamples) }
      }
      let outBuffer = AVAudioCompressedBuffer(
        format: opusFormat,
        packetCapacity: 1,
        maximumPacketSize: max(4096, opusEncoder.maximumOutputPacketSize)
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
          consecutiveOpusErrors = 0
          let payload = Data(bytes: outBuffer.data.advanced(by: offset), count: length)
          return ScreenAudioPacket(codec: .opus, seq: seq, timestampMs: timestampMs, payload: payload).encode()
        }
      }
      // Recover from transient Opus converter glitches instead of permanently jumping to 1.5 Mbps PCM16
      // after a single error; only disable Opus after sustained consecutive failures.
      consecutiveOpusErrors += 1
      if consecutiveOpusErrors >= Self.maxConsecutiveOpusErrors {
        self.opusEncoder = nil
      } else if consecutiveOpusErrors >= 2,
                let rebuilt = AVAudioConverter(from: canonicalFormat, to: opusFormat) {
        rebuilt.bitRate = ScreenAudioConstants.opusBitrate
        self.opusEncoder = rebuilt
      } else {
        opusEncoder.reset()
      }
    }

    var pcmPayload = Data(count: ScreenAudioConstants.pcm16FrameBytes)
    pcmPayload.withUnsafeMutableBytes { raw in
      guard let out = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
      for i in 0..<ScreenAudioConstants.frameSamples {
        out[i * 2] = Self.floatToInt16(left[i]).littleEndian
        out[i * 2 + 1] = Self.floatToInt16(right[i]).littleEndian
      }
    }
    return ScreenAudioPacket(codec: .pcm16, seq: seq, timestampMs: timestampMs, payload: pcmPayload).encode()
  }

  private static func floatToInt16(_ sample: Float) -> Int16 {
    let clamped = max(-1.0, min(1.0, sample))
    if clamped >= 0 {
      return Int16(min(32767.0, (clamped * 32767.0).rounded()))
    }
    return Int16(max(-32768.0, (clamped * 32768.0).rounded()))
  }
}

/// Adaptive 20-40 ms audio jitter & drift controller: avoids 160 ms queue bloat and hard
/// `AVAudioPlayerNode.stop()` clicks by gently time-compressing frames (<= 1.7%) on mild drift
/// and smoothly dropping+fading burst excess. Counts include the 1 actively playing buffer inside
/// `AVAudioPlayerNode` (`1 playing + N queued ahead`).
public struct ScreenAudioJitterPolicy {
  public enum Decision: Equatable {
    case play
    case compress(Int)
    case drop
    case flushAndPlay
  }

  public private(set) var jitterMs: Double = 0
  private var lastTransitMs: Double?

  public init() {}

  /// Total in-flight buffers (1 actively playing + queued ahead):
  /// LAN (`jitterMs < 6 ms`): target 2 (20–40 ms), soft 4 (60–80 ms), hard 5 (80–100 ms), panic 8.
  /// Jittery Wi-Fi/WAN: target 3 (40–60 ms), soft 5 (80–100 ms), hard 6 (100–120 ms), panic 9.
  public var targetBuffers: Int { jitterMs < 6.0 ? 2 : 3 }
  public var softCeilingBuffers: Int { targetBuffers + 2 }
  public var hardCeilingBuffers: Int { targetBuffers + 3 }
  public var panicFlushBuffers: Int { targetBuffers + 6 }

  public mutating func reset() {
    jitterMs = 0
    lastTransitMs = nil
  }

  public mutating func decide(
    packetTimestampMs: UInt32,
    arrivalMs: Double,
    queuedBuffers: Int,
    frameLength: Int
  ) -> Decision {
    let transit = arrivalMs - Double(packetTimestampMs)
    if let prev = lastTransitMs {
      let delta = abs(transit - prev)
      if delta < 500.0 {
        jitterMs += (delta - jitterMs) / 16.0
      }
    }
    lastTransitMs = transit

    if queuedBuffers >= panicFlushBuffers {
      return .flushAndPlay
    }
    if queuedBuffers >= hardCeilingBuffers {
      return .drop
    }
    if queuedBuffers >= softCeilingBuffers, frameLength >= 256 {
      // Subtle 1.25–1.67% time-compression (12 samples out of 960): inaudible drift recovery.
      let shave = min(16, max(8, frameLength / 80))
      return .compress(frameLength - shave)
    }
    return .play
  }
}

/// Decodes incoming `ScreenAudioPacket` frames (`Opus` or `PCM16`, stereo or mono) and plays
/// low-latency stereo 48kHz audio via `AVAudioEngine` + `AVAudioPlayerNode` with a 20-40ms
/// adaptive jitter target and smooth drift/fade transitions.
public final class ScreenAudioPlayer {
  private static let fadeSamples = 144 // 3 ms @ 48 kHz
  private static let underrunGapMs = 60.0

  private let queue = DispatchQueue(label: "com.bd.linkshell.audio.player", qos: .userInteractive)
  private let pendingLock = NSLock()
  private let canonicalFormat = ScreenAudioFormats.canonicalPCM
  private let canonicalMonoFormat = ScreenAudioFormats.canonicalMonoPCM
  private let opusFormat = ScreenAudioFormats.makeOpusFormat(channels: ScreenAudioConstants.channels)
  private let opusMonoFormat = ScreenAudioFormats.makeOpusFormat(channels: ScreenAudioConstants.micChannels)
  private let outputEnabled: Bool

  private static let liveAiDuckVolume: Float = 0.20 // ~ -14 dB desktop ducking while AI speaks
  private static let liveAiMaxPendingBuffers = 12

  private var opusDecoder: AVAudioConverter?
  private var opusMonoDecoder: AVAudioConverter?
  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private var liveAiPlayerNode: AVAudioPlayerNode?
  private var liveMicSinkNode: AVAudioSinkNode?
  private var liveMicEncoder: ScreenLiveVoiceEncoder?
  private var liveVoiceEnabled = false
  private var liveVoiceTransmitting = false
  private var liveVoiceMode = "handsfree"
  private var engineHasLiveVoice = false
  private var vpioDisabled = false
  private var liveAiPendingBuffers = 0
  private var liveAiGeneration: UInt64 = 0
  private var liveAiAudioEpoch: UInt16 = 0
  private var desktopDucked = false
  private var duckRestoreWork: DispatchWorkItem?
  private var configObserver: NSObjectProtocol?
  private var jitterPolicy = ScreenAudioJitterPolicy()
  private var pendingBuffers = 0
  private var fadeInNext = true
  private var lastScheduledAtMs: Double?
  private var playbackGeneration: UInt64 = 0
  private var muted: Bool
  private var stopped = false

  /// Outbound 48 kHz mono Opus/PCM16 packets captured from this Mac's microphone via VPIO AEC.
  public var onLiveMicPacket: ((Data) -> Void)? {
    get { pendingLock.lock(); defer { pendingLock.unlock() }; return _onLiveMicPacket }
    set { pendingLock.lock(); _onLiveMicPacket = newValue; pendingLock.unlock() }
  }
  private var _onLiveMicPacket: ((Data) -> Void)?

  public var isMuted: Bool {
    pendingLock.lock()
    defer { pendingLock.unlock() }
    return muted
  }

  public init(muted: Bool = false, outputEnabled: Bool = true) {
    self.muted = muted
    self.outputEnabled = outputEnabled
  }

  deinit {
    stopSync()
  }

  public func setMuted(_ value: Bool) {
    pendingLock.lock()
    muted = value
    pendingLock.unlock()
    queue.async { [weak self] in
      guard let self, !self.stopped else { return }
      if value {
        self.flushPlayback()
        self.playerNode?.volume = 0
        self.opusDecoder?.reset()
        self.opusMonoDecoder?.reset()
        self.jitterPolicy.reset()
        self.fadeInNext = true
        self.lastScheduledAtMs = nil
      } else {
        self.playerNode?.volume = self.effectiveDesktopVolume
        self.fadeInNext = true
        self.lastScheduledAtMs = nil
        _ = self.ensureStartedIfNeeded()
      }
    }
  }

  private var effectiveDesktopVolume: Float {
    if isMuted { return 0 }
    return desktopDucked ? Self.liveAiDuckVolume : 1.0
  }

  /// Enqueues an incoming Live AI voice packet (`NativeAudioChannel.liveAi = 2`, 48 kHz mono Opus/PCM16)
  /// onto `liveAiPlayerNode` on the SAME `AVAudioEngine` so hardware VPIO cancels AI echo automatically,
  /// independent of desktop `isMuted` state, while ducking desktop audio by -14 dB.
  public func enqueueLiveAi(_ packetData: Data) {
    queue.async { [weak self] in
      self?.handleLiveAiPacket(packetData)
    }
  }

  /// `<1 ms` barge-in flush for Live AI voice playback; also records `audioEpoch` to drop stale audio.
  public func flushLiveAi(audioEpoch: UInt16? = nil) {
    queue.async { [weak self] in
      guard let self, !self.stopped else { return }
      if let audioEpoch {
        self.liveAiAudioEpoch = audioEpoch
      }
      self.pendingLock.lock()
      self.liveAiGeneration &+= 1
      self.liveAiPendingBuffers = 0
      self.pendingLock.unlock()
      self.liveAiPlayerNode?.stop()
      self.opusMonoDecoder?.reset()
      if self.engine?.isRunning == true {
        self.liveAiPlayerNode?.play()
      }
      self.restoreDesktopDuckNow()
    }
  }

  /// Configures full-duplex macOS VPIO `AVAudioSinkNode` microphone capture sharing the same
  /// `AVAudioEngine` as `liveAiPlayerNode` (for Mac-to-Mac Live voice with hardware AEC).
  public func setLiveVoice(enabled: Bool, mode: String = "handsfree", talking: Bool = true) {
    queue.async { [weak self] in
      guard let self, !self.stopped else { return }
      let normalized = mode == "ptt" ? "ptt" : "handsfree"
      let shouldTransmit = enabled && (normalized == "handsfree" || talking)
      let wasEnabled = self.liveVoiceEnabled
      self.liveVoiceMode = normalized
      self.liveVoiceTransmitting = shouldTransmit
      if !shouldTransmit {
        self.liveMicEncoder?.resetStreamState()
      }
      guard enabled != wasEnabled else {
        if enabled && self.engine?.isRunning != true {
          _ = self.ensureStartedIfNeeded()
        }
        return
      }
      self.liveVoiceEnabled = enabled
      self.vpioDisabled = false
      self.teardownEngine()
      if enabled || !self.isMuted {
        _ = self.ensureStartedIfNeeded()
      }
    }
  }

  private func handleLiveAiPacket(_ data: Data) {
    guard !stopped else { return }
    guard let packet = ScreenAudioPacket.decode(data),
          !packet.payload.isEmpty,
          packet.payload.count <= ScreenAudioConstants.maxPacketBytes,
          let decoded = decodeParsedPacket(packet),
          decoded.frameLength > 0 else { return }
    guard outputEnabled else { return }
    guard ensureStartedIfNeeded(), let aiNode = liveAiPlayerNode else { return }

    pendingLock.lock()
    let queued = liveAiPendingBuffers
    pendingLock.unlock()
    if queued >= Self.liveAiMaxPendingBuffers {
      pendingLock.lock()
      liveAiGeneration &+= 1
      liveAiPendingBuffers = 0
      pendingLock.unlock()
      aiNode.stop()
      aiNode.play()
    }

    duckDesktopAudio()

    pendingLock.lock()
    liveAiPendingBuffers += 1
    let gen = liveAiGeneration
    pendingLock.unlock()

    aiNode.scheduleBuffer(decoded, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      guard let self else { return }
      self.pendingLock.lock()
      if self.liveAiGeneration == gen, self.liveAiPendingBuffers > 0 {
        self.liveAiPendingBuffers -= 1
      }
      self.pendingLock.unlock()
    }
    if !aiNode.isPlaying {
      aiNode.play()
    }
  }

  private func duckDesktopAudio() {
    duckRestoreWork?.cancel()
    if !desktopDucked {
      desktopDucked = true
      playerNode?.volume = effectiveDesktopVolume
    }
    let restore = DispatchWorkItem { [weak self] in
      self?.restoreDesktopDuckNow()
    }
    duckRestoreWork = restore
    queue.asyncAfter(deadline: .now() + 0.35, execute: restore)
  }

  private func restoreDesktopDuckNow() {
    duckRestoreWork?.cancel()
    duckRestoreWork = nil
    guard desktopDucked else { return }
    desktopDucked = false
    playerNode?.volume = effectiveDesktopVolume
  }

  public func enqueue(_ packetData: Data) {
    queue.async { [weak self] in
      self?.handlePacket(packetData)
    }
  }

  public func stop() {
    queue.async { [weak self] in
      self?.stopSync()
    }
  }

  /// Exposed for unit testing packet decoding independently of hardware audio output.
  public func decodePacket(_ data: Data) -> AVAudioPCMBuffer? {
    guard let packet = ScreenAudioPacket.decode(data),
          !packet.payload.isEmpty,
          packet.payload.count <= ScreenAudioConstants.maxPacketBytes else {
      return nil
    }
    return decodeParsedPacket(packet)
  }

  private func decodeParsedPacket(_ packet: ScreenAudioPacket) -> AVAudioPCMBuffer? {
    switch packet.codec {
    case .pcm16:
      return decodePCM16(packet.payload)
    case .opus:
      return decodeOpus(packet.payload)
    case .pcm16Mono:
      return decodePCM16Mono(packet.payload)
    case .opusMono:
      return decodeOpusMono(packet.payload)
    }
  }

  private func handlePacket(_ data: Data) {
    guard !stopped, !isMuted else { return }
    guard let packet = ScreenAudioPacket.decode(data),
          !packet.payload.isEmpty,
          packet.payload.count <= ScreenAudioConstants.maxPacketBytes,
          let decoded = decodeParsedPacket(packet),
          decoded.frameLength > 0 else { return }
    guard outputEnabled else { return }
    guard ensureStartedIfNeeded(), let playerNode else { return }

    pendingLock.lock()
    let queued = pendingBuffers
    pendingLock.unlock()

    let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
    let decision = jitterPolicy.decide(
      packetTimestampMs: packet.timestampMs,
      arrivalMs: nowMs,
      queuedBuffers: queued,
      frameLength: Int(decoded.frameLength)
    )

    var bufferToPlay = decoded
    switch decision {
    case .drop:
      // Shed burst excess without stopping `AVAudioPlayerNode` (zero hard-flush click).
      fadeInNext = true
      return
    case .flushAndPlay:
      flushPlayback()
      fadeInNext = true
    case .compress(let targetFrames):
      if let trimmed = Self.resampleTrim(decoded, targetFrames: targetFrames, format: canonicalFormat) {
        bufferToPlay = trimmed
      }
    case .play:
      break
    }

    // Apply a 3 ms fade-in ONLY on initial start, post-drop/flush recovery, or a real underrun
    // gap (> 60 ms since last scheduled buffer) — never on normal back-to-back 20 ms LAN packets.
    let hadPlaybackGap = lastScheduledAtMs.map { nowMs - $0 > Self.underrunGapMs } ?? true
    if fadeInNext || hadPlaybackGap {
      Self.applyFadeIn(bufferToPlay, samples: Self.fadeSamples)
      fadeInNext = false
    }
    lastScheduledAtMs = nowMs

    pendingLock.lock()
    pendingBuffers += 1
    let generation = playbackGeneration
    pendingLock.unlock()

    playerNode.scheduleBuffer(bufferToPlay, completionCallbackType: .dataPlayedBack) { [weak self] _ in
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

  private static func applyFadeIn(_ buffer: AVAudioPCMBuffer, samples: Int) {
    let count = min(samples, Int(buffer.frameLength))
    guard count > 1, let channels = buffer.floatChannelData else { return }
    let channelCount = Int(buffer.format.channelCount)
    let denom = Float(count - 1)
    for i in 0..<count {
      let gain = 0.5 * (1.0 - cos(.pi * Float(i) / denom))
      for ch in 0..<channelCount {
        channels[ch][i] *= gain
      }
    }
  }

  private static func resampleTrim(_ input: AVAudioPCMBuffer, targetFrames: Int, format: AVAudioFormat) -> AVAudioPCMBuffer? {
    let srcCount = Int(input.frameLength)
    guard srcCount > 2, targetFrames > 1, targetFrames < srcCount,
          let src = input.floatChannelData,
          let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(targetFrames)),
          let dst = output.floatChannelData else {
      return nil
    }
    output.frameLength = AVAudioFrameCount(targetFrames)
    let channelCount = min(Int(input.format.channelCount), Int(format.channelCount))
    let step = Float(srcCount - 1) / Float(targetFrames - 1)
    for i in 0..<targetFrames {
      let pos = Float(i) * step
      let idx = min(srcCount - 2, Int(pos))
      let frac = pos - Float(idx)
      for ch in 0..<channelCount {
        let a = src[ch][idx]
        let b = src[ch][idx + 1]
        dst[ch][i] = a + (b - a) * frac
      }
    }
    return output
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

  private func decodePCM16Mono(_ payload: Data) -> AVAudioPCMBuffer? {
    let bytesPerFrame = ScreenAudioConstants.micChannels * MemoryLayout<Int16>.size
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
        let sample = Float(Int16(littleEndian: samples[i])) / 32768.0
        dst[0][i] = sample
        dst[1][i] = sample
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

  private func decodeOpusMono(_ payload: Data) -> AVAudioPCMBuffer? {
    guard let opusMonoFormat else { return nil }
    if opusMonoDecoder == nil {
      opusMonoDecoder = AVAudioConverter(from: opusMonoFormat, to: canonicalMonoFormat)
    }
    guard let opusMonoDecoder else { return nil }

    let compressed = AVAudioCompressedBuffer(
      format: opusMonoFormat,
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

    guard let monoOut = AVAudioPCMBuffer(pcmFormat: canonicalMonoFormat, frameCapacity: 2880) else { return nil }
    var err: NSError?
    var provided = false
    let status = opusMonoDecoder.convert(to: monoOut, error: &err) { _, outStatus in
      if provided {
        outStatus.pointee = .noDataNow
        return nil
      }
      provided = true
      outStatus.pointee = .haveData
      return compressed
    }
    guard err == nil, status == .haveData || status == .inputRanDry,
          monoOut.frameLength > 0,
          let monoSrc = monoOut.floatChannelData,
          let stereo = AVAudioPCMBuffer(pcmFormat: canonicalFormat, frameCapacity: monoOut.frameLength),
          let dst = stereo.floatChannelData else { return nil }
    let n = Int(monoOut.frameLength)
    stereo.frameLength = monoOut.frameLength
    dst[0].update(from: monoSrc[0], count: n)
    dst[1].update(from: monoSrc[0], count: n)
    return stereo
  }

  private func ensureStartedIfNeeded() -> Bool {
    guard outputEnabled, !stopped else { return false }
    if let engine, let playerNode, engineHasLiveVoice == liveVoiceEnabled {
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

    let wantVPIO = liveVoiceEnabled && !vpioDisabled
    if buildAndStartEngine(wantLiveVoice: liveVoiceEnabled, allowVPIO: wantVPIO) {
      return true
    }
    if wantVPIO {
      vpioDisabled = true
      return buildAndStartEngine(wantLiveVoice: liveVoiceEnabled, allowVPIO: false)
    }
    return false
  }

  private func buildAndStartEngine(wantLiveVoice: Bool, allowVPIO: Bool) -> Bool {
    teardownEngine()

    let engine = AVAudioEngine()
    let playerNode = AVAudioPlayerNode()
    let aiNode = AVAudioPlayerNode()
    engine.attach(playerNode)
    engine.attach(aiNode)
    engine.connect(playerNode, to: engine.mainMixerNode, format: canonicalFormat)
    engine.connect(aiNode, to: engine.mainMixerNode, format: canonicalFormat)
    playerNode.volume = effectiveDesktopVolume
    aiNode.volume = 1.0

    var sinkNode: AVAudioSinkNode?
    if wantLiveVoice {
      if allowVPIO {
        try? engine.inputNode.setVoiceProcessingEnabled(true)
      }
      let inputFormat = engine.inputNode.outputFormat(forBus: 0)
      if inputFormat.sampleRate > 0 && inputFormat.channelCount > 0 {
        let encoder = liveMicEncoder ?? ScreenLiveVoiceEncoder(preferOpus: true)
        encoder.resetStreamState()
        encoder.onPacket = { [weak self] packet in
          guard let self else { return }
          self.onLiveMicPacket?(packet)
        }
        liveMicEncoder = encoder
        let capturedFormat = inputFormat
        let node = AVAudioSinkNode { [weak self] _, frameCount, audioBufferList in
          guard let self else { return noErr }
          guard let copy = copyAudioBufferList(audioBufferList, frameCount: frameCount, format: capturedFormat) else {
            return noErr
          }
          self.queue.async { [weak self] in
            guard let self, !self.stopped, self.liveVoiceEnabled, self.liveVoiceTransmitting else { return }
            self.liveMicEncoder?.append(pcmBuffer: copy)
          }
          return noErr
        }
        engine.attach(node)
        engine.connect(engine.inputNode, to: node, format: inputFormat)
        sinkNode = node
      }
    }

    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: nil
    ) { [weak self] _ in
      self?.queue.async {
        guard let self, !self.stopped, let engine = self.engine else { return }
        // Route/hardware changes discard scheduled buffers whose completion blocks may never fire;
        // reset `pendingBuffers` & `playbackGeneration` so the jitter policy never leaks/stalls.
        self.flushPlayback()
        self.jitterPolicy.reset()
        self.fadeInNext = true
        guard !self.isMuted || self.liveVoiceEnabled else { return }
        if !engine.isRunning {
          try? engine.start()
          if !self.isMuted { self.playerNode?.play() }
          self.liveAiPlayerNode?.play()
        }
      }
    }

    do {
      try engine.start()
      if !isMuted { playerNode.play() }
      aiNode.play()
      self.engine = engine
      self.playerNode = playerNode
      self.liveAiPlayerNode = aiNode
      self.liveMicSinkNode = sinkNode
      self.engineHasLiveVoice = wantLiveVoice
      return true
    } catch {
      if let observer = configObserver {
        NotificationCenter.default.removeObserver(observer)
        configObserver = nil
      }
      if let sinkNode { engine.detach(sinkNode) }
      engine.detach(aiNode)
      engine.detach(playerNode)
      return false
    }
  }

  private func teardownEngine() {
    duckRestoreWork?.cancel()
    duckRestoreWork = nil
    desktopDucked = false
    if let observer = configObserver {
      NotificationCenter.default.removeObserver(observer)
      configObserver = nil
    }
    playerNode?.stop()
    liveAiPlayerNode?.stop()
    engine?.stop()
    if let engine {
      if let sinkNode = liveMicSinkNode { engine.detach(sinkNode) }
      if let aiNode = liveAiPlayerNode { engine.detach(aiNode) }
      if let playerNode { engine.detach(playerNode) }
    }
    liveMicSinkNode = nil
    liveAiPlayerNode = nil
    playerNode = nil
    engine = nil
    engineHasLiveVoice = false
  }

  private func flushPlayback() {
    pendingLock.lock()
    playbackGeneration &+= 1
    pendingBuffers = 0
    pendingLock.unlock()
    lastScheduledAtMs = nil
    playerNode?.stop()
    if !stopped, !isMuted, engine?.isRunning == true {
      playerNode?.play()
    }
  }

  private func stopSync() {
    pendingLock.lock()
    let alreadyStopped = stopped
    stopped = true
    playbackGeneration &+= 1
    pendingBuffers = 0
    liveAiGeneration &+= 1
    liveAiPendingBuffers = 0
    pendingLock.unlock()
    guard !alreadyStopped else { return }

    liveVoiceEnabled = false
    liveVoiceTransmitting = false
    liveMicEncoder?.onPacket = nil
    liveMicEncoder = nil
    teardownEngine()
    opusDecoder = nil
    opusMonoDecoder = nil
  }
}
