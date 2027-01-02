import AppKit
import Foundation
import LinkShellNativeShim
import LinkShellScreen
import ServiceManagement
import Sparkle

// Electron loads AppKit/Metal and system integration here. WebRTC stays in the media child.
// Only bounded signalling/status crosses Node; IOSurface frames travel directly over Mach IPC.

// MARK: Node-API helpers

private func arguments(_ env: napi_env?, _ info: napi_callback_info?, _ count: Int) -> [napi_value?] {
  var argc = count
  var argv = [napi_value?](repeating: nil, count: count)
  _ = napi_get_cb_info(env, info, &argc, &argv, nil, nil)
  return argv
}

private func string(_ env: napi_env?, _ value: napi_value?, limit: Int = 4096) -> String? {
  var kind = napi_undefined
  guard napi_typeof(env, value, &kind) == 0, kind == napi_string else { return nil }
  var length = 0
  guard napi_get_value_string_utf8(env, value, nil, 0, &length) == 0, length <= limit else { return nil }
  var buffer = [CChar](repeating: 0, count: length + 1)
  guard napi_get_value_string_utf8(env, value, &buffer, length + 1, &length) == 0 else { return nil }
  return String(cString: buffer)
}

private func bool(_ env: napi_env?, _ value: napi_value?) -> Bool? {
  var kind = napi_undefined
  guard napi_typeof(env, value, &kind) == 0, kind == napi_boolean else { return nil }
  var result = false
  return napi_get_value_bool(env, value, &result) == 0 ? result : nil
}

private func make(_ env: napi_env?, _ text: String) -> napi_value? {
  var result: napi_value?
  _ = text.withCString { napi_create_string_utf8(env, $0, text.utf8.count, &result) }
  return result
}

private func undefined(_ env: napi_env?) -> napi_value? {
  var result: napi_value?
  _ = napi_get_undefined(env, &result)
  return result
}

/// JSON text for JS (`JSON.parse(...).v`). Never fails: an unrepresentable value is `null`.
private func json(_ value: Any) -> String {
  guard JSONSerialization.isValidJSONObject(["v": value]),
        let data = try? JSONSerialization.data(withJSONObject: ["v": value]) else { return "{\"v\":null}" }
  return String(decoding: data, as: UTF8.self)
}

private func throwError(_ env: napi_env?, _ message: String) -> napi_value? {
  _ = message.withCString { napi_throw_error(env, nil, $0) }
  return nil
}

/// A JS function kept alive and callable from any thread; delivered on the main thread.
final class Callback {
  private let lock = NSLock()
  private var function: napi_threadsafe_function?

  init?(env: napi_env?, function value: napi_value?) {
    var kind = napi_undefined
    guard napi_typeof(env, value, &kind) == 0, kind == napi_function else { return nil }
    var function: napi_threadsafe_function?
    let name = make(env, "linkshell-native")
    let status = napi_create_threadsafe_function(env, value, nil, name, 0, 1, nil, nil, nil, { env, callback, _, data in
      guard let data else { return }
      let text = Unmanaged<NSString>.fromOpaque(data).takeRetainedValue() as String
      guard let env, let callback else { return }
      var global: napi_value?
      _ = napi_get_global(env, &global)
      var argument: napi_value?
      _ = text.withCString { napi_create_string_utf8(env, $0, text.utf8.count, &argument) }
      var result: napi_value?
      var argv: [napi_value?] = [argument]
      _ = napi_call_function(env, global, callback, 1, &argv, &result)
    }, &function)
    guard status == 0, let function else { return nil }
    // A pending callback must not keep Electron from quitting.
    _ = napi_unref_threadsafe_function(env, function)
    self.function = function
  }

  deinit { release() }

