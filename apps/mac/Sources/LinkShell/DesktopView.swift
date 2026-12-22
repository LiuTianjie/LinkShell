import AppKit
import SwiftUI

private func tr(_ zh: String) -> String { DesktopText.tr(zh) }

struct DesktopBrand: View {
  var size: CGFloat = 40
  var body: some View {
    HStack(spacing: 13) {
      Image(nsImage: NSImage(named: NSImage.applicationIconName) ?? NSImage()).resizable().frame(width: size, height: size)
      Text("LinkShell").font(.system(size: 16, weight: .semibold))
    }
  }
}
struct DesktopStatus: View {
  let text: String
  var tone: Color = DesktopStyle.secondary
  var body: some View {
    HStack(spacing: 8) { Circle().fill(tone).frame(width: 8, height: 8); Text(text).foregroundStyle(DesktopStyle.secondary) }
      .font(.system(size: 13)).accessibilityElement(children: .combine)
  }
}

/// The connection scale, which is not the sessions' one (visual-system.md, 状态): the service up
/// and the gateway online are green, a failure is red, stopped, off or still connecting is grey.
extension DesktopModel {
  var serviceFailed: Bool { problem != nil || snapshot?.status == "unreachable" }
  var serviceTone: Color { healthy ? DesktopStyle.ok : serviceFailed ? DesktopStyle.danger : DesktopStyle.tertiary }
  /// nil when the gateway is in a grey state, for the places that then show no dot at all.
  var gatewayTone: Color? {
    guard healthy, let gateway = snapshot?.gateway else { return nil }
    if gateway.error != nil { return DesktopStyle.danger }
    return gateway.status == "online" ? DesktopStyle.ok : nil
  }
}

