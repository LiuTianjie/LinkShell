import XCTest
@testable import ScreenTiming

final class NativeScreenProtocolTests: XCTestCase {
  func testCompactInputMouseClick7ByteAnd3ByteRoundTrip() {
    let down7 = NativeCompactInput.pack(command: [
      "t": "down", "b": "left", "n": 2, "m": ["cmd", "shift"], "x": 0.25, "y": 0.75,
    ])
    XCTAssertEqual(down7?.kind, NativeInputKind.mouseDown.rawValue)
    XCTAssertEqual(down7?.payload.count, 7)

    let unpacked7 = NativeCompactInput.unpack(kind: down7!.kind, payload: down7!.payload, seq: 42, generation: 7)
    XCTAssertEqual(unpacked7?["t"] as? String, "down")
    XCTAssertEqual(unpacked7?["b"] as? String, "left")
    XCTAssertEqual(unpacked7?["n"] as? Int, 2)
    XCTAssertEqual(unpacked7?["m"] as? [String], ["cmd", "shift"])
    XCTAssertEqual(unpacked7?["i"] as? Int, 42)
    XCTAssertEqual(unpacked7?["screenGeneration"] as? Int, 7)
    XCTAssertEqual((unpacked7?["x"] as? Double) ?? -1, 0.25, accuracy: 0.0001)
    XCTAssertEqual((unpacked7?["y"] as? Double) ?? -1, 0.75, accuracy: 0.0001)

    let up3 = NativeCompactInput.pack(command: ["t": "up", "b": "right", "n": 1])
    XCTAssertEqual(up3?.kind, NativeInputKind.mouseUp.rawValue)
    XCTAssertEqual(up3?.payload.count, 3)
    let unpacked3 = NativeCompactInput.unpack(kind: up3!.kind, payload: up3!.payload, seq: 43, generation: 7)
    XCTAssertEqual(unpacked3?["b"] as? String, "right")
    XCTAssertNil(unpacked3?["x"])
  }

  func testCompactInputScrollSubPixelAndKeyTextChunking() {
    let scroll = NativeCompactInput.pack(command: [
      "t": "scroll", "dx": -12.3, "dy": 45.6, "m": ["alt", "ctrl"], "c": true, "p": 2, "mp": 1,
    ])
    XCTAssertEqual(scroll?.kind, NativeInputKind.scroll.rawValue)
    XCTAssertEqual(scroll?.payload.count, 8)
    let unpackedScroll = NativeCompactInput.unpack(kind: scroll!.kind, payload: scroll!.payload, seq: 5, generation: 1)
    XCTAssertEqual((unpackedScroll?["dx"] as? Double) ?? 0, -12.3, accuracy: 0.01)
    XCTAssertEqual((unpackedScroll?["dy"] as? Double) ?? 0, 45.6, accuracy: 0.01)
    XCTAssertEqual(unpackedScroll?["m"] as? [String], ["alt", "ctrl"])
    XCTAssertEqual(unpackedScroll?["c"] as? Bool, true)
    XCTAssertEqual(unpackedScroll?["p"] as? Int, 2)
    XCTAssertEqual(unpackedScroll?["mp"] as? Int, 1)

    // Multi-byte CJK + 4-byte emoji (> 768 UTF-8 bytes) splits cleanly along Unicode scalar boundaries.
    let longText = String(repeating: "你好🚀", count: 200) // 200 * 10 = 2000 UTF-8 bytes
    let packed = NativeCompactInput.packCommands(command: ["t": "text", "s": longText])
    XCTAssertGreaterThanOrEqual(packed.count, 3)
    var reassembled = ""
    for item in packed {
      XCTAssertEqual(item.kind, NativeInputKind.text.rawValue)
      XCTAssertLessThanOrEqual(item.payload.count, NativeCompactInput.maxTextChunkUTF8Bytes)
      let decoded = NativeCompactInput.unpack(kind: item.kind, payload: item.payload, seq: 1, generation: 1)
      reassembled += (decoded?["s"] as? String) ?? ""
    }
    XCTAssertEqual(reassembled, longText)
  }