  /// Releases the underlying N-API threadsafe function at most once, serialized with `call(_:)`.
  /// Calling this explicitly during main-thread teardown ensures the TSFN is never released on a
  /// background thread and stale callbacks cannot fire after a screen session stops.
  func release() {
    lock.lock()
    let current = function
    function = nil
    if let current { _ = napi_release_threadsafe_function(current, napi_tsfn_release) }
    lock.unlock()
  }

  func call(_ value: Any) {
    let encoded = json(value)
    lock.lock()
    defer { lock.unlock() }
    guard let function else { return }
    let text = Unmanaged.passRetained(encoded as NSString).toOpaque()
    if napi_call_threadsafe_function(function, text, napi_tsfn_nonblocking) != 0 {
      Unmanaged<NSString>.fromOpaque(text).release()
    }
  }
}

// MARK: Sparkle

/// Headless Sparkle user driver: LinkShell renders update status in its own UI, so once
/// the user clicks "Update & Restart" we confirm download and relaunch automatically without
/// opening duplicate Sparkle windows or asking a second time after extraction.
@MainActor private final class DirectUpdateUserDriver: NSObject, SPUUserDriver {
  private let emit: (String, [String: Any]) -> Void
  private var activeVersion = ""
  private var expectedBytes: UInt64 = 0
  private var receivedBytes: UInt64 = 0
  private var lastProgressEmit = Date.distantPast

  init(emit: @escaping (String, [String: Any]) -> Void) {
    self.emit = emit
    super.init()
  }

  private func resetProgress() {
    expectedBytes = 0
    receivedBytes = 0
    lastProgressEmit = .distantPast
  }

  func show(_ request: SPUUpdatePermissionRequest, reply: @escaping (SUUpdatePermissionResponse) -> Void) {
    reply(SUUpdatePermissionResponse(automaticUpdateChecks: false, sendSystemProfile: false))
  }

  func showUserInitiatedUpdateCheck(cancellation: @escaping () -> Void) {
    emit("installing", ["message": "正在准备更新…"])
  }

  func showUpdateFound(with appcastItem: SUAppcastItem, state: SPUUserUpdateState, reply: @escaping (SPUUserUpdateChoice) -> Void) {
    if appcastItem.isInformationOnlyUpdate {
      if let url = appcastItem.infoURL, url.scheme?.lowercased() == "https" {
        NSWorkspace.shared.open(url)
      }
      emit("message", ["message": "此版本需要在浏览器中手动下载安装"])
      reply(.dismiss)
      return
    }
    activeVersion = appcastItem.displayVersionString
    resetProgress()
    emit("installing", ["version": activeVersion, "message": "正在下载 LinkShell \(activeVersion)（后台服务保持连接）…"])
    reply(.install)
  }

  func showUpdateReleaseNotes(with downloadData: SPUDownloadData) {}
  func showUpdateReleaseNotesFailedToDownloadWithError(_ error: Error) {}

  func showUpdateNotFoundWithError(_ error: Error, acknowledgement: @escaping () -> Void) {
    resetProgress()
    emit("current", ["message": "当前已是此通道的最新版本"])
    acknowledgement()
  }

  func showUpdaterError(_ error: Error, acknowledgement: @escaping () -> Void) {
    resetProgress()
    acknowledgement()
  }

  func showDownloadInitiated(cancellation: @escaping () -> Void) {
    resetProgress()
  }

  func showDownloadDidReceiveExpectedContentLength(_ expectedContentLength: UInt64) {
    expectedBytes = expectedContentLength
  }

  func showDownloadDidReceiveData(ofLength length: UInt64) {
    receivedBytes &+= length
    guard expectedBytes > 0 else { return }
    let now = Date()
    let percent = min(100, Int((receivedBytes * 100) / expectedBytes))
    guard percent == 100 || now.timeIntervalSince(lastProgressEmit) >= 0.2 else { return }
    lastProgressEmit = now
    let version = activeVersion.isEmpty ? "" : " \(activeVersion)"
    emit("installing", ["message": "正在下载 LinkShell\(version)… \(percent)%（后台服务保持连接）"])
  }

