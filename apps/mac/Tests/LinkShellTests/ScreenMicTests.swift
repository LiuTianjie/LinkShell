import Foundation
import XCTest
@testable import LinkShell

final class ScreenMicTests: XCTestCase {
  func testMonoOpusAndPCM16RoundTripThroughMicReceiver() throws {
    // 1. PCM16 Mono encode -> decode
    var pcmPackets: [Data] = []
    let pcmEncoder = ScreenMicEncoder(preferOpus: false) { pcmPackets.append($0) }
    XCTAssertEqual(pcmEncoder.activeCodec, .pcm16Mono)

    let frameSamples = ScreenAudioConstants.frameSamples
    let ramp = (0..<frameSamples).map { Float($0) / Float(frameSamples) * 0.5 }
    pcmEncoder.append(samples: ramp)
    XCTAssertEqual(pcmPackets.count, 1)

    let header = try XCTUnwrap(ScreenAudioPacket.decode(pcmPackets[0]))
    XCTAssertEqual(header.codec, .pcm16Mono)
    XCTAssertEqual(header.seq, 0)
    XCTAssertEqual(header.timestampMs, 0)
    XCTAssertEqual(header.payload.count, ScreenAudioConstants.micPCM16FrameBytes)

    let receiver = ScreenMicReceiver(outputEnabled: false)
    defer { receiver.stop() }
    let decodedPcm = try XCTUnwrap(receiver.decodeToMonoSamples(pcmPackets[0]))
    XCTAssertEqual(decodedPcm.count, frameSamples)
    XCTAssertEqual(decodedPcm[0], ramp[0], accuracy: 0.001)
    XCTAssertEqual(decodedPcm[frameSamples / 2], ramp[frameSamples / 2], accuracy: 0.001)

    // 2. Opus Mono encode -> decode
    var opusPackets: [Data] = []
    let opusEncoder = ScreenMicEncoder(preferOpus: true) { opusPackets.append($0) }
    XCTAssertEqual(opusEncoder.activeCodec, .opusMono)
    for frame in 0..<3 {
      let tone = (0..<frameSamples).map { idx -> Float in
        let phase = Float(frame * frameSamples + idx) * 2.0 * .pi * 440.0 / 48_000.0
        return sin(phase) * 0.4
      }
      opusEncoder.append(samples: tone)
    }
    XCTAssertEqual(opusPackets.count, 3)
    for (idx, packetData) in opusPackets.enumerated() {
      let pkt = try XCTUnwrap(ScreenAudioPacket.decode(packetData))
      XCTAssertEqual(pkt.codec, .opusMono)
      XCTAssertEqual(pkt.seq, UInt16(idx))
      XCTAssertEqual(pkt.timestampMs, UInt32(idx * 20))
      let decoded = try XCTUnwrap(receiver.decodeToMonoSamples(packetData))
      if idx == 0 {
        XCTAssertGreaterThan(decoded.count, 0)
      } else {
        XCTAssertEqual(decoded.count, frameSamples)
      }
    }
  }

  func testMicRingBufferLatencyCapAndDeClickFadeOut() {
    let ring = ScreenMicRingBuffer()
    ring.write([Float](repeating: 0.4, count: 480))
    XCTAssertEqual(ring.availableFrames, 480)

    var out = [Float](repeating: 0, count: 480)
    out.withUnsafeMutableBufferPointer { ptr in
      ring.readInto(ptr.baseAddress!, count: 480)
    }
    XCTAssertEqual(out[0], 0.4, accuracy: 0.0001)
    XCTAssertEqual(out[479], 0.4, accuracy: 0.0001)
    XCTAssertEqual(ring.availableFrames, 0)

    // Underrun ramps smoothly down to zero silence.
    var silence = [Float](repeating: 1.0, count: 128)
    silence.withUnsafeMutableBufferPointer { ptr in
      ring.readInto(ptr.baseAddress!, count: 128)
    }
    XCTAssertLessThan(silence[0], 0.4)
    XCTAssertEqual(silence[127], 0.0)

    // Burst write trims backlog to bounded lead so voice latency stays low.
    ring.write([Float](repeating: 0.2, count: 6000))
    XCTAssertLessThanOrEqual(ring.availableFrames, ScreenMicRingBuffer.targetLeadFrames)
  }

  func testMicReceiverReordersOutOfOrderPacketsIntoRingBuffer() {
    var packets: [Data] = []
    let encoder = ScreenMicEncoder(preferOpus: false) { packets.append($0) }
    let frameSamples = ScreenAudioConstants.frameSamples
    encoder.append(samples: [Float](repeating: 0.1, count: frameSamples))
    encoder.append(samples: [Float](repeating: 0.3, count: frameSamples))
    encoder.append(samples: [Float](repeating: 0.5, count: frameSamples))
    XCTAssertEqual(packets.count, 3)

    let receiver = ScreenMicReceiver(outputEnabled: false)
    defer { receiver.stop() }
    receiver.setEnabled(true)

    // Deliver seq 0, then seq 2 before seq 1 -> receiver should buffer seq 2 and play 0, 1, 2 in order.
    receiver.enqueue(packets[0])
    receiver.enqueue(packets[2])
    receiver.enqueue(packets[1])

    let expectDrained = expectation(description: "reordered packets written to ring buffer")
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.1) {
      expectDrained.fulfill()
    }
    wait(for: [expectDrained], timeout: 1.0)

    XCTAssertEqual(receiver.ringBuffer.availableFrames, frameSamples * 3)
    var out = [Float](repeating: 0, count: frameSamples * 3)
    out.withUnsafeMutableBufferPointer { ptr in
      receiver.ringBuffer.readInto(ptr.baseAddress!, count: ptr.count)
    }
    XCTAssertEqual(out[100], 0.1, accuracy: 0.01)
    XCTAssertEqual(out[frameSamples + 100], 0.3, accuracy: 0.01)
    XCTAssertEqual(out[frameSamples * 2 + 100], 0.5, accuracy: 0.01)
  }
}