  func testIceConfigSeparatesChinaStunFromAuthenticatedUdpTurn() {
    // Mixed Gateway TURN + China STUN + duplicate STUN + TCP-only TURN
    let mixed = NativeIceConfig.parse(from: [
      "relayKbps": 4500,
      "turnServers": [
        ["urls": ["stun://coturn.itool.tech:3478", "stun:stun.cloudflare.com:3478", "stun:COTURN.ITOOL.TECH:3478", "stun:tcp.only:3478?transport=tcp"]],
        ["urls": ["turn:coturn.itool.tech:3478?transport=udp", "turn:coturn.itool.tech:3478?transport=tcp"], "username": "u1", "credential": "p1"],
      ],
    ])
    XCTAssertTrue(mixed.hasTurnRelay)
    XCTAssertEqual(mixed.recommendedHandshakeTimeoutMs, 6000)
    XCTAssertEqual(mixed.turnMaxKbps, 4500)
    XCTAssertEqual(mixed.stunServersCsv, "coturn.itool.tech:3478,stun.cloudflare.com:3478")
    XCTAssertNotNil(mixed.turnServersJson)

    // STUN-only list (turn=0) must keep STUN CSV, NOT enable TURN or inflate timeout.
    let stunOnly = NativeIceConfig.parse(from: [
      "relayKbps": true, // boolean NSNumber must be ignored
      "turnServers": [
        ["urls": ["stun:coturn.itool.tech"]],
        ["urls": ["turns:relay.example.com:5349"], "username": "u", "credential": "p"],
        ["urls": ["turn:relay.example.com:3478?transport=tcp"], "username": "u", "credential": "p"],
        ["urls": ["turn:nocreds.example.com:3478"]],
      ],
    ])
    XCTAssertFalse(stunOnly.hasTurnRelay)
    XCTAssertEqual(stunOnly.recommendedHandshakeTimeoutMs, 2500)
    XCTAssertEqual(stunOnly.turnMaxKbps, 0)
    XCTAssertEqual(stunOnly.stunServersCsv, "coturn.itool.tech:3478")
    XCTAssertNil(stunOnly.turnServersJson)

    // Offer inherits config when turnServers is omitted on offer.
    let inherited = NativeIceConfig.parse(from: ["offer": "{}"], fallback: mixed)
    XCTAssertEqual(inherited, mixed)
  }

  func testCandidateFilterIPv4GlobalIPv6AndSLAACCap() {
    XCTAssertTrue(NativeCandidateFilter.isAllowedInterface("en0"))
    XCTAssertTrue(NativeCandidateFilter.isAllowedInterface("pdp_ip0"))
    XCTAssertTrue(NativeCandidateFilter.isAllowedInterface("utun3"))
    XCTAssertFalse(NativeCandidateFilter.isAllowedInterface("awdl0"))
    XCTAssertFalse(NativeCandidateFilter.isAllowedInterface("llw0"))
    XCTAssertFalse(NativeCandidateFilter.isAllowedInterface("lo0"))

    XCTAssertTrue(NativeCandidateFilter.isAllowedIPv4("192.168.1.42"))
    XCTAssertTrue(NativeCandidateFilter.isAllowedIPv4("100.88.12.34"))
    XCTAssertFalse(NativeCandidateFilter.isAllowedIPv4("127.0.0.1"))
    XCTAssertFalse(NativeCandidateFilter.isAllowedIPv4("169.254.10.2"))
    XCTAssertFalse(NativeCandidateFilter.isAllowedIPv4("198.18.0.1"))
    XCTAssertFalse(NativeCandidateFilter.isAllowedIPv4("224.0.0.251"))

    XCTAssertTrue(NativeCandidateFilter.isGlobalUnicastIPv6("240e:390:1234::1"))
    XCTAssertTrue(NativeCandidateFilter.isGlobalUnicastIPv6("2606:4700::1111%en0"))
    XCTAssertFalse(NativeCandidateFilter.isGlobalUnicastIPv6("::1"))
    XCTAssertFalse(NativeCandidateFilter.isGlobalUnicastIPv6("fe80::1%en0"))
    XCTAssertFalse(NativeCandidateFilter.isGlobalUnicastIPv6("fd7a:115c:a1e0::1234"))
    XCTAssertFalse(NativeCandidateFilter.isGlobalUnicastIPv6("fc00::1"))
    XCTAssertFalse(NativeCandidateFilter.isGlobalUnicastIPv6("ff02::1"))
    XCTAssertFalse(NativeCandidateFilter.isGlobalUnicastIPv6("2001:db8::1"))
    XCTAssertFalse(NativeCandidateFilter.isGlobalUnicastIPv6("2001:0::1"))
    XCTAssertFalse(NativeCandidateFilter.isGlobalUnicastIPv6("2001:2::1"))
    XCTAssertFalse(NativeCandidateFilter.isGlobalUnicastIPv6("2002:c000:201::1"))

    let selected = NativeCandidateFilter.selectCandidates(
      primaryV4: ["192.168.1.10"],
      secondaryV4: ["100.64.0.2"],
      primaryV6: ["240e::1", "240e::2", "240e::3"],
      secondaryV6: ["2409::1"]
    )
    XCTAssertEqual(selected, ["192.168.1.10", "100.64.0.2", "240e::1", "240e::2"])
  }

