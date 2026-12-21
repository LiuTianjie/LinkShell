import Darwin
import Foundation

enum NativeTransportState: UInt32, Sendable {
  case idle = 0
  case connecting = 1
  case connected = 2
  case disconnected = 3
  case failed = 4
}

enum NativeVideoCodec: UInt8, Sendable {
  case h264 = 1
  case hevc = 2

  var label: String { self == .hevc ? "H265" : "H264" }
}

enum NativeChromaMode: UInt8, Sendable {
  case yuv420 = 0
  case yuv444 = 1

  var label: String { self == .yuv444 ? "4:4:4" : "4:2:0" }
}

enum NativeFrameFlags {
  static let key: UInt8 = 1 << 0
  static let ltrRefresh: UInt8 = 1 << 1
  static let ltrMark: UInt8 = 1 << 2
  static let yuv444: UInt8 = 1 << 3
}

enum NativeInputKind: UInt8 {
  case mouseDown = 1
  case mouseUp = 2
  case scroll = 3
  case keyPress = 4
  case keyDown = 5
  case keyUp = 6
  case text = 7
  case releaseAll = 8
  case jsonCompat = 9
  case liveBargeIn = 10
}

enum LiveBargeInReason: UInt8, Sendable {
  case touchOrMouse = 0
  case keyboard = 1
  case emergencyStop = 2
  case speechEnd = 3
}

enum LiveAudioChannel: UInt8, Sendable {
  case desktop = 0
  case virtualMic = 1
  case liveAi = 2
  case liveMic = 3
}

enum NativeButtonMask {
  static let left: UInt8 = 1 << 0
  static let right: UInt8 = 1 << 1
  static let middle: UInt8 = 1 << 2
}

enum NativeModMask {
  static let cmd: UInt8 = 1 << 0
  static let shift: UInt8 = 1 << 1
  static let alt: UInt8 = 1 << 2
  static let ctrl: UInt8 = 1 << 3
}

enum NativePointerFlags {
  static let replaceable: UInt8 = 1 << 0
  static let hasScroll: UInt8 = 1 << 1
}

struct NativeFrameMeta: Sendable, Equatable {
  var frameId: UInt32
  var refFrameId: UInt32
  var ltrToken: UInt32
  var capturedUs: UInt64
  var width: UInt16
  var height: UInt16
  var codec: NativeVideoCodec
  var chroma: NativeChromaMode
  var flags: UInt8
  var dirtyPct: UInt8

  var isKey: Bool { (flags & NativeFrameFlags.key) != 0 }
  var isLtrRefresh: Bool { (flags & NativeFrameFlags.ltrRefresh) != 0 }
  var isLtrMark: Bool { (flags & NativeFrameFlags.ltrMark) != 0 }
  var isYuv444: Bool { chroma == .yuv444 || (flags & NativeFrameFlags.yuv444) != 0 }
}

enum NativeDecodeFeedback: Equatable, Sendable {
  /// Hardware decode succeeded (or stored parameter sets) -> `decode_ok = 1`.
  case ok
  /// Non-VT queue shed or continuity gap with intact DPB -> `decode_ok = 2` (`RECOVERY_EXPIRED`).
  case discontinuity
  /// Cold start, parameter-set mismatch, or actual VT failure -> `decode_ok = 0` (`RECOVERY_DECODE_ERR`).
  case error
}

enum NativeScreenPath: String, Sendable {
  case lan
  case direct
  case relay

  static func resolve(isLan: Bool, isRelayed: Bool) -> NativeScreenPath {
    if isRelayed { return .relay }
    return isLan ? .lan : .direct
  }
}

/// Compact binary input codec converting between LinkShell input commands and fixed binary payloads
/// matching `packages/transport-rs/include/linkshell_transport.h` (zero JSON on the hot path).
enum NativeCompactInput {
  /// Stays safely below `transport-rs`'s 800-byte reliable text payload cap so multi-byte CJK/emoji
  /// pastes chunk cleanly along Unicode scalar boundaries without silent drops.
  static let maxTextChunkUTF8Bytes = 768

