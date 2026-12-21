import AVFoundation
import XCTest
@testable import ScreenTiming

final class LiveCoreTests: XCTestCase {
  func testProtocolConstantsMatchWireContract() {
    XCTAssertEqual(NativeInputKind.liveBargeIn.rawValue, 10)
    XCTAssertEqual(LiveBargeInReason.touchOrMouse.rawValue, 0)
    XCTAssertEqual(LiveBargeInReason.keyboard.rawValue, 1)
    XCTAssertEqual(LiveBargeInReason.emergencyStop.rawValue, 2)
    XCTAssertEqual(LiveBargeInReason.speechEnd.rawValue, 3)
    XCTAssertEqual(LiveAudioChannel.desktop.rawValue, 0)
    XCTAssertEqual(LiveAudioChannel.virtualMic.rawValue, 1)
    XCTAssertEqual(LiveAudioChannel.liveAi.rawValue, 2)
    XCTAssertEqual(LiveAudioChannel.liveMic.rawValue, 3)
  }

  func testFloatSPSCRingWraparoundAndClear() {
    let ring = LiveFloatSPSCRing(capacityPow2: 1024)
    let block = (0..<600).map { Float($0) }
    var out = [Float](repeating: 0, count: 600)

    XCTAssertEqual(block.withUnsafeBufferPointer { ring.write($0.baseAddress!, count: $0.count) }, 600)
    XCTAssertEqual(ring.availableToRead, 600)
    XCTAssertEqual(ring.read(into: &out), 600)
    XCTAssertEqual(out[0], 0)
    XCTAssertEqual(out[599], 599)

    // Second write wraps across end of ring
    XCTAssertEqual(block.withUnsafeBufferPointer { ring.write($0.baseAddress!, count: $0.count) }, 600)
    XCTAssertEqual(ring.read(into: &out), 600)
    XCTAssertEqual(out[0], 0)
    XCTAssertEqual(out[599], 599)

    XCTAssertEqual(block.withUnsafeBufferPointer { ring.write($0.baseAddress!, count: $0.count) }, 600)
    ring.clear()
    XCTAssertEqual(ring.availableToRead, 0)
  }

  func testMicPreRollKeepsLatestSixFrames() {
    var preRoll = LiveMicPreRollBuffer(maxFrames: 6, frameSamples: 4)
    for frame in 1...8 {
      preRoll.push([Float(frame), Float(frame), Float(frame), Float(frame)])
    }
    let drained = preRoll.drain()
    XCTAssertEqual(drained.count, 24)
    XCTAssertEqual(drained.first, 3)
    XCTAssertEqual(drained.last, 8)
    XCTAssertTrue(preRoll.drain().isEmpty)
  }

  func testSpringConvergesAndSettles() {
    var spring = LiveSpring2D()
    spring.setTarget(x: 0.1, y: 0.2)
    XCTAssertTrue(spring.initialized)
    XCTAssertEqual(spring.x, 0.1, accuracy: 0.0001)

    spring.setTarget(x: 0.9, y: 0.8)
    var moving = true
    var steps = 0
    while moving && steps < 200 {
      moving = spring.step(dt: 1.0 / 120.0)
      steps += 1
    }
    XCTAssertFalse(moving)
    XCTAssertEqual(spring.x, 0.9, accuracy: 0.001)
    XCTAssertEqual(spring.y, 0.8, accuracy: 0.001)
  }

  func testOverlayModelEpochFilteringAndOptimisticDim() {
    var model = LiveOverlayModel()
    let applied = model.apply(message: [
      "t": "live.overlay",
      "epoch": 2,
      "seq": 1,
      "items": [
        ["k": "cursor", "x": 0.4, "y": 0.5, "s": "move", "label": "点击这里"],
        ["k": "box", "id": "b1", "r": [0.1, 0.2, 0.3, 0.1], "c": "accent", "ttl": 500],
      ],
    ], now: 10.0)
    XCTAssertTrue(applied)
    XCTAssertEqual(model.cursor?.x, 0.4)
    XCTAssertEqual(model.boxes.count, 1)

    // Reject stale epoch and duplicate seq
    XCTAssertFalse(model.apply(message: ["epoch": 1, "seq": 99, "items": []], now: 10.1))
    XCTAssertFalse(model.apply(message: ["epoch": 2, "seq": 1, "items": []], now: 10.1))

    // Optimistic dim clears items and advances epoch
    model.optimisticDim()
    XCTAssertTrue(model.dimmed)
    XCTAssertEqual(model.epoch, 3)
    XCTAssertFalse(model.hasAnyItems)
    XCTAssertFalse(model.apply(message: ["epoch": 2, "seq": 5, "items": [["k": "cursor", "x": 0.2, "y": 0.2]]], now: 10.2))
  }