  func testEarlyCandidateQueueAndRelayPathTracker() {
    var queue = NativeRemoteCandidateQueue()
    XCTAssertFalse(queue.enqueue(""))
    XCTAssertFalse(queue.enqueue(String(repeating: "a", count: 2049)))
    for i in 0..<70 {
      let ok = queue.enqueue("{\"ip\":\"1.2.3.\(i)\",\"port\":1234}")
      XCTAssertEqual(ok, i < 64)
    }
    let drained = queue.drainAll()
    XCTAssertEqual(drained.count, 64)
    XCTAssertEqual(drained.first, "{\"ip\":\"1.2.3.0\",\"port\":1234}")
    XCTAssertEqual(drained.last, "{\"ip\":\"1.2.3.63\",\"port\":1234}")
    XCTAssertTrue(queue.drainAll().isEmpty)

    var tracker = NativePathRelayTracker()
    XCTAssertTrue(tracker.observe(relayed: false))
    XCTAssertFalse(tracker.observe(relayed: false))
    XCTAssertTrue(tracker.observe(relayed: true))
    XCTAssertFalse(tracker.observe(relayed: true))
    tracker.reset()
    XCTAssertTrue(tracker.observe(relayed: true))

    XCTAssertEqual(NativeScreenPath.resolve(isLan: true, isRelayed: false), .lan)
    XCTAssertEqual(NativeScreenPath.resolve(isLan: false, isRelayed: false), .direct)
    XCTAssertEqual(NativeScreenPath.resolve(isLan: true, isRelayed: true), .relay)
  }

