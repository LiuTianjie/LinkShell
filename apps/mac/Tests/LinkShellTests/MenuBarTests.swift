import AppKit
import XCTest
@testable import LinkShell

final class MenuBarTests: XCTestCase {
  @MainActor func testMenuIsWhatTheWindowSentAndSkipsWhatItCannotShow() {
    let target = NSObject()
    let menu = MenuBar.menu([
      ["id": "open", "label": "打开 LinkShell"],
      ["id": "manage"],
      ["separator": true],
      ["label": "no id"],
      ["id": "quit", "label": "退出 LinkShell"],
    ], target: target)
    XCTAssertEqual(menu.items.map(\.title), ["打开 LinkShell", "", "退出 LinkShell"])
    XCTAssertTrue(menu.items[1].isSeparatorItem)
    XCTAssertEqual(menu.items[0].representedObject as? String, "open")
    XCTAssertEqual(menu.items[2].representedObject as? String, "quit")
    XCTAssertTrue(menu.items[0].target === target)
  }

  @MainActor func testMenuSupportsHeadersDisabledItemsAndNestedSubmenus() throws {
    let target = NSObject()
    let menu = MenuBar.menu([
      ["header": true, "label": "Waiting (1)"],
      ["id": "attention:s1", "label": "Approve migration", "enabled": true],
      ["id": "disabled-item", "label": "Offline host", "enabled": false],
      [
        "label": "More Sessions",
        "submenu": [
          ["id": "attention:s2", "label": "Build macOS"],
          ["separator": true],
          ["id": "attention:s3", "label": "Disabled child", "enabled": false],
        ],
      ],
    ], target: target)

    XCTAssertFalse(menu.autoenablesItems)
    XCTAssertEqual(menu.items.count, 4)

    // Header item: disabled, non-clickable, styled attributedTitle.
    XCTAssertEqual(menu.items[0].title, "Waiting (1)")
    XCTAssertFalse(menu.items[0].isEnabled)
    XCTAssertNil(menu.items[0].action)
    XCTAssertEqual(menu.items[0].attributedTitle?.string, "Waiting (1)")

    // Enabled clickable item.
    XCTAssertEqual(menu.items[1].title, "Approve migration")
    XCTAssertTrue(menu.items[1].isEnabled)
    XCTAssertEqual(menu.items[1].representedObject as? String, "attention:s1")
    XCTAssertTrue(menu.items[1].target === target)

    // Explicitly disabled item.
    XCTAssertEqual(menu.items[2].title, "Offline host")
    XCTAssertFalse(menu.items[2].isEnabled)
    XCTAssertNil(menu.items[2].action)

    // Nested submenu.
    XCTAssertEqual(menu.items[3].title, "More Sessions")
    XCTAssertTrue(menu.items[3].isEnabled)
    let submenu = try XCTUnwrap(menu.items[3].submenu)
    XCTAssertFalse(submenu.autoenablesItems)
    XCTAssertEqual(submenu.items.count, 3)
    XCTAssertEqual(submenu.items[0].title, "Build macOS")
    XCTAssertEqual(submenu.items[0].representedObject as? String, "attention:s2")
    XCTAssertTrue(submenu.items[0].target === target)
    XCTAssertTrue(submenu.items[1].isSeparatorItem)
    XCTAssertFalse(submenu.items[2].isEnabled)
  }

  @MainActor func testBadgeStateParsingAndTemplatePreservingBadgedIcons() throws {
    XCTAssertEqual(MenuBar.BadgeState(raw: nil), .none)
    XCTAssertEqual(MenuBar.BadgeState(raw: "none"), .none)
    XCTAssertEqual(MenuBar.BadgeState(raw: "waiting"), .waiting)
    XCTAssertEqual(MenuBar.BadgeState(raw: "running"), .running)
    XCTAssertEqual(MenuBar.BadgeState(raw: "unknown"), .none)

    let base = DesktopStatusIcon.make()
    let plain = MenuBar.icon(badge: .none, base: base)
    let waiting = MenuBar.icon(badge: .waiting, base: base)
    let running = MenuBar.icon(badge: .running, base: base)

    XCTAssertTrue(plain.isTemplate)
    XCTAssertTrue(waiting.isTemplate)
    XCTAssertTrue(running.isTemplate)
    XCTAssertEqual(waiting.accessibilityDescription, "LinkShell (waiting)")
    XCTAssertEqual(running.accessibilityDescription, "LinkShell (running)")

    let plainTiff = try XCTUnwrap(plain.tiffRepresentation)
    let waitingTiff = try XCTUnwrap(waiting.tiffRepresentation)
    let runningTiff = try XCTUnwrap(running.tiffRepresentation)
    XCTAssertNotEqual(plainTiff, waitingTiff)
    XCTAssertNotEqual(plainTiff, runningTiff)
    XCTAssertNotEqual(waitingTiff, runningTiff)
  }

  @MainActor func testStartsNearTheRightOnceAndKeepsWhereItWasMovedTo() throws {
    let defaults = try XCTUnwrap(UserDefaults(suiteName: "MenuBarTests-\(UUID().uuidString)"))
    MenuBar.placeFirstTime(defaults)
    XCTAssertEqual(defaults.double(forKey: MenuBar.positionKey), 300)
    // Dragged elsewhere: AppKit wrote the new place, which stays.
    defaults.set(812.0, forKey: MenuBar.positionKey)
    MenuBar.placeFirstTime(defaults)
    XCTAssertEqual(defaults.double(forKey: MenuBar.positionKey), 812)
  }
}
