import Foundation
import LinkShellTransport

struct NativeTransportConfigIOS {
  var bindAddr: String = "0.0.0.0:0"
  var advertisedIPs: [String] = []
  var initialBitrateBps: UInt32 = 16_000_000
  var minBitrateBps: UInt32 = 300_000
  var maxBitrateBps: UInt32 = 55_000_000
  var handshakeTimeoutMs: UInt32 = 6000
  var frameDeadlineMs: UInt32 = 400
  var supportsHevc: Bool = true
  var supportsYuv444: Bool = false
  var supportsLtr: Bool = true
  var stunServers: String? = nil
  var turnServersJson: String? = nil
  var turnMaxKbps: UInt32 = 0
}

struct NativeTransportStatsIOS: Sendable {
  let state: NativeTransportState
  let isLan: Bool
  let isRelayed: Bool
  let rttUs: UInt32
  let minRttUs: UInt32
  let owdExcessUs: UInt32
  let targetBitrateBps: UInt32
  let pacingBitrateBps: UInt32
  let deliveredBitrateBps: UInt32
  let fecOverheadPct: UInt32
  let randomLossRate: Float
  let congestionLossRate: Float
  let packetsSent: UInt64
  let packetsReceived: UInt64
  let bytesSent: UInt64
  let bytesReceived: UInt64
  let framesSent: UInt64
  let framesReceived: UInt64
  let fecRecoveredShards: UInt64
  let nackRetransmits: UInt64
  let ltrRecoveries: UInt64
  let keyframeRecoveries: UInt64
  let replayRejects: UInt64
  let authRejects: UInt64

  fileprivate init(c: LsTransportStats) {
    state = NativeTransportState(rawValue: c.state) ?? .idle
    isLan = c.is_lan != 0
    isRelayed = c.is_relayed != 0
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
  }
}

/// Safe Swift owner of a Rust `LsTransport` receiver instance linked from `LinkShellTransport.xcframework`.
/// Callback closures are synchronized behind `CallbackBox.lock` so the Rust I/O thread never races
/// Swift configuration, and early trickled local candidates are buffered until `onLocalCandidate` is wired.
final class NativeTransportSessionIOS {
  private final class CallbackBox {
    let lock = NSLock()
    var closed = false
    var onStateChanged: ((NativeTransportState, UInt32, Bool) -> Void)?
    var onVideoFrame: ((NativeFrameMeta, Data) -> Void)?
    var onCursorEvent: ((UInt32, Double, Double, UInt8) -> Void)?
    var onAudioPacket: ((UInt8, Data) -> Void)?
    var onControlMessage: ((Data) -> Void)?
    var onLocalCandidate: ((String) -> Void)?
    var bufferedCandidates: [String] = []
  }

  var onStateChanged: ((NativeTransportState, UInt32, Bool) -> Void)? {
    get { box.lock.withLock { box.onStateChanged } }
    set { box.lock.withLock { box.onStateChanged = newValue } }
  }
  var onVideoFrame: ((NativeFrameMeta, Data) -> Void)? {
    get { box.lock.withLock { box.onVideoFrame } }
    set { box.lock.withLock { box.onVideoFrame = newValue } }
  }
  var onCursorEvent: ((UInt32, Double, Double, UInt8) -> Void)? {
    get { box.lock.withLock { box.onCursorEvent } }
    set { box.lock.withLock { box.onCursorEvent = newValue } }
  }
  var onAudioPacket: ((UInt8, Data) -> Void)? {
    get { box.lock.withLock { box.onAudioPacket } }
    set { box.lock.withLock { box.onAudioPacket = newValue } }
  }
  var onControlMessage: ((Data) -> Void)? {
    get { box.lock.withLock { box.onControlMessage } }
    set { box.lock.withLock { box.onControlMessage = newValue } }
  }
  var onLocalCandidate: ((String) -> Void)? {
    get { box.lock.withLock { box.onLocalCandidate } }
    set {
      let queued: [String] = box.lock.withLock {
        box.onLocalCandidate = newValue
        guard newValue != nil, !box.closed, !box.bufferedCandidates.isEmpty else { return [] }
        let pending = box.bufferedCandidates
        box.bufferedCandidates.removeAll()
        return pending
      }
      if let handler = newValue {
        for candidate in queued { handler(candidate) }
      }
    }
  }

