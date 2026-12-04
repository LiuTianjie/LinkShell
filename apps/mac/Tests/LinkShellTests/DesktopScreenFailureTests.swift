import Foundation
import LinkShellScreen
import WebRTC
import XCTest
@testable import LinkShell

final class DesktopScreenFailureTests: XCTestCase {
  private final class DummyOutput: NSObject, DesktopScreenOutput {
    var onInput: (([String: Any], Bool) -> Void)?
    var onFirstFrame: (() -> Void)?
    var onFailure: ((String) -> Void)?
    var controlEnabled = false
    var physicalKeys = false
    var stopped = false

    func updateCursor(_ message: [String: Any]) {}
    func setSize(_ size: CGSize) {}
    func renderFrame(_ frame: WebRTC.RTCVideoFrame?) {}
    func stop() { stopped = true }
  }

  func testAllFailureCodesMatchClientCoreScreenPolicyVerbatim() {
    let expected: Set<String> = [
      "rtc_unsupported_fallback",
      "decoder_unsupported",
      "transport_timeout",
      "transport_disconnected",
      "negotiation_failed",
      "config_failed",
      "taken_over",
      "idle_timeout",
      "permission_denied",
      "host_outdated",
      "native_unavailable",
      "unknown",
    ]
    XCTAssertEqual(DesktopScreenFailure.Code.all, expected)

    for code in expected {
      let defaults = DesktopScreenFailure.defaults(for: code)
      let expectedRecoverable = !["taken_over", "idle_timeout", "permission_denied", "host_outdated"].contains(code)
      let expectedFallbackImmediately = ["rtc_unsupported_fallback", "decoder_unsupported", "native_unavailable"].contains(code)
      XCTAssertEqual(defaults.recoverable, expectedRecoverable, "recoverable default for \(code)")
      XCTAssertEqual(defaults.fallbackImmediately, expectedFallbackImmediately, "fallbackImmediately default for \(code)")
    }

    let unrecognized = DesktopScreenFailure(code: "not_a_real_code", recoverable: true, fallbackImmediately: false, message: "   ")
    XCTAssertEqual(unrecognized.code, "unknown")
    XCTAssertEqual(unrecognized.message, DesktopScreenFailure.defaultMessage)
  }

  func testIpcEventPreservesLegacyErrorFieldAndSerializesCleanJSONBooleans() throws {
    let longMessage = String(repeating: "错", count: 3000)
    let failure = DesktopScreenFailure(
      code: DesktopScreenFailure.Code.rtcUnsupportedFallback,
      recoverable: true,
      fallbackImmediately: true,
      message: "  \(longMessage)  "
    )
    XCTAssertEqual(failure.message.count, 2048)

    let event = failure.ipcEvent
    XCTAssertTrue(DesktopScreenBridge.validMessage(event))
    let encoded = try XCTUnwrap(DesktopMediaIPC.data(event))
    let decoded = try XCTUnwrap(DesktopMediaIPC.message(encoded))

    XCTAssertEqual(decoded["type"] as? String, "error")
    XCTAssertEqual(decoded["error"] as? String, failure.message)
    XCTAssertEqual(decoded["code"] as? String, "rtc_unsupported_fallback")
    XCTAssertEqual(DesktopScreenBridge.boolean(decoded["recoverable"]), true)
    XCTAssertEqual(DesktopScreenBridge.boolean(decoded["fallbackImmediately"]), true)

    let payload = failure.ipcPayload
    XCTAssertNil(payload["type"])
    XCTAssertEqual(payload["error"] as? String, failure.message)
    XCTAssertEqual(payload["code"] as? String, "rtc_unsupported_fallback")
    XCTAssertEqual(DesktopScreenBridge.boolean(payload["recoverable"]), true)
    XCTAssertEqual(DesktopScreenBridge.boolean(payload["fallbackImmediately"]), true)
  }

  func testReceiverMapsLegacyRtcOffToImmediateFallbackWithoutStringMatching() {
    let output = DummyOutput()
    let failed = expectation(description: "rtc.off emits rtc_unsupported_fallback")
    var captured: [DesktopScreenFailure] = []

    let receiver = DesktopScreenReceiver(
      surface: output,
      onSignal: { _ in },
      onStatus: { _ in },
      onScreenFailure: { failure in
        captured.append(failure)
        failed.fulfill()
      }
    )
    defer { receiver.stop() }

    receiver.receive(["rtc": ["t": "off"]])
    // Subsequent errors after failure must be ignored (single-shot semantics).
    receiver.receive(["error": DesktopScreenFailure.takenMessage])
    wait(for: [failed], timeout: 3.0)

    XCTAssertEqual(captured.count, 1)
    let failure = captured[0]
    XCTAssertEqual(failure.code, "rtc_unsupported_fallback")
    XCTAssertTrue(failure.recoverable)
    XCTAssertTrue(failure.fallbackImmediately)
    XCTAssertEqual(failure.message, DesktopScreenFailure.defaultRtcOffMessage)
    XCTAssertEqual(failure.ipcEvent["code"] as? String, "rtc_unsupported_fallback")
    XCTAssertEqual(DesktopScreenBridge.boolean(failure.ipcEvent["recoverable"]), true)
    XCTAssertEqual(DesktopScreenBridge.boolean(failure.ipcEvent["fallbackImmediately"]), true)
  }

