import AppKit
import Foundation
import SwiftUI
import ServiceManagement

struct DesktopSession: Decodable, Identifiable {
  let id: String
  let agent: String
  let title: String?
  let cwd: String
  let state: String
  let pendingPermissions: Int
  let updatedAt: Double
  var name: String { title?.isEmpty == false ? title! : URL(fileURLWithPath: cwd).lastPathComponent }
  var label: String {
    if pendingPermissions > 0 { return "等待确认" }
    return ["running": "运行中", "waiting": "等待输入", "idle": "空闲", "error": "异常", "offline": "离线", "unknown": "未知"][state] ?? "未知"
  }
}
struct DesktopDevice: Decodable, Identifiable {
  let id: String
  let name: String
  let online: Bool
}
enum DesktopMembershipTier: Equatable {
  case monthly, yearly
  var label: String { "LinkShell 会员" }
}
/// The iTool membership's addresses and products. Mirrors packages/client-core/src/pro-membership.ts
/// (ITOOL_MEMBERSHIP_URL, ITOOL_YEARLY_UPGRADE_URL, MEMBERSHIP_PRODUCT_TOTAL, MONTHLY_PRODUCT_COUNT,
/// MONTHLY_UPGRADE_COPY), which Swift can't import: change them there and here together.
enum ITool {
  private static func pathLocale(_ locale: String) -> String {
    locale.lowercased().hasPrefix("zh") ? "zh" : "en"
  }
  /// www and a locale up front: the bare domain costs two redirects.
  static let membershipURL = "https://www.itool.tech/zh/pro?product=linkshell"
  /// itool.tech opens the yearly checkout once signed in when `checkout=yearly` is present.
  static let yearlyUpgradeURL = "https://www.itool.tech/zh/pro?product=bundle&checkout=yearly"
  static func membershipURL(locale: String) -> String {
    "https://www.itool.tech/\(pathLocale(locale))/pro?product=linkshell"
  }
  static func yearlyUpgradeURL(locale: String) -> String {
    "https://www.itool.tech/\(pathLocale(locale))/pro?product=bundle&checkout=yearly"
  }
  /// Mirror itool-tech src/lib/membership.ts MEMBERSHIP_PRODUCTS (the bundle includes all products; the monthly count is historical).
  static let productTotal = 8
  static let monthlyProductCount = 2
  static let monthlyUnlocked = "LinkShell 已开通"
  static let upgradeAction = "查看全产品年包"
}
enum DesktopMembership: Equatable {
  case signedOut, unknown, free, pro(Date, DesktopMembershipTier)
}
struct DesktopSnapshot: Decodable {
  struct Machine: Decodable { let hostname: String; let hostVersion: String }
  /// Older CLIs don't report it: unknown, and the section isn't offered.
  struct Access: Decodable { let password: Bool }
  let access: Access?
  struct Gateway: Decodable {
    struct Problem: Decodable { let message: String }
    let status: String
    let url: String?
    let devices: [DesktopDevice]
    let error: Problem?
  }
  struct Account: Decodable {
    let state: String
    let email: String?
    let userId: String?
    let plan: String?
    let planExpiresAt: String?
    /// The iTool membership tier behind "pro"; older CLIs leave it out (read as monthly).
    let tier: String?

    private static func parseISO8601(_ value: String) -> Date? {
      let formatter = ISO8601DateFormatter()
      formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      if let fractional = formatter.date(from: value) { return fractional }
      formatter.formatOptions = [.withInternetDateTime]
      return formatter.date(from: value)
    }

    func membership(at now: Date = Date()) -> DesktopMembership {
      guard state == "signed-in" else { return .signedOut }
      if plan == "free" { return .free }
      guard plan == "pro", let rawExpiry = planExpiresAt,
            let expiresAt = Self.parseISO8601(rawExpiry) else { return .unknown }
      return expiresAt > now ? .pro(expiresAt, tier == "yearly" ? .yearly : .monthly) : .free
    }

