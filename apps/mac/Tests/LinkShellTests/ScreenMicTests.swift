import CoreAudio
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

  /// Regression test for PTT second-utterance silence (#22 P0-2):
  /// After a >250 ms silence gap, even an older client that restarts `seq = 0` must decode cleanly
  /// for both Opus Mono and PCM16 Mono with non-zero 440 Hz tone energy on BOTH bursts.
  func testMicReceiverAcceptsSecondPttBurstAfterSilenceGapWithSeqReset() {
    let frameSamples = ScreenAudioConstants.frameSamples

    func makeSineFrames(count: Int) -> [[Float]] {
      (0..<count).map { frame in
        (0..<frameSamples).map { idx -> Float in
          let phase = Float(frame * frameSamples + idx) * 2.0 * .pi * 440.0 / 48_000.0
          return sin(phase) * 0.5
        }
      }
    }

    func rms(of samples: [Float]) -> Double {
      guard !samples.isEmpty else { return 0 }
      var sumSq: Double = 0
      for s in samples { sumSq += Double(s) * Double(s) }
      return sqrt(sumSq / Double(samples.count))
    }

    for preferOpus in [false, true] {
      var now: TimeInterval = 100.0
      let nowLock = NSLock()
      let receiver = ScreenMicReceiver(
        outputEnabled: false,
        clock: {
          nowLock.lock(); defer { nowLock.unlock() }
          return now
        }
      )
      defer { receiver.stop() }
      receiver.setEnabled(true)

      var packets: [Data] = []
      let encoder = ScreenMicEncoder(preferOpus: preferOpus) { packets.append($0) }

      // Burst 1: 10 frames (seq 0..9)
      for frame in makeSineFrames(count: 10) { encoder.append(samples: frame) }
      XCTAssertEqual(packets.count, 10)
      for pkt in packets {
        receiver.enqueue(pkt)
        nowLock.lock(); now += 0.02; nowLock.unlock()
      }
      let drain1 = expectation(description: "burst1-\(preferOpus)")
      DispatchQueue.global().asyncAfter(deadline: .now() + 0.1) { drain1.fulfill() }
      wait(for: [drain1], timeout: 1.0)

      let avail1 = receiver.ringBuffer.availableFrames
      XCTAssertGreaterThanOrEqual(avail1, frameSamples, "burst 1 must populate ring buffer (opus=\(preferOpus))")
      var out1 = [Float](repeating: 0, count: avail1)
      out1.withUnsafeMutableBufferPointer { receiver.ringBuffer.readInto($0.baseAddress!, count: avail1) }
      XCTAssertGreaterThan(rms(of: out1), 0.20, "burst 1 RMS must exceed 0.20 (opus=\(preferOpus))")

      // Simulate 0.40 s PTT release pause and a client resetting `seq = 0`.
      nowLock.lock(); now += 0.40; nowLock.unlock()
      packets.removeAll()
      encoder.reset()
      for frame in makeSineFrames(count: 10) { encoder.append(samples: frame) }
      XCTAssertEqual(packets.count, 10)
      XCTAssertEqual(ScreenAudioPacket.decode(packets[0])?.seq, 0)
      for pkt in packets {
        receiver.enqueue(pkt)
        nowLock.lock(); now += 0.02; nowLock.unlock()
      }
      let drain2 = expectation(description: "burst2-\(preferOpus)")
      DispatchQueue.global().asyncAfter(deadline: .now() + 0.1) { drain2.fulfill() }
      wait(for: [drain2], timeout: 1.0)

      let avail2 = receiver.ringBuffer.availableFrames
      XCTAssertGreaterThanOrEqual(avail2, frameSamples, "burst 2 after 0.4s gap + seq=0 reset must not be dropped (opus=\(preferOpus))")
      var out2 = [Float](repeating: 0, count: avail2)
      out2.withUnsafeMutableBufferPointer { receiver.ringBuffer.readInto($0.baseAddress!, count: avail2) }
      XCTAssertGreaterThan(rms(of: out2), 0.20, "burst 2 RMS must exceed 0.20 (opus=\(preferOpus))")

      // Verify `resetStreamState()` preserves monotonic sequence numbers.
      encoder.resetStreamState()
      packets.removeAll()
      encoder.append(samples: makeSineFrames(count: 1)[0])
      XCTAssertEqual(ScreenAudioPacket.decode(packets[0])?.seq, 10)
    }
  }

  /// Live CoreAudio HAL loopback verification when `LinkShellMic.driver` is loaded on this Mac:
  /// drives Opus Mono 440 Hz packets through `ScreenMicReceiver` -> `com.bd.linkshell.mic.feeder`
  /// (with `autoSwitch: false` so system default input is untouched) and captures from
  /// `com.bd.linkshell.mic.input`, asserting real audio traverses coreaudiod end-to-end.
  func testVirtualMicDriverLiveHalLoopbackWhenLoaded() throws {
    let manager = VirtualMicManager.shared
    guard manager.isDriverLoaded(),
          let inputDeviceID = manager.inputDeviceID(),
          manager.feederDeviceID() != nil else {
      throw XCTSkip("LinkShellMic.driver not loaded on this machine")
    }

    final class CaptureBox {
      let lock = NSLock()
      var samples: [Float] = []
      func append(_ ptr: UnsafePointer<Float>, count: Int) {
        lock.lock()
        if samples.count < 48_000 {
          samples.append(contentsOf: UnsafeBufferPointer(start: ptr, count: count))
        }
        lock.unlock()
      }
      func snapshot() -> [Float] {
        lock.lock(); defer { lock.unlock() }
        return samples
      }
    }

    let box = CaptureBox()
    let boxPtr = Unmanaged.passUnretained(box).toOpaque()
    var inputProcID: AudioDeviceIOProcID?
    let createStatus = AudioDeviceCreateIOProcID(
      inputDeviceID,
      { _, _, inInputData, _, _, _, clientData -> OSStatus in
        guard let clientData else { return noErr }
        let box = Unmanaged<CaptureBox>.fromOpaque(clientData).takeUnretainedValue()
        let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
        if let first = abl.first, let raw = first.mData, first.mDataByteSize > 0 {
          let count = Int(first.mDataByteSize) / MemoryLayout<Float>.size
          box.append(raw.assumingMemoryBound(to: Float.self), count: count)
        }
        return noErr
      },
      boxPtr,
      &inputProcID
    )
    guard createStatus == noErr, let inputProcID else {
      throw XCTSkip("Unable to open com.bd.linkshell.mic.input IOProc (status=\(createStatus))")
    }
    let startStatus = AudioDeviceStart(inputDeviceID, inputProcID)
    guard startStatus == noErr else {
      AudioDeviceDestroyIOProcID(inputDeviceID, inputProcID)
      throw XCTSkip("Unable to start com.bd.linkshell.mic.input IOProc (status=\(startStatus))")
    }
    defer {
      AudioDeviceStop(inputDeviceID, inputProcID)
      AudioDeviceDestroyIOProcID(inputDeviceID, inputProcID)
    }

    let receiver = ScreenMicReceiver(manager: manager, outputEnabled: true)
    defer { receiver.stop() }
    receiver.setEnabled(true, autoSwitch: false)

    // Allow feeder IOProc to start on receiver's serial queue.
    Thread.sleep(forTimeInterval: 0.08)

    let frameSamples = ScreenAudioConstants.frameSamples
    let encoder = ScreenMicEncoder(preferOpus: true) { pkt in
      receiver.enqueue(pkt)
    }
    for frame in 0..<25 {
      let tone = (0..<frameSamples).map { idx -> Float in
        let phase = Float(frame * frameSamples + idx) * 2.0 * .pi * 440.0 / 48_000.0
        return sin(phase) * 0.5
      }
      encoder.append(samples: tone)
      Thread.sleep(forTimeInterval: 0.015)
    }
    Thread.sleep(forTimeInterval: 0.12)

    let captured = box.snapshot()
    XCTAssertGreaterThan(captured.count, 4800, "virtual mic input must deliver CoreAudio callbacks")
    // Measure over the active non-silent tail (skipping initial startup zeros).
    let active = captured.filter { abs($0) > 0.001 }
    XCTAssertGreaterThan(active.count, 2000, "virtual mic HAL loopback must deliver non-zero audio frames")
    var sumSq: Double = 0
    var maxAbs: Float = 0
    for s in active {
      sumSq += Double(s) * Double(s)
      maxAbs = max(maxAbs, abs(s))
    }
    let rms = sqrt(sumSq / Double(max(1, active.count)))
    XCTAssertGreaterThan(rms, 0.15, "HAL loopback RMS should exceed 0.15 (got \(rms))")
    XCTAssertGreaterThan(maxAbs, 0.25, "HAL loopback peak should exceed 0.25 (got \(maxAbs))")
  }
}