  func showDownloadDidStartExtractingUpdate() {
    lastProgressEmit = .distantPast
    let version = activeVersion.isEmpty ? "" : " \(activeVersion)"
    emit("installing", ["message": "正在解压并校验 LinkShell\(version)…"])
  }

  func showExtractionReceivedProgress(_ progress: Double) {
    let now = Date()
    let percent = min(100, max(0, Int((progress * 100).rounded())))
    guard percent == 100 || now.timeIntervalSince(lastProgressEmit) >= 0.2 else { return }
    lastProgressEmit = now
    let version = activeVersion.isEmpty ? "" : " \(activeVersion)"
    emit("installing", ["message": "正在解压并校验 LinkShell\(version)… \(percent)%"])
  }

  func showReady(toInstallAndRelaunch reply: @escaping (SPUUserUpdateChoice) -> Void) {
    emit("installing", ["message": "下载完成，正在准备安装并重启…"])
    reply(.install)
  }

  func showInstallingUpdate(withApplicationTerminated applicationTerminated: Bool, retryTerminatingApplication: @escaping () -> Void) {
    emit("installing", ["message": "正在安装，LinkShell 将重新打开…"])
  }

  func showUpdateInstalledAndRelaunched(_ relaunched: Bool, acknowledgement: @escaping () -> Void) {
    resetProgress()
    acknowledgement()
  }

  func dismissUpdateInstallation() {
    resetProgress()
  }

  func showUpdateInFocus() {}
}

/// Normalizes inline Sparkle `<description>` text (plain text or simple HTML) into clean readable lines.
private func normalizeSparkleReleaseNotes(_ raw: String?) -> String? {
  guard let raw else { return nil }
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty else { return nil }
  var text = trimmed
  if text.contains("<") && text.contains(">") {
    text = text.replacingOccurrences(of: "(?i)<br\\s*/?>", with: "\n", options: .regularExpression)
    text = text.replacingOccurrences(of: "(?i)</(p|div|h[1-6]|ul|ol)>", with: "\n", options: .regularExpression)
    text = text.replacingOccurrences(of: "(?i)<li[^>]*>", with: "\n- ", options: .regularExpression)
    text = text.replacingOccurrences(of: "(?i)</li>", with: "", options: .regularExpression)
    text = text.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)
    text = text
      .replacingOccurrences(of: "&amp;", with: "&")
      .replacingOccurrences(of: "&lt;", with: "<")
      .replacingOccurrences(of: "&gt;", with: ">")
      .replacingOccurrences(of: "&quot;", with: "\"")
      .replacingOccurrences(of: "&#39;", with: "'")
      .replacingOccurrences(of: "&nbsp;", with: " ")
  }
  let normalized = text
    .replacingOccurrences(of: "\r\n", with: "\n")
    .replacingOccurrences(of: "\r", with: "\n")
    .replacingOccurrences(of: "\n{3,}", with: "\n\n", options: .regularExpression)
    .trimmingCharacters(in: .whitespacesAndNewlines)
  return normalized.isEmpty ? nil : String(normalized.prefix(16_384))
}

/// Sparkle owns signature verification and replacement; the CLI (through main.ts) prepares the Host.
@MainActor final class NativeUpdater: NSObject, SPUUpdaterDelegate {
  static let shared = NativeUpdater()
  private var updater: SPUUpdater?
  private var userDriver: DirectUpdateUserDriver?
  private var callback: Callback?
  private var channel = "stable"
  private var waiting: (() -> Void)?
  private var prepared = false
  private var usingFallbackFeed = false
  private var attemptedFallback = false

  private var fallbackFeedURL: String? {
    guard let value = Bundle.main.object(forInfoDictionaryKey: "LinkShellFallbackFeedURL") as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.hasPrefix("https://") ? trimmed : nil
  }

