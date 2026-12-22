import AppKit
import XCTest
@testable import LinkShell

final class TakeoverLifecycleTests: XCTestCase {
  func testDesktopHostOwnershipReadsConfigAndMapsDynamicQuitTitles() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("linkshell-host-mode-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    // Missing config defaults to "app"
    XCTAssertEqual(DesktopHostOwnership.readHostMode(home: dir.path), "app")
    XCTAssertEqual(DesktopHostOwnership.quitMenuTitle(hostMode: "app"), "退出 LinkShell")
    XCTAssertEqual(DesktopHostOwnership.quitActionName(forceStopAll: false), "quit-host")

    // Service mode persists and updates quit title + explicit quit-all action
    let configURL = dir.appendingPathComponent("config.json")
    try Data(#"{"hostMode":"service"}"#.utf8).write(to: configURL)
    XCTAssertEqual(DesktopHostOwnership.readHostMode(home: dir.path), "service")
    XCTAssertEqual(DesktopHostOwnership.quitMenuTitle(hostMode: "service"), "退出桌面窗口（保持后台服务运行）")
    XCTAssertEqual(DesktopHostOwnership.quitAllMenuTitle, "停止后台服务并退出")
    XCTAssertEqual(DesktopHostOwnership.quitActionName(forceStopAll: true), "quit-all")

    // Unrecognized value safely falls back to "app"
    try Data(#"{"hostMode":"unexpected"}"#.utf8).write(to: configURL)
    XCTAssertEqual(DesktopHostOwnership.readHostMode(home: dir.path), "app")
  }

  /// The labels (and their language) are Electron's; the item only draws what it is sent.
  @MainActor func testMenuBarDrawsTheEntriesItIsSent() {
    let target = NSObject()
    let menu = MenuBar.menu([
      ["id": "quit", "label": "Close Window (Keep Background Service Running)"],
      ["separator": true],
      ["id": "quit-all", "label": "Stop Background Service and Quit"],
      ["label": "no id: skipped"],
    ], target: target)
    XCTAssertEqual(menu.items.map(\.isSeparatorItem), [false, true, false])
    XCTAssertEqual(menu.items.compactMap { $0.representedObject as? String }, ["quit", "quit-all"])
    XCTAssertEqual(menu.items.last?.title, "Stop Background Service and Quit")
  }

  func testDesktopShellIdentifiesStandaloneBundlesAndStampsBundleEnv() {
    XCTAssertTrue(DesktopShell.isStandaloneApplicationsBundle("/Applications/LinkShell.app", homeDirectory: "/Users/alice"))
    XCTAssertTrue(DesktopShell.isStandaloneApplicationsBundle("/Users/alice/Applications/LinkShell.app", homeDirectory: "/Users/alice"))
    XCTAssertFalse(DesktopShell.isStandaloneApplicationsBundle("/Users/alice/.linkshell/LinkShell.app", homeDirectory: "/Users/alice"))
    XCTAssertFalse(DesktopShell.isStandaloneApplicationsBundle("/tmp/build/LinkShell.app", homeDirectory: "/Users/alice"))

    XCTAssertEqual(
      DesktopShell.unpackedHelperBundlePath(home: "/Users/alice/.linkshell"),
      "/Users/alice/.linkshell/LinkShell.app"
    )

    let standaloneEnv = DesktopShell.environmentForExec(
      bundlePath: "/Applications/LinkShell.app",
      standaloneManifestExists: true,
      baseEnv: ["PATH": "/usr/bin"]
    )
    XCTAssertEqual(standaloneEnv["LINKSHELL_APP_BUNDLE"], "/Applications/LinkShell.app")

    let cliHelperEnv = DesktopShell.environmentForExec(
      bundlePath: "/Users/alice/.linkshell/LinkShell.app",
      standaloneManifestExists: false,
      baseEnv: ["PATH": "/usr/bin"]
    )
    XCTAssertNil(cliHelperEnv["LINKSHELL_APP_BUNDLE"])
  }

  @MainActor func testDesktopUpdaterUsesCleanTakeoverCommandArgsAndForcePayload() throws {
    XCTAssertEqual(DesktopUpdater.prepareCommandArgs(), ["desktop", "--action", "prepare-update"])
    XCTAssertEqual(DesktopUpdater.recoverCommandArgs(), ["desktop", "--action", "recover-update"])

    let data = try XCTUnwrap(DesktopUpdater.prepareInputData(targetVersion: "0.11.0", force: true))
    let parsed = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    XCTAssertEqual(parsed["targetVersion"] as? String, "0.11.0")
    XCTAssertEqual(parsed["force"] as? Bool, true)
  }
}
