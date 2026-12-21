import Foundation

// MARK: - Live Control & Mode Types (`live-contracts.md` §2)

enum LiveMode: String, Equatable {
  case tutor
  case copilot

  init(raw: String?) {
    self = raw == "copilot" ? .copilot : .tutor
  }
}

struct LiveFence: Equatable {
  enum Kind: String, Equatable {
    case full
    case display
    case apps
  }

  let kind: Kind
  let displayId: String?
  let bundleIds: Set<String>

  static let full = LiveFence(kind: .full, displayId: nil, bundleIds: [])

  init(kind: Kind, displayId: String? = nil, bundleIds: Set<String> = []) {
    self.kind = kind
    self.displayId = displayId
    self.bundleIds = bundleIds
  }

  init(dictionary: [String: Any]?) {
    guard let dict = dictionary,
          let rawKind = dict["kind"] as? String,
          let parsedKind = Kind(rawValue: rawKind) else {
      self = .full
      return
    }
    let displayId = (dict["displayId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    let bundles = Set(((dict["bundleIds"] as? [String]) ?? []).filter { !$0.isEmpty })
    self.init(kind: parsedKind, displayId: displayId, bundleIds: bundles)
  }
}

enum LiveBargeInReason: String, Equatable {
  case localMouse = "local_mouse"
  case localKey = "local_key"
  case emergencyStop = "emergency_stop"
  case remoteInput = "remote_input"
  case speechEnd = "speech_end"
}

enum LivePrivacyReason: String, Equatable {
  case secureInput = "secure_input"
  case passwordApp = "password_app"
  case secureField = "secure_field"
  case screenLocked = "screen_locked"
}

enum LiveExecAbortReason: String, Equatable {
  case bargeIn = "barge_in"
  case outOfFence = "out_of_fence"
  case privacy = "privacy"
  case axStale = "ax_stale"
  case staleObservation = "stale_observation"
  case superseded = "superseded"
  case error = "error"
}

// MARK: - Binary Framing (`live-contracts.md` §2.3)

enum LiveBinaryKind: UInt8, Equatable {
  case videoFrame = 0x01
  case micUplink = 0x02
  case aiAudio = 0x03
  case aiAudioFlush = 0x04
  case axSnapshot = 0x05
}

enum LiveBinaryFlags {
  static let videoIsROI: UInt16 = 1 << 0
  static let videoIsSettleRefine: UInt16 = 1 << 1
  static let micVoiceActive: UInt16 = 1 << 0
  static let micSpeechEnd: UInt16 = 1 << 1
  static let aiAudioDuckDesktop: UInt16 = 1 << 0
}

/// 8-byte big-endian audio header carried in `meta` for `0x02`, `0x03`, `0x04`.
struct LiveAudioHeader: Equatable {
  static let byteCount = 8

  let sampleRate: UInt32
  let epoch: UInt16
  let channels: UInt16

  func encode() -> Data {
    var out = Data(capacity: Self.byteCount)
    out.append(UInt8(truncatingIfNeeded: sampleRate >> 24))
    out.append(UInt8(truncatingIfNeeded: sampleRate >> 16))
    out.append(UInt8(truncatingIfNeeded: sampleRate >> 8))
    out.append(UInt8(truncatingIfNeeded: sampleRate))
    out.append(UInt8(truncatingIfNeeded: epoch >> 8))
    out.append(UInt8(truncatingIfNeeded: epoch))
    out.append(UInt8(truncatingIfNeeded: channels >> 8))
    out.append(UInt8(truncatingIfNeeded: channels))
    return out
  }

  static func decode(_ data: Data) -> LiveAudioHeader? {
    guard data.count == Self.byteCount else { return nil }
    let s = data.startIndex
    let rate = (UInt32(data[s]) << 24)
      | (UInt32(data[s + 1]) << 16)
      | (UInt32(data[s + 2]) << 8)
      | UInt32(data[s + 3])
    let epoch = (UInt16(data[s + 4]) << 8) | UInt16(data[s + 5])
    let channels = (UInt16(data[s + 6]) << 8) | UInt16(data[s + 7])
    return LiveAudioHeader(sampleRate: rate, epoch: epoch, channels: channels)
  }
}

/// 12-byte big-endian frame on `LiveBinaryPipe`:
/// `[u8 version=1][u8 kind][u16 flags BE][u32 meta_len BE][u32 payload_len BE][meta][payload]`
struct LiveBinaryFrame: Equatable {
  static let version: UInt8 = 1
  static let headerBytes = 12
  static let maxMetaBytes = 16 * 1024
  static let maxPayloadBytes = 2 * 1024 * 1024

  let kind: LiveBinaryKind
  let flags: UInt16
  let meta: Data
  let payload: Data

  init(kind: LiveBinaryKind, flags: UInt16 = 0, meta: Data = Data(), payload: Data = Data()) {
    self.kind = kind
    self.flags = flags
    self.meta = meta
    self.payload = payload
  }

  func encode() -> Data? {
    guard meta.count <= Self.maxMetaBytes, payload.count <= Self.maxPayloadBytes else { return nil }
    let metaLen = UInt32(meta.count)
    let payloadLen = UInt32(payload.count)
    var out = Data(capacity: Self.headerBytes + meta.count + payload.count)
    out.append(Self.version)
    out.append(kind.rawValue)
    out.append(UInt8(truncatingIfNeeded: flags >> 8))
    out.append(UInt8(truncatingIfNeeded: flags))
    out.append(UInt8(truncatingIfNeeded: metaLen >> 24))
    out.append(UInt8(truncatingIfNeeded: metaLen >> 16))
    out.append(UInt8(truncatingIfNeeded: metaLen >> 8))
    out.append(UInt8(truncatingIfNeeded: metaLen))
    out.append(UInt8(truncatingIfNeeded: payloadLen >> 24))
    out.append(UInt8(truncatingIfNeeded: payloadLen >> 16))
    out.append(UInt8(truncatingIfNeeded: payloadLen >> 8))
    out.append(UInt8(truncatingIfNeeded: payloadLen))
    if !meta.isEmpty { out.append(meta) }
    if !payload.isEmpty { out.append(payload) }
    return out
  }
}

/// Incremental stream decoder for `LiveBinaryFrame` over a Unix domain socket.
struct LiveBinaryFrameDecoder {
  enum DecodeError: Error, Equatable {
    case invalidVersion(UInt8)
    case unknownKind(UInt8)
    case metaTooLarge(UInt32)
    case payloadTooLarge(UInt32)
  }

  private var buffer = Data()

  mutating func append(_ chunk: Data) throws -> [LiveBinaryFrame] {
    guard !chunk.isEmpty else { return [] }
    buffer.append(chunk)
    var frames: [LiveBinaryFrame] = []
    var offset = buffer.startIndex

    while buffer.endIndex - offset >= LiveBinaryFrame.headerBytes {
      let version = buffer[offset]
      guard version == LiveBinaryFrame.version else {
        buffer.removeAll()
        throw DecodeError.invalidVersion(version)
      }
      let rawKind = buffer[offset + 1]
      guard let kind = LiveBinaryKind(rawValue: rawKind) else {
        buffer.removeAll()
        throw DecodeError.unknownKind(rawKind)
      }
      let flags = (UInt16(buffer[offset + 2]) << 8) | UInt16(buffer[offset + 3])
      let metaLen = (UInt32(buffer[offset + 4]) << 24)
        | (UInt32(buffer[offset + 5]) << 16)
        | (UInt32(buffer[offset + 6]) << 8)
        | UInt32(buffer[offset + 7])
      let payloadLen = (UInt32(buffer[offset + 8]) << 24)
        | (UInt32(buffer[offset + 9]) << 16)
        | (UInt32(buffer[offset + 10]) << 8)
        | UInt32(buffer[offset + 11])

      guard Int(metaLen) <= LiveBinaryFrame.maxMetaBytes else {
        buffer.removeAll()
        throw DecodeError.metaTooLarge(metaLen)
      }
      guard Int(payloadLen) <= LiveBinaryFrame.maxPayloadBytes else {
        buffer.removeAll()
        throw DecodeError.payloadTooLarge(payloadLen)
      }

      let totalLen = LiveBinaryFrame.headerBytes + Int(metaLen) + Int(payloadLen)
      guard buffer.endIndex - offset >= totalLen else { break }

      let metaStart = offset + LiveBinaryFrame.headerBytes
      let payloadStart = metaStart + Int(metaLen)
      let frameEnd = payloadStart + Int(payloadLen)
      let meta = metaLen > 0 ? Data(buffer[metaStart..<payloadStart]) : Data()
      let payload = payloadLen > 0 ? Data(buffer[payloadStart..<frameEnd]) : Data()
      frames.append(LiveBinaryFrame(kind: kind, flags: flags, meta: meta, payload: payload))
      offset = frameEnd
    }

    if offset > buffer.startIndex {
      buffer.removeSubrange(buffer.startIndex..<offset)
    }
    return frames
  }
}

// MARK: - Compact AX Snapshot (`live-contracts.md` §2.4)

struct LiveAxElement: Equatable {
  let id: String
  let r: String
  let t: String?
  let v: String?
  let b: [Double]
  let ax: [String]?
  let f: Bool?
  let dis: Bool?

  func toDictionary() -> [String: Any] {
    var d: [String: Any] = ["id": id, "r": r, "b": b]
    if let t, !t.isEmpty { d["t"] = t }
    if let v, !v.isEmpty { d["v"] = v }
    if let ax, !ax.isEmpty { d["ax"] = ax }
    if f == true { d["f"] = true }
    if dis == true { d["dis"] = true }
    return d
  }
}

struct LiveAxSnapshot: Equatable {
  struct DisplayInfo: Equatable {
    let id: String
    let w: Int
    let h: Int
    let scale: Double

    func toDictionary() -> [String: Any] {
      ["id": id, "w": w, "h": h, "scale": scale]
    }
  }

  struct FrontAppInfo: Equatable {
    let bundle: String
    let title: String
    let pid: Int

    func toDictionary() -> [String: Any] {
      ["bundle": bundle, "title": title, "pid": pid]
    }
  }

  let seq: Int
  let tsMs: Int64
  let display: DisplayInfo
  let frontApp: FrontAppInfo
  let windowRect: [Double]?
  let sparse: Bool
  let hash: String
  let elements: [LiveAxElement]

  func toDictionary() -> [String: Any] {
    var d: [String: Any] = [
      "seq": seq,
      "tsMs": tsMs,
      "display": display.toDictionary(),
      "frontApp": frontApp.toDictionary(),
      "sparse": sparse,
      "hash": hash,
      "elements": elements.map { $0.toDictionary() },
    ]
    if let windowRect { d["windowRect"] = windowRect }
    return d
  }

  func toJSONData() -> Data? {
    try? JSONSerialization.data(withJSONObject: toDictionary())
  }
}

// MARK: - Action Schema (`live-contracts.md` §2.2)

enum LiveAction: Equatable {
  case axPress(axId: String, axSeq: Int)
  case axSetValue(axId: String, axSeq: Int, value: String)
  case axShowMenu(axId: String, axSeq: Int)
  case click(x: Double, y: Double, button: String, clicks: Int)
  case move(x: Double, y: Double)
  case drag(fromX: Double, fromY: Double, toX: Double, toY: Double, waypoints: [[Double]] = [])
  case scroll(x: Double, y: Double, dx: Double, dy: Double)
  case type(text: String)
  case key(key: String, mods: [String])
  case wait(ms: Int)

  static func parse(_ dict: [String: Any]) -> LiveAction? {
    guard let kind = dict["kind"] as? String else { return nil }
    func num(_ key: String) -> Double? {
      guard let v = (dict[key] as? NSNumber)?.doubleValue, v.isFinite else { return nil }
      return v
    }
    switch kind {
    case "ax_press":
      guard let id = dict["axId"] as? String, !id.isEmpty,
            let seq = (dict["axSeq"] as? NSNumber)?.intValue else { return nil }
      return .axPress(axId: id, axSeq: seq)
    case "ax_set_value":
      guard let id = dict["axId"] as? String, !id.isEmpty,
            let seq = (dict["axSeq"] as? NSNumber)?.intValue,
            let val = dict["value"] as? String else { return nil }
      return .axSetValue(axId: id, axSeq: seq, value: val)
    case "ax_show_menu":
      guard let id = dict["axId"] as? String, !id.isEmpty,
            let seq = (dict["axSeq"] as? NSNumber)?.intValue else { return nil }
      return .axShowMenu(axId: id, axSeq: seq)
    case "click":
      guard let x = num("x"), let y = num("y") else { return nil }
      let rawButton = (dict["button"] as? String)?.lowercased() ?? "left"
      let button = rawButton == "right" ? "right" : "left"
      let clicks = min(max((dict["clicks"] as? NSNumber)?.intValue ?? 1, 1), 2)
      return .click(x: x, y: y, button: button, clicks: clicks)
    case "move":
      guard let x = num("x"), let y = num("y") else { return nil }
      return .move(x: x, y: y)
    case "drag":
      guard let from = dict["from"] as? [NSNumber], from.count == 2,
            let to = dict["to"] as? [NSNumber], to.count == 2 else { return nil }
      let fx = from[0].doubleValue, fy = from[1].doubleValue
      let tx = to[0].doubleValue, ty = to[1].doubleValue
      guard fx.isFinite, fy.isFinite, tx.isFinite, ty.isFinite else { return nil }
      var parsedWaypoints: [[Double]] = []
      if let rawPts = dict["waypoints"] as? [[NSNumber]] {
        for pt in rawPts.prefix(12) where pt.count == 2 {
          let wx = pt[0].doubleValue, wy = pt[1].doubleValue
          if wx.isFinite && wy.isFinite {
            parsedWaypoints.append([wx, wy])
          }
        }
      }
      return .drag(fromX: fx, fromY: fy, toX: tx, toY: ty, waypoints: parsedWaypoints)
    case "scroll":
      guard let x = num("x"), let y = num("y") else { return nil }
      let dx = num("dx") ?? 0
      let dy = num("dy") ?? 0
      return .scroll(x: x, y: y, dx: dx, dy: dy)
    case "type":
      guard let text = dict["text"] as? String else { return nil }
      return .type(text: text)
    case "key":
      guard let key = dict["key"] as? String, !key.isEmpty else { return nil }
      let mods = (dict["mods"] as? [String]) ?? []
      return .key(key: key, mods: mods)
    case "wait":
      let ms = min(max((dict["ms"] as? NSNumber)?.intValue ?? 0, 0), 1500)
      return .wait(ms: ms)
    default:
      return nil
    }
  }
}
