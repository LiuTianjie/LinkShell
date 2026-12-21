import AppKit
import CoreGraphics
import Foundation

/// Fusion's control protocol, as both Mac processes speak it. The spec is docs/v2/fusion.md and
/// the schema packages/wire/src/fusion.ts; FusionProtocolTests reads the same fixtures.
enum FusionProtocol {
  static let version = 2
  /// How long the remote keeps a dropped session for `resume`.
  static let resumeGrace: TimeInterval = 30
  /// Frames above this close the connection (`protocol`).
  static let maxFrame = 16 << 20
  /// What a Mac remote offers (`welcome.features`).
  static let remoteFeatures = ["menubar", "dockmenu", "clipboard", "file-clipboard", "virtual-displays", "keys"]
  /// What a Mac local computer offers (`hello.features`).
  static let localFeatures = ["clipboard", "file-clipboard", "keys"]

  static let maxFileClipboard = 50 << 20
  static let fileClipboardChunkBytes = 512 << 10
  static let maxFileClipboardFiles = 256
  static let maxFileClipboardTransferIdBytes = 128
  static let maxFileClipboardChunkBase64Bytes = ((512 << 10) * 4 + 2) / 3 + 64
  static let maxFileClipboardErrorBytes = 1024

  /// Every message type, for the fixture test: a type the schema has and these files don't
  /// handle is a gap in one of them.
  static let types: Set<String> = [
    "hello", "welcome", "bye", "ping", "pong", "displays", "apps", "ready", "launch", "quit",
    "app.exited", "app.hidden", "app.active", "icon", "wopen", "wclose", "wstyle", "layout", "place",
    "wclose.req", "focus", "prewarm", "fullscreen", "minimize", "menu.fetch", "menu.press", "menu",
    "dockmenu", "dockmenu.press", "clip", "clip.file.start", "clip.file.chunk", "clip.file.end",
    "alert", "rtc",
  ]

