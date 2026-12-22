import XCTest
@testable import LinkShell
@testable import LinkShellScreen

/// What LinkShell.app draws itself outside the dashboard and the setup window: the full-screen bar,
/// the Fusion stub, Dive's badge and widgets, the virtual microphone's password prompt and the
/// drag-to-grant card. Every language says every string; Chinese is the original wording.
final class NativeSurfaceTextTests: XCTestCase {
  private let languages: [NativeLanguage] = [.zh, .en, .ja]
  private let screenLanguages: [ScreenLanguage] = [.zh, .en, .ja]

  @MainActor func testTheScreenModulePicksTheSameLanguageAsTheApp() {
    for list in [["zh-Hant-TW"], ["ja-JP", "zh-Hans-CN"], ["de-DE"], ["en-CN", "zh-Hans-CN"], []] {
      let app = NativeLanguage.preferred(list)
      let screen = ScreenLanguage.preferred(list)
      XCTAssertEqual("\(app)", "\(screen)", "\(list)")
    }
  }

  @MainActor func testTheFullScreenBarSaysEverythingInEveryLanguage() {
    let counts = Set(screenLanguages.map { DesktopFullScreenText.all($0).count })
    XCTAssertEqual(counts.count, 1)
    for language in screenLanguages {
      for text in DesktopFullScreenText.all(language) {
        XCTAssertFalse(text.trimmingCharacters(in: .whitespaces).isEmpty, "\(language)")
      }
    }
    XCTAssertEqual(DesktopFullScreenText.exitFullScreen(.zh), "退出全屏")
    XCTAssertEqual(DesktopFullScreenText.viewOnly(.zh), "仅观看")
    XCTAssertEqual(DesktopFullScreenText.controlling(.zh), "控制中")
    XCTAssertEqual(DesktopFullScreenText.exitFullScreen(.en), "Exit Full Screen")
    XCTAssertEqual(DesktopFullScreenText.exitFullScreen(.ja), "フルスクリーン終了")
    // Other languages are not the Chinese words.
    XCTAssertTrue(Set(DesktopFullScreenText.all(.en)).isDisjoint(with: DesktopFullScreenText.all(.zh)))
  }

  @MainActor func testTheStubSaysWhyTheHubGaveUpInItsLanguage() {
    let reasons: [String?] = ["timeout", "tls", "token", "unreachable", "failed", "stopped", "user", "proto", "replaced", "closed", nil]
    for reason in reasons {
      // Chinese shows the hub's own words, which may be the remote's specific message.
      XCTAssertEqual(FusionStubText.hubFailure(reason: reason, message: "远端说的话", language: .zh), "远端说的话")
      for language in [ScreenLanguage.en, .ja] {
        let text = FusionStubText.hubFailure(reason: reason, message: "远端说的话", language: language)
        XCTAssertFalse(text.isEmpty)
        XCTAssertNotEqual(text, "远端说的话", "\(reason ?? "nil") \(language)")
      }
    }
    XCTAssertTrue(FusionStubText.hubFailure(reason: "proto", message: "", language: .en).contains("Fusion Mode"))
    XCTAssertTrue(FusionStubText.hubFailure(reason: "stopped", message: "", language: .ja).contains("融合モード"))
  }

  @MainActor func testDivesBadgeSaysEveryStateAndKeepsItsFaceInEveryLanguage() {
    let cases: [(state: String, activity: String, privacy: String?, zh: String, mood: DiveStatusMood)] = [
      ("connecting", "idle", nil, "Dive · 连接中", .connecting),
      ("awaiting_confirm", "idle", nil, "Dive · 待确认", .neutral),
      ("paused_privacy", "idle", "password_app", "Dive · 隐私暂停", .resting),
      ("paused_privacy", "idle", nil, "Dive · 已暂停", .resting),
      ("human_override", "idle", nil, "Dive · 已接管", .neutral),
      ("emergency_stop", "idle", nil, "Dive · 已急停", .alert),
      ("error", "idle", nil, "Dive · 异常", .alert),
      ("active", "speaking", nil, "Dive · 说话中", .speaking),
      ("active", "thinking", nil, "Dive · 思考中", .thinking),
      ("tutor", "acting", nil, "Dive · 执行中", .acting),
      ("active", "idle", nil, "Dive · 聆听中", .neutral),
      ("something-new", "idle", nil, "Dive · 运行中", .neutral),
    ]
    for item in cases {
      let zh = LiveSession.statusBadge(state: item.state, activity: item.activity, mode: "copilot", privacyReason: item.privacy, language: .zh)
      XCTAssertEqual(zh.text, item.zh)
      for language in languages {
        let badge = LiveSession.statusBadge(state: item.state, activity: item.activity, mode: "copilot", privacyReason: item.privacy, language: language)
        XCTAssertEqual(badge.mood, item.mood, "\(item.state) \(language)")
        XCTAssertEqual(badge.color, zh.color)
        XCTAssertEqual(badge.pulsing, zh.pulsing)
        // The badge splits at "·": the name, then the state.
        let parts = (badge.text ?? "").components(separatedBy: " · ")
        XCTAssertEqual(parts.count, 2, badge.text ?? "")
        XCTAssertEqual(parts.first, "Dive")
        XCTAssertFalse(parts.last?.isEmpty ?? true)
      }
    }
    XCTAssertNil(LiveSession.statusBadge(state: "idle", activity: "idle", mode: "copilot", privacyReason: nil, language: .en).text)
  }

