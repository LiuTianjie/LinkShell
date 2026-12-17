import AVFoundation
import XCTest
@testable import ScreenTiming

final class ScreenAudioPacketTests: XCTestCase {
  func testEncodeAndDecodeRoundTripPreservesHeaderAndPayload() {
    let payload = Data([0x11, 0x22, 0x33, 0x44, 0x55])
    let packet = ScreenAudioPacket(
      codec: .opus,
      seq: 0x1234,
      timestampMs: 0x89ABCDEF,
      payload: payload
    )

    let encoded = packet.encode()
    XCTAssertEqual(encoded.count, ScreenAudioConstants.headerBytes + payload.count)
    XCTAssertEqual(Array(encoded.prefix(8)), [0x01, 0x01, 0x12, 0x34, 0x89, 0xAB, 0xCD, 0xEF])

    let decoded = ScreenAudioPacket.decode(encoded)
    XCTAssertEqual(decoded, packet)
  }

  func testDecodePCM16HighSeqAndTimestampValues() {
    let raw = Data([
      0x01, // version 1
      0x02, // codec pcm16
      0xFF, 0xFE, // seq 65534 BE
      0x00, 0x01, 0x02, 0x03, // timestampMs 66051 BE
      0x00, 0x10, 0xFF, 0xF0, // 1 stereo PCM16 sample frame
    ])
    let decoded = ScreenAudioPacket.decode(raw)
    XCTAssertNotNil(decoded)
    XCTAssertEqual(decoded?.version, 1)
    XCTAssertEqual(decoded?.codec, .pcm16)
    XCTAssertEqual(decoded?.seq, 65534)
    XCTAssertEqual(decoded?.timestampMs, 0x00010203)
    XCTAssertEqual(decoded?.payload, Data([0x00, 0x10, 0xFF, 0xF0]))
  }

  func testDecodeSliceWithNonZeroStartIndex() {
    let prefix = Data([0xAA, 0xBB, 0x01, 0x01, 0x00, 0x07, 0x00, 0x00, 0x00, 0x2A, 0x7F])
    let slice = prefix.dropFirst(2)
    let decoded = ScreenAudioPacket.decode(slice)
    XCTAssertEqual(decoded?.codec, .opus)
    XCTAssertEqual(decoded?.seq, 7)
    XCTAssertEqual(decoded?.timestampMs, 42)
    XCTAssertEqual(decoded?.payload, Data([0x7F]))
  }

  func testRejectsShortOrMalformedHeaders() {
    XCTAssertNil(ScreenAudioPacket.decode(Data()))
    XCTAssertNil(ScreenAudioPacket.decode(Data([0x01, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00])))
    XCTAssertNil(ScreenAudioPacket.decode(Data([0x02, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x10, 0xFF])))
    XCTAssertNil(ScreenAudioPacket.decode(Data([0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x10, 0xFF])))
    XCTAssertNil(ScreenAudioPacket.decode(Data([0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x10, 0xFF])))
    XCTAssertNil(ScreenAudioPacket.decode(Data([0x01, 0x09, 0x00, 0x01, 0x00, 0x00, 0x00, 0x10, 0xFF])))
  }

  func testMonoOpusAndPCM16CodecsAndMicEncoderWithVAD() {
    let monoPacket = ScreenAudioPacket(codec: .opusMono, seq: 9, timestampMs: 180, payload: Data([0xAA, 0xBB]))
    let decodedMono = ScreenAudioPacket.decode(monoPacket.encode())
    XCTAssertEqual(decodedMono, monoPacket)

    var emitted: [Data] = []
    let encoder = ScreenMicEncoder(preferOpus: true) { emitted.append($0) }
    XCTAssertEqual(encoder.activeCodec, .opusMono)
    encoder.append(monoSamples: [Float](repeating: 0.2, count: ScreenAudioConstants.frameSamples * 2))
    XCTAssertEqual(emitted.count, 2)
    XCTAssertEqual(ScreenAudioPacket.decode(emitted[0])?.codec, .opusMono)
    XCTAssertEqual(ScreenAudioPacket.decode(emitted[1])?.seq, 1)

    var vad = ScreenMicVAD(threshold: 0.02, hangoverSeconds: 0.3)
    let quiet = [Float](repeating: 0.001, count: 480)
    let loud = [Float](repeating: 0.1, count: 480)
    let r1 = quiet.withUnsafeBufferPointer { vad.evaluate(samples: $0, nowSeconds: 1.0, bypassGate: false) }
    XCTAssertFalse(r1.transmit)
    let r2 = loud.withUnsafeBufferPointer { vad.evaluate(samples: $0, nowSeconds: 1.1, bypassGate: false) }
    XCTAssertTrue(r2.transmit)
    let r3 = quiet.withUnsafeBufferPointer { vad.evaluate(samples: $0, nowSeconds: 1.25, bypassGate: false) }
    XCTAssertTrue(r3.transmit) // inside 0.3s hangover
    let r4 = quiet.withUnsafeBufferPointer { vad.evaluate(samples: $0, nowSeconds: 1.5, bypassGate: false) }
    XCTAssertFalse(r4.transmit) // hangover expired
    let r5 = quiet.withUnsafeBufferPointer { vad.evaluate(samples: $0, nowSeconds: 1.5, bypassGate: true) }
    XCTAssertTrue(r5.transmit) // PTT bypasses VAD
  }

