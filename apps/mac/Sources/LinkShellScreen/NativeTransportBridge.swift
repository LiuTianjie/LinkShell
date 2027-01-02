import Foundation
import LinkShellTransportShim

public enum NativeTransportState: UInt32, Sendable {
  case idle = 0
  case connecting = 1
  case connected = 2
  case disconnected = 3
  case failed = 4
}

public enum NativeVideoCodec: UInt8, Sendable {
  case h264 = 1
  case hevc = 2

  public var label: String { self == .hevc ? "H265" : "H264" }
}

public enum NativeChromaMode: UInt8, Sendable {
  case yuv420 = 0
  case yuv444 = 1

  public var label: String { self == .yuv444 ? "4:4:4" : "4:2:0" }
}

public enum NativeFrameFlags {
  public static let key: UInt8 = UInt8(LS_FRAME_FLAG_KEY)
  public static let ltrRefresh: UInt8 = UInt8(LS_FRAME_FLAG_LTR_REFRESH)
  public static let ltrMark: UInt8 = UInt8(LS_FRAME_FLAG_LTR_MARK)
  public static let yuv444: UInt8 = UInt8(LS_FRAME_FLAG_YUV444)
}

public struct NativeFrameMeta: Sendable {
  public var frameId: UInt32
  public var refFrameId: UInt32
  public var ltrToken: UInt32
  public var capturedUs: UInt64
  public var width: UInt16
  public var height: UInt16
  public var codec: NativeVideoCodec
  public var chroma: NativeChromaMode
  public var flags: UInt8
  public var dirtyPct: UInt8

  public var isKey: Bool { (flags & UInt8(LS_FRAME_FLAG_KEY)) != 0 }
  public var isLtrRefresh: Bool { (flags & UInt8(LS_FRAME_FLAG_LTR_REFRESH)) != 0 }
  public var isLtrMark: Bool { (flags & UInt8(LS_FRAME_FLAG_LTR_MARK)) != 0 }
  public var isYuv444: Bool { chroma == .yuv444 || (flags & UInt8(LS_FRAME_FLAG_YUV444)) != 0 }

  public init(
    frameId: UInt32 = 0,
    refFrameId: UInt32 = 0,
    ltrToken: UInt32 = 0,
    capturedUs: UInt64 = 0,
    width: UInt16,
    height: UInt16,
    codec: NativeVideoCodec,
    chroma: NativeChromaMode,
    flags: UInt8,
    dirtyPct: UInt8 = 100
  ) {
    self.frameId = frameId
    self.refFrameId = refFrameId
    self.ltrToken = ltrToken
    self.capturedUs = capturedUs
    self.width = width
    self.height = height
    self.codec = codec
    self.chroma = chroma
    self.flags = flags
    self.dirtyPct = dirtyPct
  }

  fileprivate init(c: LsVideoFrameMeta) {
    frameId = c.frame_id
    refFrameId = c.ref_frame_id
    ltrToken = c.ltr_token
    capturedUs = c.captured_us
    width = c.width
    height = c.height
    codec = c.codec == UInt8(LS_CODEC_HEVC.rawValue) ? .hevc : .h264
    chroma = c.chroma == UInt8(LS_CHROMA_444.rawValue) ? .yuv444 : .yuv420
    flags = c.flags
    dirtyPct = c.dirty_pct
  }

  fileprivate var cValue: LsVideoFrameMeta {
    LsVideoFrameMeta(
      frame_id: frameId,
      ref_frame_id: refFrameId,
      ltr_token: ltrToken,
      captured_us: capturedUs,
      width: width,
      height: height,
      codec: codec.rawValue,
      chroma: chroma.rawValue,
      flags: flags,
      dirty_pct: dirtyPct
    )
  }
}

public struct NativeEncoderAdvice: Sendable {
  public let targetBitrateBps: UInt32
  public let keyframeBudgetBytes: UInt32
  public let ackedLtrToken: UInt32
  public let requestKeyframe: Bool
  public let requestLtrRefresh: Bool
  public let hasAckedLtr: Bool
  public let fecOverheadPct: UInt8
  public let admitFrame: Bool

  fileprivate init(c: LsEncoderAdvice) {
    targetBitrateBps = c.target_bitrate_bps
    keyframeBudgetBytes = c.keyframe_budget_bytes
    ackedLtrToken = c.acked_ltr_token
    requestKeyframe = c.request_keyframe != 0
    requestLtrRefresh = c.request_ltr_refresh != 0
    hasAckedLtr = c.has_acked_ltr != 0
    fecOverheadPct = c.fec_overhead_pct
    admitFrame = c.admit_frame != 0
  }
}

public struct NativePointerEvent: Sendable {
  public let generation: UInt32
  public let seq: UInt32
  public let x: Double
  public let y: Double
  public let buttonsMask: UInt8
  public let modsMask: UInt8
  public let scrollDx: Int16
  public let scrollDy: Int16
  public let flags: UInt8
}