  func testMicEncoderResetForSpeechEndDropsTrailingSamples() {
    let encoder = ScreenMicEncoder(preferOpus: false)
    var packets: [ScreenAudioPacket] = []
    encoder.onPacket = { data in
      if let pkt = ScreenAudioPacket.decode(data) { packets.append(pkt) }
    }
    encoder.append(monoSamples: [Float](repeating: 0.2, count: ScreenAudioConstants.frameSamples + 200))
    XCTAssertEqual(packets.count, 1)
    encoder.resetForSpeechEnd()
    // Less than 1 full frame after reset: proves trailing 200 samples were flushed
    encoder.append(monoSamples: [Float](repeating: 0.2, count: ScreenAudioConstants.frameSamples - 100))
    XCTAssertEqual(packets.count, 1)
    encoder.append(monoSamples: [Float](repeating: 0.2, count: 100))
    XCTAssertEqual(packets.count, 2)
    XCTAssertEqual(packets[1].seq, 1)
    XCTAssertGreaterThan(packets[1].timestampMs, packets[0].timestampMs)
  }

  func testFloatSPSCRingInt16AndInt32Normalization() {
    let ring = LiveFloatSPSCRing(capacityPow2: 1024)
    let int16Samples: [Int16] = [0, 16384, -16384, 32767]
    int16Samples.withUnsafeBufferPointer { ptr in
      XCTAssertEqual(ring.writeInt16(ptr.baseAddress!, count: ptr.count), 4)
    }
    var out = [Float](repeating: 0, count: 4)
    XCTAssertEqual(ring.read(into: &out), 4)
    XCTAssertEqual(out[0], 0.0, accuracy: 0.001)
    XCTAssertEqual(out[1], 0.5, accuracy: 0.001)
    XCTAssertEqual(out[2], -0.5, accuracy: 0.001)
    XCTAssertEqual(out[3], 1.0, accuracy: 0.001)

    let int32Samples: [Int32] = [0, 1_073_741_824, -1_073_741_824]
    int32Samples.withUnsafeBufferPointer { ptr in
      XCTAssertEqual(ring.writeInt32(ptr.baseAddress!, count: ptr.count), 3)
    }
    var out32 = [Float](repeating: 0, count: 3)
    XCTAssertEqual(ring.read(into: &out32), 3)
    XCTAssertEqual(out32[1], 0.5, accuracy: 0.001)
    XCTAssertEqual(out32[2], -0.5, accuracy: 0.001)
  }

  func testLiveAiPreRollGateOnlyPreRollsFreshUtteranceNotMidSentencePauses() {
    var gate = LiveAiPreRollGate(preRollPackets: 2, freshUtteranceGapSeconds: 0.35)
    let p1 = ScreenAudioPacket(codec: .opusMono, seq: 1, timestampMs: 20, payload: Data([1]))
    let p2 = ScreenAudioPacket(codec: .opusMono, seq: 2, timestampMs: 40, payload: Data([2]))
    let p3 = ScreenAudioPacket(codec: .opusMono, seq: 3, timestampMs: 60, payload: Data([3]))
    let p4 = ScreenAudioPacket(codec: .opusMono, seq: 4, timestampMs: 260, payload: Data([4]))
    let p5 = ScreenAudioPacket(codec: .opusMono, seq: 5, timestampMs: 760, payload: Data([5]))

    // Fresh utterance: buffers first packet, flushes both on second
    XCTAssertEqual(gate.enqueue(p1, activeQueuedBuffers: 0, now: 10.00), .startPreRollTimer)
    XCTAssertEqual(gate.enqueue(p2, activeQueuedBuffers: 0, now: 10.02), .play([p1, p2]))
    XCTAssertEqual(gate.enqueue(p3, activeQueuedBuffers: 1, now: 10.04), .play([p3]))

    // Brief 200ms mid-sentence pause even if activeQueuedBuffers briefly hits 0: must play IMMEDIATELY!
    XCTAssertEqual(gate.enqueue(p4, activeQueuedBuffers: 0, now: 10.24), .play([p4]))

    // Genuine 500ms idle gap before next utterance: re-enters pre-roll cleanly
    XCTAssertEqual(gate.enqueue(p5, activeQueuedBuffers: 0, now: 10.74), .startPreRollTimer)
    XCTAssertEqual(gate.flush(), [p5])
  }

