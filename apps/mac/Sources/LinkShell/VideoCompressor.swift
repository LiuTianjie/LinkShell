import CoreMedia
import CoreVideo
import Foundation
import VideoToolbox

/// H.264, or HEVC for a receiver that decodes it (`ScreenEncoderFactory`): one VideoToolbox
/// compression session of one size.
///
/// It is asked for the low-latency rate control first. That mode keeps to the rate from one
/// second to the next, holds no frame back, and encodes a 1080p frame in about 6 ms where the
/// usual mode takes 11 (M3 Max) — what a picture needs to stay live on a path that carries only
/// so much. Where the session can't be made that way (an encoder without the mode), it is made
/// the usual real-time way, with the same settings.
///
/// No frame waits on a later one in either mode: no reordering, no frames held, so what comes
/// out can be decoded and shown as it arrives. The low-latency mode says so in the stream
/// (`max_num_reorder_frames` 0); the usual mode doesn't, so there it is written into the
/// parameter sets on their way out (`SequenceParameters`), and the profile asked for is baseline,
/// which has no reordering for a decoder to wait for even if it doesn't read that.
final class VideoCompressor {
  enum Profile: String {
    /// Constrained Baseline: what every decoder has.
    case baseline
    /// Constrained High: the same picture in fewer bits (CABAC, 8×8 transforms).
    case high
  }

  enum ChromaMode: String, Equatable {
    case yuv420 = "420"
    case yuv444 = "444"
  }

  /// Empirically verified Apple Silicon hardware HEVC 4:4:4 profile level string (`hvcC` profile_idc=4,
  /// chroma_format_idc=3, 10-bit). Note that `"HEVC_Main444_AutoLevel"` silently downgrades to 4:2:0 on macOS.
  static let hevcMain44410ProfileLevel: CFString = "HEVC_Main44410_AutoLevel" as CFString

  private static let hw444ProbeLock = NSLock()
  private static var cachedHardware444: Bool?

  /// Probes once per process whether hardware low-latency HEVC 4:4:4 encoding genuinely outputs
  /// `chroma_format_idc == 3` in the `hvcC` box (never trusts `VTSessionSetProperty == noErr` alone).
  static func supportsHardware444() -> Bool {
    hw444ProbeLock.lock()
    if let cached = cachedHardware444 {
      hw444ProbeLock.unlock()
      return cached
    }
    hw444ProbeLock.unlock()

    let supported = probeHardware444()
    hw444ProbeLock.lock()
    cachedHardware444 = supported
    hw444ProbeLock.unlock()
    return supported
  }