  func testReceiverMapsStructuredRtcOffReasonAndOptionalMessage() {
    let output1 = DummyOutput()
    let exp1 = expectation(description: "rtc.off with reason only keeps Chinese copy")
    var failure1: DesktopScreenFailure?

    let receiver1 = DesktopScreenReceiver(
      surface: output1,
      onSignal: { _ in },
      onStatus: { _ in },
      onScreenFailure: { failure in
        failure1 = failure
        exp1.fulfill()
      }
    )
    defer { receiver1.stop() }

    receiver1.receive(["rtc": ["t": "off", "reason": "rtc_unsupported_fallback"]])
    wait(for: [exp1], timeout: 3.0)
    XCTAssertEqual(failure1?.code, "rtc_unsupported_fallback")
    XCTAssertEqual(failure1?.recoverable, true)
    XCTAssertEqual(failure1?.fallbackImmediately, true)
    XCTAssertEqual(failure1?.message, DesktopScreenFailure.defaultRtcOffMessage)

    let output2 = DummyOutput()
    let exp2 = expectation(description: "rtc.off with explicit message preserves message")
    var failure2: DesktopScreenFailure?

    let receiver2 = DesktopScreenReceiver(
      surface: output2,
      onSignal: { _ in },
      onStatus: { _ in },
      onScreenFailure: { failure in
        failure2 = failure
        exp2.fulfill()
      }
    )
    defer { receiver2.stop() }

    receiver2.receive(["rtc": ["t": "off", "reason": "linux_byte_stream", "message": "主机仅提供兼容字节流画面"]])
    wait(for: [exp2], timeout: 3.0)
    XCTAssertEqual(failure2?.code, "rtc_unsupported_fallback")
    XCTAssertEqual(failure2?.recoverable, true)
    XCTAssertEqual(failure2?.fallbackImmediately, true)
    XCTAssertEqual(failure2?.message, "主机仅提供兼容字节流画面")
  }

  func testReceiverClassifiesHostTerminalAndStructuredErrors() {
    let cases: [(payload: [String: Any], code: String, recoverable: Bool, fallbackImmediately: Bool)] = [
      (
        ["error": DesktopScreenFailure.takenMessage],
        "taken_over", false, false
      ),
      (
        ["error": DesktopScreenFailure.idleMessage],
        "idle_timeout", false, false
      ),
      (
        ["error": "电脑还没有允许「LinkShell」录制屏幕。请在系统设置 › 录屏与系统录音里打开开关。"],
        "permission_denied", false, false
      ),
      (
        ["error": "此功能需要更新 LinkShell 到最新版本"],
        "host_outdated", false, false
      ),
      (
        ["error": "自定义结构化回退", "code": "rtc_unsupported_fallback", "recoverable": true, "fallbackImmediately": true],
        "rtc_unsupported_fallback", true, true
      ),
      (
        ["error": "屏幕捕获失败"],
        "unknown", true, false
      ),
    ]

    for (index, item) in cases.enumerated() {
      let output = DummyOutput()
      let exp = expectation(description: "host error case \(index)")
      var received: DesktopScreenFailure?

      let receiver = DesktopScreenReceiver(
        surface: output,
        onSignal: { _ in },
        onStatus: { _ in },
        onScreenFailure: { failure in
          received = failure
          exp.fulfill()
        }
      )
      receiver.receive(item.payload)
      wait(for: [exp], timeout: 3.0)
      receiver.stop()

      XCTAssertEqual(received?.code, item.code, "case \(index)")
      XCTAssertEqual(received?.recoverable, item.recoverable, "case \(index)")
      XCTAssertEqual(received?.fallbackImmediately, item.fallbackImmediately, "case \(index)")
    }
  }