    func badgeLabel(at now: Date = Date()) -> String? {
      guard case .pro(_, let tierValue) = membership(at: now) else { return nil }
      return tierValue.label
    }
  }
  let account: Account?
  let accountWarning: String?
  let status: String
  let cliVersion: String?
  let source: String?
  let hostOwner: String?
  let appBundle: String?
  let home: String?
  let executable: String?
  let machine: Machine?
  let gateway: Gateway?
  let sessions: [DesktopSession]?
  let hasMoreSessions: Bool?
  let error: String?
}

/// No shell interpolation of paths or user text. Login-shell lookup is only a fallback for Finder.
final class DesktopCommandControl: @unchecked Sendable {
  private let lock = NSLock()
  private var process: Process?
  private var cancelled = false
  func start(_ task: Process) throws {
    lock.lock(); defer { lock.unlock() }
    guard !cancelled else { throw CancellationError() }
    try task.run(); process = task
  }
  func cancel() {
    lock.lock(); defer { lock.unlock() }
    cancelled = true
    if let process, process.isRunning { process.terminate() }
  }
}

enum DesktopCommand {
  static func process(_ arguments: [String]) -> Process {
    let task = Process()
    var env = ProcessInfo.processInfo.environment
    env["LINKSHELL_HOME"] = DesktopRuntime.home
    if let path = Launch.value(after: "--cli-path"), !path.isEmpty { env["PATH"] = path }
    task.environment = env
    if DesktopRuntime.bundled {
      env["LINKSHELL_APP_BUNDLE"] = Bundle.main.bundlePath
      task.environment = env
      task.executableURL = URL(fileURLWithPath: DesktopRuntime.node)
      task.arguments = [DesktopRuntime.cli] + arguments
    } else if let node = Launch.value(after: "--cli-node"), let script = Launch.value(after: "--cli-script") {
      task.executableURL = URL(fileURLWithPath: node)
      task.arguments = Launch.values(after: "--cli-arg") + [script] + arguments
    } else {
      task.executableURL = URL(fileURLWithPath: "/bin/zsh")
      task.arguments = ["-lc", "exec linkshell \"$@\"", "linkshell-desktop"] + arguments
    }
    return task
  }

  static func run(_ arguments: [String], timeout: Double = 20, control: DesktopCommandControl? = nil, input: Data? = nil) throws -> Data {
    let task = process(arguments)
    let output = Pipe()
    task.standardOutput = output
    task.standardError = FileHandle.nullDevice
    let inputPipe = input == nil ? nil : Pipe()
    if let inputPipe { task.standardInput = inputPipe } else { task.standardInput = FileHandle.nullDevice }
    if let control { try control.start(task) } else { try task.run() }
    let deadline = DispatchWorkItem {
      if task.isRunning { task.terminate() }
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: deadline)
    defer { deadline.cancel() }
    if let input, let inputPipe {
      do {
        defer { try? inputPipe.fileHandleForWriting.close() }
        try inputPipe.fileHandleForWriting.write(contentsOf: input)
      } catch {
        if task.isRunning { task.terminate() }
        throw error
      }
    }
    let data = output.fileHandleForReading.readDataToEndOfFile()
    task.waitUntilExit()
    guard task.terminationStatus == 0 else {
      if let snapshot = try? JSONDecoder().decode(DesktopSnapshot.self, from: data), let error = snapshot.error {
        throw NSError(domain: "LinkShell", code: 1, userInfo: [NSLocalizedDescriptionKey: error])
      }
      throw NSError(domain: "LinkShell", code: Int(task.terminationStatus), userInfo: [NSLocalizedDescriptionKey: "无法运行 CLI。请确认已安装新版 LinkShell，或从终端执行 linkshell app。"])
    }
    return data
  }
}