  private func shouldRetryWithFallback(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.code == 1001 { return false } // SUNoUpdateError
    if nsError.domain == NSURLErrorDomain { return true }
    // SUAppcastParseError (1000) or SUAppcastError (1002)
    return nsError.code == 1000 || nsError.code == 1002
  }

  func start(callback: Callback, channel: String) -> Bool {
    self.callback = callback
    self.channel = channel
    guard updater == nil else { return true }
    let driver = DirectUpdateUserDriver { [weak self] name, detail in
      self?.emit(name, detail)
    }
    let updater = SPUUpdater(
      hostBundle: Bundle.main,
      applicationBundle: Bundle.main,
      userDriver: driver,
      delegate: self
    )
    self.userDriver = driver
    self.updater = updater
    do {
      try updater.start()
      // Our main process triggers quiet checks on launch/foreground. Host stop happens only right before relaunch.
      updater.automaticallyChecksForUpdates = false
      updater.automaticallyDownloadsUpdates = false
      updater.sendsSystemProfile = false
      return true
    } catch {
      self.updater = nil
      self.userDriver = nil
      emit("message", ["message": "更新服务未就绪：\(error.localizedDescription)"])
      return false
    }
  }

  func check() {
    guard let updater else {
      emit("message", ["message": "更新服务未就绪，请重新打开 LinkShell 或手动下载最新版本"])
      emit("finished", [:])
      return
    }
    if updater.sessionInProgress { return }
    guard updater.canCheckForUpdates else {
      emit("message", ["message": "更新服务暂时忙，请稍后再试"])
      emit("finished", [:])
      return
    }
    usingFallbackFeed = false
    attemptedFallback = false
    emit("checking", ["message": "正在检查 App 更新…"])
    updater.checkForUpdateInformation()
  }

  func install() {
    if waiting != nil {
      emit("installing", ["message": "正在确认后台服务停止…"])
      emit("prepare", [:])
      return
    }
    guard let updater else {
      emit("message", ["message": "更新服务未就绪，请重新打开 LinkShell 或手动下载最新版本"])
      emit("finished", [:])
      return
    }
    if updater.sessionInProgress { return }
    guard updater.canCheckForUpdates else {
      emit("message", ["message": "更新服务暂时忙，请稍后再试"])
      emit("finished", [:])
      return
    }
    prepared = false
    usingFallbackFeed = false
    attemptedFallback = false
    emit("installing", ["message": "正在准备更新…"])
    updater.checkForUpdates()
  }

  func setChannel(_ value: String) {
    guard updater?.sessionInProgress != true, waiting == nil else { return }
    channel = value
  }
  func preparedHost() {
    // The update may have failed while the CLI was still confirming the Host stopped.
    guard let resume = waiting else { emit("recover", [:]); return }
    waiting = nil; prepared = true
    resume()
  }

  private func emit(_ name: String, _ detail: [String: Any]) { callback?.call(["name": name, "detail": detail]) }