  func testReceiverClassifiesSessionConfigAndNegotiationErrors() {
    let output1 = DummyOutput()
    let exp1 = expectation(description: "session error maps to config_failed")
    var sessionFailure: DesktopScreenFailure?

    let receiver1 = DesktopScreenReceiver(
      surface: output1,
      onSignal: { _ in },
      onStatus: { _ in },
      onScreenFailure: { failure in
        sessionFailure = failure
        exp1.fulfill()
      }
    )
    defer { receiver1.stop() }

    receiver1.receive(["session": ["t": "error", "message": "电脑上的屏幕组件不支持保留连接，请重新连接"]])
    wait(for: [exp1], timeout: 3.0)

    XCTAssertEqual(sessionFailure?.code, "config_failed")
    XCTAssertEqual(sessionFailure?.recoverable, true)
    XCTAssertEqual(sessionFailure?.fallbackImmediately, false)

    let output2 = DummyOutput()
    let exp2 = expectation(description: "invalid offer maps to negotiation_failed")
    var offerFailure: DesktopScreenFailure?

    let receiver2 = DesktopScreenReceiver(
      surface: output2,
      onSignal: { _ in },
      onStatus: { _ in },
      onScreenFailure: { failure in
        offerFailure = failure
        exp2.fulfill()
      }
    )
    defer { receiver2.stop() }

    receiver2.receive(["rtc": ["t": "offer", "sdp": "v=0"]])
    wait(for: [exp2], timeout: 3.0)

    XCTAssertEqual(offerFailure?.code, "negotiation_failed")
    XCTAssertEqual(offerFailure?.recoverable, true)
    XCTAssertEqual(offerFailure?.fallbackImmediately, false)
  }

  func testReceiverClassifiesSurfaceDecoderAndMetalFailuresForImmediateFallback() {
    let output1 = DummyOutput()
    let exp1 = expectation(description: "surface decoder share error")
    var decoderFailure: DesktopScreenFailure?

    let receiver1 = DesktopScreenReceiver(
      surface: output1,
      onSignal: { _ in },
      onStatus: { _ in },
      onScreenFailure: { failure in
        decoderFailure = failure
        exp1.fulfill()
      }
    )
    defer { receiver1.stop() }

    output1.onFailure?("硬件解码画面无法共享，请重新连接")
    wait(for: [exp1], timeout: 3.0)

    XCTAssertEqual(decoderFailure?.code, "decoder_unsupported")
    XCTAssertEqual(decoderFailure?.recoverable, true)
    XCTAssertEqual(decoderFailure?.fallbackImmediately, true)

    let output2 = DummyOutput()
    let exp2 = expectation(description: "surface Metal renderer error")
    var metalFailure: DesktopScreenFailure?

    let receiver2 = DesktopScreenReceiver(
      surface: output2,
      onSignal: { _ in },
      onStatus: { _ in },
      onScreenFailure: { failure in
        metalFailure = failure
        exp2.fulfill()
      }
    )
    defer { receiver2.stop() }

    output2.onFailure?("这台 Mac 无法使用 Metal 显示远程桌面")
    wait(for: [exp2], timeout: 3.0)

    XCTAssertEqual(metalFailure?.code, "native_unavailable")
    XCTAssertEqual(metalFailure?.recoverable, true)
    XCTAssertEqual(metalFailure?.fallbackImmediately, true)

    let directDecoder = DesktopScreenFailure.fromDecoderError("此 Mac 无法使用 HEVC 硬件解码，请选择此电脑支持的画面编码。")
    XCTAssertEqual(directDecoder.code, "decoder_unsupported")
    XCTAssertTrue(directDecoder.recoverable)
    XCTAssertTrue(directDecoder.fallbackImmediately)
  }

  func testLegacyStringFailureConvenienceInitializerStillDeliversMessage() {
    let output = DummyOutput()
    let exp = expectation(description: "legacy string callback receives message")
    var receivedMessage: String?

    let receiver = DesktopScreenReceiver(
      surface: output,
      onSignal: { _ in },
      onStatus: { _ in },
      onFailure: { message in
        receivedMessage = message
        exp.fulfill()
      }
    )
    defer { receiver.stop() }

    receiver.receive(["rtc": ["t": "off"]])
    wait(for: [exp], timeout: 3.0)
    XCTAssertEqual(receivedMessage, DesktopScreenFailure.defaultRtcOffMessage)
  }

  func testIpcPayloadRoundTripHandlesLegacyAndStructuredHelperEvents() {
    let structured = DesktopScreenFailure.fromIpcPayload([
      "type": "error",
      "error": "原生视频直连超时，请检查网络后重新连接",
      "code": "transport_timeout",
      "recoverable": true,
      "fallbackImmediately": false,
    ])
    XCTAssertEqual(structured.code, "transport_timeout")
    XCTAssertTrue(structured.recoverable)
    XCTAssertFalse(structured.fallbackImmediately)

    let legacyRtcOff = DesktopScreenFailure.fromIpcPayload([
      "type": "error",
      "error": "此电脑或网络暂不支持原生视频直连，请检查网络后重新连接",
    ])
    XCTAssertEqual(legacyRtcOff.code, "rtc_unsupported_fallback")
    XCTAssertTrue(legacyRtcOff.recoverable)
    XCTAssertTrue(legacyRtcOff.fallbackImmediately)
  }
}
