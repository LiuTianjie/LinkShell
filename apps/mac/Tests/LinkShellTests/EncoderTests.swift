import CoreVideo
import WebRTC
import XCTest
@testable import LinkShell

final class EncoderTests: XCTestCase {
  private let failure = VideoCompressor.Failure(what: "test encoder failure", status: -12903)
  private let info = RTCVideoCodecInfo(name: "H264", parameters: ["profile-level-id": "640c1f", "packetization-mode": "1"])
  private let delta = [NSNumber(value: RTCFrameType.videoFrameDelta.rawValue)]

  func testBrowserHighUsesTheExistingHighEncoder() {
    let browser = RTCVideoCodecInfo(name: "H264", parameters: ["profile-level-id": "64001f", "packetization-mode": "1"])
    let encoder = LowLatencyH264Encoder(info: browser, makeCompressor: { setup in
      XCTAssertEqual(setup.profile, .high)
      return Compression()
    })
    XCTAssertEqual(encoder.startEncode(with: settings(), numberOfCores: 2), 0)
    XCTAssertEqual(encoder.release(), 0)
  }

  func testWebRtcEncoderKeepsSpeedFirstDisabledForCrispText() {
    for codecInfo in [info, RTCVideoCodecInfo(name: "H265", parameters: [:])] {
      var seenSpeedFirst: [Bool] = []
      let encoder = LowLatencyH264Encoder(info: codecInfo, makeCompressor: { setup in
        seenSpeedFirst.append(setup.speedFirst)
        return Compression()
      })

      let s1080p60 = settings()
      s1080p60.width = 1920; s1080p60.height = 1080; s1080p60.maxFramerate = 60
      XCTAssertEqual(encoder.startEncode(with: s1080p60, numberOfCores: 4), 0)

      let s2k60 = settings()
      s2k60.width = 2560; s2k60.height = 1440; s2k60.maxFramerate = 60
      XCTAssertEqual(encoder.startEncode(with: s2k60, numberOfCores: 4), 0)

      let s1080p120 = settings()
      s1080p120.width = 1920; s1080p120.height = 1080; s1080p120.maxFramerate = 120
      XCTAssertEqual(encoder.startEncode(with: s1080p120, numberOfCores: 4), 0)

      XCTAssertEqual(seenSpeedFirst, [false, false, false], codecInfo.name)
      XCTAssertEqual(encoder.release(), 0)
    }
  }

  func testLanFloorTimeGatingIgnoresSubSecondProbeBursts() {
    var floor = LanFloor()
    let local = LanFloor.Endpoint(type: "host", address: "192.168.1.9")
    let remote = LanFloor.Endpoint(type: "host", address: "192.168.1.16")
    let quiet = LanFloor.Second(local: local, remote: remote, rttMs: 6.0, fractionLost: 0, sendDelayMs: 1.0)

    // Back-to-back probes within the same second (e.g. connect + candidate-change + early probe)
    // must count as at most 1 sample, never defeating `Tuning.lanFloorWindow` (4 s).
    XCTAssertEqual(floor.judge(quiet, ceiling: 24_000_000, at: 10.000), .keep)
    XCTAssertEqual(floor.judge(quiet, ceiling: 24_000_000, at: 10.001), .keep)
    XCTAssertEqual(floor.judge(quiet, ceiling: 24_000_000, at: 10.250), .keep)
    XCTAssertEqual(floor.judge(quiet, ceiling: 24_000_000, at: 10.500), .keep)
    XCTAssertEqual(floor.judge(quiet, ceiling: 24_000_000, at: 10.800), .keep)
    XCTAssertNil(floor.floor, "sub-second probe burst must not apply LanFloor prematurely")

    // Genuine 1 Hz samples apply the Wi-Fi-safe 8 Mbps floor on the 4th second.
    XCTAssertEqual(floor.judge(quiet, ceiling: 24_000_000, at: 11.0), .keep)
    XCTAssertEqual(floor.judge(quiet, ceiling: 24_000_000, at: 12.0), .keep)
    XCTAssertEqual(floor.judge(quiet, ceiling: 24_000_000, at: 13.0), .apply(Tuning.lanFloor))
    XCTAssertEqual(floor.floor, 8_000_000)

    // Rapid sub-second calls while held must not prematurely advance `held` past `lanFloorSettle`.
    let highRtt = LanFloor.Second(local: local, remote: remote, rttMs: 80.0, fractionLost: 0, sendDelayMs: 0)
    for step in 1...10 {
      XCTAssertEqual(floor.judge(highRtt, ceiling: 24_000_000, at: 13.0 + Double(step) * 0.05), .keep)
    }
    XCTAssertEqual(floor.floor, 8_000_000)
  }