  nonisolated func feedURLString(for updater: SPUUpdater) -> String? {
    MainActor.assumeIsolated { usingFallbackFeed ? fallbackFeedURL : nil }
  }
  nonisolated func allowedChannels(for updater: SPUUpdater) -> Set<String> {
    MainActor.assumeIsolated { channel == "beta" ? ["beta"] : [] }
  }
  nonisolated func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
    let version = item.displayVersionString
    let notes = normalizeSparkleReleaseNotes(item.itemDescription)
    let releaseDate = item.dateString
    MainActor.assumeIsolated {
      var detail: [String: Any] = ["version": version, "message": "可更新至 LinkShell \(version)"]
      if let notes { detail["notes"] = notes }
      if let releaseDate, !releaseDate.isEmpty { detail["releaseDate"] = releaseDate }
      emit("available", detail)
    }
  }
  nonisolated func updaterDidNotFindUpdate(_ updater: SPUUpdater) {
    MainActor.assumeIsolated { emit("current", ["message": "当前已是此通道的最新版本"]) }
  }
  nonisolated func updater(_ updater: SPUUpdater, willDownloadUpdate item: SUAppcastItem, with request: NSMutableURLRequest) {
    let version = item.displayVersionString
    MainActor.assumeIsolated { emit("installing", ["version": version, "message": "正在下载 LinkShell \(version)（后台服务保持连接）…"]) }
  }
  nonisolated func updater(_ updater: SPUUpdater, didDownloadUpdate item: SUAppcastItem) {
    MainActor.assumeIsolated { emit("installing", ["message": "下载完成，正在准备安装并重启…"]) }
  }
  nonisolated func updater(_ updater: SPUUpdater, willInstallUpdate item: SUAppcastItem) {
    MainActor.assumeIsolated { emit("installing", ["message": "正在安装，LinkShell 将重新打开…"]) }
  }
  nonisolated func updater(_ updater: SPUUpdater, shouldPostponeRelaunchForUpdate item: SUAppcastItem, untilInvokingBlock installHandler: @escaping () -> Void) -> Bool {
    MainActor.assumeIsolated {
      waiting = installHandler
      emit("installing", ["message": "正在安装，LinkShell 将重新打开…"])
      // main.ts runs `desktop --action prepare-update`, then calls updaterPrepared().
      emit("prepare", [:])
    }
    return true
  }
  nonisolated func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: Error?) {
    MainActor.assumeIsolated {
      if let error, !prepared, !attemptedFallback, fallbackFeedURL != nil, shouldRetryWithFallback(error) {
        attemptedFallback = true
        usingFallbackFeed = true
        DispatchQueue.main.async { [weak self] in
          guard let self, let active = self.updater, !active.sessionInProgress else { return }
          if updateCheck == .updates {
            active.checkForUpdates()
          } else {
            active.checkForUpdateInformation()
          }
        }
        return
      }
      usingFallbackFeed = false
      attemptedFallback = false
      let message = error.flatMap { ($0 as NSError).code == 1001 ? nil : "更新未完成：\($0.localizedDescription)" }
      if let message { emit("message", ["message": message]) }
      emit("finished", [:])
      let recover = prepared && error != nil
      waiting = nil; prepared = false
      if recover { emit("recover", [:]) }
    }
  }
}

// MARK: Immersive Full Screen

/// Hides the local Mac's menu bar during borderless (`simpleFullScreen`) remote-screen sessions so
/// moving the pointer to `y = 0..24pt` targets the remote Mac's status bar instead of dropping this
/// Mac's menu bar and titlebar over it. Never combined with an AppKit `.fullScreen` Space window.
@MainActor private final class ImmersivePresentation {
  static let shared = ImmersivePresentation()
  // AppKit requires `.hideDock` whenever `.hideMenuBar` is set; `[.autoHideDock, .hideMenuBar]` (0x9)
  // throws `NSInvalidArgumentException` and terminates Electron on macOS.
  private static let immersiveOptions: NSApplication.PresentationOptions = [.hideDock, .hideMenuBar]
  private var wanted = false
  private var applied = false

  private init() {
    let center = NotificationCenter.default
    for name in [NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification] {
      center.addObserver(forName: name, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { ImmersivePresentation.shared.sync() }
      }
    }
  }

  func set(_ enabled: Bool) {
    wanted = enabled
    sync()
  }

  func sync() {
    let hasFullScreenSpace = NSApp.windows.contains { $0.styleMask.contains(.fullScreen) }
    let active = wanted && NSApp.isActive && !hasFullScreenSpace
    if active {
      if NSApp.presentationOptions != Self.immersiveOptions {
        NSApp.presentationOptions = Self.immersiveOptions
      }
      applied = true
    } else if applied {
      applied = false
      if !hasFullScreenSpace && !NSApp.presentationOptions.isEmpty {
        NSApp.presentationOptions = []
      }
    }
  }
}

// MARK: Exports

