import CoreMedia
import CoreVideo
import Foundation
import VideoToolbox

/// Pure Apple VideoToolbox hardware decoder for iOS (ZERO WebRTC dependency).
/// Decodes H.264, HEVC 4:2:0, and HEVC Main44410 (crisp 4:4:4 desktop text) straight into
/// Metal-compatible IOSurface `CVPixelBuffer`s with LTR-preserving DPB resilience.
final class NativeVideoDecoderIOS {
  private static let cachedHardware444: Bool = probeStatic444Decode()
  private static let warmOnce: Void = {
    DispatchQueue.global(qos: .userInitiated).async {
      _ = cachedHardware444
    }
  }()

  /// Starts the one-time VideoToolbox HEVC 4:4:4 capability probe asynchronously so the first
  /// native offer acceptance never stalls.
  static func warmCapabilities() {
    _ = warmOnce
  }

  static var supportsHardware444: Bool { cachedHardware444 }
  static var supportsHardwareHevc: Bool { VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC) }
  static var supportsHardwareH264: Bool { VTIsHardwareDecodeSupported(kCMVideoCodecType_H264) }

  /// Reports the true decoded chroma subsampling directly from VideoToolbox's output `CVPixelBuffer`.
  static func decodedChroma(of pixelBuffer: CVPixelBuffer) -> NativeChromaMode {
    let fmt = CVPixelBufferGetPixelFormatType(pixelBuffer)
    switch fmt {
    case kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange,
         kCVPixelFormatType_444YpCbCr10BiPlanarFullRange,
         kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange,
         kCVPixelFormatType_444YpCbCr8BiPlanarFullRange,
         kCVPixelFormatType_32BGRA:
      return .yuv444
    case kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
         kCVPixelFormatType_420YpCbCr8BiPlanarFullRange:
      return .yuv420
    default:
      if CVPixelBufferGetPlaneCount(pixelBuffer) >= 2,
         CVPixelBufferGetWidthOfPlane(pixelBuffer, 0) == CVPixelBufferGetWidthOfPlane(pixelBuffer, 1),
         CVPixelBufferGetHeightOfPlane(pixelBuffer, 0) == CVPixelBufferGetHeightOfPlane(pixelBuffer, 1) {
        return .yuv444
      }
      return .yuv420
    }
  }

  enum DecodeResult {
    /// Hardware decode produced an IOSurface-backed `CVPixelBuffer` (`decode_ok = 1`).
    case decoded(CVPixelBuffer)
    /// Parameter-set-only access unit stored without producing a picture (`decode_ok = 1`).
    case parameterSetsOnly
    /// Non-VT continuity gap or awaiting LTR-preserving recovery with an intact DPB
    /// (`decode_ok = 2` -> `RECOVERY_EXPIRED`, preserving `confirmed_ltr_token`).
    case discontinuity
    /// Cold start (`session == nil`), parameter-set mismatch, malformed AU, or actual
    /// `VTDecompressionSession` decode failure (`decode_ok = 0` -> `RECOVERY_DECODE_ERR`).
    case error
  }

  private var codec: NativeVideoCodec = .h264
  private var chroma: NativeChromaMode = .yuv420
  private var parameters: [UInt8: Data] = [:]
  private var pendingParameters: [UInt8: Data] = [:]
  private var format: CMVideoFormatDescription?
  private var session: VTDecompressionSession?
  private var needsKey = true
  private var recoveryRequiresTrueKey = true
  private var lastDecodedFrameId: UInt32?
  private var consecutiveKeyFailures = 0
  private(set) var lastDecodedPixelFormat: OSType = 0
  private(set) var lastDecodedChroma: NativeChromaMode = .yuv420

  var hasTerminalFailure: Bool {
    consecutiveKeyFailures >= 3
  }

  deinit {
    invalidate()
  }

  func reset() {
    invalidate()
    format = nil
    parameters.removeAll()
    pendingParameters.removeAll()
    lastDecodedFrameId = nil
    consecutiveKeyFailures = 0
  }

  /// Marks that subsequent regular delta frames must be skipped until an IDR or LTR-refresh frame
  /// arrives, WITHOUT invalidating the active `VTDecompressionSession` (preserving DPB & LTR frames).
  func markNeedsRecovery() {
    needsKey = true
    if session == nil {
      recoveryRequiresTrueKey = true
    }
  }

  func decodeResult(
    annexB data: Data,
    codec nextCodec: NativeVideoCodec,
    chroma nextChroma: NativeChromaMode,
    isLtrRefresh: Bool = false,
    frameId: UInt32? = nil,
    refFrameId: UInt32? = nil
  ) -> DecodeResult {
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
    guard hasPicture else { return parsedParameters.isEmpty ? .error : .parameterSetsOnly }

    if session == nil {
      guard hasKey else { return .error }
    } else if !hasKey {
      if needsKey {
        // When a previous decode error or parameter-set mismatch demands a true IDR, reject even
        // non-IDR LTR refresh frames so damaged DPB state cannot cascade.
        if recoveryRequiresTrueKey {
          return .error
        }
        if !isLtrRefresh {
          return .discontinuity
        }
      } else if !isLtrRefresh {
        // Avoid feeding orphaned deltas across missing predecessors into AppleAVD, which would
        // lock the slice parser until an IDR and break non-IDR LTR-refresh recovery.
        if let lastId = lastDecodedFrameId {
          if let refFrameId, refFrameId > 0 {
            if refFrameId != lastId {
              needsKey = true
              recoveryRequiresTrueKey = false
              return .discontinuity
            }
          } else if let frameId, frameId > 0, frameId != lastId &+ 1 {
            needsKey = true
            recoveryRequiresTrueKey = false
            return .discontinuity
          }
        }
      }
    }

    if hasKey {
      let candidate = parameters.merging(pendingParameters) { _, newest in newest }
      guard paramKinds.allSatisfy({ candidate[$0] != nil }) else { return .error }
      if format == nil || candidate != parameters {
        let sets = paramKinds.compactMap { candidate[$0] }
        guard let made = Self.formatDescription(sets, codec: codec) else {
          consecutiveKeyFailures += 1
          invalidate()
          return .error
        }
        invalidate()
        format = made
        parameters = candidate
      }
      pendingParameters.removeAll()
    } else if !pendingParameters.isEmpty,
              pendingParameters.contains(where: { parameters[$0.key] != $0.value }) {
      needsKey = true
      recoveryRequiresTrueKey = true
      return .error
    }

    guard let described = format else { return .error }
    if session == nil, !makeSession(described) {
      if hasKey {
        consecutiveKeyFailures += 1
      }
      invalidate()
      return .error
    }
    guard let session,
          let sample = Self.sample(from: data, ranges: payloadRanges, totalLength: payloadLength, format: described) else {
      return .error
    }

    var decodedBuffer: CVPixelBuffer?
    var callbackStatus: OSStatus = noErr
    // Synchronous decode completes before returning so VideoToolbox never buffers an extra FIFO.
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
      let sessionFatal = status == kVTInvalidSessionErr
        || callbackStatus == kVTInvalidSessionErr
        || status == kVTVideoDecoderMalfunctionErr
        || callbackStatus == kVTVideoDecoderMalfunctionErr
        || status == kVTVideoDecoderNotAvailableNowErr
        || callbackStatus == kVTVideoDecoderNotAvailableNowErr
        || status == kVTFormatDescriptionChangeNotSupportedErr
        || callbackStatus == kVTFormatDescriptionChangeNotSupportedErr
      if hasKey {
        consecutiveKeyFailures += 1
        invalidate()
      } else if isLtrRefresh || sessionFatal {
        invalidate()
      } else {
        // Keep the VT session alive across transient delta errors (avoids 20-50ms rebuild + PLI cascade).
        needsKey = true
        recoveryRequiresTrueKey = true
      }
      return .error
    }

    needsKey = false
    recoveryRequiresTrueKey = false
    consecutiveKeyFailures = 0
    if let frameId, frameId > 0 {
      lastDecodedFrameId = frameId
    }
    lastDecodedPixelFormat = CVPixelBufferGetPixelFormatType(pixelBuffer)
    lastDecodedChroma = Self.decodedChroma(of: pixelBuffer)
    return .decoded(pixelBuffer)
  }

  private func makeSession(_ format: CMVideoFormatDescription) -> Bool {
    // Prefer native 10-bit 4:4:4 biplanar (`x444`) for Main44410 streams to preserve crisp desktop
    // text chroma, falling back to `444v`, `32BGRA`, and NV12 if a device declines 10-bit 4:4:4.
    let preferredFormats: [OSType] = chroma == .yuv444
      ? [
          kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange,
          kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange,
          kCVPixelFormatType_32BGRA,
          kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        ]
      : [kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]

    let spec: CFDictionary?
    #if os(macOS)
    spec = [kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: true] as CFDictionary
    #elseif targetEnvironment(simulator)
    spec = nil
    #else
    if #available(iOS 17.0, *) {
      spec = [kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: true] as CFDictionary
    } else {
      spec = nil
    }
    #endif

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
        decoderSpecification: spec,
        imageBufferAttributes: attrs as CFDictionary,
        outputCallback: nil,
        decompressionSessionOut: &made
      )
      if status == noErr, let made {
        if chroma == .yuv444, !Self.isUsingHardwareDecoder(made) {
          VTDecompressionSessionInvalidate(made)
          continue
        }
        VTSessionSetProperty(made, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        #if os(macOS)
        VTSessionSetProperty(made, key: kVTDecompressionPropertyKey_MaximizePowerEfficiency, value: kCFBooleanFalse)
        #endif
        session = made
        return true
      }
    }
    return false
  }

  private static func isUsingHardwareDecoder(_ session: VTDecompressionSession) -> Bool {
    #if os(macOS)
    var hwVal: Unmanaged<CFTypeRef>?
    let st = VTSessionCopyProperty(
      session,
      key: kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,
      allocator: nil,
      valueOut: &hwVal
    )
    return st == noErr && (hwVal?.takeRetainedValue() as? Bool) == true
    #elseif targetEnvironment(simulator)
    return false
    #else
    guard #available(iOS 17.0, *) else { return false }
    var hwVal: Unmanaged<CFTypeRef>?
    let st = VTSessionCopyProperty(
      session,
      key: kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,
      allocator: nil,
      valueOut: &hwVal
    )
    return st == noErr && (hwVal?.takeRetainedValue() as? Bool) == true
    #endif
  }

  private func invalidate() {
    if let session { VTDecompressionSessionInvalidate(session) }
    session = nil
    needsKey = true
    recoveryRequiresTrueKey = true
    lastDecodedFrameId = nil
  }

  // Minimal 16x16 HEVC Main44410 (chroma_format_idc=3, 10-bit) IDR bitstream probing only
  // `VTDecompressionSession` so capability detection completes in milliseconds with zero encoder.
  private static let static444VPS = Data([
    0x40, 0x01, 0x0c, 0x03, 0xff, 0xff, 0x04, 0x08, 0x00, 0x00, 0x03, 0x00, 0xbe, 0x08, 0x00, 0x00,
    0x03, 0x00, 0x00, 0x3c, 0x00, 0x00, 0x04, 0x30, 0x24,
  ])
  private static let static444SPS = Data([
    0x42, 0x01, 0x03, 0x04, 0x08, 0x00, 0x00, 0x03, 0x00, 0xbe, 0x08, 0x00, 0x00, 0x03, 0x00, 0x00,
    0x3c, 0x00, 0x00, 0x90, 0x02, 0x84, 0x08, 0x38, 0x09, 0x18, 0x31, 0xc4, 0x02, 0x1d, 0xc8, 0xa4,
    0x10, 0x5c, 0xfc, 0x27, 0xa1, 0x7d, 0x43, 0x7a, 0xa1, 0xfd, 0x54, 0x11, 0xea, 0xa8, 0x27, 0xd5,
    0x54, 0x15, 0xea, 0xaa, 0x82, 0xfd, 0x55, 0x54, 0x19, 0xea, 0xaa, 0xa8, 0x37, 0xd5, 0x55, 0x54,
    0x1d, 0xea, 0xaa, 0xaa, 0x83, 0xfd, 0x55, 0x55, 0x54, 0x08, 0x7a, 0xaa, 0xaa, 0xaa, 0x53, 0x70,
    0x20, 0x20, 0x20, 0x3f, 0x84, 0x02, 0x08,
  ])
  private static let static444PPS = Data([
    0x44, 0x01, 0xc0, 0x72, 0xf0, 0x5b, 0x24,
  ])
  private static let static444IDRSliceAVCC = Data([
    0x00, 0x00, 0x00, 0x1f, 0x28, 0x01, 0xaf, 0x06, 0x56, 0x89, 0xd0, 0xfd, 0xd1, 0x9f, 0xbf, 0x2c,
    0x8a, 0x53, 0xe0, 0xc6, 0x93, 0x78, 0xf8, 0x47, 0x1e, 0x70, 0xa4, 0xc8, 0x6d, 0x56, 0x04, 0x7e,
    0x18, 0x01, 0x40,
  ])

  static func probeStatic444Decode() -> Bool {
    let decSpec: CFDictionary
    #if os(macOS)
    decSpec = [kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: true] as CFDictionary
    #elseif targetEnvironment(simulator)
    return false
    #else
    // Hardware-only HEVC Main44410 specification/property requires iOS 17.0+; stay conservatively
    // on 4:2:0 on iOS 16 so non-Pro / older iPhones never fall back to CPU software 4:4:4 decode.
    guard #available(iOS 17.0, *) else { return false }
    decSpec = [kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: true] as CFDictionary
    #endif

    guard VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC),
          let fd = formatDescription([static444VPS, static444SPS, static444PPS], codec: .hevc),
          let ext = CMFormatDescriptionGetExtensions(fd) as? [String: Any],
          let atoms = ext["SampleDescriptionExtensionAtoms"] as? [String: Data],
          let hvcc = atoms["hvcC"], hvcc.count >= 17,
          (hvcc[hvcc.startIndex + 16] & 0x03) == 3 else {
      return false
    }

    let sliceLen = static444IDRSliceAVCC.count
    var block: CMBlockBuffer?
    guard CMBlockBufferCreateWithMemoryBlock(
      allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: sliceLen,
      blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0,
      dataLength: sliceLen, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block
    ) == noErr, let block else { return false }
    let replaced = static444IDRSliceAVCC.withUnsafeBytes { raw -> OSStatus in
      guard let base = raw.baseAddress else { return -1 }
      return CMBlockBufferReplaceDataBytes(with: base, blockBuffer: block, offsetIntoDestination: 0, dataLength: sliceLen)
    }
    guard replaced == kCMBlockBufferNoErr else { return false }
    var sample: CMSampleBuffer?
    var sampleSize = sliceLen
    guard CMSampleBufferCreateReady(
      allocator: kCFAllocatorDefault, dataBuffer: block, formatDescription: fd,
      sampleCount: 1, sampleTimingEntryCount: 0, sampleTimingArray: nil,
      sampleSizeEntryCount: 1, sampleSizeArray: &sampleSize, sampleBufferOut: &sample
    ) == noErr, let sample else { return false }

    let formats: [OSType] = [
      kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange,
      kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange,
    ]
    for pixFmt in formats {
      var dec: VTDecompressionSession?
      let decAttrs: [CFString: Any] = [
        kCVPixelBufferPixelFormatTypeKey: pixFmt,
        kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any],
        kCVPixelBufferMetalCompatibilityKey: true,
      ]
      guard VTDecompressionSessionCreate(
        allocator: nil, formatDescription: fd, decoderSpecification: decSpec,
        imageBufferAttributes: decAttrs as CFDictionary, outputCallback: nil, decompressionSessionOut: &dec
      ) == noErr, let dec else { continue }
      defer { VTDecompressionSessionInvalidate(dec) }

      guard isUsingHardwareDecoder(dec) else { continue }

      var ok = false
      let st = VTDecompressionSessionDecodeFrame(dec, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { s, _, img, _, _ in
        if s == noErr, let img, decodedChroma(of: img) == .yuv444 {
          ok = true
        }
      }
      if st == noErr && ok {
        return true
      }
    }
    return false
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