struct DesktopView: View {
  @ObservedObject var model: DesktopModel
  @State private var confirm: String?
  @State private var editingPassword = false
  @State private var newPassword = ""
  @State private var confirmPassword = ""
  private let mainPages = [("总览", "house"), ("设备", "iphone"), ("访问密码", "lock"), ("用量统计", "chart.bar"), ("日志", "text.alignleft")]
  var body: some View {
    VStack(spacing: 0) {
      HStack(alignment: .top, spacing: DesktopStyle.gutter) {
        sidebar.frame(width: DesktopStyle.sidebarWidth).frame(maxHeight: .infinity).panelSurface()
        page.frame(maxWidth: .infinity, maxHeight: .infinity).panelSurface()
      }
      .padding(.horizontal, DesktopStyle.gutter)
      statusLine.frame(height: DesktopStyle.statusBarHeight)
    }
    .background(DesktopStyle.background).foregroundStyle(DesktopStyle.primary)
    .preferredColorScheme(model.colorScheme).frame(minWidth: 880, minHeight: model.preview ? 560 : 520)
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in model.returnedFromMembershipPage() }
    .alert(confirm == "remove-password" ? tr("移除访问密码？") : confirm == "logout" ? tr("退出当前账号？") : confirm == "connect-gateway" ? tr("连接官方网关？") : confirm == "upgrade" ? tr("安装更新？") : confirm == "stop" ? tr("停止本机服务？") : tr("重启本机服务？"), isPresented: Binding(get: { confirm != nil }, set: { if !$0 { confirm = nil } })) {
      Button(tr("取消"), role: .cancel) { confirm = nil }
      Button(tr("继续"), role: .destructive) {
        if let action = confirm { if action == "remove-password" { model.setAccessPassword(nil) } else if action == "upgrade" { model.upgrade() } else if action == "logout" || action == "connect-gateway" { model.accountAction(action) } else { model.action(action) } }
        confirm = nil
      }
    } message: { Text(confirm == "remove-password" ? tr("其他设备将可以直接打开这台 Mac，不再需要输入密码。") : confirm == "logout" ? tr("当前电脑将退出账号，账号关联的远程连接可能断开。本机会话和配对记录会保留。") : confirm == "connect-gateway" ? tr("将切换到官方网关，手机登录同一账号即可发现这台 Mac。官方网关需要 iTool 会员，现有远程连接可能断开。") : tr("正在执行的代理任务、终端与远程连接可能中断。会话记录和配对信息会保留。")) }
  }

  private var sidebar: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 10) {
        // The dot takes the icon column so the name starts on the same edge as the pages below it.
        Circle().fill(model.serviceTone).frame(width: 8, height: 8).frame(width: 18)
        VStack(alignment: .leading, spacing: 1) {
          Text(model.snapshot?.machine?.hostname.replacingOccurrences(of: ".local", with: "") ?? tr("这台 Mac"))
            .font(.system(size: 14, weight: .semibold)).lineLimit(1).truncationMode(.middle)
          Text(DesktopText.service(model.serviceLabel)).font(.system(size: 12)).foregroundStyle(DesktopStyle.tertiary).lineLimit(1).truncationMode(.tail)
        }
      }.padding(.horizontal, 10).frame(height: 46, alignment: .leading).padding(.bottom, 6)
      ForEach(mainPages, id: \.0) { page in navigation(page.0, page.1) }
      Spacer(minLength: 12)
      navigation("更新", "arrow.down.circle")
      navigation("设置", "gearshape")
      if model.preview { Text(tr("设计预览 · 示例数据")).font(.system(size: 12)).foregroundStyle(DesktopStyle.tertiary).padding(.horizontal, 10).padding(.top, 8) }
    }
    .padding(10)
  }

  private var page: some View {
    VStack(alignment: .leading, spacing: 0) {
      if model.selected != "用量统计" {
        HStack(alignment: .center, spacing: 12) {
          VStack(alignment: .leading, spacing: 2) {
            Text(model.selected == "总览" ? tr("这台 Mac") : tr(model.selected)).font(.system(size: 20, weight: .semibold)).tracking(-0.4)
            Text(subtitle).font(.system(size: 13)).foregroundStyle(DesktopStyle.secondary).lineLimit(2).fixedSize(horizontal: false, vertical: true)
          }
          Spacer()
          if model.busy { ProgressView().controlSize(.small) }
          Menu {
            Button(tr("刷新状态")) { model.refresh() }
            Button(tr("启动服务")) { model.action("start") }.disabled(model.healthy)
            Button(tr("重启服务…")) { confirm = "restart" }.disabled(!model.healthy)
            Button(tr("停止服务…")) { confirm = "stop" }.disabled(!model.healthy)
          } label: {
            Label(tr("本机服务"), systemImage: "ellipsis")
          }
          .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
          .padding(.horizontal, 12).frame(height: DesktopStyle.controlHeight)
          .overlay { RoundedRectangle(cornerRadius: DesktopStyle.controlRadius, style: .continuous).strokeBorder(DesktopStyle.controlStroke, lineWidth: 1) }
          .disabled(model.busy || model.preview).accessibilityLabel(tr("服务操作"))
        }.padding(.bottom, 18)
      }
      if let problem = model.problem {
        HStack(alignment: .top, spacing: 10) {
          Image(systemName: "exclamationmark.circle").foregroundStyle(DesktopStyle.danger)
          Text(tr(problem)).font(.system(size: 12)).foregroundStyle(DesktopStyle.danger).textSelection(.enabled)
          Spacer()
          Button(tr("重试")) { model.refresh() }.buttonStyle(DesktopButtonStyle(.secondary, compact: true))
        }.padding(12).background(RoundedRectangle(cornerRadius: DesktopStyle.wellRadius, style: .continuous).fill(DesktopStyle.dangerSoft)).padding(.bottom, 14)
      }
      ScrollView {
        VStack(alignment: .leading, spacing: 0) {
          switch model.selected {
          case "设备": devices
          case "访问密码": accessPassword
          case "用量统计": DesktopUsageView(model: model)
          case "日志": logs
          case "更新": updates
          case "设置": settings
          default: overview
          }
        }.frame(maxWidth: 880, alignment: .leading).frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 12)
      }
    }.padding(.horizontal, 28).padding(.top, 22)
  }

  private var statusLine: some View {
    ZStack {
      WindowDragArea()
      HStack(spacing: 8) {
        Circle().fill(model.serviceTone).frame(width: 8, height: 8)
        Text(DesktopText.statusLine(service: model.serviceLabel, gateway: model.gatewayLabel)).foregroundStyle(DesktopStyle.tertiary)
        if let version = model.snapshot?.machine?.hostVersion { Text("Host \(version)").font(DesktopStyle.mono(11)).foregroundStyle(DesktopStyle.tertiary) }
        Spacer()
        Button(model.newVersion ? tr("有新版本 · 查看") : tr("检查更新")) { model.selected = "更新"; model.checkUpdates() }
          .buttonStyle(.plain).foregroundStyle(model.newVersion ? DesktopStyle.accent : DesktopStyle.tertiary)
      }.font(.system(size: 12)).padding(.horizontal, DesktopStyle.gutter + 8)
    }
  }

  private var subtitle: String {
    switch model.selected {
    case "设备": return tr("扫描二维码配对手机，或管理已配对的设备")
    case "访问密码": return tr("其他设备打开这台电脑前，要先输入这台电脑的密码")
    case "用量统计": return tr("这台电脑的 Token 用量与模型分布")
    case "日志": return tr("Host 最近 64 KB 日志 · 每 5 秒刷新")
    case "更新": return tr("检查版本与管理现有安装")
    case "设置": return tr("本机权限、启动项与应用偏好")
    default: return model.healthy ? tr("LinkShell 后台服务正在运行，随时可从手机或工作台连接")   : DesktopText.service(model.serviceLabel)
    }
  }
  private var rule: some View { Rectangle().fill(DesktopStyle.line).frame(height: 1) }
  private func navigation(_ title: String, _ symbol: String) -> some View {
    let selected = model.selected == title
    return Button {
      model.selected = title
      if title == "日志" { model.readLog() }
    } label: {
      HStack(spacing: 10) {
        Image(systemName: symbol).font(.system(size: 14)).frame(width: 18)
          .foregroundStyle(selected ? DesktopStyle.primary : DesktopStyle.tertiary)
        Text(tr(title)).font(.system(size: 13, weight: selected ? .medium : .regular))
        Spacer()
        if title == "更新" && model.newVersion { Circle().fill(DesktopStyle.accent).frame(width: 8, height: 8) }
      }.padding(.horizontal, 10).frame(height: 30).contentShape(Rectangle())
        .background { if selected { RoundedRectangle(cornerRadius: DesktopStyle.controlRadius, style: .continuous).fill(DesktopStyle.selection) } }
    }.buttonStyle(.plain).foregroundStyle(selected ? DesktopStyle.primary : DesktopStyle.secondary)
  }
  private func row(_ title: String, _ value: String, good: Bool = false, warning: Bool = false) -> some View {
    VStack(spacing: 0) {
      HStack(spacing: 12) {
        Text(title).font(.system(size: 13)).lineLimit(1)
        Spacer()
        DesktopStatus(text: value, tone: warning ? DesktopStyle.waiting : good ? DesktopStyle.ok : DesktopStyle.tertiary)
          .lineLimit(1)
      }.frame(height: 44)
      rule
    }
  }
  private func valueRow(_ title: String, _ value: String, monospaced: Bool = false) -> some View {
    VStack(spacing: 0) {
      HStack(spacing: 12) {
        Text(title).font(.system(size: 13)).lineLimit(1).fixedSize()
        Spacer()
        // A path or version is cut in its middle; a sentence (longer in English and Japanese) wraps.
        Text(value)
          .font(monospaced ? DesktopStyle.mono(12) : .system(size: 13))
          .foregroundStyle(DesktopStyle.secondary)
          .lineLimit(monospaced ? 1 : 2)
          .truncationMode(.middle)
          .multilineTextAlignment(.trailing)
          .fixedSize(horizontal: false, vertical: !monospaced)
          .textSelection(.enabled)
      }.padding(.vertical, 6).frame(minHeight: 44)
      rule
    }
  }
  private var overview: some View {
    VStack(alignment: .leading, spacing: 0) {
      accountSection
      if model.snapshot?.status == "stopped" {
        HStack {
          Text(tr("启动后台服务后，即可从手机连接这台 Mac。")).font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).lineLimit(2).fixedSize(horizontal: false, vertical: true)
          Spacer()
          Button(tr("启动服务")) { model.action("start") }.buttonStyle(DesktopButtonStyle(.primary, compact: true)).disabled(model.busy || model.preview)
        }.padding(.bottom, 14)
      }
      if model.externalHost {
        HStack {
          Text(tr("当前服务由另一套 CLI 启动")).font(.system(size: 12)).foregroundStyle(DesktopStyle.waiting).lineLimit(2).fixedSize(horizontal: false, vertical: true)
          Spacer()
          Button(tr("切换到 App 内置服务…")) { confirm = "restart" }.buttonStyle(DesktopButtonStyle(.secondary, compact: true)).disabled(model.busy)
        }.padding(.bottom, 14)
      }
      DesktopGroupLabel(title: tr("这台 Mac 的状态"))
      // Four facts in one divided well: a label, the value as type, why, and the fix when there is one.
      HStack(alignment: .top, spacing: 0) {
        fact(tr("本机服务"), tr(model.serviceLabel),
             model.healthy ? tr("手机和工作台随时可以连接") : tr("启动后，即可从手机连接这台 Mac"),
             tone: model.healthy ? DesktopStyle.primary : model.serviceFailed ? DesktopStyle.danger : DesktopStyle.secondary) {
          if !model.healthy { Button(tr("启动")) { model.action("start") }.buttonStyle(DesktopButtonStyle(.primary, compact: true)).disabled(model.busy || model.preview) }
        }
        divider
        fact(tr("网关"), tr(model.gatewayLabel),
             model.snapshot?.gateway?.error?.message ?? (model.snapshot?.gateway?.status == "online" ? tr("不在同一网络也能连上") : tr("只能在同一网络内连接")),
             tone: model.healthy && model.snapshot?.gateway?.status == "online" ? DesktopStyle.primary : DesktopStyle.secondary) { EmptyView() }
        divider
        fact(tr("屏幕与控制"), !model.permissionsKnown ? tr("检查中") : model.recording && model.control ? tr("已就绪") : tr("需要授权"),
             model.recording && model.control ? tr("可以从手机查看和操作屏幕") : tr("需要录屏与辅助功能两项权限"),
             tone: !model.permissionsKnown || (model.recording && model.control) ? DesktopStyle.primary : DesktopStyle.waiting) {
          if model.permissionsKnown && !(model.recording && model.control) { Button(tr("授权")) { model.permissions() }.buttonStyle(DesktopButtonStyle(.secondary, compact: true)).disabled(model.preview) }
        }
        divider
        fact(tr("已配对设备"), model.devices.isEmpty ? "0" : "\(model.devices.count)",
             model.devices.isEmpty ? tr("扫码配对手机，或用同一账号登录") : DesktopText.onlineCount(model.devices.filter(\.online).count),
             unit: tr("台"), tone: DesktopStyle.primary) {
          Button(tr("管理设备")) { model.selected = "设备" }.buttonStyle(DesktopButtonStyle(.secondary, compact: true))
        }
      }.desktopCard(padding: 0)
      DesktopGroupLabel(title: tr("最近活动"), trailing: model.activity.isEmpty ? nil : DesktopText.latestCount(min(5, model.activity.count))).padding(.top, 22)
      VStack(alignment: .leading, spacing: 0) {
        if model.activity.isEmpty { empty(tr("尚无活动"), tr("连接服务后，状态变化会显示在这里。")).padding(.horizontal, 14) }
        ForEach(Array(model.activity.prefix(5).enumerated()), id: \.offset) { index, event in
          if index > 0 { rule }
          HStack(spacing: 16) {
            Text(event.0, style: .time).font(.system(size: 12).monospacedDigit()).foregroundStyle(DesktopStyle.tertiary).frame(width: 44, alignment: .leading)
            Text(tr(event.1)).font(.system(size: 13)).foregroundStyle(DesktopStyle.primary).lineLimit(1)
            Spacer(minLength: 0)
          }.frame(height: 38).padding(.horizontal, 14)
        }
      }.desktopCard(padding: 0)
    }
  }
  private var divider: some View { Rectangle().fill(DesktopStyle.line).frame(width: 1).padding(.vertical, 14) }
  private func fact<Action: View>(_ label: String, _ value: String, _ caption: String, unit: String? = nil, tone: Color, @ViewBuilder action: () -> Action) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(label).font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary)
      HStack(alignment: .firstTextBaseline, spacing: 4) {
        Text(value).font(.system(size: 20, weight: .medium)).tracking(-0.4).foregroundStyle(tone).lineLimit(1).minimumScaleFactor(0.7)
        if let unit, !unit.isEmpty { Text(unit).font(.system(size: 12)).foregroundStyle(DesktopStyle.tertiary) }
      }
      Text(caption).font(.system(size: 12)).foregroundStyle(DesktopStyle.tertiary).lineLimit(2).fixedSize(horizontal: false, vertical: true)
      action().padding(.top, 2)
    }.frame(maxWidth: .infinity, alignment: .topLeading).padding(16)
  }
  private var devices: some View {
    VStack(alignment: .leading, spacing: 0) {
      DesktopPairingView(model: model).padding(.bottom, 22)
      DesktopGroupLabel(title: tr("已配对设备"), trailing: model.devices.isEmpty ? nil : DesktopText.deviceCount(model.devices.count))
      VStack(alignment: .leading, spacing: 0) {
        if model.devices.isEmpty { empty(tr("暂无已配对设备"), tr("在手机中打开「电脑 → 添加电脑」，扫描上方生成的二维码。")) }
        ForEach(model.devices) { device in row(device.name, device.online ? tr("在线") : tr("离线"), good: device.online) }
      }.rowsCard()
      if let url = model.snapshot?.gateway?.url { Text(url).font(DesktopStyle.mono(12)).foregroundStyle(DesktopStyle.secondary).textSelection(.enabled).padding(.top, 20) }
      if let error = model.snapshot?.gateway?.error?.message { Text(error).font(.system(size: 12)).foregroundStyle(DesktopStyle.danger).padding(.top, 12) }
    }
  }
  private var accessPassword: some View {
    let enabled = model.snapshot?.access?.password ?? false
    let mismatch = !confirmPassword.isEmpty && confirmPassword != newPassword
    return VStack(alignment: .leading, spacing: 0) {
      DesktopGroupLabel(title: tr("这台电脑的密码"))
      VStack(alignment: .leading, spacing: 12) {
        HStack(alignment: .top, spacing: 12) {
          Image(systemName: enabled ? "lock.fill" : "lock.open").font(.system(size: 13)).foregroundStyle(enabled ? DesktopStyle.primary : DesktopStyle.tertiary).frame(width: 18).padding(.top, 1)
          VStack(alignment: .leading, spacing: 3) {
            Text(enabled ? tr("已开启") : tr("未设置")).font(.system(size: 13, weight: .medium))
            Text(enabled ? tr("其他设备（手机、其他电脑）打开这台 Mac 前要先输入密码。这台 Mac 自己不用输。") : tr("设置后，同一账号或已配对的其他设备打开这台 Mac 前要先输入密码。随时可以修改或移除。"))
              .font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).fixedSize(horizontal: false, vertical: true)
          }
          Spacer(minLength: 8)
          if !editingPassword {
            HStack(spacing: 6) {
              Button(enabled ? tr("修改") : tr("设置密码")) { newPassword = ""; confirmPassword = ""; model.passwordMessage = ""; editingPassword = true }
                .buttonStyle(DesktopButtonStyle(.secondary, compact: true)).disabled(model.busy || model.preview)
              if enabled {
                Button(tr("移除")) { confirm = "remove-password" }.buttonStyle(DesktopButtonStyle(.quiet, compact: true)).disabled(model.busy || model.preview)
              }
            }
          }
        }
        if editingPassword {
          VStack(alignment: .leading, spacing: 8) {
            SecureField(enabled ? tr("新密码（至少 4 位）") : tr("密码（至少 4 位）"), text: $newPassword).desktopField().frame(maxWidth: 280).accessibilityLabel(tr("新密码"))
            SecureField(tr("再输一次"), text: $confirmPassword).desktopField().frame(maxWidth: 280).accessibilityLabel(tr("再输一次密码"))
              .onSubmit { if newPassword.count >= 4 && newPassword == confirmPassword { model.setAccessPassword(newPassword); editingPassword = false } }
            if mismatch { Text(tr("两次输入不一致")).font(.system(size: 12)).foregroundStyle(DesktopStyle.danger) }
            HStack(spacing: 8) {
              Button(model.savingPassword ? tr("正在保存…") : tr("保存")) { model.setAccessPassword(newPassword); editingPassword = false }
                .buttonStyle(DesktopButtonStyle(.primary, compact: true))
                .disabled(model.busy || newPassword.count < 4 || newPassword != confirmPassword)
              Button(tr("取消")) { editingPassword = false; newPassword = ""; confirmPassword = "" }.buttonStyle(DesktopButtonStyle(.quiet, compact: true))
            }
          }.padding(.leading, 30)
        }
        if !model.passwordMessage.isEmpty {
          Text(tr(model.passwordMessage)).font(.system(size: 12)).foregroundStyle(model.passwordIsError ? DesktopStyle.danger : DesktopStyle.secondary).padding(.leading, 30)
        }
      }.desktopCard(padding: 14)
      DesktopGroupLabel(title: tr("怎么生效")).padding(.top, 22)
      VStack(alignment: .leading, spacing: 0) {
        valueRow(tr("其他设备"), tr("手机、网页和其他电脑上，这台电脑会带一把锁"))
        valueRow(tr("打开时"), tr("先输入密码；输错 5 次要等 5 分钟"))
        valueRow(tr("记住多久"), tr("同一台设备解锁后 7 天内不用再输"))
        valueRow(tr("修改或移除"), tr("已连接的设备会断开，按新设置重新连接"))
        valueRow(tr("这台 Mac"), tr("本机的工作台和命令行不需要密码"))
      }.rowsCard()
      Text(tr("每台电脑各自设置自己的密码，互不影响；没设密码的电脑照常使用。命令行也可以设置：linkshell password set"))
        .font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).textSelection(.enabled).padding(.top, 12)
    }
  }
  private var logs: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Button(tr("刷新日志")) { model.readLog() }.buttonStyle(DesktopButtonStyle(.secondary))
        Button(tr("在 Finder 中显示")) { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: model.home + "/host.log")]) }.buttonStyle(DesktopButtonStyle(.quiet)).disabled(model.preview)
      }
      Text(model.preview ? tr("设计预览不读取本机日志。") : tr(model.log))
        .font(DesktopStyle.mono(12)).lineSpacing(2)
        .foregroundStyle(DesktopStyle.secondary)
        .textSelection(.enabled)
        .desktopCard(padding: 14)
    }
  }
  private var updates: some View {
    VStack(alignment: .leading, spacing: 0) {
      DesktopGroupLabel(title: tr("版本"))
      VStack(alignment: .leading, spacing: 0) {
      valueRow(tr("安装来源"), model.standalone ? tr("独立 App · 内置运行环境") : model.snapshot?.source == "homebrew" ? "Homebrew" : model.snapshot?.source == "npm" ? "npm / CLI" : tr("未知"))
      valueRow(tr("CLI 版本"), model.snapshot?.cliVersion ?? tr("未知"), monospaced: true)
      valueRow(tr("运行中的 Host"), model.snapshot?.machine?.hostVersion ?? tr("未连接"), monospaced: true)
      valueRow(tr("Mac 界面版本"), Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? tr("开发版"), monospaced: true)
      if model.standalone {
        HStack(spacing: 12) {
          Text(tr("更新通道")).font(.system(size: 13)).lineLimit(1); Spacer()
          DesktopSegmented(options: [("stable", tr("稳定版")), ("beta", tr("测试版"))], selection: $model.updateChannel).disabled(model.busy || model.checking).accessibilityLabel(tr("更新通道"))
        }.frame(height: 44)
        rule
      } else { valueRow(tr("更新通道"), tr("稳定版 · latest")) }
      HStack(spacing: 12) {
        Text(tr("自动检查更新")).font(.system(size: 13)).lineLimit(1)
        Spacer()
        Toggle(tr("自动检查更新"), isOn: $model.autoCheck).labelsHidden().toggleStyle(DesktopSwitchStyle()).disabled(model.preview).accessibilityLabel(tr("自动检查更新"))
      }.frame(height: 44)
      rule
      }.rowsCard()
      Text(tr(model.updateMessage)).font(.system(size: 14, weight: .medium)).padding(.top, 20).textSelection(.enabled)
      Text(model.standalone ? tr("App、内置 CLI、Host 与运行时作为整体更新。下载期间服务保持连接；仅在确认安装并重启时短暂重启服务，完成后自动恢复。") : tr("此安装通过 npm 或 Homebrew 更新。安装时可能重启后台服务，请先完成正在执行的任务。")).font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).lineSpacing(4).padding(.top, 8)
      HStack(spacing: 12) {
        Button(model.checking ? tr("正在检查…") : tr("检查更新")) { model.checkUpdates() }.buttonStyle(DesktopButtonStyle(model.newVersion ? .secondary : .primary)).disabled(model.checking || model.preview)
        if model.newVersion {
          Button(model.standalone ? tr("更新并重启") : tr("安装更新…")) {
            if model.standalone { model.upgrade() } else { confirm = "upgrade" }
          }
            .buttonStyle(DesktopButtonStyle(.primary))
            .disabled(model.busy || model.checking || model.preview)
        }
      }.padding(.top, 18)
    }
  }
  private var accountSection: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        VStack(alignment: .leading, spacing: 5) {
          Text(tr("LinkShell 账号")).font(.system(size: 14, weight: .semibold))
          Text(model.signedIn ? tr(model.accountLabel) : tr("登录后，在手机上使用同一账号连接这台 Mac。"))
            .font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).textSelection(.enabled)
        }
        Spacer()
        if model.signingIn {
          ProgressView().controlSize(.small)
          Button(tr("取消登录")) { model.cancelLogin() }.buttonStyle(DesktopButtonStyle(.secondary))
        } else if model.signedIn {
          Button(tr("退出登录…")) { confirm = "logout" }.buttonStyle(DesktopButtonStyle(.secondary)).disabled(model.busy)
        } else {
          Button(tr("登录 / 注册")) { model.login() }
            .buttonStyle(DesktopButtonStyle(.primary))
            .disabled(model.busy || model.preview)
        }
      }
      if !model.accountMessage.isEmpty { Text(tr(model.accountMessage)).font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).textSelection(.enabled) }
      if model.signedIn {
        accountMembership
        HStack {
          Text(DesktopText.gatewayLine(model.gatewayLabel)).font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary)
          if model.snapshot?.gateway?.status != "online" {
            Button(tr("连接官方网关…")) { confirm = "connect-gateway" }.buttonStyle(DesktopButtonStyle(.secondary, compact: true)).disabled(model.busy || model.preview)
          }
        }
        if let error = model.snapshot?.gateway?.error?.message { Text(error).font(.system(size: 12)).foregroundStyle(DesktopStyle.danger).textSelection(.enabled) }
      } else {
        Text(tr("官方网关需要 iTool 会员；自建网关仍可通过配对使用。")).font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary)
      }
    }
    .desktopCard()
    .padding(.bottom, 22)
  }

  private var accountMembership: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        switch model.membership {
        case .pro(let expiresAt, let tier):
          // A membership is a neutral badge: colour is kept for what can be done and for state.
          Text(tr(model.membershipBadgeLabel ?? tier.label)).fontWeight(.medium).foregroundStyle(DesktopStyle.primary).padding(.horizontal, 8).frame(height: 20)
            .background(DesktopStyle.raised, in: RoundedRectangle(cornerRadius: DesktopStyle.smallRadius, style: .continuous))
          Text(DesktopText.expires(expiresAt.formatted(date: .abbreviated, time: .omitted))).foregroundStyle(DesktopStyle.secondary)
        case .free:
          Text(tr("普通账户")).foregroundStyle(DesktopStyle.secondary)
        default:
          Text(model.checkingMembership ? tr("正在查询会员状态…") : tr("会员状态暂不可用")).foregroundStyle(DesktopStyle.secondary)
        }
        if model.checkingMembership { ProgressView().controlSize(.mini) }
        else {
          Button { model.refreshAccount() } label: { Image(systemName: "arrow.clockwise") }
            .buttonStyle(.plain).foregroundStyle(DesktopStyle.secondary)
            .disabled(model.busy || model.preview).help(tr("刷新会员状态")).accessibilityLabel(tr("刷新会员状态"))
        }
      }.font(.system(size: 12))
      if case .pro(_, .monthly) = model.membership {
        // Product access does not tell us how many other products this account owns.
        HStack(spacing: 4) {
          Text("\(tr(ITool.monthlyUnlocked)) ·").foregroundStyle(DesktopStyle.secondary)
          Button(tr(ITool.upgradeAction)) { model.openMembershipPage(upgrade: true) }
            .buttonStyle(.plain).foregroundStyle(DesktopStyle.accent)
            .disabled(model.busy || model.preview)
        }.font(.system(size: 12))
      }
      if model.membership == .free {
        Button(tr("开通 iTool 会员")) { model.openMembershipPage() }
          .buttonStyle(DesktopButtonStyle(.primary))
          .disabled(model.busy || model.preview)
        Text(tr("LinkShell 可按月或按年单独购买，也可选择全产品年包；前往 iTool 官网查看价格。"))
          .font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  private var settings: some View {
    VStack(alignment: .leading, spacing: 0) {
      DesktopGroupLabel(title: tr("外观与启动"))
      VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 12) {
        Text(tr("外观")).font(.system(size: 13)).lineLimit(1); Spacer()
        DesktopSegmented(options: [("system", tr("跟随系统")), ("light", tr("浅色")), ("dark", tr("深色"))], selection: $model.appearance).accessibilityLabel(tr("外观"))
      }.frame(height: 44)
      rule
      if model.standalone {
        HStack(spacing: 12) {
          Text(tr("登录 Mac 时自动启动")).font(.system(size: 13)).lineLimit(1)
          Spacer()
          Toggle(tr("登录 Mac 时自动启动"), isOn: Binding(get: { model.launchAtLogin }, set: { model.setLaunchAtLogin($0) }))
            .labelsHidden().toggleStyle(DesktopSwitchStyle()).disabled(model.preview).accessibilityLabel(tr("登录 Mac 时自动启动"))
        }.frame(height: 44)
        Text(tr("登录 Mac 后自动打开 LinkShell。每次打开桌面版都会启动后台服务并连接已配置的网关，无需再点“启动服务”。"))
          .font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).padding(.bottom, 12)
        if model.loginApprovalRequired {
          Text(tr("等待系统允许，请在“登录项”中启用 LinkShell。")).font(.system(size: 12)).foregroundStyle(DesktopStyle.waiting)
          Button(tr("打开系统登录项设置")) { model.openLoginItems() }.buttonStyle(DesktopButtonStyle(.secondary, compact: true)).padding(.vertical, 10).disabled(model.preview)
        }
        if !model.loginItemMessage.isEmpty {
          Text(tr(model.loginItemMessage)).font(.system(size: 12)).foregroundStyle(DesktopStyle.danger).textSelection(.enabled).padding(.bottom, 10)
        }
      }
      }.rowsCard()
      DesktopGroupLabel(title: tr("让手机查看和控制这台 Mac")).padding(.top, 22)
      VStack(alignment: .leading, spacing: 0) {
      row(tr("屏幕录制"), !model.permissionsKnown ? tr("未知") : model.recording ? tr("已授权") : tr("未授权"), good: model.permissionsKnown && model.recording)
      row(tr("辅助功能"), !model.permissionsKnown ? tr("未知") : model.control ? tr("已授权") : tr("未授权"), good: model.permissionsKnown && model.control)
      HStack(spacing: 12) {
        Text(tr("虚拟麦克风")).font(.system(size: 13))
        Spacer()
        if model.virtualMicInstalled {
          DesktopStatus(text: tr("已安装"), tone: DesktopStyle.ok)
          Button(model.virtualMicBusy ? tr("处理中…") : tr("卸载")) { model.setVirtualMic(install: false) }
            .buttonStyle(DesktopButtonStyle(.secondary, compact: true))
            .disabled(model.virtualMicBusy || model.preview)
        } else {
          DesktopStatus(text: tr("未安装"), tone: DesktopStyle.tertiary)
          Button(model.virtualMicBusy ? tr("请在弹窗确认…") : tr("一键安装")) { model.setVirtualMic(install: true) }
            .buttonStyle(DesktopButtonStyle(.primary, compact: true))
            .disabled(model.virtualMicBusy || !model.virtualMicBundled || model.preview)
        }
      }.frame(height: 44)
      if !model.virtualMicMessage.isEmpty {
        Text(tr(model.virtualMicMessage))
          .font(.system(size: 12))
          .foregroundStyle(model.virtualMicInstalled ? DesktopStyle.secondary : DesktopStyle.danger)
          .textSelection(.enabled)
          .padding(.bottom, 10)
      }
      rule
      HStack(spacing: 12) {
        Text(tr("需要修改系统授权时，可打开权限向导或系统设置。")).font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).lineLimit(2).fixedSize(horizontal: false, vertical: true)
        Spacer()
        Button(tr("打开权限设置")) { model.permissions() }.buttonStyle(DesktopButtonStyle(.secondary, compact: true)).disabled(model.preview)
      }.frame(minHeight: 44)
      rule
      }.rowsCard()
      DesktopGroupLabel(title: tr("数据")).padding(.top, 22)
      VStack(alignment: .leading, spacing: 0) { valueRow(tr("数据目录"), model.home, monospaced: true) }.rowsCard()
      Text(tr("窗口关闭后，LinkShell 留在菜单栏。退出 LinkShell 会停止本机服务并断开远程连接。"))
        .font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).lineSpacing(4).padding(.top, 16)
      if model.standalone {
        DesktopGroupLabel(title: tr("命令行工具")).padding(.top, 22)
        VStack(alignment: .leading, spacing: 0) {
        Text(tr("使用 App 内置 CLI，与 App 一起升级。已有 npm / Homebrew 安装不会被改动。")).font(.system(size: 12)).foregroundStyle(DesktopStyle.secondary).padding(.top, 6)
        HStack(spacing: 12) {
          Button(tr("安装到 ~/.local/bin")) { model.installCommand() }.buttonStyle(DesktopButtonStyle(.secondary)).disabled(model.preview)
          Button(tr("重试恢复后台服务")) { Task { await model.appUpdater.recover() } }.buttonStyle(DesktopButtonStyle(.quiet)).disabled(model.busy || model.preview)
        }.padding(.top, 12)
        if !model.commandMessage.isEmpty { Text(tr(model.commandMessage)).font(.system(size: 12)).textSelection(.enabled).padding(.top, 8) }
        }.desktopCard()
      }
      HStack {
        Button(tr("退出 LinkShell")) { NSApp.terminate(nil) }.buttonStyle(DesktopButtonStyle(.quiet))
      }.padding(.top, 18)
    }
  }
  private func empty(_ title: String, _ detail: String) -> some View {
    VStack(alignment: .leading, spacing: 6) { Text(title).font(.system(size: 13, weight: .medium)); Text(detail).font(.system(size: 12)).foregroundStyle(DesktopStyle.tertiary) }.padding(.vertical, 18)
  }
}