  static func encodeNormalized(_ value: Double) -> UInt16 {
    guard value.isFinite else { return 0 }
    return UInt16((min(max(value, 0.0), 1.0) * 65535.0).rounded())
  }

  static func decodeNormalized(_ raw: UInt16) -> Double {
    Double(raw) / 65535.0
  }

  static func buttonCode(_ name: String) -> UInt8 {
    switch name {
    case "left": return 1
    case "right": return 2
    case "middle": return 3
    default: return 0
    }
  }

  static func buttonName(_ code: UInt8) -> String? {
    switch code {
    case 1: return "left"
    case 2: return "right"
    case 3: return "middle"
    default: return nil
    }
  }

  static func encodeModifiers(_ names: [String]?) -> UInt8 {
    guard let names else { return 0 }
    var mask: UInt8 = 0
    for name in names {
      switch name {
      case "cmd": mask |= NativeModMask.cmd
      case "shift": mask |= NativeModMask.shift
      case "alt": mask |= NativeModMask.alt
      case "ctrl": mask |= NativeModMask.ctrl
      default: break
      }
    }
    return mask
  }

  static func decodeModifiers(_ mask: UInt8) -> [String] {
    var out: [String] = []
    if (mask & NativeModMask.cmd) != 0 { out.append("cmd") }
    if (mask & NativeModMask.shift) != 0 { out.append("shift") }
    if (mask & NativeModMask.alt) != 0 { out.append("alt") }
    if (mask & NativeModMask.ctrl) != 0 { out.append("ctrl") }
    return out
  }

  static func encodeScrollDelta(_ pixels: Double) -> Int16 {
    guard pixels.isFinite else { return 0 }
    return Int16(clamping: Int((pixels * 10.0).rounded()))
  }

  static func splitTextChunks(_ text: String, maxBytes: Int = maxTextChunkUTF8Bytes) -> [String] {
    guard !text.isEmpty, maxBytes >= 4 else { return [] }
    if text.utf8.count <= maxBytes { return [text] }
    var chunks: [String] = []
    var current = ""
    var byteCount = 0
    for scalar in text.unicodeScalars {
      let len = scalar.utf8.count
      if byteCount + len > maxBytes, !current.isEmpty {
        chunks.append(current)
        current = ""
        byteCount = 0
      }
      current.unicodeScalars.append(scalar)
      byteCount += len
    }
    if !current.isEmpty {
      chunks.append(current)
    }
    return chunks
  }

  /// Packs a reliable input command dictionary into one or more `(kind, compactBinaryPayload)`
  /// tuples. Long `text` payloads are split into <= 768-byte UTF-8 chunks automatically.
  static func packCommands(command: [String: Any]) -> [(kind: UInt8, payload: Data)] {
    guard let kind = command["t"] as? String else { return [] }
    if kind == "text" {
      guard let text = command["s"] as? String, !text.isEmpty else { return [] }
      return splitTextChunks(text).map { (NativeInputKind.text.rawValue, Data($0.utf8)) }
    }
    guard let single = pack(command: command) else { return [] }
    return [single]
  }