@MainActor final class DesktopModel: ObservableObject {
  @Published var snapshot: DesktopSnapshot? {
    didSet {
      if oldValue?.account?.userId != snapshot?.account?.userId {
        accountGeneration = UUID()
        accountMessage = ""; lastAccountRefresh = .distantPast
      }
    }
  }
  @Published var problem: String?
  @Published var recoveryProblem: String?
  private var startupProblem: String?
  @Published var busy = false {
    didSet { if busy && !oldValue { snapshotRevision &+= 1 } }
  }
  private var snapshotRevision = 0
  @Published var checking = false
  @Published var signingIn = false
  @Published var accountMessage = ""
  @Published var passwordMessage = ""
  @Published var passwordIsError = false
  @Published var savingPassword = false
  @Published var checkingMembership = false
  private var accountGeneration = UUID()
  private var lastAccountRefresh = Date.distantPast
  private var loginControl: DesktopCommandControl?
  private var loginCancelled = false
  @Published var recording = false
  @Published var control = false
  @Published var permissionsKnown = false
  @Published var virtualMicInstalled = false
  @Published var virtualMicBundled = false
  @Published var virtualMicBusy = false
  @Published var virtualMicMessage = ""
  @Published var availableAppUpdate = false
  @Published var appearance = UserDefaults.standard.string(forKey: "desktop.appearance") ?? "dark" {
    didSet {
      if !preview { UserDefaults.standard.set(appearance, forKey: "desktop.appearance") }
      applyAppearance()
    }
  }
  var colorScheme: ColorScheme? { appearance == "light" ? .light : appearance == "dark" ? .dark : nil }
  func applyAppearance() {
    NSApp.appearance = appearance == "light" ? NSAppearance(named: .aqua) : appearance == "dark" ? NSAppearance(named: .darkAqua) : nil
  }
  @Published var commandMessage = ""
  @Published var launchAtLogin = false
  @Published var loginApprovalRequired = false
  @Published var loginItemMessage = ""
  @Published var updateChannel = UserDefaults.standard.string(forKey: "desktop.updateChannel") ?? "stable" {
    didSet { UserDefaults.standard.set(updateChannel, forKey: "desktop.updateChannel"); availableAppUpdate = false; updateMessage = "通道已切换，检查更新后生效" }
  }
  lazy var appUpdater = DesktopUpdater(model: self)
  @Published var latest: String?
  @Published var updateMessage = "尚未检查更新"
  @Published var log = ""
  @Published var activity: [(Date, String)] = []
  @Published var selected = "总览"
  @Published var autoCheck = UserDefaults.standard.object(forKey: "desktop.autoCheck") as? Bool ?? true {
    didSet { UserDefaults.standard.set(autoCheck, forKey: "desktop.autoCheck") }
  }
  private var polling = false
  private var timer: Timer?
  private var activeObserver: NSObjectProtocol?
  private var lastUpdateCheck = Date.distantPast
  let preview = Launch.has("--dashboard-preview")
  var sessions: [DesktopSession] { snapshot?.sessions ?? [] }
  var devices: [DesktopDevice] { snapshot?.gateway?.devices ?? [] }
  var running: Int { sessions.filter { $0.state == "running" }.count }
  var pending: Int { sessions.reduce(0) { $0 + $1.pendingPermissions } }
  var healthy: Bool { snapshot?.status == "running" && problem == nil }
  var serviceLabel: String {
    if problem != nil { return "状态未知" }
    return ["running": "运行中", "stopped": "已停止", "unreachable": "无法连接"][snapshot?.status ?? ""] ?? "正在连接"
  }
  var gatewayLabel: String {
    guard healthy else { return "未知" }
    return ["online": "已连接", "connecting": "连接中", "offline": "已断开", "off": "未启用"][snapshot?.gateway?.status ?? ""] ?? "未知"
  }
  var signedIn: Bool { snapshot?.account?.state == "signed-in" }
  var accountLabel: String { snapshot?.account?.email ?? snapshot?.account?.userId ?? "未登录" }
  var membership: DesktopMembership { snapshot?.account?.membership() ?? .signedOut }
  var membershipBadgeLabel: String? { snapshot?.account?.badgeLabel() }
  /// Set when the buy page was opened, so coming back to the app asks again.
  private var visitedMembershipPage = false
  var home: String { snapshot?.home ?? DesktopRuntime.home }
  var standalone: Bool { DesktopRuntime.bundled }
  var externalHost: Bool { standalone && healthy && snapshot?.hostOwner != Bundle.main.bundlePath }
  var newVersion: Bool {
    if standalone { return availableAppUpdate }
    guard let latest, let current = snapshot?.cliVersion else { return false }
    return latest.compare(current, options: .numeric) == .orderedDescending
  }