private typealias Export = @convention(c) (napi_env?, napi_callback_info?) -> napi_value?

private func define(_ env: napi_env?, _ exports: napi_value?, _ name: String, _ body: Export) {
  var function: napi_value?
  _ = name.withCString { napi_create_function(env, $0, name.utf8.count, body, nil, &function) }
  _ = name.withCString { napi_set_named_property(env, exports, $0, function) }
}

/// Checks Screen Recording permission. macOS caches a `false` TCC preflight result for the
/// lifetime of a running process, so once refused we probe a fresh `LinkShell --status` child to
/// observe newly granted permissions without requiring an app restart.
private func screenRecordingAllowed() -> Bool {
  if CGPreflightScreenCaptureAccess() { return true }
  guard let program = Bundle.main.url(forAuxiliaryExecutable: "LinkShell")?.path,
        FileManager.default.isExecutableFile(atPath: program) else { return false }
  let check = Process()
  check.executableURL = URL(fileURLWithPath: program)
  check.arguments = ["--status"]
  let answer = Pipe()
  check.standardOutput = answer
  check.standardError = FileHandle.nullDevice
  guard (try? check.run()) != nil else { return false }
  let data = answer.fileHandleForReading.readDataToEndOfFile()
  check.waitUntilExit()
  guard check.terminationStatus == 0 else { return false }
  return ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["recording"] as? Bool ?? false
}