  static func pack(command: [String: Any]) -> (kind: UInt8, payload: Data)? {
    guard let kind = command["t"] as? String else { return nil }
    switch kind {
    case "down", "up":
      guard let btn = command["b"] as? String else { return nil }
      let bCode = buttonCode(btn)
      guard bCode != 0 else { return nil }
      let clicks = UInt8(clamping: (command["n"] as? NSNumber)?.intValue ?? 1)
      let mods = encodeModifiers(command["m"] as? [String])
      let k = kind == "down" ? NativeInputKind.mouseDown.rawValue : NativeInputKind.mouseUp.rawValue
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
      var dxi = encodeScrollDelta(dx).bigEndian
      var dyi = encodeScrollDelta(dy).bigEndian
      withUnsafeBytes(of: &dxi) { buf.append(contentsOf: $0) }
      withUnsafeBytes(of: &dyi) { buf.append(contentsOf: $0) }
      buf.append(mods)
      buf.append(continuous)
      buf.append(phase)
      buf.append(momentum)
      return (NativeInputKind.scroll.rawValue, buf)
    case "keydown", "keyup":
      guard let code = command["c"] as? String, !code.isEmpty, code.utf8.count <= 64 else { return nil }
      let repeated: UInt8 = (command["r"] as? Bool == true) ? 1 : 0
      var buf = Data(capacity: 1 + code.utf8.count)
      buf.append(repeated)
      buf.append(contentsOf: code.utf8)
      let k = kind == "keydown" ? NativeInputKind.keyDown.rawValue : NativeInputKind.keyUp.rawValue
      return (k, buf)
    case "key":
      guard let key = command["k"] as? String, !key.isEmpty, key.utf8.count <= 32 else { return nil }
      let mods = encodeModifiers(command["m"] as? [String])
      var buf = Data(capacity: 1 + key.utf8.count)
      buf.append(mods)
      buf.append(contentsOf: key.utf8)
      return (NativeInputKind.keyPress.rawValue, buf)
    case "text":
      guard let text = command["s"] as? String, !text.isEmpty, text.utf8.count <= 800 else { return nil }
      return (NativeInputKind.text.rawValue, Data(text.utf8))
    case "releaseAll":
      return (NativeInputKind.releaseAll.rawValue, Data())
    case "prompt":
      guard let json = try? JSONSerialization.data(withJSONObject: command), json.count <= 850 else { return nil }
      return (NativeInputKind.jsonCompat.rawValue, json)
    default:
      return nil
    }
  }

  static func unpack(kind: UInt8, payload: Data, seq: UInt32, generation: UInt32) -> [String: Any]? {
    let bytes = [UInt8](payload)
    switch kind {
    case NativeInputKind.mouseDown.rawValue, NativeInputKind.mouseUp.rawValue:
      guard bytes.count >= 3, let btn = buttonName(bytes[0]) else { return nil }
      var cmd: [String: Any] = [
        "t": kind == NativeInputKind.mouseDown.rawValue ? "down" : "up",
        "b": btn,
        "n": Int(max(1, min(3, bytes[1]))),
        "i": Int(seq),
        "screenGeneration": Int(generation),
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
    case NativeInputKind.scroll.rawValue:
      guard bytes.count >= 5 else { return nil }
      let dxi = Int16(bitPattern: (UInt16(bytes[0]) << 8) | UInt16(bytes[1]))
      let dyi = Int16(bitPattern: (UInt16(bytes[2]) << 8) | UInt16(bytes[3]))
      var cmd: [String: Any] = [
        "t": "scroll",
        "dx": Double(dxi) / 10.0,
        "dy": Double(dyi) / 10.0,
        "i": Int(seq),
        "screenGeneration": Int(generation),
      ]
      let mods = decodeModifiers(bytes[4])
      if !mods.isEmpty { cmd["m"] = mods }
      if bytes.count >= 8 {
        if bytes[5] != 0 { cmd["c"] = true }
        if bytes[6] != 0 { cmd["p"] = Int(bytes[6]) }
        if bytes[7] != 0 { cmd["mp"] = Int(bytes[7]) }
      }
      return cmd
    case NativeInputKind.keyDown.rawValue, NativeInputKind.keyUp.rawValue:
      guard bytes.count >= 2, let code = String(bytes: bytes[1...], encoding: .utf8) else { return nil }
      var cmd: [String: Any] = [
        "t": kind == NativeInputKind.keyDown.rawValue ? "keydown" : "keyup",
        "c": code,
        "i": Int(seq),
        "screenGeneration": Int(generation),
      ]
      if bytes[0] != 0 { cmd["r"] = true }
      return cmd
    case NativeInputKind.keyPress.rawValue:
      guard bytes.count >= 2, let key = String(bytes: bytes[1...], encoding: .utf8) else { return nil }
      var cmd: [String: Any] = [
        "t": "key",
        "k": key,
        "i": Int(seq),
        "screenGeneration": Int(generation),
      ]
      let mods = decodeModifiers(bytes[0])
      if !mods.isEmpty { cmd["m"] = mods }
      return cmd
    case NativeInputKind.text.rawValue:
      guard !bytes.isEmpty, let text = String(bytes: bytes, encoding: .utf8) else { return nil }
      return ["t": "text", "s": text, "i": Int(seq), "screenGeneration": Int(generation)]
    case NativeInputKind.releaseAll.rawValue:
      return ["t": "releaseAll"]
    case NativeInputKind.jsonCompat.rawValue:
      return (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any]
    default:
      return nil
    }
  }
}

/// Filters and prioritizes local IPv4 + Global Unicast IPv6 (`2000::/3`) interface candidates
/// advertised in `NativeAnswerTicket` for bidirectional UDP hole-punching and LAN fast-path.
enum NativeCandidateFilter {
  private static let excludedInterfacePrefixes = [
    "bridge", "awdl", "llw", "anpi", "ap", "vmenet", "vnic", "vmnet", "gif", "stf", "lo",
  ]