  func start() {
    applyAppearance()
    if preview {
      if let chosen = Launch.value(after: "--dashboard-appearance"), ["light", "dark", "system"].contains(chosen) { appearance = chosen }
      if let page = Launch.value(after: "--dashboard-page") { selected = page }
      let json = #"{"status":"running","cliVersion":"0.10.42","source":"npm","machine":{"hostname":"这台 Mac","hostVersion":"0.10.42"},"gateway":{"status":"online","devices":[{"id":"preview","name":"我的 iPhone","online":true}]},"sessions":[{"id":"one","agent":"codex","title":"登录流程","cwd":"/Projects/LinkShell","state":"running","pendingPermissions":0,"updatedAt":0},{"id":"two","agent":"claude","title":"发布检查","cwd":"/Projects/LinkShell","state":"waiting","pendingPermissions":1,"updatedAt":0},{"id":"three","agent":"codex","title":"项目文档","cwd":"/Projects/LinkShell","state":"idle","pendingPermissions":0,"updatedAt":0}]}"#
      var sample = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] ?? [:]
      if let plan = Launch.value(after: "--dashboard-account"), ["free", "pro", "unknown"].contains(plan) {
        sample["account"] = ["state": "signed-in", "userId": "preview", "email": "preview@example.com", "plan": plan,
                             "planExpiresAt": ISO8601DateFormatter().string(from: Date().addingTimeInterval(30 * 86400))]
      }
      if let access = Launch.value(after: "--dashboard-access") { sample["access"] = ["password": access == "on"] }
      if let data = try? JSONSerialization.data(withJSONObject: sample) { snapshot = try? JSONDecoder().decode(DesktopSnapshot.self, from: data) }
      recording = true; control = true; permissionsKnown = true
      activity = [(Date(), "手机已连接"), (Date().addingTimeInterval(-240), "本机服务已连接")]
      return
    }
    if standalone {
      refreshLoginItem()
      appUpdater.start()
      busy = true
      Task {
        do {
          snapshot = try await Task.detached {
            try DesktopStartup.run { try DesktopCommand.run($0, timeout: 45) }
          }.value
          recoveryProblem = nil
          event(snapshot?.status == "running" ? "桌面启动：后台服务已就绪" : "桌面启动：后台服务需要检查")
        } catch let error as DesktopStartup.Failure {
          switch error {
          case .recovery: recoveryProblem = error.localizedDescription
          case .start: startupProblem = error.localizedDescription
          }
          problem = error.localizedDescription
        } catch {
          startupProblem = error.localizedDescription
          problem = startupProblem
        }
        busy = false
        refresh()
      }
    } else { refresh() }
    timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
      Task { @MainActor in self?.refresh() }
    }
    if activeObserver == nil {
      activeObserver = NotificationCenter.default.addObserver(
        forName: NSApplication.didBecomeActiveNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          guard let self, self.autoCheck, !self.busy,
                Date().timeIntervalSince(self.lastUpdateCheck) >= 900 else { return }
          self.checkUpdates()
        }
      }
    }
  }

  func refresh() {
    refreshLoginItem()
    guard !preview, !polling, !busy else { return }
    polling = true
    let revision = snapshotRevision
    Task {
      do {
        let data = try await Task.detached { try DesktopCommand.run(["desktop"]) }.value
        // An older poll must not overwrite the account returned by a mutation.
        guard !busy, revision == snapshotRevision else {
          polling = false
          if !busy { refresh() }
          return
        }
        let next = try JSONDecoder().decode(DesktopSnapshot.self, from: data)
        if next.status != snapshot?.status { event(next.status == "running" ? "本机服务已连接" : next.status == "stopped" ? "本机服务：已停止" : "本机服务：无法连接") }
        if let before = snapshot?.gateway?.status, before != next.gateway?.status { event("网关连接状态已变化") }
        if next.status == "running", next.error == nil { startupProblem = nil }
        snapshot = next
        let nextProblem = next.error ?? recoveryProblem ?? startupProblem
        if problem != nextProblem { problem = nextProblem }
        let allowed = await Task.detached { (Permissions.recording(), Permissions.trusted(), VirtualMicManager.shared.isDriverLoaded(), VirtualMicManager.shared.bundledDriverPath() != nil) }.value
        // Polled every 5 s: an unchanged value must not publish, or every view and the status item redraw for nothing.
        if recording != allowed.0 { recording = allowed.0 }
        if control != allowed.1 { control = allowed.1 }
        if !permissionsKnown { permissionsKnown = true }
        if virtualMicInstalled != allowed.2 { virtualMicInstalled = allowed.2 }
        if virtualMicBundled != allowed.3 { virtualMicBundled = allowed.3 }
      } catch {
        if !busy, revision == snapshotRevision {
          snapshot = nil
          problem = error.localizedDescription
        }
      }
      polling = false
      if revision != snapshotRevision { if !busy { refresh() }; return }
      if signedIn && Date().timeIntervalSince(lastAccountRefresh) > 300 { refreshAccount() }
      if autoCheck && Date().timeIntervalSince(lastUpdateCheck) > 21600 { checkUpdates() }
      if selected == "日志" { readLog() }
    }
  }

  func event(_ text: String) { activity.insert((Date(), text), at: 0); activity = Array(activity.prefix(20)) }

  func refreshLoginItem() {
    guard standalone, !preview else { return }
    let status = SMAppService.mainApp.status
    launchAtLogin = status == .enabled || status == .requiresApproval
    loginApprovalRequired = status == .requiresApproval
  }

  func setLaunchAtLogin(_ enabled: Bool) {
    guard standalone, !preview else { return }
    do {
      if enabled { try SMAppService.mainApp.register() }
      else { try SMAppService.mainApp.unregister() }
      loginItemMessage = ""
    } catch { loginItemMessage = DesktopText.loginItemFailed(error.localizedDescription) }
    refreshLoginItem()
  }

  func openLoginItems() { SMAppService.openSystemSettingsLoginItems() }

  func stopForQuit() async throws {
    if signingIn { cancelLogin() }
    // Let an in-flight startup or restart finish before issuing the final, verified stop.
    while busy { try await Task.sleep(nanoseconds: 100_000_000) }
    busy = true
    defer { busy = false }
    _ = try await Task.detached { try DesktopCommand.run(["desktop", "--action", "quit-host"], timeout: 55) }.value
  }

  func action(_ action: String) {
    guard !preview, !busy else { return }
    busy = true; problem = nil
    Task {
      do {
        _ = try await Task.detached { try DesktopCommand.run(["desktop", "--action", action], timeout: 45) }.value
        event(["start": "已启动本机服务", "stop": "已停止本机服务", "restart": "已重启本机服务"][action] ?? action)
      } catch { problem = error.localizedDescription }
      busy = false; refresh()
    }
  }

  func checkUpdates() {
    guard !checking, !preview else { return }
    lastUpdateCheck = Date()
    if standalone { appUpdater.check(); return }
    checking = true; updateMessage = "正在检查…"
    Task {
      defer { checking = false }
      do {
        var request = URLRequest(url: URL(string: "https://registry.npmjs.org/linkshell-cli/latest")!)
        request.timeoutInterval = 15
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let body = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let version = body["version"] as? String else { throw URLError(.badServerResponse) }
        latest = version
        updateMessage = snapshot?.cliVersion == nil ? DesktopText.latestUnknownCurrent(version) : (newVersion ? DesktopText.newVersion(version) : "当前已是最新稳定版")
      } catch { updateMessage = DesktopText.checkFailed(error.localizedDescription) }
    }
  }

  func upgrade() {
    guard !busy, !preview else { return }
    if standalone { appUpdater.install(); return }
    busy = true; updateMessage = "正在更新 CLI 和 Host…"
    Task {
      do {
        _ = try await Task.detached { try DesktopCommand.run(["upgrade"], timeout: 240) }.value
        updateMessage = "更新完成。重新打开 LinkShell 可加载新版界面。"
        event("CLI 更新完成")
      } catch { updateMessage = "更新未完成，请在终端运行 linkshell upgrade 查看详情。" }
      busy = false; refresh()
    }
  }

  func login() {
    guard !preview, !busy else { return }
    busy = true; signingIn = true; loginCancelled = false
    accountMessage = "请在浏览器中完成登录，完成后会自动返回账号状态。"
    let control = DesktopCommandControl(); loginControl = control
    Task {
      do {
        let data = try await Task.detached { try DesktopCommand.run(["desktop", "--action", "login"], timeout: 350, control: control) }.value
        snapshot = try JSONDecoder().decode(DesktopSnapshot.self, from: data)
        accountMessage = "登录成功。手机登录同一账号后，可通过官方网关连接这台 Mac（需要 iTool 会员）。"
        event("账号已登录")
      } catch { accountMessage = loginCancelled ? "已取消登录" : error.localizedDescription }
      signingIn = false; busy = false; loginControl = nil; refresh()
    }
  }

  func cancelLogin() { loginCancelled = true; loginControl?.cancel() }

  func accountAction(_ action: String) {
    guard !preview, !busy else { return }
    busy = true; accountMessage = "正在处理…"
    Task {
      do {
        let data = try await Task.detached { try DesktopCommand.run(["desktop", "--action", action], timeout: 60) }.value
        snapshot = try JSONDecoder().decode(DesktopSnapshot.self, from: data)
        accountMessage = action == "logout" ? "已退出当前电脑的账号。" : "已应用官方网关设置，请查看连接状态。"
      } catch { accountMessage = error.localizedDescription }
      busy = false; refresh()
    }
  }

  func refreshAccount() {
    guard signedIn, !preview, !busy else { return }
    let generation = accountGeneration
    let userId = snapshot?.account?.userId
    lastAccountRefresh = Date()
    busy = true; checkingMembership = true
    Task {
      defer { checkingMembership = false; busy = false; refresh() }
      do {
        let data = try await Task.detached { try DesktopCommand.run(["desktop", "--action", "account-refresh"], timeout: 60) }.value
        guard generation == accountGeneration else { return }
        let next = try JSONDecoder().decode(DesktopSnapshot.self, from: data)
        snapshot = next
        if next.account?.userId == userId { accountMessage = next.accountWarning ?? "" }
      } catch {
        if generation == accountGeneration { accountMessage = error.localizedDescription }
      }
    }
  }

  /// Sets (or with nil removes) this computer's access password; other devices then ask for it.
  func setAccessPassword(_ password: String?) {
    guard !busy, !preview else { return }
    var input: Data?
    if let password {
      guard (4...128).contains(password.count), let data = try? JSONSerialization.data(withJSONObject: ["password": password]) else {
        passwordMessage = "密码需要 4 到 128 位。"; passwordIsError = true
        return
      }
      input = data
    }
    busy = true; savingPassword = true; passwordMessage = ""; passwordIsError = false
    Task {
      defer { savingPassword = false; busy = false }
      do {
        let action = password == nil ? "remove-password" : "set-password"
        let data = try await Task.detached { try DesktopCommand.run(["desktop", "--action", action], timeout: 45, input: input) }.value
        let next = try JSONDecoder().decode(DesktopSnapshot.self, from: data)
        if let error = next.error { throw NSError(domain: "LinkShell", code: 1, userInfo: [NSLocalizedDescriptionKey: error]) }
        snapshot = next
        passwordMessage = password == nil ? "已移除访问密码。" : "已设置访问密码。其他设备下次打开这台电脑时需要输入。"
        event(password == nil ? "访问密码已移除" : "访问密码已设置")
      } catch {
        passwordMessage = error.localizedDescription; passwordIsError = true
      }
    }
  }

  /// Membership is bought in the browser on itool.tech with the same account; LinkShell only reads it.
  /// `upgrade` is for monthly members: the page opens on the yearly checkout.
  func openMembershipPage(upgrade: Bool = false) {
    let preferredLocale = Locale.preferredLanguages.first ?? "zh"
    let target = upgrade ? ITool.yearlyUpgradeURL(locale: preferredLocale) : ITool.membershipURL(locale: preferredLocale)
    guard !preview, let url = URL(string: target) else { return }
    visitedMembershipPage = true
    NSWorkspace.shared.open(url)
  }

  /// Back from the browser: the purchase may have gone through.
  func returnedFromMembershipPage() {
    guard visitedMembershipPage else { return }
    visitedMembershipPage = false
    refreshAccount()
  }

  func installCommand() {
    do { commandMessage = DesktopText.cliInstalled(try DesktopRuntime.installCommand()) }
    catch { commandMessage = error.localizedDescription }
  }

  func readLog() {
    guard !preview else { return }
    let path = home + "/host.log"
    Task {
      let text = await Task.detached { () -> String in
        guard let file = FileHandle(forReadingAtPath: path) else { return "暂无日志。启动服务后，这里会显示 Host 日志。" }
        defer { try? file.close() }
        let length = (try? file.seekToEnd()) ?? 0
        try? file.seek(toOffset: length > 65536 ? length - 65536 : 0)
        return String(decoding: (try? file.readToEnd()) ?? Data(), as: UTF8.self)
      }.value
      if log != text { log = text }
    }
  }

  func permissions() {
    guard !preview else { return }
    let task = Process(); task.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    task.arguments = ["-n", "-a", Bundle.main.bundlePath, "--args", "--setup"]
    try? task.run()
  }

  func setVirtualMic(install: Bool) {
    guard !preview, !virtualMicBusy else { return }
    virtualMicBusy = true
    virtualMicMessage = ""
    let finish: (Result<Void, Error>) -> Void = { [weak self] result in
      guard let self else { return }
      self.virtualMicBusy = false
      self.virtualMicInstalled = VirtualMicManager.shared.isDriverLoaded()
      self.virtualMicBundled = VirtualMicManager.shared.bundledDriverPath() != nil
      switch result {
      case .success:
        let msg = install ? "虚拟麦克风驱动已安装就绪，手机通话时可直通到 LinkShell Microphone。" : "已卸载虚拟麦克风驱动。"
        self.virtualMicMessage = msg
        self.event(install ? "已安装虚拟麦克风驱动" : "已卸载虚拟麦克风驱动")
      case .failure(let error):
        self.virtualMicMessage = error.localizedDescription
      }
    }
    if install {
      VirtualMicManager.shared.installDriver(completion: finish)
    } else {
      VirtualMicManager.shared.uninstallDriver(completion: finish)
    }
  }
}
