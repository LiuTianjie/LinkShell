import AppKit
import Sparkle

/// Headless Sparkle user driver for the native macOS host dashboard: once the user confirms
/// update, download, extraction, Host preparation and relaunch proceed without a second prompt.
@MainActor private final class DirectDesktopUserDriver: NSObject, SPUUserDriver {
  private weak var model: DesktopModel?
  private var activeVersion = ""
  private var expectedBytes: UInt64 = 0
  private var receivedBytes: UInt64 = 0
  private var lastProgressEmit = Date.distantPast

  init(model: DesktopModel?) {
    self.model = model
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
    model?.updateMessage = "正在准备更新…"
  }

  func showUpdateFound(with appcastItem: SUAppcastItem, state: SPUUserUpdateState, reply: @escaping (SPUUserUpdateChoice) -> Void) {
    if appcastItem.isInformationOnlyUpdate {
      if let url = appcastItem.infoURL, url.scheme?.lowercased() == "https" {
        NSWorkspace.shared.open(url)
      }
      model?.updateMessage = "此版本需要在浏览器中手动下载安装"
      reply(.dismiss)
      return
    }
    activeVersion = appcastItem.displayVersionString
    resetProgress()
    model?.updateMessage = DesktopText.appDownloading(" \(activeVersion)")
    reply(.install)
  }

  func showUpdateReleaseNotes(with downloadData: SPUDownloadData) {}
  func showUpdateReleaseNotesFailedToDownloadWithError(_ error: Error) {}

  func showUpdateNotFoundWithError(_ error: Error, acknowledgement: @escaping () -> Void) {
    resetProgress()
    model?.availableAppUpdate = false
    model?.updateMessage = "当前已是此通道的最新版本"
    acknowledgement()
  }

  func showUpdaterError(_ error: Error, acknowledgement: @escaping () -> Void) {
    resetProgress()
    acknowledgement()
  }

  func showDownloadInitiated(cancellation: @escaping () -> Void) { resetProgress() }
  func showDownloadDidReceiveExpectedContentLength(_ expectedContentLength: UInt64) { expectedBytes = expectedContentLength }

  func showDownloadDidReceiveData(ofLength length: UInt64) {
    receivedBytes &+= length
    guard expectedBytes > 0 else { return }
    let now = Date()
    let percent = min(100, Int((receivedBytes * 100) / expectedBytes))
    guard percent == 100 || now.timeIntervalSince(lastProgressEmit) >= 0.2 else { return }
    lastProgressEmit = now
    let version = activeVersion.isEmpty ? "" : " \(activeVersion)"
    model?.updateMessage = DesktopText.appDownloading(version, percent: percent)
  }

  func showDownloadDidStartExtractingUpdate() {
    lastProgressEmit = .distantPast
    let version = activeVersion.isEmpty ? "" : " \(activeVersion)"
    model?.updateMessage = DesktopText.appExtracting(version)
  }

  func showExtractionReceivedProgress(_ progress: Double) {
    let now = Date()
    let percent = min(100, max(0, Int((progress * 100).rounded())))
    guard percent == 100 || now.timeIntervalSince(lastProgressEmit) >= 0.2 else { return }
    lastProgressEmit = now
    let version = activeVersion.isEmpty ? "" : " \(activeVersion)"
    model?.updateMessage = DesktopText.appExtracting(version, percent: percent)
  }

  func showReady(toInstallAndRelaunch reply: @escaping (SPUUserUpdateChoice) -> Void) {
    model?.updateMessage = "下载完成，正在准备安装并重启…"
    reply(.install)
  }

  func showInstallingUpdate(withApplicationTerminated applicationTerminated: Bool, retryTerminatingApplication: @escaping () -> Void) {
    model?.updateMessage = "正在安装，LinkShell 将重新打开…"
  }

  func showUpdateInstalledAndRelaunched(_ relaunched: Bool, acknowledgement: @escaping () -> Void) {
    resetProgress()
    acknowledgement()
  }

  func dismissUpdateInstallation() { resetProgress() }
  func showUpdateInFocus() {}
}

/// Sparkle owns signature verification and atomic replacement. The CLI owns host stop/recovery.
@MainActor final class DesktopUpdater: NSObject, SPUUpdaterDelegate {
  private weak var model: DesktopModel?
  private var updater: SPUUpdater?
  private var userDriver: DirectDesktopUserDriver?
  private var installRequested = false
  private var waiting: (() -> Void)?
  private var preparing = false
  private(set) var prepared = false
  private var usingFallbackFeed = false
  private var attemptedFallback = false

  private var fallbackFeedURL: String? {
    guard let value = Bundle.main.object(forInfoDictionaryKey: "LinkShellFallbackFeedURL") as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.hasPrefix("https://") ? trimmed : nil
  }

  private func shouldRetryWithFallback(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.code == 1001 { return false }
    if nsError.domain == NSURLErrorDomain { return true }
    return nsError.code == 1000 || nsError.code == 1002
  }