  static func isAllowedInterface(_ name: String) -> Bool {
    guard !name.isEmpty else { return false }
    return !excludedInterfacePrefixes.contains(where: { name.hasPrefix($0) })
  }

  static func isAllowedIPv4(_ ip: String) -> Bool {
    var addr = in_addr()
    guard inet_pton(AF_INET, ip, &addr) == 1 else { return false }
    let host = UInt32(bigEndian: addr.s_addr)
    let a = (host >> 24) & 0xff
    let b = (host >> 16) & 0xff
    // Exclude unspecified (0/8), loopback (127/8), link-local (169.254/16),
    // benchmark/proxy TUN (198.18/15), and multicast/reserved (>=224/4).
    if a == 0 || a == 127 || a >= 224 { return false }
    if a == 169 && b == 254 { return false }
    if a == 198 && (b == 18 || b == 19) { return false }
    return true
  }

  static func stripScopeId(_ ip: String) -> String {
    if let percent = ip.firstIndex(of: "%") {
      return String(ip[..<percent])
    }
    return ip
  }

  /// Accepts only Global Unicast IPv6 (`2000::/3`), rejecting `::1`, link-local (`fe80::/10`),
  /// ULA (`fc00::/7`, including Tailscale `fd7a:115c:a1e0::/48`), multicast (`ff00::/8`),
  /// Teredo (`2001:0::/32`), benchmarking (`2001:2::/48`), doc (`2001:db8::/32`), and 6to4 (`2002::/16`).
  static func isGlobalUnicastIPv6(_ raw: String) -> Bool {
    let ip = stripScopeId(raw)
    var addr = in6_addr()
    guard inet_pton(AF_INET6, ip, &addr) == 1 else { return false }
    let bytes: [UInt8] = withUnsafeBytes(of: &addr) { Array($0) }
    guard bytes.count == 16, (bytes[0] & 0xe0) == 0x20 else { return false }
    if bytes[0] == 0x20 && bytes[1] == 0x02 { return false } // 2002::/16 (6to4)
    if bytes[0] == 0x20 && bytes[1] == 0x01 {
      if bytes[2] == 0x00 && bytes[3] == 0x00 { return false } // 2001:0::/32 (Teredo)
      if bytes[2] == 0x00 && bytes[3] == 0x02 && bytes[4] == 0x00 && bytes[5] == 0x00 { return false } // 2001:2::/48 (benchmark)
      if bytes[2] == 0x0d && bytes[3] == 0xb8 { return false } // 2001:db8::/32 (documentation)
    }
    return true
  }