  func testMicVADThresholdOverridePreventsEchoHangoverExtension() {
    var vad = ScreenMicVAD(threshold: 0.005, hangoverSeconds: 0.40)
    let echoSamples = [Float](repeating: 0.012, count: 480)
    let voiceSamples = [Float](repeating: 0.05, count: 480)

    // Residual speaker echo (~0.012 RMS) must NOT open gate or extend hangover when override=0.018
    let echoRes = echoSamples.withUnsafeBufferPointer {
      vad.evaluate(samples: $0, nowSeconds: 1.0, bypassGate: false, thresholdOverride: 0.018)
    }
    XCTAssertFalse(echoRes.transmit)

    // Immediately after AI finishes (override=nil), residual quiet frame must still NOT transmit
    let quietSamples = [Float](repeating: 0.001, count: 480)
    let afterRes = quietSamples.withUnsafeBufferPointer {
      vad.evaluate(samples: $0, nowSeconds: 1.05, bypassGate: false, thresholdOverride: nil)
    }
    XCTAssertFalse(afterRes.transmit)

    // Real user speech (~0.05 RMS) cleanly barges in even with override=0.018
    let bargeRes = voiceSamples.withUnsafeBufferPointer {
      vad.evaluate(samples: $0, nowSeconds: 1.10, bypassGate: false, thresholdOverride: 0.018)
    }
    XCTAssertTrue(bargeRes.transmit)
  }

  func testMicPreRollReconfiguresForHardwareSampleRate() {
    var preRoll = LiveMicPreRollBuffer(maxFrames: 6, frameSamples: 960, sampleRate: 48_000)
    preRoll.reconfigure(sampleRate: 24_000, durationSeconds: 0.12)
    XCTAssertEqual(preRoll.maxSamples, 2880)
    preRoll.push([Float](repeating: 0.5, count: 4000))
    XCTAssertEqual(preRoll.drain().count, 2880)
  }

  func testOverlayModelParsesPathHexAndFillOpacity() {
    var model = LiveOverlayModel()
    let applied = model.apply(message: [
      "t": "live.overlay",
      "epoch": 1,
      "seq": 1,
      "items": [
        [
          "k": "path",
          "id": "cat-body",
          "pts": [[0.2, 0.3], [0.5, 0.3], [0.5, 0.6]],
          "c": "warn",
          "hex": "#FF9500",
          "closed": true,
          "fill": true,
          "fillOpacity": 0.85,
          "w": 4.0,
        ],
      ],
    ], now: 1.0)
    XCTAssertTrue(applied)
    XCTAssertEqual(model.paths.count, 1)
    XCTAssertEqual(model.paths[0].hex, "#FF9500")
    XCTAssertEqual(model.paths[0].fillOpacity ?? -1, 0.85, accuracy: 0.001)
    XCTAssertNil(LiveOverlayPath.validatedHex("invalid"))
    XCTAssertNil(LiveOverlayPath.validatedHex("#12345"))
  }