public struct NativeReliableInputEvent: Sendable {
  public let generation: UInt32
  public let seq: UInt32
  public let kind: UInt8
  public let payload: Data

  public init(generation: UInt32, seq: UInt32, kind: UInt8, payload: Data) {
    self.generation = generation
    self.seq = seq
    self.kind = kind
    self.payload = payload
  }
}

public struct NativeTransportStats: Sendable {
  public let state: NativeTransportState
  public let isLan: Bool
  public let rttUs: UInt32
  public let minRttUs: UInt32
  public let owdExcessUs: UInt32
  public let targetBitrateBps: UInt32
  public let pacingBitrateBps: UInt32
  public let deliveredBitrateBps: UInt32
  public let fecOverheadPct: UInt32
  public let randomLossRate: Float
  public let congestionLossRate: Float
  public let packetsSent: UInt64
  public let packetsReceived: UInt64
  public let bytesSent: UInt64
  public let bytesReceived: UInt64
  public let framesSent: UInt64
  public let framesReceived: UInt64
  public let fecRecoveredShards: UInt64
  public let nackRetransmits: UInt64
  public let ltrRecoveries: UInt64
  public let keyframeRecoveries: UInt64
  public let replayRejects: UInt64
  public let authRejects: UInt64
  public let isRelayed: Bool

  fileprivate init(c: LsTransportStats) {
    state = NativeTransportState(rawValue: c.state) ?? .idle
    isLan = c.is_lan != 0
    rttUs = c.rtt_us
    minRttUs = c.min_rtt_us
    owdExcessUs = c.owd_excess_us
    targetBitrateBps = c.target_bitrate_bps
    pacingBitrateBps = c.pacing_bitrate_bps
    deliveredBitrateBps = c.delivered_bitrate_bps
    fecOverheadPct = c.fec_overhead_pct
    randomLossRate = c.random_loss_rate
    congestionLossRate = c.congestion_loss_rate
    packetsSent = c.packets_sent
    packetsReceived = c.packets_received
    bytesSent = c.bytes_sent
    bytesReceived = c.bytes_received
    framesSent = c.frames_sent
    framesReceived = c.frames_received
    fecRecoveredShards = c.fec_recovered_shards
    nackRetransmits = c.nack_retransmits
    ltrRecoveries = c.ltr_recoveries
    keyframeRecoveries = c.keyframe_recoveries
    replayRejects = c.replay_rejects
    authRejects = c.auth_rejects
    isRelayed = c.is_relayed != 0
  }
}

public struct NativeTransportConfig {
  public var bindAddr: String = "0.0.0.0:0"
  public var advertisedIPs: [String] = []
  public var initialBitrateBps: UInt32 = 16_000_000
  public var minBitrateBps: UInt32 = 300_000
  public var maxBitrateBps: UInt32 = 55_000_000
  public var handshakeTimeoutMs: UInt32 = 1800
  public var frameDeadlineMs: UInt32 = 400
  public var supportsHevc: Bool = true
  public var supportsYuv444: Bool = false
  public var supportsLtr: Bool = true
  public var stunServers: String? = nil
  public var turnServersJson: String? = nil
  public var turnMaxKbps: UInt32 = 0

  public init() {}
}

/// 4-channel multiplexing over `PKT_AUDIO` (`0x08`) matching `live-contracts.md` §1.1.
public enum NativeAudioChannel {
  /// Mac -> Client 48 kHz stereo desktop system audio (gated by `audioEnabled`).
  public static let desktop: UInt8 = 0
  /// Client -> Mac 48 kHz mono virtual microphone passthrough (gated by `micHostInstalled`).
  public static let virtualMic: UInt8 = 1
  /// Mac -> Client 48 kHz mono Live AI voice output (independent of `audioEnabled`).
  public static let liveAi: UInt8 = 2
  /// Client -> Mac 48 kHz mono Live user voice input (independent of `micHostInstalled`).
  public static let liveMic: UInt8 = 3
}

/// Instant remote barge-in reasons carried in compact input kind `10` (`LIVE_BARGE_IN`).
public enum NativeLiveBargeInReason: UInt8, Sendable {
  case touchOrMouse = 0
  case keyboard = 1
  case emergencyStop = 2
  case speechEnd = 3
}

/// Compact binary input codec converting between LinkShell input commands and fixed binary payloads
/// (zero JSON serialization on the native UDP hot path).
public enum NativeCompactInput {
  /// Compact reliable input kind `10` (`LIVE_BARGE_IN`), payload `[u8 reason]`.
  public static let liveBargeInKind: UInt8 = 10

  public static func packLiveBargeIn(reason: NativeLiveBargeInReason) -> (kind: UInt8, payload: Data) {
    (liveBargeInKind, Data([reason.rawValue]))
  }