  func testHeaderOnlyPacketDecodesWithEmptyPayload() {
    let decoded = ScreenAudioPacket.decode(Data([0x01, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))
    XCTAssertEqual(decoded?.seq, 0)
    XCTAssertEqual(decoded?.timestampMs, 0)
    XCTAssertEqual(decoded?.payload, Data())
  }

  func testMicEncoderResetStreamStatePreservesMonotonicSeqAcrossPTTBursts() {
    var emitted: [Data] = []
    let encoder = ScreenMicEncoder(preferOpus: true) { emitted.append($0) }
    let tone = (0..<(ScreenAudioConstants.frameSamples * 2 + 123)).map { i in
      Float(sin(2.0 * Double.pi * 440.0 * Double(i) / Double(ScreenAudioConstants.sampleRate))) * 0.4
    }
    encoder.append(monoSamples: tone)
    XCTAssertEqual(emitted.count, 2)
    let p0 = ScreenAudioPacket.decode(emitted[0])
    let p1 = ScreenAudioPacket.decode(emitted[1])
    XCTAssertEqual(p0?.seq, 0)
    XCTAssertEqual(p1?.seq, 1)
    let tsBeforeGap = p1?.timestampMs ?? 0

    // PTT release clears partial PCM FIFO and resets Opus state without zeroing `seq`.
    encoder.resetStreamState()

    let burst2 = (0..<(ScreenAudioConstants.frameSamples * 2)).map { i in
      Float(sin(2.0 * Double.pi * 660.0 * Double(i) / Double(ScreenAudioConstants.sampleRate))) * 0.4
    }
    encoder.append(monoSamples: burst2)
    XCTAssertEqual(emitted.count, 4)
    let p2 = ScreenAudioPacket.decode(emitted[2])
    let p3 = ScreenAudioPacket.decode(emitted[3])
    XCTAssertEqual(p2?.seq, 2)
    XCTAssertEqual(p3?.seq, 3)
    XCTAssertGreaterThan(p2?.timestampMs ?? 0, tsBeforeGap)
    XCTAssertEqual((p3?.timestampMs ?? 0) - (p2?.timestampMs ?? 0), UInt32(ScreenAudioConstants.frameMs))
  }

  func testMicVADDefaultsCaptureQuietSpeechWith400msHangover() {
    XCTAssertEqual(ScreenMicVAD.defaultThreshold, 0.005, accuracy: 0.0001)
    XCTAssertEqual(ScreenMicVAD.defaultHangoverSeconds, 0.40, accuracy: 0.0001)

    var vad = ScreenMicVAD()
    let roomNoise = [Float](repeating: 0.001, count: 480)
    let quietSpeech = [Float](repeating: 0.007, count: 480)

    let r0 = roomNoise.withUnsafeBufferPointer { vad.evaluate(samples: $0, nowSeconds: 1.0, bypassGate: false) }
    XCTAssertFalse(r0.transmit)

    let r1 = quietSpeech.withUnsafeBufferPointer { vad.evaluate(samples: $0, nowSeconds: 1.1, bypassGate: false) }
    XCTAssertTrue(r1.transmit)

    // Remains open across a 380ms pause inside the 400ms hangover window.
    let r2 = roomNoise.withUnsafeBufferPointer { vad.evaluate(samples: $0, nowSeconds: 1.48, bypassGate: false) }
    XCTAssertTrue(r2.transmit)

    // Closes once 400ms hangover expires.
    let r3 = roomNoise.withUnsafeBufferPointer { vad.evaluate(samples: $0, nowSeconds: 1.55, bypassGate: false) }
    XCTAssertFalse(r3.transmit)
  }

  func testAudioEngineVPIOGraphOrderStartsCleanly() throws {
    let engine = AVAudioEngine()
    let playerNode = AVAudioPlayerNode()
    let canonical = AVAudioFormat(
      commonFormat: .pcmFormatFloat32,
      sampleRate: Double(ScreenAudioConstants.sampleRate),
      channels: AVAudioChannelCount(ScreenAudioConstants.channels),
      interleaved: false
    )!

    engine.attach(playerNode)
    // Connecting playback graph BEFORE setVoiceProcessingEnabled prevents configuration-change loops.
    engine.connect(playerNode, to: engine.mainMixerNode, format: canonical)

    let inputFormat = engine.inputNode.outputFormat(forBus: 0)
    try XCTSkipUnless(inputFormat.sampleRate > 0 && inputFormat.channelCount > 0, "Audio input hardware unavailable")

    do {
      try engine.inputNode.setVoiceProcessingEnabled(true)
    } catch {
      throw XCTSkip("VoiceProcessingIO unavailable on this test host: \(error)")
    }

    var configChanges = 0
    let observer = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: nil
    ) { _ in
      configChanges += 1
    }
    defer {
      NotificationCenter.default.removeObserver(observer)
      engine.inputNode.removeTap(onBus: 0)
      playerNode.stop()
      engine.stop()
    }

    let tapFired = expectation(description: "VPIO input tap delivers buffers")
    tapFired.assertForOverFulfill = false
    let encoder = ScreenMicEncoder(preferOpus: true)
    var encodedPackets = 0
    encoder.onPacket = { data in
      if let packet = ScreenAudioPacket.decode(data), !packet.payload.isEmpty {
        encodedPackets += 1
      }
    }

    engine.inputNode.installTap(onBus: 0, bufferSize: 960, format: nil) { buffer, _ in
      if buffer.frameLength > 0 {
        encoder.append(pcmBuffer: buffer)
        tapFired.fulfill()
      }
    }

    engine.prepare()
    try engine.start()
    playerNode.play()

    wait(for: [tapFired], timeout: 3.0)
    XCTAssertTrue(engine.isRunning)
    XCTAssertEqual(configChanges, 0)
    XCTAssertGreaterThan(encodedPackets, 0)
  }
}
