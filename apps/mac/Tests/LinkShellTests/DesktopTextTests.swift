import Foundation
import XCTest
@testable import LinkShell

final class DesktopTextTests: XCTestCase {
  private let languages: [NativeLanguage] = [.zh, .en, .ja]

  func testEveryPhraseHasEnglishAndJapanese() {
    for (zh, phrase) in DesktopText.phrases {
      XCTAssertFalse(zh.isEmpty)
      XCTAssertFalse(phrase.ja.isEmpty, zh)
      if !DesktopText.unitsWithoutEnglish.contains(zh) { XCTAssertFalse(phrase.en.isEmpty, zh) }
    }
  }

  func testChineseIsTheSourceAndUnknownTextPassesThrough() {
    for zh in ["总览", "本机管理", "退出 LinkShell", "正在执行的代理任务、终端与远程连接可能中断。会话记录和配对信息会保留。"] {
      XCTAssertEqual(DesktopText.tr(zh, .zh), zh)
    }
    XCTAssertEqual(DesktopText.tr("工作台", .en), "Workspace")
    XCTAssertEqual(DesktopText.tr("工作台", .ja), "ワークスペース")
    XCTAssertEqual(DesktopText.tr("停止后台服务并退出", .en), "Stop Background Service and Quit")
    // A host's own sentence is shown as it came.
    XCTAssertEqual(DesktopText.tr("某个主机自己的提示", .en), "某个主机自己的提示")
    XCTAssertEqual(DesktopText.tr("wss://gateway.example.com", .ja), "wss://gateway.example.com")
  }

  /// Each `tr("…")` in the dashboard's sources, and each page and state the code keeps in
  /// Chinese, has its English and Japanese.
  func testEverySourcePhraseIsInTheTable() throws {
    let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources/LinkShell")
    let files = try FileManager.default.contentsOfDirectory(atPath: sources.path).filter { $0.hasPrefix("Desktop") && $0.hasSuffix(".swift") }
    XCTAssertTrue(files.contains("DesktopView.swift"))
    let literal = try NSRegularExpression(pattern: #"(?<![A-Za-z])tr\("((?:[^"\\]|\\.)*)"\)"#)
    var found = 0
    for file in files {
      let text = try String(contentsOf: sources.appendingPathComponent(file), encoding: .utf8)
      for match in literal.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
        let key = String(text[Range(match.range(at: 1), in: text)!])
        XCTAssertNotNil(DesktopText.phrases[key], "\(file): \(key)")
        found += 1
      }
    }
    XCTAssertGreaterThan(found, 200)
    let keptInChinese = [
      "总览", "设备", "访问密码", "用量统计", "日志", "更新", "设置", "工作台", "本机管理",
      "状态未知", "运行中", "已停止", "无法连接", "正在连接", "未知", "已连接", "连接中", "已断开", "未启用", "未登录",
      "LinkShell 会员", ITool.monthlyUnlocked, ITool.upgradeAction, "开", "关", "仍然退出", "仍然重新连接",
      DesktopHostOwnership.quitMenuTitle(hostMode: "app"), DesktopHostOwnership.quitMenuTitle(hostMode: "service"), DesktopHostOwnership.quitAllMenuTitle,
      "本机服务：已停止", "本机服务：无法连接", "桌面启动：后台服务已就绪", "桌面启动：后台服务需要检查",
    ]
    for key in keptInChinese { XCTAssertNotNil(DesktopText.phrases[key], key) }
  }

  func testSentencesWithValuesKeepTheirChineseWording() {
    XCTAssertEqual(DesktopText.service("运行中", .zh), "本机服务运行中")
    XCTAssertEqual(DesktopText.service("运行中", .en), "Host Running")
    XCTAssertEqual(DesktopText.statusLine(service: "运行中", gateway: "已连接", .zh), "服务运行中 · 网关已连接")
    XCTAssertEqual(DesktopText.statusTooltip(service: "运行中", pending: 2, .zh), "LinkShell · 运行中 · 2 个请求待确认")
    XCTAssertEqual(DesktopText.pendingRequests(3, .zh), "3 个请求等待确认")
    XCTAssertEqual(DesktopText.pairingExpires("09:58", .zh), "09:58 后失效 · 请勿分享给他人")
    XCTAssertEqual(DesktopText.noUsageData(["Grok", "Cursor"], .zh), "Grok、Cursor 暂无用量数据")
    XCTAssertEqual(DesktopText.noUsageData(["Grok"], .en), "Grok has no usage data yet")
    // The updater's words, as apps/desktop/src/main/locale.ts reads them back.
    XCTAssertEqual(DesktopText.appDownloading(" 0.10.9", .zh), "正在下载 LinkShell 0.10.9（后台服务保持连接）…")
    XCTAssertEqual(DesktopText.appDownloading("", percent: 5, .zh), "正在下载 LinkShell… 5%（后台服务保持连接）")
    XCTAssertEqual(DesktopText.appExtracting(" 0.10.9", percent: 40, .zh), "正在解压并校验 LinkShell 0.10.9… 40%")
    XCTAssertEqual(DesktopText.updatePaused("x", .zh), "更新已暂停：x。可点击更新并重启重试。")
  }

  func testNoSentenceWithAValueIsEmptyInAnyLanguage() {
    for language in languages {
      let sentences = [
        DesktopText.service("运行中", language), DesktopText.statusLine(service: "运行中", gateway: "未知", language),
        DesktopText.gatewayLine("已连接", language), DesktopText.serviceRunningGateway("已连接", language),
        DesktopText.statusTooltip(service: "已停止", pending: 1, language), DesktopText.expires("2027-01-01", language),
        DesktopText.onlineCount(1, language), DesktopText.latestCount(5, language), DesktopText.deviceCount(2, language),
        DesktopText.runningCount(1, language), DesktopText.requestCount(1, language), DesktopText.pendingRequests(2, language),
        DesktopText.pairingExpires("10:00", language), DesktopText.noUsageData(["Grok"], language), DesktopText.usageFailed("x", language),
        DesktopText.workspaceStartFailed("x", language), DesktopText.workspaceCannotStart("x", language),
        DesktopText.workspaceCannotOpen("x", language), DesktopText.workspaceLoadFailed("x", language),
        DesktopText.loginItemFailed("x", language), DesktopText.latestUnknownCurrent("1.0", language),
        DesktopText.newVersion("1.0", language), DesktopText.checkFailed("x", language), DesktopText.cliInstalled("/p", language),
        DesktopText.serviceStartFailed("x", language), DesktopText.recoveryNeeded("x", language),
        DesktopText.appDownloading(" 1.0", language), DesktopText.appDownloading("", percent: 1, language),
        DesktopText.appExtracting(" 1.0", language), DesktopText.appExtracting("", percent: 1, language),
        DesktopText.appAvailable("1.0", language), DesktopText.updaterNotReady("x", language),
        DesktopText.updatePaused("x", language), DesktopText.updateNotFinished("x", language),
      ]
      for sentence in sentences { XCTAssertFalse(sentence.trimmingCharacters(in: .whitespaces).isEmpty, "\(language)") }
      // A state word inside a sentence is put into the same language.
      if language != .zh { XCTAssertFalse(DesktopText.service("运行中", language).contains("运行中"), "\(language)") }
    }
  }
}