  @MainActor func testDivesActionStripAndWidgetsSayEverythingInEveryLanguage() {
    XCTAssertEqual(DiveBadgeAction.clearCanvas.title(.zh), "清空画布")
    XCTAssertEqual(DiveBadgeAction.pause.title(.zh), "暂停")
    XCTAssertEqual(DiveBadgeAction.stop.title(.zh), "关闭")
    for language in languages {
      for action in [DiveBadgeAction.clearCanvas, .pause, .stop] {
        XCTAssertFalse(action.title(language).isEmpty)
      }
      for phrase in CanvasWidgetText.Phrase.allCases {
        XCTAssertFalse(CanvasWidgetText.text(phrase, language).isEmpty, "\(phrase) \(language)")
      }
    }
    XCTAssertEqual(CanvasWidgetText.defaultTitle(widget: "scoreboard", .zh), "实时比分")
    XCTAssertEqual(CanvasWidgetText.defaultTitle(widget: "timer", .zh), "计时器")
    XCTAssertEqual(CanvasWidgetText.defaultTitle(widget: "note", .zh), "Dive 卡片")
    XCTAssertEqual(CanvasWidgetText.text(.resume, .zh), "继续")
    XCTAssertEqual(CanvasWidgetText.text(.resume, .ja), "再開")
  }

  @MainActor func testTheMicrophonePasswordPromptIsInEveryLanguage() {
    XCTAssertEqual(VirtualMicManager.installPrompt(.zh), "LinkShell 需要安装虚拟麦克风驱动，以便将手机麦克风直通到电脑。")
    XCTAssertEqual(VirtualMicManager.uninstallPrompt(.zh), "LinkShell 需要卸载虚拟麦克风驱动。")
    for language in languages {
      XCTAssertTrue(VirtualMicManager.installPrompt(language).contains("LinkShell"))
      XCTAssertTrue(VirtualMicManager.uninstallPrompt(language).contains("LinkShell"))
    }
  }

  /// System Settings' own names, read from SecurityPrivacyExtension's Localizable.loctable on
  /// macOS 26 (SCREENANDAUDIOCAPTURE, ACCESSIBILITY, LISTEN_EVENT).
  @MainActor func testThePermissionPaneNamesAreTheSystemsOwn() {
    XCTAssertEqual(DragPermissionKind.accessibility.displayName(language: .ja), "アクセシビリティ")
    XCTAssertEqual(DragPermissionKind.inputMonitoring.displayName(language: .ja), "入力監視")
    XCTAssertEqual(DragPermissionKind.inputMonitoring.displayName(language: .zh), "输入监控")
    if #available(macOS 15, *) {
      XCTAssertEqual(DragPermissionKind.screenRecording.displayName(language: .zh), "录屏与系统录音")
      XCTAssertEqual(DragPermissionKind.screenRecording.displayName(language: .en), "Screen & System Audio Recording")
      XCTAssertEqual(DragPermissionKind.screenRecording.displayName(language: .ja), "画面収録とシステムオーディオ録音")
    } else {
      XCTAssertEqual(DragPermissionKind.screenRecording.displayName(language: .ja), "画面収録")
    }
    // The setup window names the same pane the same way.
    XCTAssertEqual(SetupText.japanese.name(.recording), DragPermissionKind.screenRecording.displayName(language: .ja))
    XCTAssertEqual(SetupText.chinese.name(.recording), DragPermissionKind.screenRecording.displayName(language: .zh))
    XCTAssertEqual(SetupText.english.name(.recording), DragPermissionKind.screenRecording.displayName(language: .en))
  }

  @MainActor func testTheDragArrowNudgesAFewTimesThenRests() {
    XCTAssertNil(DragArrowNudge.plan(reduceMotion: true))
    guard let nudge = DragArrowNudge.plan(reduceMotion: false) else { return XCTFail("no nudge") }
    XCTAssertEqual(nudge.repeatCount, DragArrowNudge.cycles)
    XCTAssertTrue(nudge.repeatCount.isFinite)
    XCTAssertGreaterThanOrEqual(nudge.repeatCount, 1)
    XCTAssertLessThanOrEqual(nudge.repeatCount, 3)
    XCTAssertLessThan(nudge.totalDuration, 8)
  }
}