  public static func unpackLiveBargeIn(event: NativeReliableInputEvent) -> NativeLiveBargeInReason? {
    guard event.kind == liveBargeInKind, let raw = event.payload.first else { return nil }
    return NativeLiveBargeInReason(rawValue: raw)
  }
  public static func encodeNormalized(_ value: Double) -> UInt16 {
    guard value.isFinite else { return 0 }
    return UInt16((min(max(value, 0.0), 1.0) * 65535.0).rounded())
  }

  public static func decodeNormalized(_ raw: UInt16) -> Double {
    Double(raw) / 65535.0
  }

  public static func buttonCode(_ name: String) -> UInt8 {
    switch name {
    case "left": return 1
    case "right": return 2
    case "middle": return 3
    default: return 0
    }
  }

  public static func buttonName(_ code: UInt8) -> String? {
    switch code {
    case 1: return "left"
    case 2: return "right"
    case 3: return "middle"
    default: return nil
    }
  }

  public static func encodeModifiers(_ names: [String]?) -> UInt8 {
    guard let names else { return 0 }
    var mask: UInt8 = 0
    for m in names {
      switch m {
      case "cmd": mask |= UInt8(LS_MOD_CMD)
      case "shift": mask |= UInt8(LS_MOD_SHIFT)
      case "alt": mask |= UInt8(LS_MOD_ALT)
      case "ctrl": mask |= UInt8(LS_MOD_CTRL)
      default: break
      }
    }
    return mask
  }

  public static func decodeModifiers(_ mask: UInt8) -> [String] {
    var out: [String] = []
    if (mask & UInt8(LS_MOD_CMD)) != 0 { out.append("cmd") }
    if (mask & UInt8(LS_MOD_SHIFT)) != 0 { out.append("shift") }
    if (mask & UInt8(LS_MOD_ALT)) != 0 { out.append("alt") }
    if (mask & UInt8(LS_MOD_CTRL)) != 0 { out.append("ctrl") }
    return out
  }

  public static func encodeScrollDelta(_ pixels: Double) -> Int16 {
    guard pixels.isFinite else { return 0 }
    return Int16(clamping: Int((pixels * 10.0).rounded()))
  }

  /// Safe UTF-8 chunk limit matching iOS/Android/Windows chunking and staying strictly below the
  /// 800-byte reliable text payload cap so long CJK/emoji pastes are never silently dropped.
  public static let maxTextChunkUTF8Bytes = 768

  /// Splits `text` on Unicode scalar boundaries so each piece fits within `maxBytes` UTF-8 bytes.
  public static func splitTextChunks(_ text: String, maxBytes: Int = maxTextChunkUTF8Bytes) -> [String] {
    guard !text.isEmpty else { return [] }
    let limit = max(4, maxBytes)
    if text.utf8.count <= limit { return [text] }
    var chunks: [String] = []
    var current = ""
    var currentBytes = 0
    for scalar in text.unicodeScalars {
      let byteLen = scalar.utf8.count
      if currentBytes + byteLen > limit, !current.isEmpty {
        chunks.append(current)
        current = ""
        currentBytes = 0
      }
      current.unicodeScalars.append(scalar)
      currentBytes += byteLen
    }
    if !current.isEmpty {
      chunks.append(current)
    }
    return chunks
  }

  /// Packs a reliable input command into one or more `(kind, compactBinaryPayload)` packets,
  /// automatically chunking `"text"` payloads larger than `maxTextChunkUTF8Bytes` UTF-8 bytes.
  public static func packAll(command: [String: Any]) -> [(kind: UInt8, payload: Data)] {
    if command["t"] as? String == "text", let text = command["s"] as? String, !text.isEmpty {
      let kind = UInt8(LS_INPUT_TEXT.rawValue)
      return splitTextChunks(text).map { (kind, Data($0.utf8)) }
    }
    guard let single = pack(command: command) else { return [] }
    return [single]
  }

