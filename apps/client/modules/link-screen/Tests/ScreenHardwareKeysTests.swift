import XCTest
@testable import ScreenTiming

final class ScreenHardwareKeysTests: XCTestCase {
  func testMapsUSBHIDUsagesToW3CPhysicalCodes() {
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x04), "KeyA")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x1D), "KeyZ")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x1E), "Digit1")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x27), "Digit0")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x28), "Enter")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x29), "Escape")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x2A), "Backspace")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x2B), "Tab")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x2C), "Space")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x50), "ArrowLeft")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0x52), "ArrowUp")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0xE3), "MetaLeft")
    XCTAssertEqual(ScreenHardwareKeys.w3cCode(forUsage: 0xE1), "ShiftLeft")
    XCTAssertTrue(ScreenHardwareKeys.isModifier(code: "MetaLeft"))
    XCTAssertTrue(ScreenHardwareKeys.isModifier(code: "ControlRight"))
    XCTAssertFalse(ScreenHardwareKeys.isModifier(code: "KeyA"))
  }

  func testFallbackBuildsLogicalKeyAndTextEvents() {
    let ret = ScreenHardwareKeys.fallbackEvent(usage: 0x28, characters: "\r", charactersIgnoringModifiers: "\r", modifiers: [])
    XCTAssertEqual(ret?["t"] as? String, "key")
    XCTAssertEqual(ret?["k"] as? String, "return")
    XCTAssertNil(ret?["m"])

    let copy = ScreenHardwareKeys.fallbackEvent(usage: 0x06, characters: "c", charactersIgnoringModifiers: "c", modifiers: ["cmd"])
    XCTAssertEqual(copy?["t"] as? String, "key")
    XCTAssertEqual(copy?["k"] as? String, "c")
    XCTAssertEqual(copy?["m"] as? [String], ["cmd"])

    let text = ScreenHardwareKeys.fallbackEvent(usage: 0x04, characters: "A", charactersIgnoringModifiers: "a", modifiers: ["shift"])
    XCTAssertEqual(text?["t"] as? String, "text")
    XCTAssertEqual(text?["s"] as? String, "A")

    let modifierOnly = ScreenHardwareKeys.fallbackEvent(usage: 0xE3, characters: "", charactersIgnoringModifiers: "", modifiers: ["cmd"])
    XCTAssertNil(modifierOnly)
  }

  func testSessionStateTracksPhysicalKeyCapabilityAndGeneration() {
    var state = ScreenSessionState()
    XCTAssertFalse(state.supportsPhysicalKeys)
    state.receive(["t": "capabilities", "version": 1, "configure": true, "pause": true, "keys": true])
    XCTAssertTrue(state.supportsPhysicalKeys)
    _ = state.configuration(["t": "screen.configure", "requestId": 1, "display": 0, "width": "1920", "maxFps": 120, "paused": false], maxFps: 120)
    state.receive(["t": "configured", "requestId": 1, "display": 0, "generation": 7, "paused": false])
    XCTAssertEqual(state.currentGeneration, 7)
    XCTAssertTrue(state.allowsInput)
  }
}