  init(model: DesktopModel) { self.model = model; super.init() }

  func start() {
    guard DesktopRuntime.bundled, updater == nil else { return }
    let driver = DirectDesktopUserDriver(model: model)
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
      // Our timer/foreground checks perform information-only checks. Host stop happens only right before relaunch.
      updater.automaticallyChecksForUpdates = false
      updater.automaticallyDownloadsUpdates = false
      updater.sendsSystemProfile = false
    } catch {
      self.updater = nil
      self.userDriver = nil
      model?.updateMessage = DesktopText.updaterNotReady(error.localizedDescription)
    }
  }

  func check() {
    guard let updater, updater.canCheckForUpdates, !updater.sessionInProgress else { return }
    usingFallbackFeed = false
    attemptedFallback = false
    model?.checking = true
    model?.updateMessage = "正在检查 App 更新…"
    updater.checkForUpdateInformation()
  }

  func install() {
    if waiting != nil { Task { await prepareHost() }; return }
    guard let updater, updater.canCheckForUpdates, !updater.sessionInProgress, !installRequested else { return }
    installRequested = true
    prepared = false
    usingFallbackFeed = false
    attemptedFallback = false
    model?.updateMessage = "正在准备更新…"
    updater.checkForUpdates()
  }

  /// Clean-takeover CLI arguments for Sparkle preparation & post-update recovery.
  nonisolated static func prepareCommandArgs() -> [String] { ["desktop", "--action", "prepare-update"] }
  nonisolated static func recoverCommandArgs() -> [String] { ["desktop", "--action", "recover-update"] }
  nonisolated static func prepareInputData(targetVersion: String?, force: Bool = true) -> Data? {
    var payload: [String: Any] = [:]
    if let targetVersion, !targetVersion.isEmpty { payload["targetVersion"] = targetVersion }
    if force { payload["force"] = true }
    return try? JSONSerialization.data(withJSONObject: payload)
  }

  func recover() async {
    guard DesktopRuntime.bundled else { return }
    do {
      _ = try await Task.detached { try DesktopCommand.run(Self.recoverCommandArgs(), timeout: 60) }.value
      model?.recoveryProblem = nil
    } catch { model?.recoveryProblem = DesktopText.recoveryNeeded(error.localizedDescription) }
    model?.busy = false
    model?.refresh()
  }

  func feedURLString(for updater: SPUUpdater) -> String? { usingFallbackFeed ? fallbackFeedURL : nil }
  func allowedChannels(for updater: SPUUpdater) -> Set<String> { model?.updateChannel == "beta" ? ["beta"] : [] }

  func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
    model?.latest = item.displayVersionString
    model?.availableAppUpdate = true
    model?.updateMessage = DesktopText.appAvailable(item.displayVersionString)
  }
  func updaterDidNotFindUpdate(_ updater: SPUUpdater) {
    model?.availableAppUpdate = false
    model?.updateMessage = "当前已是此通道的最新版本"
  }
  func updater(_ updater: SPUUpdater, willDownloadUpdate item: SUAppcastItem, with request: NSMutableURLRequest) {
    model?.updateMessage = DesktopText.appDownloading(" \(item.displayVersionString)")
  }
  func updater(_ updater: SPUUpdater, didDownloadUpdate item: SUAppcastItem) {
    model?.updateMessage = "下载完成，正在准备安装并重启…"
  }
  func updater(_ updater: SPUUpdater, willInstallUpdate item: SUAppcastItem) {
    model?.updateMessage = "正在安装，LinkShell 将重新打开…"
  }
  func updater(_ updater: SPUUpdater, shouldPostponeRelaunchForUpdate item: SUAppcastItem, untilInvokingBlock installHandler: @escaping () -> Void) -> Bool {
    waiting = installHandler
    Task { await prepareHost() }
    return true
  }

  private func prepareHost() async {
    guard waiting != nil, !preparing else { return }
    preparing = true
    defer { preparing = false }
    model?.busy = true
    model?.updateMessage = "正在安装，LinkShell 将重新打开…"
    let targetVersion = model?.latest
    let input = Self.prepareInputData(targetVersion: targetVersion, force: true)
    do {
      _ = try await Task.detached { try DesktopCommand.run(Self.prepareCommandArgs(), timeout: 60, input: input) }.value
      guard let resume = waiting else { await recover(); return }
      waiting = nil; prepared = true
      resume()
    } catch {
      // Sparkle remains postponed; an interrupted CLI may still have stopped the Host.
      let message = DesktopText.updatePaused(error.localizedDescription)
      await recover()
      model?.updateMessage = message
    }
  }
  func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: Error?) {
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
    model?.checking = false
    installRequested = false
    if let error, (error as NSError).code != 1001 { model?.updateMessage = DesktopText.updateNotFinished(error.localizedDescription) }
    let needsRecovery = prepared && error != nil
    waiting = nil; prepared = false
    if needsRecovery {
      Task { await recover() }
    } else {
      model?.busy = false
    }
  }
}