  /// Packs a reliable input command dictionary into `(kind, compactBinaryPayload)`.
  public static func pack(command: [String: Any]) -> (kind: UInt8, payload: Data)? {
    guard let kind = command["t"] as? String else { return nil }
    switch kind {
    case "down", "up":
      guard let btn = command["b"] as? String else { return nil }
      let bCode = buttonCode(btn)
      guard bCode != 0 else { return nil }
      let clicks = UInt8(clamping: (command["n"] as? NSNumber)?.intValue ?? 1)
      let mods = encodeModifiers(command["m"] as? [String])
      let k = UInt8(kind == "down" ? LS_INPUT_MOUSE_DOWN.rawValue : LS_INPUT_MOUSE_UP.rawValue)
      if let x = (command["x"] as? NSNumber)?.doubleValue,
         let y = (command["y"] as? NSNumber)?.doubleValue,
         x.isFinite, y.isFinite {
        let xu = encodeNormalized(x)
        let yu = encodeNormalized(y)
        return (k, Data([
          bCode, clicks, mods,
          UInt8(truncatingIfNeeded: xu >> 8), UInt8(truncatingIfNeeded: xu),
          UInt8(truncatingIfNeeded: yu >> 8), UInt8(truncatingIfNeeded: yu),
        ]))
      }
      return (k, Data([bCode, clicks, mods]))
    case "scroll":
      guard let dx = (command["dx"] as? NSNumber)?.doubleValue,
            let dy = (command["dy"] as? NSNumber)?.doubleValue,
            dx.isFinite, dy.isFinite else { return nil }
      let mods = encodeModifiers(command["m"] as? [String])
      let continuous: UInt8 = (command["c"] as? Bool == true) ? 1 : 0
      let phase = UInt8(clamping: (command["p"] as? NSNumber)?.intValue ?? 0)
      let momentum = UInt8(clamping: (command["mp"] as? NSNumber)?.intValue ?? 0)
      var buf = Data(capacity: 8)
      var dxi = Int16(clamping: Int((dx * 10.0).rounded())).bigEndian
      var dyi = Int16(clamping: Int((dy * 10.0).rounded())).bigEndian
      withUnsafeBytes(of: &dxi) { buf.append(contentsOf: $0) }
      withUnsafeBytes(of: &dyi) { buf.append(contentsOf: $0) }
      buf.append(mods)
      buf.append(continuous)
      buf.append(phase)
      buf.append(momentum)
      return (UInt8(LS_INPUT_SCROLL.rawValue), buf)
    case "keydown", "keyup":
      guard let code = command["c"] as? String, !code.isEmpty, code.utf8.count <= 64 else { return nil }
      let repeated: UInt8 = (command["r"] as? Bool == true) ? 1 : 0
      var buf = Data(capacity: 1 + code.utf8.count)
      buf.append(repeated)
      buf.append(contentsOf: code.utf8)
      let k = UInt8(kind == "keydown" ? LS_INPUT_KEY_DOWN.rawValue : LS_INPUT_KEY_UP.rawValue)
      return (k, buf)
    case "key":
      guard let key = command["k"] as? String, !key.isEmpty, key.utf8.count <= 32 else { return nil }
      let mods = encodeModifiers(command["m"] as? [String])
      var buf = Data(capacity: 1 + key.utf8.count)
      buf.append(mods)
      buf.append(contentsOf: key.utf8)
      return (UInt8(LS_INPUT_KEY_PRESS.rawValue), buf)
    case "text":
      guard let text = command["s"] as? String, !text.isEmpty, text.utf8.count <= 800 else { return nil }
      return (UInt8(LS_INPUT_TEXT.rawValue), Data(text.utf8))
    case "releaseAll":
      return (UInt8(LS_INPUT_RELEASE_ALL.rawValue), Data())
    case "prompt":
      guard let json = DesktopMediaIPC.data(command), json.count <= 850 else { return nil }
      return (UInt8(LS_INPUT_JSON_COMPAT.rawValue), json)
    default:
      return nil
    }
  }