  private static func probeHardware444() -> Bool {
    let spec: [CFString: Any] = [
      kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true,
      kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true,
    ]
    var created: VTCompressionSession?
    guard VTCompressionSessionCreate(
      allocator: nil,
      width: 64,
      height: 64,
      codecType: kCMVideoCodecType_HEVC,
      encoderSpecification: spec as CFDictionary,
      imageBufferAttributes: nil,
      compressedDataAllocator: nil,
      outputCallback: nil,
      refcon: nil,
      compressionSessionOut: &created
    ) == noErr, let session = created else { return false }
    defer { VTCompressionSessionInvalidate(session) }
    guard VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue) == noErr,
          VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse) == noErr,
          VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: hevcMain44410ProfileLevel) == noErr else {
      return false
    }
    VTCompressionSessionPrepareToEncodeFrames(session)

    var pb: CVPixelBuffer?
    let attrs: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
    guard CVPixelBufferCreate(nil, 64, 64, kCVPixelFormatType_32BGRA, attrs as CFDictionary, &pb) == kCVReturnSuccess,
          let pixelBuffer = pb else { return false }

    var verified444 = false
    let pts = CMTime(value: 0, timescale: 60)
    let status = VTCompressionSessionEncodeFrame(
      session,
      imageBuffer: pixelBuffer,
      presentationTimeStamp: pts,
      duration: .invalid,
      frameProperties: [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary,
      infoFlagsOut: nil
    ) { encodeStatus, _, sample in
      guard encodeStatus == noErr, let sample,
            let fmt = CMSampleBufferGetFormatDescription(sample),
            let exts = CMFormatDescriptionGetExtensions(fmt) as? [CFString: Any],
            let atoms = exts[kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms] as? [String: Any],
            let hvcc = atoms["hvcC"] as? Data,
            hvcc.count >= 17 else { return }
      // ISO/IEC 14496-15 HEVCDecoderConfigurationRecord byte 16 low 2 bits = chromaFormat (3 == 4:4:4).
      let chromaIdc = hvcc[hvcc.startIndex + 16] & 0x03
      verified444 = (chromaIdc == 3)
    }
    guard status == noErr else { return false }
    VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: pts)
    return verified444
  }

  struct Setup {
    var width: Int
    var height: Int
    var fps: Int
    /// Bits a second, on average.
    var bitrate: Int
    /// Bits in any one second, at most; nil leaves it to the average.
    var ceiling: Int?
    /// Nil: High from the low-latency encoder, baseline from the usual one.
    var profile: Profile?
    /// Ask for the low-latency rate control (off to be as on a Mac without it: `--no-low-latency`).
    var lowLatency = true
    /// Wired to native UDP LTR recovery (`NativeScreenSender`) and the media laboratory.
    var longTermReferences = false
    /// HEVC only in the low-latency mode: the usual one reorders unless told otherwise, and
    /// its parameter sets aren't rewritten to say it doesn't (`SequenceParameters` is H.264's).
    var codec: CMVideoCodecType = kCMVideoCodecType_H264
    /// Crisp-text 4:4:4 chroma subsampling (HEVC Main44410 hardware path; falls back to 4:2:0 cleanly).
    var chroma: ChromaMode = .yuv420
    /// Ask the encoder to be quick before it is thorough (`PrioritizeEncodingSpeedOverQuality`).
    var speedFirst = false
    /// Tag the compressed bitstream with `kCVImageBufferTransferFunction_sRGB` (with BT.709 primaries
    /// and YCbCr matrix) so sRGB ScreenCaptureKit captures avoid a lossy sRGB→BT.709 transfer warp
    /// on encode and render 1:1 in Metal sRGB layers. Automatically active for 4:4:4 (`32BGRA`).
    var srgbTransfer = false
  }

  struct Failure: Error, CustomStringConvertible {
    let what: String
    let status: OSStatus
    var description: String { "\(what) (\(status))" }
  }

  struct Frame {
    let sample: CMSampleBuffer
    let key: Bool
    /// 0 the finest, 51 the coarsest; nil when it couldn't be read.
    let quantizer: Int?
    var referenceToken: UInt64? = nil
    /// True only when VideoToolbox genuinely emitted a non-IDR LTR refresh frame anchored on a
    /// verified acknowledged LTR token from this compression session's current GOP.
    var ltrRefresh: Bool = false
    /// The encoder's stream doesn't say that frames come in the order they are shown.
    fileprivate let silentOnOrder: Bool

    /// The frame as a decoder off this Mac wants it (`AnnexB`), after `reserved` bytes left
    /// for the caller's own header.
    func accessUnit(reserved: Int = 0) -> Data? {
      guard let format = CMSampleBufferGetFormatDescription(sample),
            [kCMVideoCodecType_H264, kCMVideoCodecType_HEVC].contains(CMFormatDescriptionGetMediaSubType(format)) else { return nil }
      return AnnexB.accessUnit(sample, key: key, reserved: reserved, statingNoReordering: silentOnOrder)
    }
  }

  /// "low-latency" or "real-time": the rate control the session got.
  let mode: String
  let profile: Profile
  let hardware: Bool
  let longTermReferences: Bool
  let actualChroma: ChromaMode
  let srgbTransfer: Bool
  let width: Int
  let height: Int

  /// How large the next key frames may be; nil leaves it to the encoder.
  ///
  /// The encoder gives a key frame a quantizer of its own choosing — by the rate set, not by
  /// what the rate has room for just then. In the low-latency mode a 854×480 key frame of a page
  /// of text at 260 kbit/s came out at 48 KB, a second and a half of the rate, and the frames
  /// after it were starved to pay for it, or dropped. So a key frame is held to a quantizer no
  /// finer than the last one's size says the budget needs; and where the budget has room and the
  /// plan allows (`finest`), to one finer than the encoder would choose. Each key frame corrects
  /// the guess for the next.
  struct KeyPlan {
    /// Bytes.
    var budget: Int
    /// Nil: no finer than the encoder's own choice. Otherwise as fine as this, budget allowing:
    /// for a key frame that is all there is to send, of a screen that is still.
    var finest: Int?
  }

  var keyPlan: KeyPlan? {
    get { state.withLock { $0.keyPlan } }
    set { state.withLock { $0.keyPlan = newValue } }
  }

  private struct State {
    var keyPlan: KeyPlan?
    /// The last key frame: what the next one's quantizer is worked out from.
    var lastKey: (quantizer: Int, bytes: Int)?
    /// A key frame or refinement frame is on its way with its quantizer held: let go before the next
    /// frame once in-flight held frames complete (non-blocking — never stalls on CompleteFrames).
    var holding = false
    var qpHoldActive = false
    var qpHoldInFlight = 0
    /// The one quantizer it is held to, where that is how its quantizer is known (HEVC).
    var heldTo: Int?
    /// The size of the last key frame whose quantizer is not known (HEVC, not held).
    var freeKeyBytes: Int?
    /// LTR tokens emitted by THIS compression session in the current GOP, and whether the receiver
    /// has acknowledged at least one of them (required before `ForceLTRRefresh` can emit a valid LTR-P).
    var issuedLtrTokens: Set<UInt64> = []
    var issuedLtrOrder: [UInt64] = []
    var ackedLtrInCurrentGop = false
    var reader = SliceQuantizer()
  }

  private let session: VTCompressionSession
  private let codec: CMVideoCodecType
  private let state = Locked(State())

  /// Quantizer steps that take a key frame of screen content to 1/e of its size: measured on
  /// a page of text, 19 from 22 to 28, 16 from 34 to 40 and 10 from 40 to 46. The lowest: a guess
  /// that falls short is corrected by the next key frame, one that overshoots costs sharpness.
  private static let stepsPerFold = 12.0
  /// No key frame is asked to be coarser than this: keeps code and UI text legible even during recovery.
  private static let coarsestKey = 36
  /// HEVC's quantizer isn't read from the stream (`SliceQuantizer` is H.264's), so a planned key
  /// frame is held to one quantizer exactly, which is then known; none is asked to be finer
  /// than text needs to be crisp. The session's first key frame is the encoder's own: held to a
  /// guess (32 was tried) it came out larger than the encoder would have made it, and the rate
  /// control dropped the next second of frames to pay for it.
  private static let finestHeldKey = 24

  init(_ setup: Setup) throws {
    var made: (session: VTCompressionSession, lowLatency: Bool, profile: Profile, chroma: ChromaMode)?
    var failure = Failure(what: "no encoder", status: kVTCouldNotFindVideoEncoderErr)
    let modes = setup.codec == kCMVideoCodecType_H264 ? (setup.lowLatency ? [true, false] : [false]) : [setup.lowLatency]
    let want444 = setup.codec == kCMVideoCodecType_HEVC && setup.chroma == .yuv444 && VideoCompressor.supportsHardware444()
    let chromas: [ChromaMode] = want444 ? [.yuv444, .yuv420] : [.yuv420]
    outer: for lowLatency in modes {
      let profile = setup.profile ?? (lowLatency ? .high : .baseline)
      for chroma in chromas {
        do {
          made = (try VideoCompressor.session(setup, lowLatency: lowLatency, profile: profile, chroma: chroma), lowLatency, profile, chroma)
          break outer
        } catch let error as Failure {
          failure = error
        }
      }
    }
    guard let made else { throw failure }
    session = made.session
    mode = made.lowLatency ? "low-latency" : "real-time"
    profile = made.profile
    actualChroma = made.chroma
    srgbTransfer = made.chroma == .yuv444 || setup.srgbTransfer
    width = setup.width
    height = setup.height
    codec = setup.codec
    longTermReferences = setup.longTermReferences && made.lowLatency
      && VTSessionSetProperty(session, key: kVTCompressionPropertyKey_EnableLTR, value: kCFBooleanTrue) == noErr
    // The low-latency encoder is the hardware's and doesn't answer the question.
    hardware = made.lowLatency || (VideoCompressor.copy(kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, of: session) as? Bool ?? false)
    setRates(bitrate: setup.bitrate, ceiling: setup.ceiling, fps: setup.fps)
    VTCompressionSessionPrepareToEncodeFrames(session)
  }

  deinit {
    VTCompressionSessionInvalidate(session)
  }

  private static func session(_ setup: Setup, lowLatency: Bool, profile: Profile, chroma: ChromaMode) throws -> VTCompressionSession {
    // Low-latency rate control is the hardware's. Otherwise the hardware is asked for and the
    // system's own encoder taken where there is none: a picture is worth more than none.
    var specification: [CFString: Any] = lowLatency
      ? [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true]
      : [kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: true]
    if chroma == .yuv444 {
      specification[kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder] = true
    }
    var created: VTCompressionSession?
    let status = VTCompressionSessionCreate(
      allocator: nil,
      width: Int32(setup.width),
      height: Int32(setup.height),
      codecType: setup.codec,
      encoderSpecification: specification as CFDictionary,
      imageBufferAttributes: nil,
      compressedDataAllocator: nil,
      outputCallback: nil,
      refcon: nil,
      compressionSessionOut: &created
    )
    guard status == noErr, let session = created else { throw Failure(what: "the \(lowLatency ? "low-latency " : "")encoder could not be made", status: status) }

    // What the picture can't do without: a session that refuses one is of no use, and the next
    // way of making one is tried.
    let profileLevel: CFString
    if setup.codec == kCMVideoCodecType_HEVC {
      profileLevel = chroma == .yuv444 ? VideoCompressor.hevcMain44410ProfileLevel : kVTProfileLevel_HEVC_Main_AutoLevel
    } else {
      profileLevel = profile == .high ? kVTProfileLevel_H264_ConstrainedHigh_AutoLevel : kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel
    }
    let required: [(CFString, Any)] = [
      (kVTCompressionPropertyKey_RealTime, true),
      (kVTCompressionPropertyKey_ProfileLevel, profileLevel),
      (kVTCompressionPropertyKey_AllowFrameReordering, false),
    ]
    for (key, value) in required {
      let status = VTSessionSetProperty(session, key: key, value: value as CFTypeRef)
      guard status == noErr else {
        VTCompressionSessionInvalidate(session)
        throw Failure(what: "the encoder did not take \(key)", status: status)
      }
    }
    // What an encoder may not know, and does right by default where it doesn't. (macOS 26's
    // hardware H.264 encoders refuse MaxFrameDelayCount in both modes, and hold nothing back.)
    // Native sRGB screen capture (and all 4:4:4 BGRA capture) tags `IEC_sRGB` transfer with BT.709
    // primaries & YCbCr matrix so VideoToolbox skips sRGB→BT.709 gamma warping (~8.4 dB fidelity win).
    let transferFunction: CFString = (chroma == .yuv444 || setup.srgbTransfer)
      ? kCVImageBufferTransferFunction_sRGB
      : kCVImageBufferTransferFunction_ITU_R_709_2
    let wished: [(CFString, Any)] = [
      (kVTCompressionPropertyKey_MaxFrameDelayCount, 0),
      // Key frames are made when they are asked for (`encode(key:)`), never by a count.
      (kVTCompressionPropertyKey_MaxKeyFrameInterval, Int(Int32.max)),
      (kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2),
      (kVTCompressionPropertyKey_TransferFunction, transferFunction),
      (kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2),
    ]
    for (key, value) in wished { VTSessionSetProperty(session, key: key, value: value as CFTypeRef) }
    if setup.speedFirst { VTSessionSetProperty(session, key: kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, value: kCFBooleanTrue) }
    return session
  }

  private static func copy(_ key: CFString, of session: VTCompressionSession) -> CFTypeRef? {
    var value: Unmanaged<CFTypeRef>?
    let status = withUnsafeMutablePointer(to: &value) { VTSessionCopyProperty(session, key: key, allocator: nil, valueOut: $0) }
    return status == noErr ? value?.takeRetainedValue() : nil
  }

  /// Takes effect with the next frame; the session and its picture go on.
  func setRates(bitrate: Int, ceiling: Int?, fps: Int) {
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: bitrate as CFNumber)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: fps as CFNumber)
    // Bytes, then the seconds they are counted over.
    if let ceiling { VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: [max(ceiling, bitrate) / 8, 1] as CFArray) }
  }

  /// What the encoder that follows this one knows from the start: how large this one's key
  /// frames came out, taken in proportion to the pictures' sizes.
  func learn(from earlier: VideoCompressor) {
    guard let last = earlier.state.withLock({ $0.lastKey }) else { return }
    let bytes = Int(Double(last.bytes) * Double(width * height) / Double(earlier.width * earlier.height))
    state.withLock { $0.lastKey = (last.quantizer, bytes) }
  }

  /// Whether a keyframe or still-refinement frame is currently inside VideoToolbox with a held
  /// `MinAllowedFrameQP`/`MaxAllowedFrameQP` range. Callers should avoid submitting a normal
  /// P-frame until this returns `false` so P-frame N+1 never inherits the held QP range.
  var hasActiveQpHold: Bool {
    state.withLock { $0.qpHoldInFlight > 0 }
  }

  /// Whether this session has an acknowledged LTR anchor in its current GOP (either already
  /// recorded or supplied in `acknowledged`) so an LTR-P refresh frame is genuinely possible.
  func canLtrRefresh(with acknowledged: [UInt64] = []) -> Bool {
    guard longTermReferences else { return false }
    return state.withLock { state in
      state.ackedLtrInCurrentGop || acknowledged.contains { state.issuedLtrTokens.contains($0) }
    }
  }

  /// Encodes one picture. `done` is called once, on a thread of the encoder's, with the frame
  /// (nil when the encoder dropped it to keep to the rate) or what went wrong. Frames come out
  /// in the order they went in.
  func encode(_ buffer: CVPixelBuffer, at time: CMTime, key: Bool, done: @escaping (Result<Frame?, Failure>) -> Void) {
    encode(buffer, at: time, key: key, refresh: false, acknowledged: [], refine: false, done: done)
  }

  /// Acknowledgements refer to successfully decoded frames of this exact compression session.
  /// A refresh may be a small LTR-P; it is not advertised to ordinary RTP receivers as an IDR.
  /// `refine`: asks VideoToolbox for a single low-QP sharpening P-frame once desktop motion settles.
  func encode(_ buffer: CVPixelBuffer, at time: CMTime, key: Bool, refresh: Bool,
              acknowledged: [UInt64], refine: Bool = false, done: @escaping (Result<Frame?, Failure>) -> Void) {
    // Lazily release any previously held key/refinement QP range once its async VT callback has
    // finished — never call blocking `VTCompressionSessionCompleteFrames` on the encode thread.
    let shouldReleasePriorQp = state.withLock { state -> Bool in
      guard state.qpHoldActive && state.qpHoldInFlight == 0 else { return false }
      state.qpHoldActive = false
      state.holding = false
      state.heldTo = nil
      return true
    }
    if shouldReleasePriorQp {
      VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MinAllowedFrameQP, value: 1 as CFNumber)
      VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP, value: 51 as CFNumber)
    }

    // Validate LTR acknowledgements against tokens actually emitted by this session's current GOP.
    let (validAcked, effectiveKey, effectiveRefresh): ([UInt64], Bool, Bool) = state.withLock { state in
      if key {
        state.issuedLtrTokens.removeAll(keepingCapacity: true)
        state.issuedLtrOrder.removeAll(keepingCapacity: true)
        state.ackedLtrInCurrentGop = false
        return ([], true, false)
      }
      guard longTermReferences else {
        return ([], false, false)
      }
      let matched = acknowledged.filter { state.issuedLtrTokens.contains($0) }
      if !matched.isEmpty {
        state.ackedLtrInCurrentGop = true
      }
      if refresh {
        if state.ackedLtrInCurrentGop {
          return (matched, false, true)
        }
        // No acknowledged LTR anchor exists in this GOP yet: promote to a real IDR instead of
        // risking an unanchored P-frame falsely tagged with `FRAME_FLAG_LTR_REFRESH`.
        state.issuedLtrTokens.removeAll(keepingCapacity: true)
        state.issuedLtrOrder.removeAll(keepingCapacity: true)
        state.ackedLtrInCurrentGop = false
        return ([], true, false)
      }
      return (matched, false, false)
    }

    let heldQuantizer: Bool
    if effectiveKey {
      heldQuantizer = holdKeyQuantizer()
    } else if refine {
      heldQuantizer = holdRefineQuantizer()
    } else {
      heldQuantizer = false
    }

    var properties: [CFString: Any] = [:]
    if effectiveKey { properties[kVTEncodeFrameOptionKey_ForceKeyFrame] = true }
    if longTermReferences {
      if effectiveRefresh { properties[kVTEncodeFrameOptionKey_ForceLTRRefresh] = true }
      if !validAcked.isEmpty { properties[kVTEncodeFrameOptionKey_AcknowledgedLTRTokens] = validAcked.map { NSNumber(value: $0) } }
    }
    let status = VTCompressionSessionEncodeFrame(session, imageBuffer: buffer, presentationTimeStamp: time, duration: .invalid, frameProperties: properties as CFDictionary, infoFlagsOut: nil) { [weak self] status, flags, sample in
      if heldQuantizer {
        self?.state.withLock { state in
          if state.qpHoldInFlight > 0 { state.qpHoldInFlight -= 1 }
        }
      }
      if status != noErr { return done(.failure(Failure(what: "a frame could not be encoded", status: status))) }
      guard let self, let sample, !flags.contains(.frameDropped) else { return done(.success(nil)) }
      let isKey = AnnexB.isKey(sample)
      let attachments = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]])?.first
      let avgQp = (attachments?["EncodedFrameAvgQP" as CFString] as? NSNumber)?.intValue
      let quantizer = (self.codec == kCMVideoCodecType_H264 ? self.state.withLock { $0.reader.quantizer(of: sample) } : nil) ?? avgQp
      if isKey { self.recordKey(quantizer: quantizer, bytes: CMSampleBufferGetTotalSampleSize(sample)) }
      var referenceToken: UInt64?
      if self.longTermReferences {
        let token = (CMGetAttachment(sample, key: kVTSampleAttachmentKey_RequireLTRAcknowledgementToken, attachmentModeOut: nil)
          ?? attachments?[kVTSampleAttachmentKey_RequireLTRAcknowledgementToken] as CFTypeRef?) as? NSNumber
        referenceToken = token?.uint64Value
        self.state.withLock { state in
          if isKey && !effectiveKey {
            // VT promoted a non-keyframe to an IDR; drop pre-IDR tokens before recording the new one.
            state.issuedLtrTokens.removeAll(keepingCapacity: true)
            state.issuedLtrOrder.removeAll(keepingCapacity: true)
            state.ackedLtrInCurrentGop = false
          }
          if let tok = referenceToken {
            if state.issuedLtrTokens.insert(tok).inserted {
              state.issuedLtrOrder.append(tok)
              while state.issuedLtrOrder.count > 64 {
                let oldest = state.issuedLtrOrder.removeFirst()
                state.issuedLtrTokens.remove(oldest)
              }
            }
          }
        }
      }
      // Only mark `ltrRefresh` when VT genuinely ran `ForceLTRRefresh` against a verified
      // acknowledged LTR anchor in this GOP and emitted a non-IDR refresh frame.
      let isLtrRefresh = effectiveRefresh && !isKey && self.longTermReferences
      done(.success(Frame(sample: sample, key: isKey, quantizer: quantizer, referenceToken: referenceToken, ltrRefresh: isLtrRefresh, silentOnOrder: self.mode != "low-latency")))
    }
    if status != noErr {
      if heldQuantizer {
        let releaseNow = state.withLock { state -> Bool in
          if state.qpHoldInFlight > 0 { state.qpHoldInFlight -= 1 }
          guard state.qpHoldInFlight == 0 else { return false }
          state.qpHoldActive = false
          state.holding = false
          state.heldTo = nil
          return true
        }
        if releaseNow {
          VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MinAllowedFrameQP, value: 1 as CFNumber)
          VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP, value: 51 as CFNumber)
        }
      }
      done(.failure(Failure(what: "a frame was not taken by the encoder", status: status)))
    }
  }

  /// Waits for every frame given so far to come out.
  func finish() {
    VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
  }

  // MARK: The size of a key frame

  private func holdKeyQuantizer() -> Bool {
    let exact = codec != kCMVideoCodecType_H264
    let range: ClosedRange<Int>? = state.withLock { state in
      guard state.qpHoldInFlight == 0 else { return nil }
      guard let plan = state.keyPlan, plan.budget > 0 else { return nil }
      if exact {
        var quantizer: Int
        if let last = state.lastKey {
          let steps = VideoCompressor.stepsPerFold * log(Double(max(1, last.bytes)) / Double(plan.budget))
          quantizer = last.quantizer + Int(steps.rounded())
        } else if let free = state.freeKeyBytes, free > plan.budget {
          // Nothing to work a quantizer out from yet, and the encoder's own key frame was over
          // the budget: the coarsest, which is no larger than its own and is then known.
          quantizer = VideoCompressor.coarsestKey
        } else {
          return nil
        }
        quantizer = min(max(quantizer, plan.finest ?? VideoCompressor.finestHeldKey), VideoCompressor.coarsestKey)
        state.holding = true
        state.qpHoldActive = true
        state.qpHoldInFlight += 1
        state.heldTo = quantizer
        return quantizer...quantizer
      }
      guard let last = state.lastKey else { return nil }
      state.holding = true
      state.qpHoldActive = true
      state.qpHoldInFlight += 1
      let steps = VideoCompressor.stepsPerFold * log(Double(last.bytes) / Double(plan.budget))
      let fitting = last.quantizer + Int(steps.rounded())
      // Exactly what fits, where finer than the encoder's choice is allowed; otherwise a floor,
      // which changes nothing when it is below what the encoder would choose.
      if let finest = plan.finest {
        let quantizer = min(max(fitting, finest), VideoCompressor.coarsestKey)
        return quantizer...quantizer
      }
      return min(max(fitting, 1), VideoCompressor.coarsestKey)...51
    }
    guard let range else { return false }
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MinAllowedFrameQP, value: range.lowerBound as CFNumber)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP, value: range.upperBound as CFNumber)
    return true
  }

  /// Holds a crisp bounded QP window for a single still-text refinement P-frame so fine text edges
  /// sharpen noticeably without blowing out a constrained WAN VBV budget.
  private func holdRefineQuantizer() -> Bool {
    let range: ClosedRange<Int>? = state.withLock { state in
      guard state.qpHoldInFlight == 0 else { return nil }
      let budget = state.keyPlan?.budget ?? 120_000
      let low: Int
      let high: Int
      if budget < 48_000 {
        low = 24; high = 28
      } else if budget < 96_000 {
        low = 21; high = 25
      } else {
        low = 18; high = 22
      }
      state.holding = true
      state.heldTo = nil
      state.qpHoldActive = true
      state.qpHoldInFlight += 1
      return low...high
    }
    guard let range else { return false }
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MinAllowedFrameQP, value: range.lowerBound as CFNumber)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP, value: range.upperBound as CFNumber)
    return true
  }

  private func recordKey(quantizer: Int?, bytes: Int) {
    state.withLock { state in
      if let quantizer = quantizer ?? state.heldTo { state.lastKey = (quantizer, bytes) } else { state.freeKeyBytes = bytes }
    }
  }
}

/// A value several threads use, one at a time.
final class Locked<Value> {
  private var value: Value
  private let lock = NSLock()

  init(_ value: Value) {
    self.value = value
  }

  func withLock<Result>(_ body: (inout Value) -> Result) -> Result {
    lock.lock()
    defer { lock.unlock() }
    return body(&value)
  }
}
