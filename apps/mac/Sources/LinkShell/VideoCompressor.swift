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

  // Some encoders accept Main44410 but reject QP bounds above 51 at encode time.
  // Probe a real IDR before applying the 10-bit offset to a live session.
  private static let main444QpOffset = probeHardware444(extendedQp: true) ? 12 : 0

  private static func probeHardware444(extendedQp: Bool = false) -> Bool {
    let size = extendedQp ? 320 : 64
    let setup = Setup(width: size, height: size, fps: 60, bitrate: 3_000_000, ceiling: nil,
                      codec: kCMVideoCodecType_HEVC, chroma: .yuv444, speedFirst: true)
    guard let session = try? Self.session(setup, lowLatency: true, profile: .high, chroma: .yuv444) else { return false }
    defer { VTCompressionSessionInvalidate(session) }
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: setup.bitrate as CFNumber)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: setup.fps as CFNumber)
    if extendedQp {
      VTSessionSetProperty(session, key: kVTCompressionPropertyKey_EnableLTR, value: kCFBooleanTrue)
    }
    guard VTCompressionSessionPrepareToEncodeFrames(session) == noErr else { return false }
    if extendedQp {
      VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MinAllowedFrameQP, value: 1 as CFNumber)
      guard VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP, value: 63 as CFNumber) == noErr,
            VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MinAllowedFrameQP, value: 60 as CFNumber) == noErr else { return false }
    }

    var pb: CVPixelBuffer?
    let attrs: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
    guard CVPixelBufferCreate(nil, size, size, kCVPixelFormatType_32BGRA, attrs as CFDictionary, &pb) == kCVReturnSuccess,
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
    /// The last key frame (8-bit-equivalent QP): what the next one's quantizer is worked out from.
    /// `floorBound` is true when VT was actively pinned to our floor on that key frame.
    var lastKey: (quantizer: Int, bytes: Int, floorBound: Bool)?
    /// A key frame or refinement frame is on its way with its quantizer held: let go before the next
    /// frame once in-flight held frames complete (non-blocking — never stalls on CompleteFrames).
    var holding = false
    var qpHoldActive = false
    var qpHoldInFlight = 0
    var qpHoldIsRefine = false
    var qpHoldGeneration: UInt64 = 0
    /// The size of the last key frame whose quantizer could not be read (HEVC, not held).
    var freeKeyBytes: Int?
    /// Monotonic GOP generation bumped on every IDR so callbacks from pre-IDR in-flight P-frames
    /// never pollute the new GOP's `issuedLtrTokens` set.
    var gopGeneration: UInt64 = 0
    /// LTR tokens emitted by THIS compression session in the current GOP, and whether the receiver
    /// has acknowledged at least one of them (required before `ForceLTRRefresh` can emit a valid LTR-P).
    var issuedLtrTokens: Set<UInt64> = []
    var issuedLtrOrder: [UInt64] = []
    var ackedLtrInCurrentGop = false
    var reader = SliceQuantizer()
  }

  private struct KeyHold {
    let quantizer: Int
    let floorOnly: Bool
  }

  private let session: VTCompressionSession
  private let codec: CMVideoCodecType
  private let state = Locked(State())

  /// Quantizer steps that take a key frame of screen content to 1/e of its size: measured on
  /// a page of text, 19 from 22 to 28, 16 from 34 to 40 and 10 from 40 to 46. The lowest: a guess
  /// that falls short is corrected by the next key frame, one that overshoots costs sharpness.
  private static let stepsPerFold = 12.0
  /// Maximum 8-bit-equivalent key-frame QP floor by codec/chroma:
  /// - H.264 keeps 36 for WebRTC/stream backwards compatibility.
  /// - HEVC 4:2:0 uses 44 so constrained WAN keyframes shrink within budget.
  /// - 10-bit HEVC 4:4:4 uses 48 (translated by +12 `QpBdOffset` to VT QP 60) so constrained
  ///   5.5 Mbps WAN keyframes hit ~50–100 KB instead of stalling at 467 KB.
  private static let coarsestH264Key = 36
  private static let coarsestHevc420Key = 44
  private static let coarsestHevc444Key = 48
  /// Key-frame budget threshold below which a cold HEVC session seeds an initial floor-only QP.
  private static let initialSeedBudgetBytes = 120_000
  /// Minimum 8-bit-equivalent QP floor on LTR refresh frames so VideoToolbox's P-frame rate control
  /// (which can drift down to QP 16 during quiet scenes) cannot burst 600–1,050 KB intra-coded
  /// refresh frames on full-screen scene changes (`B_burst`).
  private static let finestRefreshFloor = 24

  /// 10-bit HEVC (`HEVC_Main44410_AutoLevel`) applies HEVC `QpBdOffset = 6 * (10 - 8) = 12` to
  /// `Min/MaxAllowedFrameQP` (`1...63`), whereas `EncodedFrameAvgQP` reports 8-bit-equivalent QP
  /// (`0...51`). Keeping internal math in 8-bit-equivalent QP (`1...51`) and translating at the
  /// VideoToolbox boundary prevents accidental `-12` QP keyframe bloat and `51 - 12 = 39` ceiling
  /// clamping on 10-bit 4:4:4.
  private var vtQpOffset: Int {
    (codec == kCMVideoCodecType_HEVC && actualChroma == .yuv444) ? Self.main444QpOffset : 0
  }

  private var vtMaxAllowedQp: Int { 51 + vtQpOffset }

  private var coarsestKeyQp: Int {
    guard codec == kCMVideoCodecType_HEVC else { return VideoCompressor.coarsestH264Key }
    return actualChroma == .yuv444 ? VideoCompressor.coarsestHevc444Key : VideoCompressor.coarsestHevc420Key
  }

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
    guard earlier.codec == codec, earlier.actualChroma == actualChroma,
          let last = earlier.state.withLock({ $0.lastKey }) else { return }
    let bytes = Int(Double(last.bytes) * Double(width * height) / Double(earlier.width * earlier.height))
    state.withLock { $0.lastKey = (last.quantizer, bytes, last.floorBound) }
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
    // Validate LTR acknowledgements against tokens actually emitted by this session's current GOP
    // and advance `gopGeneration` whenever an IDR begins a new GOP.
    let (validAcked, effectiveKey, effectiveRefresh, submittedGopGen): ([UInt64], Bool, Bool, UInt64) = state.withLock { state in
      if key {
        state.gopGeneration &+= 1
        state.issuedLtrTokens.removeAll(keepingCapacity: true)
        state.issuedLtrOrder.removeAll(keepingCapacity: true)
        state.ackedLtrInCurrentGop = false
        return ([], true, false, state.gopGeneration)
      }
      guard longTermReferences else {
        return ([], false, false, state.gopGeneration)
      }
      let matched = acknowledged.filter { state.issuedLtrTokens.contains($0) }
      if !matched.isEmpty {
        state.ackedLtrInCurrentGop = true
      }
      if refresh {
        if state.ackedLtrInCurrentGop {
          return (matched, false, true, state.gopGeneration)
        }
        // No acknowledged LTR anchor exists in this GOP yet: promote to a real IDR instead of
        // risking an unanchored P-frame falsely tagged with `FRAME_FLAG_LTR_REFRESH`.
        state.gopGeneration &+= 1
        state.issuedLtrTokens.removeAll(keepingCapacity: true)
        state.issuedLtrOrder.removeAll(keepingCapacity: true)
        state.ackedLtrInCurrentGop = false
        return ([], true, false, state.gopGeneration)
      }
      return (matched, false, false, state.gopGeneration)
    }

    // Lazily release any previously held key/refinement QP range once its async VT callback has
    // finished. Critically, if a low-QP refinement frame (`MaxAllowedFrameQP = 22..28`) is still
    // in flight when an IDR or LTR refresh arrives, ALWAYS supersede and release the refine ceiling
    // immediately so the refinement ceiling never bleeds into an IDR keyframe!
    let shouldReleasePriorQp = state.withLock { state -> Bool in
      guard state.qpHoldActive else { return false }
      let supersedeRefine = (effectiveKey || effectiveRefresh) && state.qpHoldIsRefine
      guard state.qpHoldInFlight == 0 || supersedeRefine else { return false }
      if supersedeRefine {
        state.qpHoldGeneration &+= 1
        state.qpHoldInFlight = 0
      }
      state.qpHoldActive = false
      state.qpHoldIsRefine = false
      state.holding = false
      return true
    }
    if shouldReleasePriorQp {
      releaseQpBounds()
    }

    let keyHold: KeyHold?
    let heldQuantizer: Bool
    let myHoldGen: UInt64
    if effectiveKey || effectiveRefresh {
      let result = holdKeyQuantizer(forRefresh: effectiveRefresh && !effectiveKey)
      keyHold = result?.hold
      heldQuantizer = result != nil
      myHoldGen = result?.generation ?? 0
    } else if refine {
      keyHold = nil
      if let gen = holdRefineQuantizer() {
        heldQuantizer = true
        myHoldGen = gen
      } else {
        heldQuantizer = false
        myHoldGen = 0
      }
    } else {
      keyHold = nil
      heldQuantizer = false
      myHoldGen = 0
    }

    var properties: [CFString: Any] = [:]
    if effectiveKey { properties[kVTEncodeFrameOptionKey_ForceKeyFrame] = true }
    if longTermReferences {
      if effectiveRefresh { properties[kVTEncodeFrameOptionKey_ForceLTRRefresh] = true }
      if !validAcked.isEmpty { properties[kVTEncodeFrameOptionKey_AcknowledgedLTRTokens] = validAcked.map { NSNumber(value: $0) } }
    }
    let status = VTCompressionSessionEncodeFrame(session, imageBuffer: buffer, presentationTimeStamp: time, duration: .invalid, frameProperties: properties as CFDictionary, infoFlagsOut: nil) { [weak self] status, flags, sample in
      let finishQpHold = {
        guard heldQuantizer else { return }
        self?.state.withLock { state in
          guard state.qpHoldGeneration == myHoldGen else { return }
          if state.qpHoldInFlight > 0 { state.qpHoldInFlight -= 1 }
        }
      }
      if status != noErr {
        finishQpHold()
        return done(.failure(Failure(what: "a frame could not be encoded", status: status)))
      }
      guard let self, let sample, !flags.contains(.frameDropped) else {
        finishQpHold()
        return done(.success(nil))
      }
      let isKey = AnnexB.isKey(sample)
      let attachments = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]])?.first
      let avgQp = (attachments?["EncodedFrameAvgQP" as CFString] as? NSNumber)?.intValue
      let quantizer = (self.codec == kCMVideoCodecType_H264 ? self.state.withLock { $0.reader.quantizer(of: sample) } : nil) ?? avgQp
      let sampleBytes = CMSampleBufferGetTotalSampleSize(sample)
      if isKey {
        self.recordKey(quantizer: quantizer, bytes: sampleBytes, hold: keyHold, isRefresh: false)
      } else if effectiveRefresh {
        self.recordKey(quantizer: quantizer, bytes: sampleBytes, hold: keyHold, isRefresh: true)
      }
      var referenceToken: UInt64?
      if self.longTermReferences {
        let token = (CMGetAttachment(sample, key: kVTSampleAttachmentKey_RequireLTRAcknowledgementToken, attachmentModeOut: nil)
          ?? attachments?[kVTSampleAttachmentKey_RequireLTRAcknowledgementToken] as CFTypeRef?) as? NSNumber
        referenceToken = token?.uint64Value
        self.state.withLock { state in
          if isKey && !effectiveKey {
            // VT promoted a non-keyframe to an IDR; drop pre-IDR tokens only if no newer IDR superseded it.
            if state.gopGeneration == submittedGopGen {
              state.gopGeneration &+= 1
              state.issuedLtrTokens.removeAll(keepingCapacity: true)
              state.issuedLtrOrder.removeAll(keepingCapacity: true)
              state.ackedLtrInCurrentGop = false
              if let tok = referenceToken {
                if state.issuedLtrTokens.insert(tok).inserted {
                  state.issuedLtrOrder.append(tok)
                }
              }
            } else {
              // A newer explicit IDR already started a newer GOP; drop this stale token.
              referenceToken = nil
            }
          } else if state.gopGeneration != submittedGopGen {
            // Pre-IDR in-flight frame finished AFTER a newer IDR began a new GOP: drop stale token!
            referenceToken = nil
          } else if let tok = referenceToken {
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
      // Decrement `qpHoldInFlight` strictly BEFORE invoking `done(...)` so a coalesced P-frame
      // dispatched onto `encodeQueue` inside `done` immediately observes `qpHoldInFlight == 0`
      // and releases the held QP bounds before entering VideoToolbox.
      finishQpHold()
      // Only mark `ltrRefresh` when VT genuinely ran `ForceLTRRefresh` against a verified
      // acknowledged LTR anchor in this GOP and emitted a non-IDR refresh frame.
      let isLtrRefresh = effectiveRefresh && !isKey && self.longTermReferences
      done(.success(Frame(sample: sample, key: isKey, quantizer: quantizer, referenceToken: referenceToken, ltrRefresh: isLtrRefresh, silentOnOrder: self.mode != "low-latency")))
    }
    if status != noErr {
      if heldQuantizer {
        let releaseNow = state.withLock { state -> Bool in
          guard state.qpHoldGeneration == myHoldGen else { return false }
          if state.qpHoldInFlight > 0 { state.qpHoldInFlight -= 1 }
          guard state.qpHoldInFlight == 0 else { return false }
          state.qpHoldActive = false
          state.qpHoldIsRefine = false
          state.holding = false
          return true
        }
        if releaseNow {
          releaseQpBounds()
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

  private func applyQpBounds(min8: Int, max8: Int) {
    let offset = vtQpOffset
    let lo = min(max(min8 + offset, 1), 51 + offset)
    let hi = min(max(max8 + offset, lo), 51 + offset)
    // Always lower Min to 1 first so Max never crosses a previous Min (avoiding kVTParameterErr -12902).
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MinAllowedFrameQP, value: 1 as CFNumber)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP, value: hi as CFNumber)
    if lo > 1 {
      VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MinAllowedFrameQP, value: lo as CFNumber)
    }
  }

  private func releaseQpBounds() {
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MinAllowedFrameQP, value: 1 as CFNumber)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP, value: vtMaxAllowedQp as CFNumber)
  }

  private func initialSeedFloor(for budget: Int) -> Int? {
    guard codec == kCMVideoCodecType_HEVC, budget > 0, budget < VideoCompressor.initialSeedBudgetBytes else {
      return nil
    }
    let pixels = max(1, width * height)
    let bpp = Double(budget) * 8.0 / Double(pixels)
    // Reference bpp where unconstrained VT LLRC (~QP 34) lands on typical desktop code/UI.
    let refBpp = actualChroma == .yuv444 ? 1.2 : 0.65
    guard bpp < refBpp else { return nil }
    let seed = 34 + Int((VideoCompressor.stepsPerFold * log(refBpp / max(0.05, bpp))).rounded())
    return min(max(seed, 36), coarsestKeyQp)
  }

  private func holdKeyQuantizer(forRefresh: Bool = false) -> (hold: KeyHold, generation: UInt64)? {
    let coarsest = coarsestKeyQp
    let decision: (range: ClosedRange<Int>, hold: KeyHold, generation: UInt64)? = state.withLock { state in
      guard state.qpHoldInFlight == 0 else { return nil }
      guard let plan = state.keyPlan, plan.budget > 0 else { return nil }

      // LTR refreshes are encoded by VT as P-frames whose RC can sit at QP 16 after quiet frames,
      // turning a full-screen `ForceLTRRefresh` into a 600–1,050 KB intra burst. Always enforce a
      // floor-only lower bound (`floor...51`, NEVER clamping Max < vtMaxAllowedQp).
      if forRefresh {
        let floor: Int
        if let last = state.lastKey {
          let steps = VideoCompressor.stepsPerFold * log(Double(max(1, last.bytes)) / Double(plan.budget))
          let fitting = last.quantizer + Int(steps.rounded())
          floor = min(max(fitting, VideoCompressor.finestRefreshFloor), coarsest)
        } else if let free = state.freeKeyBytes, free > plan.budget {
          floor = coarsest
        } else if let seeded = initialSeedFloor(for: plan.budget) {
          floor = seeded
        } else {
          floor = VideoCompressor.finestRefreshFloor
        }
        state.holding = true
        state.qpHoldActive = true
        state.qpHoldIsRefine = false
        state.qpHoldInFlight += 1
        state.qpHoldGeneration &+= 1
        return (floor...51, KeyHold(quantizer: floor, floorOnly: true), state.qpHoldGeneration)
      }

      // Mode A: explicit `plan.finest` (still-picture fine-keyframe mode in StreamSession) —
      // clamps both floor and ceiling to hit the target sharpness within budget.
      if let finest = plan.finest {
        var quantizer: Int
        if let last = state.lastKey {
          let steps = VideoCompressor.stepsPerFold * log(Double(max(1, last.bytes)) / Double(plan.budget))
          quantizer = last.quantizer + Int(steps.rounded())
        } else if codec != kCMVideoCodecType_H264, let free = state.freeKeyBytes, free > plan.budget {
          quantizer = coarsest
        } else {
          return nil
        }
        quantizer = min(max(quantizer, finest), coarsest)
        state.holding = true
        state.qpHoldActive = true
        state.qpHoldIsRefine = false
        state.qpHoldInFlight += 1
        state.qpHoldGeneration &+= 1
        return (quantizer...quantizer, KeyHold(quantizer: quantizer, floorOnly: false), state.qpHoldGeneration)
      }

      // Mode B: budget-ceiling mode (`plan.finest == nil`, live LAN & WAN streaming).
      // NEVER clamp `MaxAllowedFrameQP < 51` (63 on 10-bit 4:4:4): floor-only `floor...51`
      // guarantees we never bloat keyframes above VideoToolbox's own rate-control choice.
      let floor: Int
      if let last = state.lastKey {
        if last.bytes <= plan.budget && !last.floorBound {
          // VT's own unconstrained choice already fits within budget: leave QP completely free.
          return nil
        }
        let steps = VideoCompressor.stepsPerFold * log(Double(max(1, last.bytes)) / Double(plan.budget))
        let fitting = last.quantizer + Int(steps.rounded())
        if last.bytes <= plan.budget && fitting <= 24 {
          return nil
        }
        guard fitting > 1 else { return nil }
        floor = min(fitting, coarsest)
      } else if let free = state.freeKeyBytes {
        guard free > plan.budget else { return nil }
        floor = coarsest
      } else if let seeded = initialSeedFloor(for: plan.budget) {
        floor = seeded
      } else {
        return nil
      }

      state.holding = true
      state.qpHoldActive = true
      state.qpHoldIsRefine = false
      state.qpHoldInFlight += 1
      state.qpHoldGeneration &+= 1
      return (floor...51, KeyHold(quantizer: floor, floorOnly: true), state.qpHoldGeneration)
    }
    guard let decision else { return nil }
    applyQpBounds(min8: decision.range.lowerBound, max8: decision.range.upperBound)
    return (decision.hold, decision.generation)
  }

  /// Holds a crisp bounded QP window for a single still-text refinement P-frame so fine text edges
  /// sharpen noticeably without blowing out a constrained WAN VBV budget.
  private func holdRefineQuantizer() -> UInt64? {
    let result: (range: ClosedRange<Int>, generation: UInt64)? = state.withLock { state in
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
      state.qpHoldActive = true
      state.qpHoldIsRefine = true
      state.qpHoldInFlight += 1
      state.qpHoldGeneration &+= 1
      return (low...high, state.qpHoldGeneration)
    }
    guard let result else { return nil }
    applyQpBounds(min8: result.range.lowerBound, max8: result.range.upperBound)
    return result.generation
  }

  private func recordKey(quantizer: Int?, bytes: Int, hold: KeyHold?, isRefresh: Bool = false) {
    state.withLock { state in
      if isRefresh {
        // Never let a small incremental LTR refresh (e.g. 15 KB on a mostly still screen) erase a
        // full-screen keyframe's size estimate; only learn when a refresh actually exceeded budget.
        guard let budget = state.keyPlan?.budget, budget > 0, bytes > budget else { return }
      }
      if let actual = quantizer {
        let floorBound = (hold?.floorOnly == true) && (actual <= (hold?.quantizer ?? 0) + 1)
        state.lastKey = (actual, bytes, floorBound)
      } else if let hold {
        state.lastKey = (hold.quantizer, bytes, hold.floorOnly)
      } else {
        state.freeKeyBytes = bytes
      }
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
