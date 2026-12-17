import CoreMedia
import CoreVideo
import Foundation
import VideoToolbox

/// Pure Apple VideoToolbox hardware decoder (ZERO WebRTC dependency!) that runs directly
/// in-process inside `LinkShellNative.node` / Electron and decodes H.264, HEVC 4:2:0, and
/// HEVC Main44410 (crisp 4:4:4 desktop text) straight into Metal-compatible IOSurface `CVPixelBuffer`s.
public final class NativeVideoDecoder {
  private static let cachedHardware444: Bool = probeHardware444Decode()
  private static let warmOnce: Void = {
    DispatchQueue.global(qos: .userInitiated).async {
      _ = cachedHardware444
    }
  }()

  /// Starts the one-time VideoToolbox HEVC 4:4:4 capability probe asynchronously so
  /// `NativeDirectReceiver.acceptNativeOffer` never stalls ~500 ms on first connect.
  public static func warmCapabilities() {
    _ = warmOnce
  }

  public static var supportsHardware444: Bool { cachedHardware444 }
  public static var supportsHardwareHevc: Bool { VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC) }
  public static var supportsHardwareH264: Bool { VTIsHardwareDecodeSupported(kCMVideoCodecType_H264) }

  private var codec: NativeVideoCodec = .h264
  private var chroma: NativeChromaMode = .yuv420
  private var parameters: [UInt8: Data] = [:]
  private var pendingParameters: [UInt8: Data] = [:]
  private var format: CMVideoFormatDescription?
  private var session: VTDecompressionSession?
  private var needsKey = true
  private var consecutiveKeyFailures = 0
  internal var makeSessionOverride: ((CMVideoFormatDescription) -> Bool)?

  public init() {}

  deinit {
    invalidate()
  }

  public func reset() {
    invalidate()
    format = nil
    parameters.removeAll()
    pendingParameters.removeAll()
    consecutiveKeyFailures = 0
  }

  /// Decodes a single Annex-B access unit synchronously into an IOSurface-backed `DesktopScreenFrame`.
  /// Returns `(frame, ok)` — callers immediately pass `ok` to `NativeTransportSession.notifyFrameDecoded`
  /// to drive the ACK-based LTR recovery loop.
  public func decode(
    annexB data: Data,
    codec nextCodec: NativeVideoCodec,
    chroma nextChroma: NativeChromaMode
  ) -> (frame: DesktopScreenFrame?, ok: Bool) {
    if nextCodec != codec || nextChroma != chroma {
      reset()
      codec = nextCodec
      chroma = nextChroma
    }

    var parsedParameters: [UInt8: Data] = [:]
    var payloadRanges: [Range<Int>] = []
    var payloadLength = 0
    var hasPicture = false
    var hasKey = false

    let paramKinds: [UInt8] = codec == .h264 ? [7, 8] : [32, 33, 34]
    data.withUnsafeBytes { bytes in
      let ranges = Self.unitRanges(in: bytes)
      payloadRanges.reserveCapacity(ranges.count)
      for range in ranges {
        guard let kind = Self.nalKind(of: bytes, range: range, codec: codec) else { continue }
        if paramKinds.contains(kind) {
          parsedParameters[kind] = Data(bytes[range])
        } else if !Self.isDelimiter(kind, codec: codec), range.count <= UInt32.max {
          payloadRanges.append(range)
          payloadLength += 4 + range.count
          hasPicture = hasPicture || Self.isPicture(kind, codec: codec)
          hasKey = hasKey || Self.isKey(kind, codec: codec)
        }
      }
    }

    pendingParameters.merge(parsedParameters) { _, newest in newest }
    guard hasPicture else { return (nil, !parsedParameters.isEmpty) }
    if needsKey && !hasKey { return (nil, false) }

    if hasKey {
      let candidate = parameters.merging(pendingParameters) { _, newest in newest }
      guard paramKinds.allSatisfy({ candidate[$0] != nil }) else { return (nil, false) }
      if format == nil || candidate != parameters {
        let sets = paramKinds.compactMap { candidate[$0] }
        guard let made = Self.formatDescription(sets, codec: codec) else {
          consecutiveKeyFailures += 1
          invalidate()
          return (nil, false)
        }
        invalidate()
        format = made
        parameters = candidate
      }
      pendingParameters.removeAll()
    } else if !pendingParameters.isEmpty,
              pendingParameters.contains(where: { parameters[$0.key] != $0.value }) {
      needsKey = true
      return (nil, false)
    }

    guard let described = format else { return (nil, false) }
    if session == nil, !makeSession(described) {
      if hasKey {
        consecutiveKeyFailures += 1
      }
      invalidate()
      return (nil, false)
    }
    guard let session,
          let sample = Self.sample(from: data, ranges: payloadRanges, totalLength: payloadLength, format: described) else {
      return (nil, false)
    }

    var decodedBuffer: CVPixelBuffer?
    var callbackStatus: OSStatus = noErr
    // Synchronous decode: completes on this thread before returning (zero internal VT frame FIFO).
    let status = VTDecompressionSessionDecodeFrame(
      session,
      sampleBuffer: sample,
      flags: [],
      infoFlagsOut: nil
    ) { status, flags, buffer, _, _ in
      callbackStatus = status
      guard status == noErr, !flags.contains(.frameDropped), let buffer else { return }
      decodedBuffer = buffer
    }

    guard status == noErr, callbackStatus == noErr, let pixelBuffer = decodedBuffer else {
      if hasKey {
        consecutiveKeyFailures += 1
      }
      invalidate()
      return (nil, false)
    }

    needsKey = false
    consecutiveKeyFailures = 0
    let w = CVPixelBufferGetWidth(pixelBuffer)
    let h = CVPixelBufferGetHeight(pixelBuffer)
    let frame = DesktopScreenFrame(
      buffer: pixelBuffer,
      width: w,
      height: h,
      rotation: 0,
      crop: CGRect(x: 0, y: 0, width: w, height: h)
    )
    return (frame, true)
  }

  public var hasTerminalFailure: Bool {
    consecutiveKeyFailures >= 3
  }

  private func makeSession(_ format: CMVideoFormatDescription) -> Bool {
    if let override = makeSessionOverride {
      return override(format)
    }
    let spec: [CFString: Any] = [kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: true]
    // For 4:4:4 streams, request hardware 4:4:4 biplanar (`444v` 8-bit, proven 2.16ms on Apple Silicon,
    // falling back cleanly to 10-bit `x444` or `32BGRA`, and finally NV12 if driver declines).
    let preferredFormats: [OSType] = chroma == .yuv444
      ? [
          kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange,
          kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange,
          kCVPixelFormatType_32BGRA,
          kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        ]
      : [kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]

    for pixFmt in preferredFormats {
      let attrs: [CFString: Any] = [
        kCVPixelBufferPixelFormatTypeKey: pixFmt,
        kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any],
        kCVPixelBufferMetalCompatibilityKey: true,
      ]
      var made: VTDecompressionSession?
      let status = VTDecompressionSessionCreate(
        allocator: nil,
        formatDescription: format,
        decoderSpecification: spec as CFDictionary,
        imageBufferAttributes: attrs as CFDictionary,
        outputCallback: nil,
        decompressionSessionOut: &made
      )
      if status == noErr, let made {
        var hwVal: Unmanaged<CFTypeRef>?
        let hwSt = VTSessionCopyProperty(
          made,
          key: kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,
          allocator: nil,
          valueOut: &hwVal
        )
        if hwSt == noErr, (hwVal?.takeRetainedValue() as? Bool) == true {
          VTSessionSetProperty(made, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
          VTSessionSetProperty(made, key: kVTDecompressionPropertyKey_MaximizePowerEfficiency, value: kCFBooleanFalse)
          session = made
          return true
        }
        VTDecompressionSessionInvalidate(made)
      }
    }
    return false
  }

  private func invalidate() {
    if let session { VTDecompressionSessionInvalidate(session) }
    session = nil
    needsKey = true
  }

  /// Dynamically probes whether this Mac's hardware VideoToolbox supports true HEVC Main44410
  /// hardware decode into full-resolution 4:4:4 biplanar IOSurfaces (`444v` / `x444`).
  private static func probeHardware444Decode() -> Bool {
    guard VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC) else { return false }
    var enc: VTCompressionSession?
    let encSpec: [CFString: Any] = [
      kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true,
      kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true,
    ]
    guard VTCompressionSessionCreate(
      allocator: nil, width: 128, height: 128, codecType: kCMVideoCodecType_HEVC,
      encoderSpecification: encSpec as CFDictionary, imageBufferAttributes: nil,
      compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &enc
    ) == noErr, let enc else { return false }
    defer { VTCompressionSessionInvalidate(enc) }
    guard VTSessionSetProperty(enc, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue) == noErr,
          VTSessionSetProperty(enc, key: kVTCompressionPropertyKey_ProfileLevel, value: "HEVC_Main44410_AutoLevel" as CFString) == noErr,
          VTSessionSetProperty(enc, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse) == noErr,
          VTCompressionSessionPrepareToEncodeFrames(enc) == noErr else { return false }

    var pb: CVPixelBuffer?
    guard CVPixelBufferCreate(
      nil, 128, 128, kCVPixelFormatType_32BGRA,
      [kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any]] as CFDictionary, &pb
    ) == kCVReturnSuccess, let pb else { return false }

    var sample: CMSampleBuffer?
    _ = VTCompressionSessionEncodeFrame(
      enc, imageBuffer: pb, presentationTimeStamp: CMTime(value: 0, timescale: 60),
      duration: .invalid, frameProperties: [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary,
      infoFlagsOut: nil
    ) { st, _, sb in
      if st == noErr { sample = sb }
    }
    VTCompressionSessionCompleteFrames(enc, untilPresentationTimeStamp: .invalid)
    guard let sample, let fd = CMSampleBufferGetFormatDescription(sample),
          let ext = CMFormatDescriptionGetExtensions(fd) as? [String: Any],
          let atoms = ext["SampleDescriptionExtensionAtoms"] as? [String: Data],
          let hvcc = atoms["hvcC"], hvcc.count >= 22,
          (hvcc[16] & 0x03) == 3 else { // Must actually be chroma_format_idc == 3 (4:4:4)!
      return false
    }

    var dec: VTDecompressionSession?
    let decSpec: [CFString: Any] = [kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: true]
    let decAttrs: [CFString: Any] = [
      kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange,
      kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any],
      kCVPixelBufferMetalCompatibilityKey: true,
    ]
    guard VTDecompressionSessionCreate(
      allocator: nil, formatDescription: fd, decoderSpecification: decSpec as CFDictionary,
      imageBufferAttributes: decAttrs as CFDictionary, outputCallback: nil, decompressionSessionOut: &dec
    ) == noErr, let dec else { return false }
    defer { VTDecompressionSessionInvalidate(dec) }
    var hwVal: Unmanaged<CFTypeRef>?
    guard VTSessionCopyProperty(
      dec, key: kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,
      allocator: nil, valueOut: &hwVal
    ) == noErr, (hwVal?.takeRetainedValue() as? Bool) == true else { return false }
    var ok = false
    let st = VTDecompressionSessionDecodeFrame(dec, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { s, _, img, _, _ in
      if s == noErr, let img, CVPixelBufferGetPlaneCount(img) == 2,
         CVPixelBufferGetWidthOfPlane(img, 0) == CVPixelBufferGetWidthOfPlane(img, 1) {
        ok = true
      }
    }
    return st == noErr && ok
  }

  private static func nalKind(of bytes: UnsafeRawBufferPointer, range: Range<Int>, codec: NativeVideoCodec) -> UInt8? {
    guard !range.isEmpty else { return nil }
    let first = bytes[range.lowerBound]
    guard (first & 0x80) == 0 else { return nil }
    if codec == .h264 { return first & 0x1f }
    guard range.count >= 2, (bytes[range.lowerBound + 1] & 7) != 0 else { return nil }
    return (first >> 1) & 0x3f
  }

  private static func isPicture(_ kind: UInt8, codec: NativeVideoCodec) -> Bool {
    codec == .h264 ? (1...5).contains(kind) : kind <= 31
  }

  private static func isKey(_ kind: UInt8, codec: NativeVideoCodec) -> Bool {
    codec == .h264 ? kind == 5 : (16...21).contains(kind)
  }

  private static func isDelimiter(_ kind: UInt8, codec: NativeVideoCodec) -> Bool {
    kind == (codec == .h264 ? 9 : 35)
  }

  private static func unitRanges(in bytes: UnsafeRawBufferPointer) -> [Range<Int>] {
    guard let base = bytes.baseAddress?.assumingMemoryBound(to: UInt8.self), bytes.count >= 3 else { return [] }
    let count = bytes.count
    var result: [Range<Int>] = []
    result.reserveCapacity(4)
    var index = 0
    var start: Int?
    func append(until limit: Int) {
      guard let start else { return }
      var end = limit
      while end > start, base[end - 1] == 0 { end -= 1 }
      if end > start { result.append(start..<end) }
    }
    while index + 2 < count {
      guard let hit = memchr(base.advanced(by: index), 0, count - index - 2) else { break }
      let pos = UnsafePointer(hit.assumingMemoryBound(to: UInt8.self)) - base
      if base[pos + 1] == 0, base[pos + 2] == 1 {
        append(until: pos)
        index = pos + 3
        start = index
      } else {
        index = pos + 1
      }
    }
    append(until: count)
    return result
  }

  private static func formatDescription(_ sets: [Data], codec: NativeVideoCodec) -> CMVideoFormatDescription? {
    let copies = sets.map { set -> UnsafeMutablePointer<UInt8> in
      let pointer = UnsafeMutablePointer<UInt8>.allocate(capacity: set.count)
      set.copyBytes(to: pointer, count: set.count)
      return pointer
    }
    defer { copies.forEach { $0.deallocate() } }
    let pointers = copies.map { UnsafePointer($0) }
    let sizes = sets.map(\.count)
    var format: CMVideoFormatDescription?
    let status: OSStatus
    if codec == .h264 {
      status = CMVideoFormatDescriptionCreateFromH264ParameterSets(
        allocator: nil, parameterSetCount: sets.count,
        parameterSetPointers: pointers, parameterSetSizes: sizes,
        nalUnitHeaderLength: 4, formatDescriptionOut: &format
      )
    } else {
      status = CMVideoFormatDescriptionCreateFromHEVCParameterSets(
        allocator: nil, parameterSetCount: sets.count,
        parameterSetPointers: pointers, parameterSetSizes: sizes,
        nalUnitHeaderLength: 4, extensions: nil, formatDescriptionOut: &format
      )
    }
    return status == noErr ? format : nil
  }

  private static func sample(from data: Data, ranges: [Range<Int>], totalLength: Int, format: CMVideoFormatDescription) -> CMSampleBuffer? {
    guard totalLength > 0 else { return nil }
    var block: CMBlockBuffer?
    guard CMBlockBufferCreateWithMemoryBlock(
      allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: totalLength,
      blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0,
      dataLength: totalLength, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block
    ) == noErr, let block else { return nil }
    var dstPtr: UnsafeMutablePointer<CChar>?
    var availableLength = 0
    guard CMBlockBufferGetDataPointer(
      block, atOffset: 0, lengthAtOffsetOut: &availableLength, totalLengthOut: nil, dataPointerOut: &dstPtr
    ) == kCMBlockBufferNoErr, let dst = dstPtr, availableLength >= totalLength else { return nil }
    data.withUnsafeBytes { bytes in
      guard let srcBase = bytes.baseAddress else { return }
      var offset = 0
      for range in ranges {
        var lenBE = UInt32(range.count).bigEndian
        memcpy(dst.advanced(by: offset), &lenBE, 4)
        offset += 4
        memcpy(dst.advanced(by: offset), srcBase.advanced(by: range.lowerBound), range.count)
        offset += range.count
      }
    }
    var sample: CMSampleBuffer?
    var size = totalLength
    guard CMSampleBufferCreateReady(
      allocator: kCFAllocatorDefault, dataBuffer: block, formatDescription: format,
      sampleCount: 1, sampleTimingEntryCount: 0, sampleTimingArray: nil,
      sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample
    ) == noErr else { return nil }
    return sample
  }
}