  /// Combines and prioritizes local IPv4 + Global IPv6 candidates, capping Global IPv6 at `maxIPv6`
  /// (default 2) so SLAAC privacy addresses never crowd out LAN IPv4 or Tailscale.
  static func selectCandidates(
    primaryV4: [String],
    secondaryV4: [String],
    primaryV6: [String],
    secondaryV6: [String],
    maxIPv6: Int = 2,
    limit: Int = 8
  ) -> [String] {
    let v6 = Array((primaryV6 + secondaryV6).prefix(max(0, maxIPv6)))
    return Array((primaryV4 + secondaryV4 + v6).prefix(max(0, limit)))
  }

  static func discoverLocalCandidateIPs(limit: Int = 8) -> [String] {
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0, let first = list else { return [] }
    defer { freeifaddrs(first) }

    var primaryV4: [String] = []
    var primaryV6: [String] = []
    var secondaryV4: [String] = []
    var secondaryV6: [String] = []
    var seen: Set<String> = []
    var current: UnsafeMutablePointer<ifaddrs>? = first

    while let entry = current {
      defer { current = entry.pointee.ifa_next }
      let flags = Int32(entry.pointee.ifa_flags)
      let isUp = (flags & IFF_UP) != 0 && (flags & IFF_RUNNING) != 0
      let isLoopback = (flags & IFF_LOOPBACK) != 0
      guard isUp, !isLoopback, let addr = entry.pointee.ifa_addr else { continue }
      let name = String(cString: entry.pointee.ifa_name)
      guard isAllowedInterface(name) else { continue }

      let family = Int32(addr.pointee.sa_family)
      guard family == AF_INET || family == AF_INET6 else { continue }
      var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      guard getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else {
        continue
      }
      let ip = stripScopeId(String(cString: host))
      let isPrimary = name.hasPrefix("en")
      if family == AF_INET {
        guard isAllowedIPv4(ip), seen.insert(ip).inserted else { continue }
        if isPrimary { primaryV4.append(ip) } else { secondaryV4.append(ip) }
      } else {
        guard isGlobalUnicastIPv6(ip), seen.insert(ip).inserted else { continue }
        if isPrimary { primaryV6.append(ip) } else { secondaryV6.append(ip) }
      }
    }
    return selectCandidates(
      primaryV4: primaryV4,
      secondaryV4: secondaryV4,
      primaryV6: primaryV6,
      secondaryV6: secondaryV6,
      limit: limit
    )
  }
}

/// Parses `turnServers` + `relayKbps` from host `{ native: { t: "config" | "offer" } }` messages.
/// Separates gateway/host `stun:` servers (preserving China low-latency STUN & `LINKSHELL_ICE_SERVERS`)
/// from actual authenticated UDP `turn:` relays so STUN-only configs never inflate handshake timeouts.
struct NativeIceConfig: Equatable, Sendable {
  var turnServersJson: String?
  var stunServersCsv: String?
  var hasTurnRelay: Bool = false
  var turnMaxKbps: UInt32 = 0

  /// Allows generous time for cellular DNS + STUN + TURN Allocate/401 + trickle + ChannelBind
  /// when authenticated UDP TURN is configured, while failing over briskly without TURN.
  var recommendedHandshakeTimeoutMs: UInt32 {
    hasTurnRelay ? 6000 : 2500
  }

  static func parse(from native: [String: Any], fallback: NativeIceConfig? = nil) -> NativeIceConfig {
    var result = fallback ?? NativeIceConfig()
    if let kbps = parseRelayKbps(native["relayKbps"]) {
      result.turnMaxKbps = kbps
    }
    if let raw = native["turnServers"] {
      if let list = raw as? [[String: Any]] {
        applyServerList(list, into: &result)
      } else if let jsonStr = raw as? String,
                let data = jsonStr.data(using: .utf8),
                let list = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] {
        applyServerList(list, into: &result)
      }
    }
    return result
  }