struct DesktopPopover: View {
  @ObservedObject var model: DesktopModel
  let open: (String) -> Void
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        Image(nsImage: NSImage(named: NSImage.applicationIconName) ?? NSImage()).resizable().frame(width: 28, height: 28)
        VStack(alignment: .leading, spacing: 1) {
          Text("LinkShell").font(.system(size: 14, weight: .semibold))
          Text(model.healthy ? tr("本机服务运行中") : DesktopText.service(model.serviceLabel)).font(.system(size: 12)).foregroundStyle(DesktopStyle.tertiary)
        }
        Spacer()
        Circle().fill(model.serviceTone).frame(width: 8, height: 8)
      }
      VStack(spacing: 0) {
        fact(tr("网关"), tr(model.gatewayLabel), tone: model.gatewayTone)
        Rectangle().fill(DesktopStyle.line).frame(height: 1).padding(.leading, 12)
        fact(tr("会话"), model.healthy ? DesktopText.runningCount(model.running) : tr("未知"), tone: model.running > 0 ? DesktopStyle.running : nil)
        if model.pending > 0 {
          Rectangle().fill(DesktopStyle.line).frame(height: 1).padding(.leading, 12)
          fact(tr("等待确认"), DesktopText.requestCount(model.pending), tone: DesktopStyle.waiting)
        }
      }.desktopCard(padding: 0)
      VStack(spacing: 1) {
        link("macwindow", tr("打开工作台"), "工作台", shortcut: "⌘1")
        link("chart.bar", tr("用量统计"), "用量统计")
        link("arrow.triangle.2.circlepath", model.newVersion ? tr("有新版本…") : tr("检查更新…"), "更新")
        link("gearshape", tr("设置…"), "设置")
      }
    }
    .padding(14).frame(width: 300).background(DesktopStyle.panel).foregroundStyle(DesktopStyle.primary).preferredColorScheme(model.colorScheme)
  }
  private func fact(_ title: String, _ value: String, tone: Color? = nil) -> some View {
    HStack(spacing: 10) {
      Text(title).foregroundStyle(DesktopStyle.secondary)
      Spacer()
      if let tone { Circle().fill(tone).frame(width: 8, height: 8) }
      Text(value).foregroundStyle(tone == DesktopStyle.waiting ? DesktopStyle.waiting : DesktopStyle.primary)
    }.font(.system(size: 13)).padding(.horizontal, 12).frame(height: 38)
  }
  private func link(_ icon: String, _ title: String, _ page: String, shortcut: String? = nil) -> some View {
    PopoverRow(icon: icon, title: title, shortcut: shortcut) { open(page); if page == "更新" { model.checkUpdates() } }
  }
}

/// A menu row in the popover: a grey step under the pointer, the shortcut at the end.
private struct PopoverRow: View {
  let icon: String
  let title: String
  let shortcut: String?
  let action: () -> Void
  @State private var hovered = false
  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        Image(systemName: icon).font(.system(size: 13)).foregroundStyle(DesktopStyle.tertiary).frame(width: 18)
        Text(title).font(.system(size: 13))
        Spacer()
        if let shortcut { Text(shortcut).font(.system(size: 12)).foregroundStyle(DesktopStyle.tertiary) }
      }
      .padding(.horizontal, 8).frame(height: 30).contentShape(Rectangle())
      .background(RoundedRectangle(cornerRadius: DesktopStyle.controlRadius, style: .continuous).fill(hovered ? DesktopStyle.raised : .clear))
    }
    .buttonStyle(.plain).onHover { hovered = $0 }
  }
}