  func testFarEndEchoEnvelopeFastAttackSmoothDecayAndLeadTime() {
    var env = LiveFarEndEchoEnvelope()
    XCTAssertEqual(env.level(at: 1.0), 0.0, accuracy: 0.0001)

    // Fast attack (~5 ms tau): single 20 ms loud AI syllable captures >95% of peak immediately.
    let attacked = env.record(rms: 0.25, now: 1.00)
    XCTAssertGreaterThan(attacked, 0.24)
    XCTAssertLessThanOrEqual(attacked, 0.25)

    // Smooth 140 ms room-reverb decay tail: after 1*tau (140 ms), level drops to ~1/e (~36.8%).
    let at140ms = env.level(at: 1.14)
    XCTAssertEqual(at140ms, attacked * Float(exp(-1.0)), accuracy: 0.002)

    // Quiet inter-syllable frame (0.002) does not collapse the decaying room-reverb tail prematurely.
    let quietMidDecay = env.record(rms: 0.002, now: 1.14)
    XCTAssertEqual(quietMidDecay, at140ms, accuracy: 0.001)

    // After 2*tau (280 ms), envelope decays to ~1/e^2 (~13.5%); after 1.5 s clamps cleanly to 0.
    XCTAssertEqual(env.level(at: 1.28), attacked * Float(exp(-2.0)), accuracy: 0.002)
    XCTAssertEqual(env.level(at: 2.50), 0.0, accuracy: 0.0001)

    // Scheduled playback lead holds peak until buffer reaches speaker, then decays normally.
    env.reset()
    let peak = env.record(rms: 0.20, now: 5.00, leadSeconds: 0.06)
    XCTAssertEqual(env.level(at: 5.04), peak, accuracy: 0.0001)
    XCTAssertEqual(env.level(at: 5.20), peak * Float(exp(-0.14 / 0.14)), accuracy: 0.002)

    // Barge-in flush resets envelope immediately.
    env.reset()
    XCTAssertEqual(env.level(at: 5.20), 0.0, accuracy: 0.0001)
  }

  func testFarEndEchoEnvelopeLoudspeakerVsHeadphoneAndVpioScaling() {
    var env = LiveFarEndEchoEnvelope()
    _ = env.record(rms: 0.30, now: 10.00)

    // Headphones / AirPods: zero echo boost even during loud AI peaks -> instant base-threshold barge-in.
    let headphoneThresh = env.adaptiveThreshold(
      now: 10.00,
      farEndActive: true,
      isLoudspeaker: false,
      vpioEnabled: true
    )
    XCTAssertEqual(headphoneThresh, ScreenMicVAD.defaultThreshold, accuracy: 0.0001)

    // Loudspeaker with hardware VPIO AEC: scales proportionally above old flat 0.018 on loud peaks.
    let speakerVpioThresh = env.adaptiveThreshold(
      now: 10.00,
      farEndActive: true,
      isLoudspeaker: true,
      vpioEnabled: true
    )
    XCTAssertGreaterThan(speakerVpioThresh, 0.04)
    XCTAssertLessThanOrEqual(speakerVpioThresh, LiveFarEndEchoEnvelope.defaultMaxVpioThreshold)

    // Loudspeaker without VPIO: scales substantially higher than VPIO, capped cleanly.
    let speakerNoVpioThresh = env.adaptiveThreshold(
      now: 10.00,
      farEndActive: true,
      isLoudspeaker: true,
      vpioEnabled: false
    )
    XCTAssertGreaterThan(speakerNoVpioThresh, speakerVpioThresh * 2.0)
    XCTAssertLessThanOrEqual(speakerNoVpioThresh, LiveFarEndEchoEnvelope.defaultMaxNonVpioThreshold)

    // Quiet AI frame on loudspeaker immediately drops to ~0.006 floor (not flat 0.018 / 0.045).
    env.reset()
    _ = env.record(rms: 0.01, now: 12.00)
    let quietSpeakerThresh = env.adaptiveThreshold(
      now: 12.00,
      farEndActive: true,
      isLoudspeaker: true,
      vpioEnabled: true
    )
    XCTAssertEqual(quietSpeakerThresh, LiveFarEndEchoEnvelope.defaultLoudspeakerFloor, accuracy: 0.0001)

    // Extreme peak clamps cleanly so close human speech can still barge in.
    env.reset()
    _ = env.record(rms: 1.0, now: 13.00)
    XCTAssertEqual(
      env.adaptiveThreshold(now: 13.00, farEndActive: true, isLoudspeaker: true, vpioEnabled: true),
      LiveFarEndEchoEnvelope.defaultMaxVpioThreshold,
      accuracy: 0.0001
    )
    XCTAssertEqual(
      env.adaptiveThreshold(now: 13.00, farEndActive: true, isLoudspeaker: true, vpioEnabled: false),
      LiveFarEndEchoEnvelope.defaultMaxNonVpioThreshold,
      accuracy: 0.0001
    )

    // Idle loudspeaker returns exact base threshold (0.005).
    env.reset()
    XCTAssertEqual(
      env.adaptiveThreshold(now: 14.00, farEndActive: false, isLoudspeaker: true, vpioEnabled: true),
      ScreenMicVAD.defaultThreshold,
      accuracy: 0.0001
    )
  }