  /// Both Fusion processes are windowless background apps: App Nap would delay their pings past
  /// the other side's watchdog and drop the session while the person isn't looking. Held for life.
  private static var activity: NSObjectProtocol?
  static func stayAwake(_ reason: String) {
    activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical], reason: reason)
  }

  /// The icon cache's file name for an app id, as the desktop reads it (`fusionIconFile` in
  /// apps/desktop/src/main/fusion/electron-hub.ts): a Windows id has backslashes and the like.
  static func iconFile(_ app: String) -> String {
    var name = app.replacingOccurrences(of: "..", with: "_")
    for character in ["\\", "/", ":", "*", "?", "\"", "<", ">", "|"] { name = name.replacingOccurrences(of: character, with: "_") }
    return name
  }

  static func path(_ value: Any?) -> [Int] {
    (value as? [Any])?.compactMap { ($0 as? NSNumber)?.intValue } ?? []
  }

  // MARK: Processes and displays

  /// Whether a fused app's process has ended. The process table decides: the system's list of
  /// running applications can miss a live one for a moment (it did, in the field), and an app
  /// taken for ended has every window closed on the other computer.
  static func processEnded(_ pid: pid_t) -> Bool {
    if let app = NSRunningApplication(processIdentifier: pid) { return app.isTerminated }
    return kill(pid, 0) != 0 && errno == ESRCH
  }

  /// The vendor number shared across LinkShell virtual displays, partitioned by high product byte:
  /// - `0x46xx`: Fusion virtual displays
  /// - `0x47xx`: ScreenMatch resolution-matched displays
  /// - `0x48xx`: LinkShell Live virtual workspaces
  static let virtualDisplayVendor: UInt32 = 0x4C53
  static let fusionDisplayProductPrefix: UInt32 = 0x4600
  static let screenMatchProductPrefix: UInt32 = 0x4700
  static let liveDisplayProductPrefix: UInt32 = 0x4800

  enum VirtualDisplayKind: Equatable {
    case fusion
    case screenMatch
    case live
  }

  static func virtualDisplayKind(vendor: UInt32, model: UInt32) -> VirtualDisplayKind? {
    guard vendor == virtualDisplayVendor else { return nil }
    switch model & 0xFF00 {
    case fusionDisplayProductPrefix: return .fusion
    case screenMatchProductPrefix: return .screenMatch
    case liveDisplayProductPrefix: return .live
    default: return nil
    }
  }

  static func isFusionVirtualDisplay(_ id: CGDirectDisplayID) -> Bool {
    virtualDisplayKind(vendor: CGDisplayVendorNumber(id), model: CGDisplayModelNumber(id)) == .fusion
  }

  static func isLiveVirtualDisplay(_ id: CGDirectDisplayID) -> Bool {
    virtualDisplayKind(vendor: CGDisplayVendorNumber(id), model: CGDisplayModelNumber(id)) == .live
  }

  /// A display this Mac made as someone else's Fusion remote (or any LinkShell virtual display).
  static func isOwnVirtualDisplay(_ id: CGDirectDisplayID) -> Bool {
    CGDisplayVendorNumber(id) == virtualDisplayVendor
  }

  // MARK: Input (§5)

  /// The field of an input event that names its window or display layer. Not `k`: a `key` event
  /// already has one, the key's name.
  static let inputStreamField = "stream"

  /// Which stream an input event is for. 0.10.106 wrote it to `k`, over a key's name: its other
  /// events still find their window here, its named keys were lost on the way.
  static func inputStream(_ event: [String: Any]) -> String? {
    (event[inputStreamField] as? String) ?? (event["k"] as? String)
  }

  /// An input event as it goes on the data channel. Events without a `k` of their own carry the
  /// stream there too, for a 0.10.106 remote.
  static func inputEvent(_ event: [String: Any], stream: String, number: Int) -> [String: Any] {
    var out = event
    out[inputStreamField] = stream
    if out["k"] == nil { out["k"] = stream }
    out["i"] = number
    return out
  }

  /// What a rebuild of the remote's virtual displays depends on (not `hz`).
  static func displaysSignature(_ displays: [[String: Any]]) -> String {
    displays.map { d -> String in
      let f = Fusion.rect(d["frame"]), v = Fusion.rect(d["visible"])
      return "\(f.minX),\(f.minY),\(f.width),\(f.height)|\(v.minY),\(v.height)|\(Fusion.number(d["scale"]))"
    }.joined(separator: ";")
  }

  /// Virtual displays are 1x or 2x: Windows' 1.25 and 1.5 become 2x, drawn sharper than asked.
  static func backingScale(_ scale: Double) -> Int { scale > 1.01 ? 2 : 1 }

  // MARK: Window chrome (§4.7)

  /// The Mac remote's measurements (`[x, y, w, h]` arrays, keyed `close` / `min` / `zoom`) as `chrome`.
  static func chrome(toolbar: Bool, radius: Double?, buttons: [String: [Double]], hitrects: [[Double]]) -> [String: Any] {
    var out: [String: Any] = ["style": "mac", "toolbar": toolbar]
    if let radius { out["radius"] = radius }
    var named: [String: Any] = [:]
    for (from, to) in [("close", "close"), ("min", "minimize"), ("zoom", "zoom")] {
      if let rect = buttons[from], rect.count == 4 { named[to] = ["x": rect[0], "y": rect[1], "w": rect[2], "h": rect[3]] }
    }
    if !named.isEmpty { out["buttons"] = named }
    if !hitrects.isEmpty { out["hitrects"] = hitrects.filter { $0.count == 4 }.map { ["x": $0[0], "y": $0[1], "w": $0[2], "h": $0[3]] } }
    return out
  }

  struct Chrome: Equatable {
    var style = "mac"
    var toolbar = false
    var radius: Double?
    /// As the stub reads them: `close` / `min` / `zoom` → `[x, y, w, h]`.
    var buttons: [String: [Double]] = [:]
    var hitrects: [[Double]] = []
    var hasButtons: Bool { !buttons.isEmpty }
  }

  /// What the stub rounds its window to: the measured radius, else the system's own corners
  /// (Windows 11: 8 pt; macOS: 17, or 26 with a toolbar).
  static func cornerRadius(_ chrome: Chrome) -> Double {
    if let radius = chrome.radius, radius >= 6 { return radius }
    if chrome.style == "windows" { return 8 }
    return chrome.toolbar ? 26 : 17
  }

  static func chrome(_ value: Any?) -> Chrome {
    guard let d = value as? [String: Any] else { return Chrome() }
    var chrome = Chrome()
    chrome.style = d["style"] as? String ?? "mac"
    chrome.toolbar = d["toolbar"] as? Bool ?? false
    chrome.radius = (d["radius"] as? NSNumber)?.doubleValue
    func array(_ rect: Any?) -> [Double]? {
      guard let r = rect as? [String: Any] else { return nil }
      let a = [Fusion.number(r["x"]), Fusion.number(r["y"]), Fusion.number(r["w"]), Fusion.number(r["h"])]
      return a[2] > 0 && a[3] > 0 ? a : nil
    }
    let buttons = d["buttons"] as? [String: Any] ?? [:]
    for (from, to) in [("close", "close"), ("minimize", "min"), ("zoom", "zoom")] {
      if let rect = array(buttons[from]) { chrome.buttons[to] = rect }
    }
    chrome.hitrects = ((d["hitrects"] as? [Any]) ?? []).compactMap(array)
    return chrome
  }
}