  /// Unpacks a received reliable binary event into a LinkShell input command dictionary.
  public static func unpack(event: NativeReliableInputEvent) -> [String: Any]? {
    let bytes = [UInt8](event.payload)
    switch Int32(event.kind) {
    case Int32(LS_INPUT_MOUSE_DOWN.rawValue), Int32(LS_INPUT_MOUSE_UP.rawValue):
      guard bytes.count >= 3, let btn = buttonName(bytes[0]) else { return nil }
      var cmd: [String: Any] = [
        "t": event.kind == UInt8(LS_INPUT_MOUSE_DOWN.rawValue) ? "down" : "up",
        "b": btn,
        "n": Int(max(1, min(3, bytes[1]))),
        "i": Int(event.seq),
        "screenGeneration": Int(event.generation),
      ]
      let mods = decodeModifiers(bytes[2])
      if !mods.isEmpty { cmd["m"] = mods }
      if bytes.count >= 7 {
        let xu = (UInt16(bytes[3]) << 8) | UInt16(bytes[4])
        let yu = (UInt16(bytes[5]) << 8) | UInt16(bytes[6])
        cmd["x"] = decodeNormalized(xu)
        cmd["y"] = decodeNormalized(yu)
      }
      return cmd
    case Int32(LS_INPUT_SCROLL.rawValue):
      guard bytes.count >= 5 else { return nil }
      let dxi = Int16(bitPattern: (UInt16(bytes[0]) << 8) | UInt16(bytes[1]))
      let dyi = Int16(bitPattern: (UInt16(bytes[2]) << 8) | UInt16(bytes[3]))
      var cmd: [String: Any] = [
        "t": "scroll",
        "dx": Double(dxi) / 10.0,
        "dy": Double(dyi) / 10.0,
        "i": Int(event.seq),
        "screenGeneration": Int(event.generation),
      ]
      let mods = decodeModifiers(bytes[4])
      if !mods.isEmpty { cmd["m"] = mods }
      if bytes.count >= 8 {
        if bytes[5] != 0 { cmd["c"] = true }
        if bytes[6] != 0 { cmd["p"] = Int(bytes[6]) }
        if bytes[7] != 0 { cmd["mp"] = Int(bytes[7]) }
      }
      return cmd
    case Int32(LS_INPUT_KEY_DOWN.rawValue), Int32(LS_INPUT_KEY_UP.rawValue):
      guard bytes.count >= 2, let code = String(bytes: bytes[1...], encoding: .utf8) else { return nil }
      var cmd: [String: Any] = [
        "t": event.kind == UInt8(LS_INPUT_KEY_DOWN.rawValue) ? "keydown" : "keyup",
        "c": code,
        "i": Int(event.seq),
        "screenGeneration": Int(event.generation),
      ]
      if bytes[0] != 0 { cmd["r"] = true }
      return cmd
    case Int32(LS_INPUT_KEY_PRESS.rawValue):
      guard bytes.count >= 2, let key = String(bytes: bytes[1...], encoding: .utf8) else { return nil }
      var cmd: [String: Any] = [
        "t": "key",
        "k": key,
        "i": Int(event.seq),
        "screenGeneration": Int(event.generation),
      ]
      let mods = decodeModifiers(bytes[0])
      if !mods.isEmpty { cmd["m"] = mods }
      return cmd
    case Int32(LS_INPUT_TEXT.rawValue):
      guard !bytes.isEmpty, let text = String(bytes: bytes, encoding: .utf8) else { return nil }
      return ["t": "text", "s": text, "i": Int(event.seq), "screenGeneration": Int(event.generation)]
    case Int32(LS_INPUT_RELEASE_ALL.rawValue):
      return ["t": "releaseAll"]
    case Int32(LS_INPUT_JSON_COMPAT.rawValue):
      return DesktopMediaIPC.message(event.payload)
    default:
      return nil
    }
  }
}

/// Safe Swift owner of a Rust `LsTransport` instance (sender or receiver).
public final class NativeTransportSession {
  public var onStateChanged: ((NativeTransportState, UInt32, Bool) -> Void)? {
    get { box.withLock { $0.onStateChanged } }
    set { box.withLock { $0.onStateChanged = newValue } }
  }
  public var onVideoFrame: ((NativeFrameMeta, Data) -> Void)? {
    get { box.withLock { $0.onVideoFrame } }
    set { box.withLock { $0.onVideoFrame = newValue } }
  }
  public var onEncoderAdvice: ((NativeEncoderAdvice) -> Void)? {
    get { box.withLock { $0.onEncoderAdvice } }
    set { box.withLock { $0.onEncoderAdvice = newValue } }
  }
  public var onPointerEvent: ((NativePointerEvent) -> Void)? {
    get { box.withLock { $0.onPointerEvent } }
    set { box.withLock { $0.onPointerEvent = newValue } }
  }
  public var onInputEvent: ((NativeReliableInputEvent) -> Void)? {
    get { box.withLock { $0.onInputEvent } }
    set { box.withLock { $0.onInputEvent = newValue } }
  }
  public var onCursorEvent: ((UInt32, Double, Double, UInt8) -> Void)? {
    get { box.withLock { $0.onCursorEvent } }
    set { box.withLock { $0.onCursorEvent = newValue } }
  }
  public var onAudioPacket: ((Bool, Data) -> Void)? {
    get { box.withLock { $0.onAudioPacket } }
    set { box.withLock { $0.onAudioPacket = newValue } }
  }
  /// Full 4-channel `PKT_AUDIO` callback (`channel: 0..3`, matching `NativeAudioChannel`).
  public var onAudioChannelPacket: ((UInt8, Data) -> Void)? {
    get { box.withLock { $0.onAudioChannelPacket } }
    set { box.withLock { $0.onAudioChannelPacket = newValue } }
  }
  public var onControlMessage: ((Data) -> Void)? {
    get { box.withLock { $0.onControlMessage } }
    set { box.withLock { $0.onControlMessage = newValue } }
  }
  public var onLocalCandidate: ((String) -> Void)? {
    get { box.withLock { $0.onLocalCandidate } }
    set { box.withLock { $0.onLocalCandidate = newValue } }
  }

  private static func withOptionalCString<R>(_ value: String?, _ body: (UnsafePointer<CChar>?) -> R) -> R {
    guard let value else { return body(nil) }
    return value.withCString(body)
  }