  private let lock = NSLock()
  private var handle: OpaquePointer?
  private let box: CallbackBox
  private let retainedBox: Unmanaged<CallbackBox>

  var localPort: UInt16 {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return 0 }
    return ls_transport_local_port(handle)
  }

  init?(config: NativeTransportConfigIOS = NativeTransportConfigIOS()) {
    let box = CallbackBox()
    self.box = box
    let retained = Unmanaged.passRetained(box)
    self.retainedBox = retained

    var cbs = LsTransportCallbacks()
    cbs.on_state_changed = { stateRaw, rttUs, isLan, ctx in
      guard let ctx else { return }
      let b = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue()
      let handler = b.lock.withLock { b.closed ? nil : b.onStateChanged }
      handler?(NativeTransportState(rawValue: stateRaw) ?? .idle, rttUs, isLan != 0)
    }
    cbs.on_video_frame = { metaPtr, dataPtr, len, ctx in
      guard let ctx, let metaPtr, let dataPtr, len > 0 else { return }
      let b = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue()
      let handler = b.lock.withLock { b.closed ? nil : b.onVideoFrame }
      guard let handler else { return }
      let c = metaPtr.pointee
      let meta = NativeFrameMeta(
        frameId: c.frame_id,
        refFrameId: c.ref_frame_id,
        ltrToken: c.ltr_token,
        capturedUs: c.captured_us,
        width: c.width,
        height: c.height,
        codec: c.codec == UInt8(LS_CODEC_HEVC.rawValue) ? .hevc : .h264,
        chroma: c.chroma == UInt8(LS_CHROMA_444.rawValue) ? .yuv444 : .yuv420,
        flags: c.flags,
        dirtyPct: c.dirty_pct
      )
      handler(meta, Data(bytes: dataPtr, count: len))
    }
    cbs.on_cursor_event = { seq, x, y, flags, ctx in
      guard let ctx else { return }
      let b = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue()
      let handler = b.lock.withLock { b.closed ? nil : b.onCursorEvent }
      handler?(seq, NativeCompactInput.decodeNormalized(x), NativeCompactInput.decodeNormalized(y), flags)
    }
    cbs.on_audio_packet = { channel, dataPtr, len, ctx in
      guard let ctx, let dataPtr, len > 0 else { return }
      let b = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue()
      let handler = b.lock.withLock { b.closed ? nil : b.onAudioPacket }
      handler?(channel, Data(bytes: dataPtr, count: len))
    }
    cbs.on_control_message = { dataPtr, len, ctx in
      guard let ctx, let dataPtr, len > 0 else { return }
      let b = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue()
      let handler = b.lock.withLock { b.closed ? nil : b.onControlMessage }
      handler?(Data(bytes: dataPtr, count: len))
    }
    cbs.on_local_candidate = { jsonPtr, len, ctx in
      guard let ctx, let jsonPtr, len > 0 else { return }
      let raw = UnsafeBufferPointer(start: UnsafeRawPointer(jsonPtr).assumingMemoryBound(to: UInt8.self), count: len)
      guard let json = String(bytes: raw, encoding: .utf8), !json.isEmpty else { return }
      let b = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue()
      let handler: ((String) -> Void)? = b.lock.withLock {
        guard !b.closed else { return nil }
        if let h = b.onLocalCandidate { return h }
        if b.bufferedCandidates.count < 32 { b.bufferedCandidates.append(json) }
        return nil
      }
      handler?(json)
    }

    let advertised = config.advertisedIPs.joined(separator: ",")
    let created: OpaquePointer? = config.bindAddr.withCString { bindCStr in
      advertised.withCString { advCStr in
        Self.withOptionalCString(config.stunServers) { stunCStr in
          Self.withOptionalCString(config.turnServersJson) { turnCStr in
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
            return ls_transport_create_receiver(&cCfg, &cbs, retained.toOpaque())
          }
        }
      }
    }
    guard let created else {
      retained.release()
      return nil
    }
    self.handle = created
  }

  deinit {
    close()
    retainedBox.release()
  }

  private static func withOptionalCString<R>(_ value: String?, _ body: (UnsafePointer<CChar>?) -> R) -> R {
    guard let value else { return body(nil) }
    return value.withCString { body($0) }
  }

  func close() {
    box.lock.withLock {
      box.closed = true
      box.onStateChanged = nil
      box.onVideoFrame = nil
      box.onCursorEvent = nil
      box.onAudioPacket = nil
      box.onControlMessage = nil
      box.onLocalCandidate = nil
      box.bufferedCandidates.removeAll()
    }
    let raw: OpaquePointer?
    lock.lock()
    raw = handle
    handle = nil
    lock.unlock()
    if let raw {
      ls_transport_destroy(raw)
    }
  }

  func receiverConnectOffer(json: String) -> String? {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return nil }
    let bytes = Array(json.utf8)
    var outBuf = [CChar](repeating: 0, count: 16384)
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

  @discardableResult
  func enableRelayFastStart() -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return false }
    return ls_transport_enable_relay_fast_start(handle) == 0
  }

  @discardableResult
  func reprobeDirect() -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return false }
    return ls_transport_reprobe_direct(handle) == 0
  }

  @discardableResult
  func addRemoteCandidate(json: String) -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard let handle, !json.isEmpty else { return false }
    let bytes = Array(json.utf8)
    return bytes.withUnsafeBufferPointer { raw in
      guard let base = raw.baseAddress else { return false }
      return ls_transport_add_remote_candidate_json(
        handle,
        UnsafeRawPointer(base).assumingMemoryBound(to: CChar.self),
        bytes.count
      ) == 0
    }
  }

  func notifyFrameDecoded(frameId: UInt32, ltrToken: UInt32, ok: Bool) {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return }
    _ = ls_transport_notify_frame_decoded(handle, frameId, ltrToken, ok ? 1 : 0)
  }

  /// Reports a soft discontinuity (queue shed or `refFrameId` gap with intact VT DPB) via
  /// `decode_ok = 2` so transport requests an LTR-preserving `RECOVERY_EXPIRED`.
  func notifyFrameDiscontinuity(frameId: UInt32, ltrToken: UInt32) {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return }
    _ = ls_transport_notify_frame_decoded(handle, frameId, ltrToken, 2)
  }

  func sendPointer(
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

  func sendInputEvent(generation: UInt32, kind: UInt8, payload: Data) {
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

  func sendAudio(channel: UInt8, data: Data) {
    lock.lock(); defer { lock.unlock() }
    guard let handle, !data.isEmpty else { return }
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
      _ = ls_transport_send_audio(handle, channel, base, data.count)
    }
  }

  func sendAudio(isMic: Bool, data: Data) {
    sendAudio(channel: isMic ? LiveAudioChannel.virtualMic.rawValue : LiveAudioChannel.desktop.rawValue, data: data)
  }

  func sendControl(_ data: Data) {
    lock.lock(); defer { lock.unlock() }
    guard let handle, !data.isEmpty else { return }
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
      _ = ls_transport_send_control(handle, base, data.count)
    }
  }

  func resetRecovery() {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return }
    _ = ls_transport_reset_recovery(handle)
  }

  func stats() -> NativeTransportStatsIOS? {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return nil }
    var st = LsTransportStats()
    guard ls_transport_get_stats(handle, &st) == 0 else { return nil }
    return NativeTransportStatsIOS(c: st)
  }

  func activePeerAddr() -> String? {
    lock.lock(); defer { lock.unlock() }
    guard let handle else { return nil }
    var buf = [CChar](repeating: 0, count: 128)
    let len = ls_transport_active_peer_addr(handle, &buf, buf.count)
    guard len > 0 else { return nil }
    return String(cString: buf)
  }
}