  func testAdaptiveVADBargeInBetweenSyllablesWhileBlockingLoudLoudspeakerEcho() {
    var env = LiveFarEndEchoEnvelope()
    var vad = ScreenMicVAD(threshold: 0.005, hangoverSeconds: 0.40)

    // AI speaks a loud syllable (0.30 RMS) at t=1.00 on loudspeaker with VPIO.
    _ = env.record(rms: 0.30, now: 1.00)

    // Loudspeaker residual leak (0.025 RMS — would have leaked through old static 0.018!) is BLOCKED.
    let leakEcho = [Float](repeating: 0.025, count: 480)
    let echoRes = leakEcho.withUnsafeBufferPointer {
      vad.evaluate(
        samples: $0,
        nowSeconds: 1.00,
        bypassGate: false,
        farEndEnvelope: env,
        farEndActive: true,
        isLoudspeaker: true,
        vpioEnabled: true
      )
    }
    XCTAssertFalse(echoRes.transmit)
    XCTAssertGreaterThan(echoRes.effectiveThreshold, 0.04)

    // 280 ms silent pause between AI words while `farEndActive` is still true:
    // envelope decays so threshold drops near 0.006, letting soft human voice (0.012 RMS) barge in
    // on the very first frame (<50 ms)!
    let softHumanVoice = [Float](repeating: 0.012, count: 480)
    let bargeRes = softHumanVoice.withUnsafeBufferPointer {
      vad.evaluate(
        samples: $0,
        nowSeconds: 1.28,
        bypassGate: false,
        farEndEnvelope: env,
        farEndActive: true,
        isLoudspeaker: true,
        vpioEnabled: true
      )
    }
    XCTAssertTrue(bargeRes.transmit)
    XCTAssertLessThan(bargeRes.effectiveThreshold, 0.008)

    // AirPods / headphones: even during peak AI syllable at t=1.00, soft voice (0.008) barges in instantly.
    var headphoneVad = ScreenMicVAD(threshold: 0.005, hangoverSeconds: 0.40)
    let whisper = [Float](repeating: 0.008, count: 480)
    let hpRes = whisper.withUnsafeBufferPointer {
      headphoneVad.evaluate(
        samples: $0,
        nowSeconds: 1.00,
        bypassGate: false,
        farEndEnvelope: env,
        farEndActive: true,
        isLoudspeaker: false,
        vpioEnabled: true
      )
    }
    XCTAssertTrue(hpRes.transmit)
    XCTAssertEqual(hpRes.effectiveThreshold, 0.005, accuracy: 0.0001)
  }