@_cdecl("linkshell_native_init")
public func linkshellNativeInit(_ env: napi_env?, _ exports: napi_value?) -> napi_value? {
  // permissions(): json {recording, control} — what LinkShell (this bundle id) is allowed.
  define(env, exports, "permissions") { env, _ in
    make(env, json(["recording": screenRecordingAllowed(), "control": AXIsProcessTrusted()]))
  }
  define(env, exports, "loginItem") { env, _ in
    let status = SMAppService.mainApp.status
    return make(env, json(["enabled": status == .enabled || status == .requiresApproval, "approval": status == .requiresApproval]))
  }
  // setLoginItem(enabled): "" when done, else why not.
  define(env, exports, "setLoginItem") { env, info in
    let argv = arguments(env, info, 1)
    let enabled = bool(env, argv[0]) ?? false
    do {
      if enabled { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
      return make(env, "")
    } catch { return make(env, error.localizedDescription) }
  }
  define(env, exports, "openLoginItems") { env, _ in
    SMAppService.openSystemSettingsLoginItems()
    return undefined(env)
  }
  // updaterStart(callback(json), channel): json is {name, detail}.
  define(env, exports, "updaterStart") { env, info in
    let argv = arguments(env, info, 2)
    guard let callback = Callback(env: env, function: argv[0]) else { return throwError(env, "updaterStart: expected a callback") }
    let channel = string(env, argv[1]) ?? "stable"
    let started = MainActor.assumeIsolated { NativeUpdater.shared.start(callback: callback, channel: channel) }
    var result: napi_value?
    _ = napi_get_boolean(env, started, &result)
    return result
  }
  define(env, exports, "updaterCheck") { env, _ in MainActor.assumeIsolated { NativeUpdater.shared.check() }; return undefined(env) }
  define(env, exports, "updaterInstall") { env, _ in MainActor.assumeIsolated { NativeUpdater.shared.install() }; return undefined(env) }
  define(env, exports, "updaterPrepared") { env, _ in MainActor.assumeIsolated { NativeUpdater.shared.preparedHost() }; return undefined(env) }
  define(env, exports, "updaterChannel") { env, info in
    let argv = arguments(env, info, 1)
    if let channel = string(env, argv[0]) { MainActor.assumeIsolated { NativeUpdater.shared.setChannel(channel) } }
    return undefined(env)
  }
  define(env, exports, "screenWarm") { env, info in
    let argv = arguments(env, info, 1)
    guard let helper = string(env, argv[0]), !helper.isEmpty else { return undefined(env) }
    DispatchQueue.global(qos: .utility).async {
      WarmDesktopMedia.warm(helper: helper)
    }
    return undefined(env)
  }
  define(env, exports, "screenStart") { env, info in
    let argv = arguments(env, info, 4)
    var bytes: UnsafeMutableRawPointer?
    var length = 0
    guard napi_get_buffer_info(env, argv[0], &bytes, &length) == 0, length == MemoryLayout<UnsafeRawPointer>.size,
          let pointer = bytes?.load(as: UnsafeRawPointer?.self),
          let helper = string(env, argv[1]),
          let text = string(env, argv[2], limit: 262_144), let data = text.data(using: .utf8),
          let message = DesktopMediaIPC.message(data), let id = DesktopScreenBridge.identifier(message["id"]),
          let rect = DesktopScreenBridge.rect(message["rect"]), let callback = Callback(env: env, function: argv[3])
    else { return throwError(env, "screenStart: invalid arguments") }
    NativeScreen.current?.stop(); NativeScreen.current = nil
    let host = Unmanaged<NSView>.fromOpaque(pointer).takeUnretainedValue()
    let audioMuted = (DesktopScreenBridge.boolean(message["audioMuted"]))
      ?? (DesktopScreenBridge.boolean(message["audio"]).map { !$0 })
      ?? false
    if let capture = DesktopScreenBridge.boolean(message["systemShortcutCapture"]) {
      NativeScreen.desiredSystemShortcutCapture = capture
    }
    do {
      NativeScreen.current = try NativeScreen(
        host: host,
        helper: helper,
        id: id,
        rect: rect,
        holes: DesktopScreenBridge.holes(message["holes"]) ?? [],
        overlayOpen: DesktopScreenBridge.boolean(message["overlayOpen"]) == true,
        smooth: DesktopScreenBridge.boolean(message["smooth"]) ?? true,
        preferH264: DesktopScreenBridge.boolean(message["preferH264"]) == true,
        fullScreen: DesktopScreenBridge.boolean(message["fullscreen"]) == true,
        audioMuted: audioMuted,
        systemShortcutCapture: NativeScreen.desiredSystemShortcutCapture,
        callback: callback
      )
    }
    catch {
      callback.release()
      return throwError(env, error.localizedDescription)
    }
    return undefined(env)
  }
  define(env, exports, "screenMessage") { env, info in
    let argv = arguments(env, info, 1)
    if let text = string(env, argv[0], limit: 262_144), let data = text.data(using: .utf8), let message = DesktopMediaIPC.message(data) {
      NativeScreen.current?.message(message)
      if message["type"] as? String == "stop", message["id"] as? String == NativeScreen.current?.id { NativeScreen.current = nil }
    }
    return undefined(env)
  }
  define(env, exports, "screenVisible") { env, info in
    let argv = arguments(env, info, 1)
    if let visible = bool(env, argv[0]) { NativeScreen.current?.setVisible(visible) }
    return undefined(env)
  }
  define(env, exports, "screenStop") { env, _ in
    NativeScreen.current?.stop(); NativeScreen.current = nil
    WarmDesktopMedia.clearStandby()
    return undefined(env)
  }
  define(env, exports, "setImmersiveFullScreen") { env, info in
    let argv = arguments(env, info, 1)
    let enabled = bool(env, argv[0]) ?? false
    MainActor.assumeIsolated { ImmersivePresentation.shared.set(enabled) }
    return undefined(env)
  }
  define(env, exports, "setSystemShortcutCapture") { env, info in
    let argv = arguments(env, info, 1)
    let enabled = bool(env, argv[0]) ?? false
    NativeScreen.desiredSystemShortcutCapture = enabled
    let active = NativeScreen.current?.setSystemShortcutCapture(enabled) ?? false
    var result: napi_value?
    _ = napi_get_boolean(env, active, &result)
    return result
  }
  NativeVideoDecoder.warmCapabilities()
  return exports
}
