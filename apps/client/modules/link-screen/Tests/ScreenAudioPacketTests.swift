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
}