  func testInitializationFailureUsesStockAndKeepsTheCallback() {
    let stock = Stock()
    let encoder = LowLatencyH264Encoder(info: info, makeCompressor: { _ in throw self.failure }, makeStock: { _, _ in stock })
    encoder.setCallback { _, _ in true }
    XCTAssertEqual(encoder.startEncode(with: settings(), numberOfCores: 2), 0)
    XCTAssertEqual(stock.starts, 1)
    XCTAssertNotNil(stock.callback)
    XCTAssertEqual(encoder.implementationName(), "test-stock")
  }

  func testUnavailableLowLatencyModeUsesStockAndKeepsTheCallback() {
    let compression = Compression(mode: "real-time")
    let stock = Stock()
    let encoder = LowLatencyH264Encoder(info: info, makeCompressor: { _ in compression }, makeStock: { _, _ in stock })
    encoder.setCallback { _, _ in true }
    XCTAssertEqual(encoder.startEncode(with: settings(), numberOfCores: 2), 0)
    XCTAssertEqual(stock.starts, 1)
    XCTAssertNotNil(stock.callback)
    XCTAssertEqual(encoder.implementationName(), "test-stock")
  }

  func testRuntimeFailureTakesOverWithAKeyFrameAndTheCurrentBitrate() throws {
    let compression = Compression()
    let stock = Stock()
    let encoder = LowLatencyH264Encoder(info: info, makeCompressor: { _ in compression }, makeStock: { _, _ in stock })
    encoder.setCallback { _, _ in true }
    XCTAssertEqual(encoder.startEncode(with: settings(), numberOfCores: 2), 0)
    XCTAssertEqual(encoder.setBitrate(840, framerate: 30), 0)
    let picture = try frame()
    XCTAssertEqual(encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta), 0)
    compression.done?(.failure(failure))
    XCTAssertEqual(encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta), 0)
    XCTAssertEqual(stock.starts, 1)
    XCTAssertEqual(stock.bitrate, 840)
    XCTAssertEqual(stock.framerate, 30)
    XCTAssertEqual(stock.frames.first?.first?.uintValue, RTCFrameType.videoFrameKey.rawValue)
    XCTAssertEqual(encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta), 0)
    XCTAssertEqual(stock.frames.last?.first?.uintValue, RTCFrameType.videoFrameDelta.rawValue)
  }

  func testFailedStockInitializationIsReturnedToWebRTC() throws {
    let compression = Compression()
    let stock = Stock()
    stock.startResult = -13
    let encoder = LowLatencyH264Encoder(info: info, makeCompressor: { _ in compression }, makeStock: { _, _ in stock })
    encoder.setCallback { _, _ in true }
    XCTAssertEqual(encoder.startEncode(with: settings(), numberOfCores: 2), 0)
    let picture = try frame()
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta)
    compression.done?(.failure(failure))
    XCTAssertEqual(encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta), -13)
    XCTAssertTrue(stock.frames.isEmpty)
  }

  func testOldCompressionCallbackDoesNotBreakTheReplacement() throws {
    let compression = Compression()
    let stock = Stock()
    let encoder = LowLatencyH264Encoder(info: info, makeCompressor: { _ in compression }, makeStock: { _, _ in stock })
    encoder.setCallback { _, _ in true }
    _ = encoder.startEncode(with: settings(), numberOfCores: 2)
    let picture = try frame()
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta)
    let old = compression.done
    _ = encoder.release()
    _ = encoder.startEncode(with: settings(), numberOfCores: 2)
    old?(.failure(failure))
    XCTAssertEqual(encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta), 0)
    XCTAssertEqual(stock.starts, 0)
    XCTAssertEqual(encoder.implementationName(), LowLatencyH264Encoder.name)
  }

  func testSlowEncoderCannotAccumulateRawFramesAndKeepsAKeyframeRequest() throws {
    let compression = Compression()
    let encoder = LowLatencyH264Encoder(info: info, makeCompressor: { _ in compression })
    encoder.setCallback { _, _ in true }
    _ = encoder.startEncode(with: settings(), numberOfCores: 2)
    let picture = try frame()
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta)
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta)
    let finish = try XCTUnwrap(compression.done)
    for _ in 0..<120 { _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta) }
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: [NSNumber(value: RTCFrameType.videoFrameKey.rawValue)])
    XCTAssertEqual(compression.keys, [false, false])
    finish(.success(nil))
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta)
    XCTAssertEqual(compression.keys, [false, false, true])
  }

  func testDroppedKeyframeIsRequestedAgainOnTheNextAcceptedFrame() throws {
    let compression = Compression()
    let encoder = LowLatencyH264Encoder(info: info, makeCompressor: { _ in compression })
    encoder.setCallback { _, _ in true }
    _ = encoder.startEncode(with: settings(), numberOfCores: 2)
    let picture = try frame()
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: [NSNumber(value: RTCFrameType.videoFrameKey.rawValue)])
    compression.done?(.success(nil))
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta)
    XCTAssertEqual(compression.keys, [true, true])
  }

  func testOldCallbacksDoNotFreeTheNewEncodersSlots() throws {
    let compression = Compression()
    let encoder = LowLatencyH264Encoder(info: info, makeCompressor: { _ in compression })
    encoder.setCallback { _, _ in true }
    _ = encoder.startEncode(with: settings(), numberOfCores: 2)
    let picture = try frame()
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta)
    let old = compression.done
    _ = encoder.startEncode(with: settings(), numberOfCores: 2)
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta)
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta)
    old?(.success(nil))
    _ = encoder.encode(picture, codecSpecificInfo: nil, frameTypes: delta)
    XCTAssertEqual(compression.keys.count, 3)
  }

  /// libwebrtc crops a row or a column when it makes the picture smaller: this encoder cuts the
  /// part out itself and goes on, where it used to hand the call to libwebrtc's (or, for HEVC, stop).
  func testACroppedFrameIsCutOutAndEncodedHere() throws {
    for name in ["H264", "H265"] {
      let compression = Compression()
      let stock = Stock()
      let codec = RTCVideoCodecInfo(name: name, parameters: name == "H264" ? info.parameters : [:])
      let encoder = LowLatencyH264Encoder(info: codec, keyBudget: false, queueAdmission: false, makeCompressor: { _ in compression }, makeStock: { _, _ in stock })
      encoder.setCallback { _, _ in true }
      XCTAssertEqual(encoder.startEncode(with: settings(), numberOfCores: 2), 0)
      // 326×184 on the screen, of which libwebrtc means the middle 320×180.
      var buffer: CVPixelBuffer?
      XCTAssertEqual(CVPixelBufferCreate(nil, 326, 184, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary, &buffer), kCVReturnSuccess)
      let whole = try XCTUnwrap(buffer)
      CVPixelBufferLockBaseAddress(whole, [])
      let luma = CVPixelBufferGetBaseAddressOfPlane(whole, 0)!.assumingMemoryBound(to: UInt8.self)
      let row = CVPixelBufferGetBytesPerRowOfPlane(whole, 0)
      for y in 0..<184 { for x in 0..<326 { luma[y * row + x] = UInt8((x + y) & 0xff) } }
      CVPixelBufferUnlockBaseAddress(whole, [])
      let cropped = RTCCVPixelBuffer(pixelBuffer: whole, adaptedWidth: 320, adaptedHeight: 180, cropWidth: 320, cropHeight: 180, cropX: 2, cropY: 2)
      XCTAssertTrue(cropped.requiresCropping())
      let frame = RTCVideoFrame(buffer: cropped, rotation: ._0, timeStampNs: 1_000_000)
      XCTAssertEqual(encoder.encode(frame, codecSpecificInfo: nil, frameTypes: delta), 0, name)
      XCTAssertEqual(stock.starts, 0, "\(name): libwebrtc's encoder took over")
      let given = try XCTUnwrap(compression.buffers.last, "\(name): nothing was encoded")
      XCTAssertEqual(CVPixelBufferGetWidth(given), 320)
      XCTAssertEqual(CVPixelBufferGetHeight(given), 180)
      // The cut starts two in and two down: its first pixel is the whole picture's at (2, 2).
      CVPixelBufferLockBaseAddress(given, .readOnly)
      XCTAssertEqual(CVPixelBufferGetBaseAddressOfPlane(given, 0)!.assumingMemoryBound(to: UInt8.self)[0], 4)
      CVPixelBufferUnlockBaseAddress(given, .readOnly)
    }
  }

  private func settings() -> RTCVideoEncoderSettings {
    let settings = RTCVideoEncoderSettings()
    settings.name = "H264"
    settings.width = 320
    settings.height = 180
    settings.maxFramerate = 60
    settings.startBitrate = 2_000
    settings.mode = .screensharing
    return settings
  }

  private func frame() throws -> RTCVideoFrame {
    var buffer: CVPixelBuffer?
    XCTAssertEqual(CVPixelBufferCreate(nil, 320, 180, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, nil, &buffer), kCVReturnSuccess)
    return RTCVideoFrame(buffer: RTCCVPixelBuffer(pixelBuffer: try XCTUnwrap(buffer)), rotation: ._0, timeStampNs: 1_000_000)
  }

  private final class Compression: ScreenCompression {
    let mode: String
    var keyPlan: VideoCompressor.KeyPlan?
    init(mode: String = "low-latency") { self.mode = mode }
    var done: ((Result<VideoCompressor.Frame?, VideoCompressor.Failure>) -> Void)?
    var keys: [Bool] = []
    var buffers: [CVPixelBuffer] = []
    func setRates(bitrate: Int, ceiling: Int?, fps: Int) {}
    func encode(_ buffer: CVPixelBuffer, at time: CMTime, key: Bool, done: @escaping (Result<VideoCompressor.Frame?, VideoCompressor.Failure>) -> Void) {
      self.done = done
      keys.append(key)
      buffers.append(buffer)
    }
  }

  private final class Stock: NSObject, RTCVideoEncoder {
    var callback: RTCVideoEncoderCallback?
    var starts = 0
    var startResult = 0
    var frames: [[NSNumber]] = []
    var bitrate: UInt32?
    var framerate: UInt32?
    func setCallback(_ callback: RTCVideoEncoderCallback?) { self.callback = callback }
    func startEncode(with settings: RTCVideoEncoderSettings, numberOfCores: Int32) -> Int { starts += 1; return startResult }
    func release() -> Int { 0 }
    func encode(_ frame: RTCVideoFrame, codecSpecificInfo info: RTCCodecSpecificInfo?, frameTypes: [NSNumber]) -> Int { frames.append(frameTypes); return 0 }
    func setBitrate(_ bitrateKbit: UInt32, framerate: UInt32) -> Int32 { bitrate = bitrateKbit; self.framerate = framerate; return 0 }
    func implementationName() -> String { "test-stock" }
    func scalingSettings() -> RTCVideoEncoderQpThresholds? { nil }
    let resolutionAlignment = 1
    let applyAlignmentToAllSimulcastLayers = false
    let supportsNativeHandle = true
  }
}