  /// Lock-synchronized callback registry passed as the Rust FFI `user_data` context.
  /// All callback slots are populated BEFORE the Rust I/O thread starts and cleared strictly AFTER
  /// `ls_transport_destroy` has joined the Rust thread, preventing closure tearing and ARC/weak UB.
  private final class CallbackBox {
    private let lock = NSLock()
    var active = true
    var onStateChanged: ((NativeTransportState, UInt32, Bool) -> Void)?
    var onVideoFrame: ((NativeFrameMeta, Data) -> Void)?
    var onEncoderAdvice: ((NativeEncoderAdvice) -> Void)?
    var onPointerEvent: ((NativePointerEvent) -> Void)?
    var onInputEvent: ((NativeReliableInputEvent) -> Void)?
    var onCursorEvent: ((UInt32, Double, Double, UInt8) -> Void)?
    var onAudioPacket: ((Bool, Data) -> Void)?
    var onAudioChannelPacket: ((UInt8, Data) -> Void)?
    var onControlMessage: ((Data) -> Void)?
    var onLocalCandidate: ((String) -> Void)?

    func withLock<R>(_ body: (CallbackBox) -> R) -> R {
      lock.lock()
      defer { lock.unlock() }
      return body(self)
    }

    func snapshot<T>(_ keyPath: KeyPath<CallbackBox, T?>) -> T? {
      lock.lock()
      defer { lock.unlock() }
      guard active else { return nil }
      return self[keyPath: keyPath]
    }

    func clear() {
      lock.lock()
      active = false
      onStateChanged = nil
      onVideoFrame = nil
      onEncoderAdvice = nil
      onPointerEvent = nil
      onInputEvent = nil
      onCursorEvent = nil
      onAudioPacket = nil
      onAudioChannelPacket = nil
      onControlMessage = nil
      onLocalCandidate = nil
      lock.unlock()
    }
  }

  private let lock = NSLock()
  private var handle: OpaquePointer?
  private let box: CallbackBox
  private let retainedBox: Unmanaged<CallbackBox>