  private static func parseRelayKbps(_ value: Any?) -> UInt32? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let d = number.doubleValue
    guard d.isFinite, d > 0 else { return nil }
    return UInt32(clamping: Int64(d.rounded()))
  }

  private static func applyServerList(_ list: [[String: Any]], into result: inout NativeIceConfig) {
    var stunList: [String] = []
    var seenStun: Set<String> = []
    var foundUdpTurn = false

    for entry in list {
      let urls: [String]
      if let arr = entry["urls"] as? [String] {
        urls = arr
      } else if let single = entry["urls"] as? String {
        urls = [single]
      } else {
        continue
      }
      let username = (entry["username"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let credential = (entry["credential"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

      for rawUrl in urls {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        if lower.hasPrefix("stun:"), !lower.contains("transport=tcp") {
          if let hostPort = normalizeStunHostPort(trimmed), seenStun.insert(hostPort.lowercased()).inserted {
            stunList.append(hostPort)
          }
        } else if lower.hasPrefix("turn:"), !lower.contains("transport=tcp"), !username.isEmpty, !credential.isEmpty {
          foundUdpTurn = true
        }
      }
    }

    result.stunServersCsv = stunList.isEmpty ? nil : stunList.joined(separator: ",")
    result.hasTurnRelay = foundUdpTurn
    if foundUdpTurn, !list.isEmpty,
       let data = try? JSONSerialization.data(withJSONObject: list),
       let json = String(data: data, encoding: .utf8) {
      result.turnServersJson = json
    } else {
      result.turnServersJson = nil
    }
  }

  private static func normalizeStunHostPort(_ raw: String) -> String? {
    var withoutScheme = String(raw.dropFirst("stun:".count))
    if withoutScheme.hasPrefix("//") {
      withoutScheme = String(withoutScheme.dropFirst(2))
    }
    let base = withoutScheme.split(separator: "?", maxSplits: 1).first.map(String.init) ?? withoutScheme
    let trimmed = base.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if trimmed.hasPrefix("[") {
      return trimmed.contains("]:") ? trimmed : "\(trimmed):3478"
    }
    return trimmed.contains(":") ? trimmed : "\(trimmed):3478"
  }
}

/// Bounded 64-entry FIFO holding early trickled remote candidates until the Rust transport is ready.
struct NativeRemoteCandidateQueue {
  static let maxEntries = 64
  static let maxBytes = 2048

  private(set) var entries: [String] = []

  mutating func enqueue(_ candidate: String) -> Bool {
    guard !candidate.isEmpty, candidate.utf8.count <= Self.maxBytes, entries.count < Self.maxEntries else {
      return false
    }
    entries.append(candidate)
    return true
  }

  mutating func drainAll() -> [String] {
    let items = entries
    entries.removeAll(keepingCapacity: false)
    return items
  }

  mutating func clear() {
    entries.removeAll(keepingCapacity: false)
  }
}

/// Deduplicates `native.path(relayed)` announcements so host TURN idle timers update on every
/// actual path transition without spamming redundant WebSocket frames.
struct NativePathRelayTracker {
  private(set) var lastRelayed: Bool?

  mutating func observe(relayed: Bool) -> Bool {
    guard lastRelayed != relayed else { return false }
    lastRelayed = relayed
    return true
  }

  mutating func reset() {
    lastRelayed = nil
  }
}

/// Bounded single-consumer decode mailbox matching macOS `NativeDirectReceiver`: absorbs Wi-Fi
/// aggregation / `take_ready()` bursts (up to 24 frames / 400 ms) with zero recovery while shedding
/// genuinely backed-up delta queues via LTR-preserving soft discontinuity (`decode_ok = 2`), and
/// never discards an unread front KEY/LTR anchor when deltas overflow behind it.
struct NativeDecodeMailbox<Payload> {
  static var maxPendingFrames: Int { 24 }
  static var maxPendingAgeSeconds: Double { 0.400 }

  struct Entry {
    let meta: NativeFrameMeta
    let payload: Payload
    let enqueuedAt: Double
  }

  struct EnqueueOutcome {
    let shouldStartConsumer: Bool
    let shedFrameId: UInt32?
  }

  enum DequeueOutcome {
    case idle
    case reset
    case markRecovery
    case frame(entry: Entry, resetBefore: Bool, markRecoveryBefore: Bool)
    case staleShed(frameId: UInt32, payload: Payload, markRecovery: Bool)
  }

  private(set) var entries: [Entry] = []
  private(set) var consumerRunning = false
  private(set) var pendingRecovery = false
  private(set) var pendingReset = false
  private(set) var shedCount: UInt64 = 0

  mutating func enqueue(meta: NativeFrameMeta, payload: Payload, now: Double) -> EnqueueOutcome {
    let entry = Entry(meta: meta, payload: payload, enqueuedAt: now)
    var shedFrameId: UInt32?

    if meta.isKey {
      entries.removeAll(keepingCapacity: true)
      entries.append(entry)
    } else if meta.isLtrRefresh {
      // Preserve an unread front true IDR so a non-IDR LTR refresh cannot evict it while
      // `recoveryRequiresTrueKey` requires a true IDR.
      let frontKey = entries.first.flatMap { $0.meta.isKey ? $0 : nil }
      entries.removeAll(keepingCapacity: true)
      if let frontKey {
        entries.append(frontKey)
      }
      entries.append(entry)
    } else {
      let oldestDeltaAge = entries.first(where: { !$0.meta.isKey && !$0.meta.isLtrRefresh })
        .map { now - $0.enqueuedAt } ?? 0
      let countOverflow = entries.count >= Self.maxPendingFrames
      let ageOverflow = oldestDeltaAge > Self.maxPendingAgeSeconds
      if !countOverflow && !ageOverflow {
        entries.append(entry)
      } else {
        let frontAnchor = entries.first.flatMap { ($0.meta.isKey || $0.meta.isLtrRefresh) ? $0 : nil }
        entries.removeAll(keepingCapacity: true)
        if let frontAnchor {
          entries.append(frontAnchor)
        } else {
          pendingRecovery = true
        }
        shedCount += 1
        shedFrameId = meta.frameId
      }
    }

    var shouldStartConsumer = false
    if !consumerRunning && (!entries.isEmpty || pendingRecovery || pendingReset) {
      consumerRunning = true
      shouldStartConsumer = true
    }
    return EnqueueOutcome(shouldStartConsumer: shouldStartConsumer, shedFrameId: shedFrameId)
  }

  mutating func requestReset() -> Bool {
    entries.removeAll(keepingCapacity: true)
    pendingRecovery = false
    pendingReset = true
    if !consumerRunning {
      consumerRunning = true
      return true
    }
    return false
  }

  mutating func clearPending() {
    entries.removeAll(keepingCapacity: true)
    pendingRecovery = false
  }

  mutating func dequeueNext(now: Double) -> DequeueOutcome {
    let shouldReset = pendingReset
    pendingReset = false
    let markRecovery = !shouldReset && pendingRecovery
    pendingRecovery = false

    guard !entries.isEmpty else {
      if shouldReset {
        return .reset
      }
      if markRecovery {
        return .markRecovery
      }
      consumerRunning = false
      return .idle
    }

    let head = entries.removeFirst()
    if !shouldReset,
       !head.meta.isKey && !head.meta.isLtrRefresh,
       !entries.isEmpty,
       now - head.enqueuedAt > Self.maxPendingAgeSeconds {
      let newest = entries.last ?? head
      entries.removeAll(keepingCapacity: true)
      shedCount += 1
      return .staleShed(frameId: newest.meta.frameId, payload: newest.payload, markRecovery: true)
    }
    return .frame(entry: head, resetBefore: shouldReset, markRecoveryBefore: markRecovery)
  }
}