  func testDecodeMailboxPreservesFrontKeyAnchorAndShedsOverflowDeltas() {
    func meta(id: UInt32, flags: UInt8 = 0) -> NativeFrameMeta {
      NativeFrameMeta(frameId: id, refFrameId: id > 1 ? id - 1 : 0, ltrToken: 0, capturedUs: 0, width: 1920, height: 1080, codec: .hevc, chroma: .yuv420, flags: flags, dirtyPct: 50)
    }

    var mailbox = NativeDecodeMailbox<UInt32>()
    // Enqueue 1 KEY + 23 deltas = 24 frames (exact cap, zero shed).
    let first = mailbox.enqueue(meta: meta(id: 1, flags: NativeFrameFlags.key), payload: 1, now: 10.0)
    XCTAssertTrue(first.shouldStartConsumer)
    XCTAssertNil(first.shedFrameId)
    for id in UInt32(2)...24 {
      let res = mailbox.enqueue(meta: meta(id: id), payload: id, now: 10.01)
      XCTAssertFalse(res.shouldStartConsumer)
      XCTAssertNil(res.shedFrameId)
    }
    XCTAssertEqual(mailbox.entries.count, 24)
    XCTAssertEqual(mailbox.shedCount, 0)

    // 25th delta overflows: must shed deltas while PRESERVING unread front KEY anchor (frameId 1)!
    let overflow = mailbox.enqueue(meta: meta(id: 25), payload: 25, now: 10.02)
    XCTAssertEqual(overflow.shedFrameId, 25)
    XCTAssertEqual(mailbox.shedCount, 1)
    XCTAssertEqual(mailbox.entries.map(\.meta.frameId), [1])
    XCTAssertFalse(mailbox.pendingRecovery)

    // Dequeue front KEY anchor cleanly.
    if case .frame(let entry, let resetBefore, let markRecoveryBefore) = mailbox.dequeueNext(now: 10.03) {
      XCTAssertEqual(entry.meta.frameId, 1)
      XCTAssertFalse(resetBefore)
      XCTAssertFalse(markRecoveryBefore)
    } else {
      XCTFail("Expected front KEY anchor")
    }

    // 300 ms Wi-Fi pause does NOT shed under 400 ms age guard; > 400 ms backlog sheds cleanly.
    _ = mailbox.enqueue(meta: meta(id: 30), payload: 30, now: 20.0)
    _ = mailbox.enqueue(meta: meta(id: 31), payload: 31, now: 20.01)
    if case .frame(let entry, _, _) = mailbox.dequeueNext(now: 20.30) {
      XCTAssertEqual(entry.meta.frameId, 30)
    } else {
      XCTFail("300 ms Wi-Fi pause must NOT trip the 400 ms stale-delta age guard")
    }
    _ = mailbox.enqueue(meta: meta(id: 32), payload: 32, now: 20.02)
    if case .staleShed(let frameId, _, let markRecovery) = mailbox.dequeueNext(now: 20.45) {
      XCTAssertEqual(frameId, 32)
      XCTAssertTrue(markRecovery)
    } else {
      XCTFail("Expected staleShed for >400ms delta backlog")
    }

    // New LTR refresh supersedes queued delta backlog, while preserving an unread front true IDR.
    _ = mailbox.enqueue(meta: meta(id: 40), payload: 40, now: 30.0)
    _ = mailbox.enqueue(meta: meta(id: 41, flags: NativeFrameFlags.ltrRefresh), payload: 41, now: 30.01)
    XCTAssertEqual(mailbox.entries.map(\.meta.frameId), [41])

    _ = mailbox.enqueue(meta: meta(id: 42, flags: NativeFrameFlags.key), payload: 42, now: 30.02)
    _ = mailbox.enqueue(meta: meta(id: 43), payload: 43, now: 30.03)
    _ = mailbox.enqueue(meta: meta(id: 44, flags: NativeFrameFlags.ltrRefresh), payload: 44, now: 30.04)
    XCTAssertEqual(mailbox.entries.map(\.meta.frameId), [42, 44])
  }

  func testDecodeMailboxDeltaOnlyOverflowEmitsMarkRecoveryInsteadOfDroppingIt() {
    func deltaMeta(id: UInt32) -> NativeFrameMeta {
      NativeFrameMeta(frameId: id, refFrameId: id - 1, ltrToken: 0, capturedUs: 0, width: 1920, height: 1080, codec: .hevc, chroma: .yuv420, flags: 0, dirtyPct: 20)
    }

    var mailbox = NativeDecodeMailbox<UInt32>()
    for id in UInt32(10)...33 {
      let res = mailbox.enqueue(meta: deltaMeta(id: id), payload: id, now: 50.0)
      XCTAssertNil(res.shedFrameId)
    }
    XCTAssertEqual(mailbox.entries.count, 24)

    // 25th delta with NO front anchor clears entries and sets pendingRecovery = true.
    let overflow = mailbox.enqueue(meta: deltaMeta(id: 34), payload: 34, now: 50.01)
    XCTAssertEqual(overflow.shedFrameId, 34)
    XCTAssertTrue(mailbox.entries.isEmpty)
    XCTAssertTrue(mailbox.pendingRecovery)

    // Next dequeue MUST emit .markRecovery (not .idle) so decoder.markNeedsRecovery() actually runs.
    if case .markRecovery = mailbox.dequeueNext(now: 50.02) {
      XCTAssertTrue(mailbox.consumerRunning)
      XCTAssertFalse(mailbox.pendingRecovery)
    } else {
      XCTFail("Expected .markRecovery when delta-only overflow emptied the queue")
    }

    // Subsequent empty dequeue transitions cleanly to .idle.
    if case .idle = mailbox.dequeueNext(now: 50.03) {
      XCTAssertFalse(mailbox.consumerRunning)
    } else {
      XCTFail("Expected .idle after .markRecovery drained")
    }
  }
}