  public var localPort: UInt16 {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return 0 }
    return ls_transport_local_port(handle)
  }

  /// Creates a native Rust UDP transport session. Pass `configure` to register all callbacks
  /// synchronously BEFORE the Rust engine thread is spawned so early callbacks never race.
  public init?(
    sender: Bool,
    config: NativeTransportConfig = NativeTransportConfig(),
    configure: ((NativeTransportSession) -> Void)? = nil
  ) {
    let box = CallbackBox()
    self.box = box
    let retained = Unmanaged.passRetained(box)
    self.retainedBox = retained

    // Register caller callbacks strictly BEFORE starting the Rust I/O thread.
    configure?(self)

    var cbs = LsTransportCallbacks()
    cbs.on_state_changed = { stateRaw, rttUs, isLan, ctx in
      guard let ctx else { return }
      let cb = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue().snapshot(\.onStateChanged)
      cb?(NativeTransportState(rawValue: stateRaw) ?? .idle, rttUs, isLan != 0)
    }
    cbs.on_video_frame = { metaPtr, dataPtr, len, ctx in
      guard let ctx, let metaPtr, let dataPtr, len > 0 else { return }
      let cb = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue().snapshot(\.onVideoFrame)
      guard let cb else { return }
      let meta = NativeFrameMeta(c: metaPtr.pointee)
      let data = Data(bytes: dataPtr, count: len)
      cb(meta, data)
    }
    cbs.on_encoder_advice = { advPtr, ctx in
      guard let ctx, let advPtr else { return }
      let cb = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue().snapshot(\.onEncoderAdvice)
      cb?(NativeEncoderAdvice(c: advPtr.pointee))
    }
    cbs.on_pointer_event = { gen, seq, x, y, btn, mods, dx, dy, flags, ctx in
      guard let ctx else { return }
      let cb = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue().snapshot(\.onPointerEvent)
      cb?(NativePointerEvent(
        generation: gen,
        seq: seq,
        x: NativeCompactInput.decodeNormalized(x),
        y: NativeCompactInput.decodeNormalized(y),
        buttonsMask: btn,
        modsMask: mods,
        scrollDx: dx,
        scrollDy: dy,
        flags: flags
      ))
    }
    cbs.on_input_event = { gen, seq, kind, payloadPtr, len, ctx in
      guard let ctx else { return }
      let cb = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue().snapshot(\.onInputEvent)
      guard let cb else { return }
      let data = (payloadPtr != nil && len > 0) ? Data(bytes: payloadPtr!, count: len) : Data()
      cb(NativeReliableInputEvent(generation: gen, seq: seq, kind: kind, payload: data))
    }
    cbs.on_cursor_event = { seq, x, y, flags, ctx in
      guard let ctx else { return }
      let cb = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue().snapshot(\.onCursorEvent)
      cb?(seq, NativeCompactInput.decodeNormalized(x), NativeCompactInput.decodeNormalized(y), flags)
    }
    cbs.on_audio_packet = { channel, dataPtr, len, ctx in
      guard let ctx, let dataPtr, len > 0 else { return }
      let box = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue()
      let channelCb = box.snapshot(\.onAudioChannelPacket)
      let legacyCb = (channel == NativeAudioChannel.desktop || channel == NativeAudioChannel.virtualMic)
        ? box.snapshot(\.onAudioPacket)
        : nil
      guard channelCb != nil || legacyCb != nil else { return }
      let data = Data(bytes: dataPtr, count: len)
      channelCb?(channel, data)
      legacyCb?(channel == NativeAudioChannel.virtualMic, data)
    }
    cbs.on_control_message = { dataPtr, len, ctx in
      guard let ctx, let dataPtr, len > 0 else { return }
      let cb = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue().snapshot(\.onControlMessage)
      cb?(Data(bytes: dataPtr, count: len))
    }
    cbs.on_local_candidate = { jsonPtr, len, ctx in
      guard let ctx, let jsonPtr, len > 0 else { return }
      let cb = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue().snapshot(\.onLocalCandidate)
      guard let cb else { return }
      let data = Data(bytes: jsonPtr, count: len)
      if let json = String(data: data, encoding: .utf8), !json.isEmpty {
        cb(json)
      }
    }

    let advertised = config.advertisedIPs.joined(separator: ",")
    let turnJson: String? = (config.turnServersJson?.isEmpty == false) ? config.turnServersJson : nil
    let created: OpaquePointer? = config.bindAddr.withCString { bindCStr in
      advertised.withCString { advCStr in
        Self.withOptionalCString(config.stunServers) { stunCStr in
          Self.withOptionalCString(turnJson) { turnCStr in
            var cCfg = LsTransportConfig()
            cCfg.bind_addr = bindCStr
            cCfg.advertised_ips = advertised.isEmpty ? nil : advCStr
            cCfg.has_identity = 0
            cCfg.has_expected_peer = 0
            cCfg.initial_bitrate_bps = config.initialBitrateBps
            cCfg.min_bitrate_bps = config.minBitrateBps
            cCfg.max_bitrate_bps = config.maxBitrateBps
            cCfg.handshake_timeout_ms = config.handshakeTimeoutMs
            cCfg.frame_deadline_ms = config.frameDeadlineMs
            cCfg.supports_hevc = config.supportsHevc ? 1 : 0
            cCfg.supports_yuv444 = config.supportsYuv444 ? 1 : 0
            cCfg.supports_ltr = config.supportsLtr ? 1 : 0
            cCfg.stun_servers = stunCStr
            cCfg.turn_servers_json = turnCStr
            cCfg.turn_max_kbps = config.turnMaxKbps
            return sender
              ? ls_transport_create_sender(&cCfg, &cbs, retained.toOpaque())
              : ls_transport_create_receiver(&cCfg, &cbs, retained.toOpaque())
          }
        }
      }
    }
    guard let created else {
      box.clear()
      retained.release()
      return nil
    }
    lock.lock()
    self.handle = created
    lock.unlock()
  }

  deinit {
    close()
    retainedBox.release()
  }

  public func close() {
    let raw: OpaquePointer?
    lock.lock()
    raw = handle
    handle = nil
    lock.unlock()
    // Stop and join the Rust engine thread strictly BEFORE clearing callbacks/box state
    // so in-flight FFI callbacks never race teardown.
    if let raw {
      ls_transport_destroy(raw)
    }
    box.clear()
  }

  public func senderOfferJSON() -> String? {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return nil }
    var buf = [CChar](repeating: 0, count: 4096)
    let len = ls_transport_sender_local_offer_json(handle, &buf, buf.count)
    guard len > 0 else { return nil }
    return String(cString: buf)
  }

  public func senderAcceptAnswer(json: String) -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return false }
    let bytes = Array(json.utf8)
    return bytes.withUnsafeBufferPointer { raw in
      guard let base = raw.baseAddress else { return false }
      return ls_transport_sender_accept_answer_json(handle, UnsafeRawPointer(base).assumingMemoryBound(to: CChar.self), bytes.count) == 0
    }
  }

  public func receiverConnectOffer(json: String) -> String? {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return nil }
    let bytes = Array(json.utf8)
    var outBuf = [CChar](repeating: 0, count: 4096)
    let len: Int32 = bytes.withUnsafeBufferPointer { raw in
      guard let base = raw.baseAddress else { return -1 }
      return ls_transport_receiver_connect_offer_json(
        handle,
        UnsafeRawPointer(base).assumingMemoryBound(to: CChar.self),
        bytes.count,
        &outBuf,
        outBuf.count
      )
    }
    guard len > 0 else { return nil }
    return String(cString: outBuf)
  }

  public func queryEncoderAdvice(dirtyPct: UInt8) -> NativeEncoderAdvice? {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return nil }
    var adv = LsEncoderAdvice()
    guard ls_transport_query_encoder_advice(handle, dirtyPct, &adv) == 0 else { return nil }
    return NativeEncoderAdvice(c: adv)
  }

  @discardableResult
  public func sendVideoFrame(meta: NativeFrameMeta, data: Data) -> UInt32? {
    lock.lock(); defer { lock.unlock() }
    guard let handle, !data.isEmpty else { return nil }
    var cMeta = meta.cValue
    var assignedId: UInt32 = 0
    let rc: Int32 = data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return -1 }
      return ls_transport_send_video_frame(handle, &cMeta, base, data.count, &assignedId)
    }
    return rc == 0 ? assignedId : nil
  }

  public func notifyFrameDecoded(frameId: UInt32, ltrToken: UInt32, ok: Bool) {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return }
    _ = ls_transport_notify_frame_decoded(handle, frameId, ltrToken, ok ? 1 : 0)
  }

  /// Reports a soft discontinuity (e.g. receiver queue overflow or `refFrameId` gap) via
  /// `decode_ok = 2` so transport requests an LTR-preserving `RECOVERY_EXPIRED` instead of wiping
  /// `confirmed_ltr_token` (`decode_ok = 0` is reserved for actual hardware decoder failures).
  public func notifyFrameDiscontinuity(frameId: UInt32, ltrToken: UInt32) {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return }
    _ = ls_transport_notify_frame_decoded(handle, frameId, ltrToken, 2)
  }

  public func sendPointer(
    generation: UInt32,
    x: Double,
    y: Double,
    buttonsMask: UInt8 = 0,
    modsMask: UInt8 = 0,
    scrollDx: Int16 = 0,
    scrollDy: Int16 = 0,
    replaceable: Bool = true
  ) {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return }
    let flags: UInt8 = (replaceable ? UInt8(LS_POINTER_FLAG_REPLACEABLE) : 0)
      | ((scrollDx != 0 || scrollDy != 0) ? UInt8(LS_POINTER_FLAG_HAS_SCROLL) : 0)
    _ = ls_transport_send_pointer(
      handle,
      generation,
      NativeCompactInput.encodeNormalized(x),
      NativeCompactInput.encodeNormalized(y),
      buttonsMask,
      modsMask,
      scrollDx,
      scrollDy,
      flags
    )
  }

  public func sendInputEvent(generation: UInt32, kind: UInt8, payload: Data) {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return }
    if payload.isEmpty {
      _ = ls_transport_send_input_event(handle, generation, kind, nil, 0)
      return
    }
    payload.withUnsafeBytes { raw in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
      _ = ls_transport_send_input_event(handle, generation, kind, base, payload.count)
    }
  }

  public func sendCursor(seq: UInt32, x: Double, y: Double, flags: UInt8 = 0) {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return }
    _ = ls_transport_send_cursor(
      handle,
      seq,
      NativeCompactInput.encodeNormalized(x),
      NativeCompactInput.encodeNormalized(y),
      flags
    )
  }

  public func sendAudio(isMic: Bool, data: Data) {
    sendAudio(channel: isMic ? NativeAudioChannel.virtualMic : NativeAudioChannel.desktop, data: data)
  }

  public func sendAudio(channel: UInt8, data: Data) {
    lock.lock(); defer { lock.unlock() }
    guard let handle, !data.isEmpty else { return }
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
      _ = ls_transport_send_audio(handle, channel, base, data.count)
    }
  }

  public func sendControl(_ data: Data) {
    lock.lock(); defer { lock.unlock() }
    guard let handle, !data.isEmpty else { return }
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
      _ = ls_transport_send_control(handle, base, data.count)
    }
  }

  public func setInputGeneration(_ generation: UInt32, enabled: Bool) {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return }
    _ = ls_transport_set_input_generation(handle, generation, enabled ? 1 : 0)
  }

  public func resetRecovery() {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return }
    _ = ls_transport_reset_recovery(handle)
  }

  public func stats() -> NativeTransportStats? {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return nil }
    var st = LsTransportStats()
    guard ls_transport_get_stats(handle, &st) == 0 else { return nil }
    return NativeTransportStats(c: st)
  }

  public func activePeerAddr() -> String? {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return nil }
    var buf = [CChar](repeating: 0, count: 128)
    let len = ls_transport_active_peer_addr(handle, &buf, buf.count)
    guard len > 0 else { return nil }
    return String(cString: buf)
  }

  @discardableResult
  public func enableRelayFastStart() -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return false }
    return ls_transport_enable_relay_fast_start(handle) == 0
  }

  @discardableResult
  public func reprobeDirect() -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return false }
    return ls_transport_reprobe_direct(handle) == 0
  }

  @discardableResult
  public func addRemoteCandidateJson(_ json: String) -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return false }
    let bytes = Array(json.utf8)
    guard !bytes.isEmpty else { return false }
    return bytes.withUnsafeBufferPointer { raw in
      guard let base = raw.baseAddress else { return false }
      return ls_transport_add_remote_candidate_json(
        handle,
        UnsafeRawPointer(base).assumingMemoryBound(to: CChar.self),
        bytes.count
      ) == 0
    }
  }
}
