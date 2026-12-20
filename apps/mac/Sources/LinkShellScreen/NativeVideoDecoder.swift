import CoreMedia
import CoreVideo
import Foundation
import VideoToolbox

/// Pure Apple VideoToolbox hardware decoder (ZERO WebRTC dependency!) that runs directly
/// in-process inside `LinkShellNative.node` / Electron and decodes H.264, HEVC 4:2:0, and
/// HEVC Main44410 (crisp 4:4:4 desktop text) straight into Metal-compatible IOSurface `CVPixelBuffer`s.
public final class NativeVideoDecoder {
  private static let cachedHardware444: Bool = probeStatic444Decode()
  private static let warmOnce: Void = {
    DispatchQueue.global(qos: .userInitiated).async {
      _ = cachedHardware444
    }
  }()

  /// Starts the one-time VideoToolbox HEVC 4:4:4 capability probe asynchronously so
  /// `NativeDirectReceiver.acceptNativeOffer` never stalls on first connect.
  public static func warmCapabilities() {
    _ = warmOnce
  }

  public static var supportsHardware444: Bool { cachedHardware444 }
  public static var supportsHardwareHevc: Bool { VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC) }
  public static var supportsHardwareH264: Bool { VTIsHardwareDecodeSupported(kCMVideoCodecType_H264) }

  /// Reports the true decoded chroma subsampling directly from VideoToolbox's output `CVPixelBuffer`
  /// so telemetry never advertises 4:4:4 when hardware decoded to 4:2:0.
  public static func decodedChroma(of pixelBuffer: CVPixelBuffer) -> NativeChromaMode {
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

  public enum DecodeResult {
    /// Hardware decode produced an IOSurface-backed `DesktopScreenFrame` (`decode_ok = 1`).
    case decoded(DesktopScreenFrame)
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
  public private(set) var sessionCreateCount = 0
  public private(set) var lastDecodedPixelFormat: OSType = 0
  public private(set) var lastDecodedChroma: NativeChromaMode = .yuv420
  public var isAwaitingRecovery: Bool { needsKey }
  public var requiresTrueKeyframe: Bool { recoveryRequiresTrueKey }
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
    lastDecodedFrameId = nil
    consecutiveKeyFailures = 0
  }

  /// Marks that subsequent regular delta frames must be skipped until an IDR or LTR-refresh frame
  /// arrives, WITHOUT invalidating the active `VTDecompressionSession` (preserving DPB & LTR frames).
  /// Preserves an existing `recoveryRequiresTrueKey` latch if a prior VT hardware failure demanded an IDR.
  public func markNeedsRecovery() {
    needsKey = true
    if session == nil {
      recoveryRequiresTrueKey = true
    }
  }

  /// Decodes a single Annex-B access unit synchronously into an IOSurface-backed `DesktopScreenFrame`.
  /// Returns `(frame, ok)` for legacy callers; prefer `decodeResult(...)` to distinguish
  /// LTR-preserving soft discontinuities (`decode_ok = 2`) from hard VT errors (`decode_ok = 0`).
  public func decode(
    annexB data: Data,
    codec nextCodec: NativeVideoCodec,
    chroma nextChroma: NativeChromaMode,
    isLtrRefresh: Bool = false,
    frameId: UInt32? = nil,
    refFrameId: UInt32? = nil
  ) -> (frame: DesktopScreenFrame?, ok: Bool) {
    switch decodeResult(
      annexB: data,
      codec: nextCodec,
      chroma: nextChroma,
      isLtrRefresh: isLtrRefresh,
      frameId: frameId,
      refFrameId: refFrameId
    ) {
    case .decoded(let frame):
      return (frame, true)
    case .parameterSetsOnly:
      return (nil, true)
    case .discontinuity, .error:
      return (nil, false)
    }
  }

  /// Decodes a single Annex-B access unit synchronously and classifies non-picture outcomes so
  /// callers can report `decode_ok = 2` (`RECOVERY_EXPIRED`, preserving LTR) for continuity gaps
  /// while reserving `decode_ok = 0` (`RECOVERY_DECODE_ERR`) strictly for cold-start, parameter-set,
  /// or actual `VTDecompressionSession` failures.
  ///
  /// When `isLtrRefresh` is true and an active `VTDecompressionSession` is already alive with its
  /// DPB intact, the frame is allowed through even while `needsKey == true`, enabling non-IDR LTR
  /// recovery after dropped or shed delta frames.
  public func decodeResult(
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
    // Cold start or invalidated session strictly requires a keyframe with parameter sets;
    // when the VT session & DPB are still alive, allow LTR-refresh frames through recovery gating.
    if session == nil {
      guard hasKey else { return .error }
    } else if !hasKey && !isLtrRefresh {
      if needsKey {
        return recoveryRequiresTrueKey ? .error : .discontinuity
      }
      // Never feed an orphaned delta across a missing predecessor gap into AppleAVD: feeding an
      // orphaned delta causes `-12909` which locks the hardware decoder until an IDR, breaking
      // non-IDR LTR-refresh recovery. Prefer explicit `refFrameId` when supplied so valid
      // non-consecutive references never false-trigger recovery; fall back to `frameId` continuity.
      if let lastId = lastDecodedFrameId {
        if let refFrameId, refFrameId > 0 {
          if refFrameId != lastId {
            needsKey = true
            recoveryRequiresTrueKey = false
            return .discontinuity
          }
        } else if let frameId, frameId > 0 {
          let expectedNext: UInt32 = lastId == UInt32.max ? 1 : (lastId &+ 1)
          if frameId != expectedNext {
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
      let sessionFatal = status == kVTInvalidSessionErr
        || callbackStatus == kVTInvalidSessionErr
        || status == kVTVideoDecoderMalfunctionErr
        || callbackStatus == kVTVideoDecoderMalfunctionErr
        || status == kVTVideoDecoderNotAvailableNowErr
        || callbackStatus == kVTVideoDecoderNotAvailableNowErr
      if hasKey {
        consecutiveKeyFailures += 1
        invalidate()
      } else if isLtrRefresh || sessionFatal {
        // Failed LTR-refresh means DPB reference is missing/corrupt; fatal VT errors occur on
        // GPU switch or sleep-wake — tear down cleanly so the next IDR rebuilds the session.
        invalidate()
      } else {
        // Preserve VTDecompressionSession across transient delta errors while demanding a true IDR
        // because AppleAVD may lock its slice parser after a corrupt bitstream until IDR.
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
    let w = CVPixelBufferGetWidth(pixelBuffer)
    let h = CVPixelBufferGetHeight(pixelBuffer)
    let frame = DesktopScreenFrame(
      buffer: pixelBuffer,
      width: w,
      height: h,
      rotation: 0,
      crop: CGRect(x: 0, y: 0, width: w, height: h)
    )
    return .decoded(frame)
  }

  public var hasTerminalFailure: Bool {
    consecutiveKeyFailures >= 3
  }

  private func makeSession(_ format: CMVideoFormatDescription) -> Bool {
    if let override = makeSessionOverride {
      return override(format)
    }
    let spec: [CFString: Any] = [kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: true]
    // For 10-bit HEVC Main44410 streams, prefer native 10-bit 4:4:4 biplanar (`x444`) first to avoid
    // 10->8 bit truncation, then 8-bit `444v`, `32BGRA`, and finally NV12 if the driver declines.
    let preferredFormats: [OSType] = chroma == .yuv444
      ? [
          kCVPixelFormatType_444YpCbCr10BiPlanarVideoRange,
          kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange,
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
          sessionCreateCount += 1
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
    recoveryRequiresTrueKey = true
    lastDecodedFrameId = nil
  }

  // Pre-baked minimal 16x16 HEVC Main44410 (chroma_format_idc=3, 10-bit) IDR bitstream
  // so 4:4:4 hardware decode probing tests `VTDecompressionSession` ONLY (zero encoder requirement,
  // works on Macs with HW 4:4:4 decode but without HW 4:4:4 encode, and completes in milliseconds).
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

  /// Probes whether this Mac's hardware VideoToolbox decoder supports true HEVC Main44410 decode
  /// into full-resolution 4:4:4 biplanar Metal IOSurfaces (`x444` / `444v`) using a static 16x16
  /// IDR bitstream against `VTDecompressionSession` ONLY (never creates a `VTCompressionSession`).
  public static func probeStatic444Decode() -> Bool {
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

    let decSpec: [CFString: Any] = [kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: true]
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
        allocator: nil, formatDescription: fd, decoderSpecification: decSpec as CFDictionary,
        imageBufferAttributes: decAttrs as CFDictionary, outputCallback: nil, decompressionSessionOut: &dec
      ) == noErr, let dec else { continue }
      defer { VTDecompressionSessionInvalidate(dec) }

      var hwVal: Unmanaged<CFTypeRef>?
      guard VTSessionCopyProperty(
        dec, key: kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,
        allocator: nil, valueOut: &hwVal
      ) == noErr, (hwVal?.takeRetainedValue() as? Bool) == true else { continue }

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