  func testAudioEdgeSmootherFadeRampsAndConcealmentTailContinuity() throws {
    let rampCount = LiveAudioEdgeSmoother.rampSamples(sampleRate: 48_000, durationMs: 3.0)
    XCTAssertEqual(rampCount, 144)

    // Fade-in starts at exact 0.0, ramps monotonically through ~0.5 mid-ramp, leaves body untouched.
    var fadeIn = [Float](repeating: 0.8, count: 960)
    LiveAudioEdgeSmoother.applyFadeIn(&fadeIn, rampSamples: rampCount)
    XCTAssertEqual(fadeIn[0], 0.0, accuracy: 0.0001)
    XCTAssertEqual(fadeIn[rampCount / 2], 0.4, accuracy: 0.02)
    XCTAssertEqual(fadeIn[rampCount], 0.8, accuracy: 0.0001)
    for i in 1..<rampCount {
      XCTAssertGreaterThanOrEqual(fadeIn[i], fadeIn[i - 1])
    }

    // Fade-out leaves leading body untouched and ends at exact 0.0.
    var fadeOut = [Float](repeating: 0.8, count: 960)
    LiveAudioEdgeSmoother.applyFadeOut(&fadeOut, rampSamples: rampCount)
    XCTAssertEqual(fadeOut[0], 0.8, accuracy: 0.0001)
    XCTAssertEqual(fadeOut[960 - rampCount - 1], 0.8, accuracy: 0.0001)
    XCTAssertEqual(fadeOut[959], 0.0, accuracy: 0.0001)
    for i in (960 - rampCount)..<960 {
      XCTAssertLessThanOrEqual(fadeOut[i], fadeOut[i - 1])
    }

    // Mirrored cosine concealment tail continues seamlessly from previous waveform endpoint -> 0.0.
    let prevTail = (0..<480).map { i in
      Float(sin(2.0 * Double.pi * 440.0 * Double(i) / 48_000.0)) * 0.5
    }
    let plc = LiveAudioEdgeSmoother.makeConcealmentSamples(fromPreviousTail: prevTail, outputSamples: 480)
    XCTAssertEqual(plc.count, 480)
    XCTAssertEqual(plc.first ?? -99, prevTail.last ?? 99, accuracy: 0.0001)
    XCTAssertEqual(plc.last ?? -99, 0.0, accuracy: 0.0001)
    var maxStep: Float = 0
    for i in 1..<plc.count {
      maxStep = max(maxStep, abs(plc[i] - plc[i - 1]))
    }
    XCTAssertLessThan(maxStep, 0.04)

    // Short tail (< outputSamples) ping-pongs cleanly with zero step jump.
    let shortTail: [Float] = [0.1, 0.2, 0.3, 0.4]
    let shortPlc = LiveAudioEdgeSmoother.makeConcealmentSamples(fromPreviousTail: shortTail, outputSamples: 40)
    XCTAssertEqual(shortPlc.first ?? -99, 0.4, accuracy: 0.0001)
    XCTAssertEqual(shortPlc.last ?? -99, 0.0, accuracy: 0.0001)

    // AVAudioPCMBuffer stereo concealment + fade-in + RMS computation round-trip.
    let stereoFmt = try XCTUnwrap(AVAudioFormat(
      commonFormat: .pcmFormatFloat32,
      sampleRate: 48_000,
      channels: 2,
      interleaved: false
    ))
    let plcBuf = try XCTUnwrap(LiveAudioEdgeSmoother.makeConcealmentStereoBuffer(
      fromPreviousTail: prevTail,
      format: stereoFmt
    ))
    XCTAssertEqual(plcBuf.frameLength, 480)
    let ch = try XCTUnwrap(plcBuf.floatChannelData)
    XCTAssertEqual(ch[0][0], prevTail.last ?? 0, accuracy: 0.0001)
    XCTAssertEqual(ch[1][0], prevTail.last ?? 0, accuracy: 0.0001)
    XCTAssertEqual(ch[0][479], 0.0, accuracy: 0.0001)
    XCTAssertGreaterThan(LiveFarEndEchoEnvelope.computeRms(buffer: plcBuf), 0.05)

    // Stereo AVAudioPCMBuffer fade-in smooths both L and R channels.
    let recovered = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: stereoFmt, frameCapacity: 960))
    recovered.frameLength = 960
    let rCh = try XCTUnwrap(recovered.floatChannelData)
    for i in 0..<960 {
      rCh[0][i] = 0.6
      rCh[1][i] = -0.6
    }
    LiveAudioEdgeSmoother.applyFadeIn(buffer: recovered, durationMs: 3.0)
    XCTAssertEqual(rCh[0][0], 0.0, accuracy: 0.0001)
    XCTAssertEqual(rCh[1][0], 0.0, accuracy: 0.0001)
    XCTAssertEqual(rCh[0][144], 0.6, accuracy: 0.0001)
    XCTAssertEqual(rCh[1][144], -0.6, accuracy: 0.0001)
  }
}
