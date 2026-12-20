package expo.modules.linkscreen

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress

class NativeTransportAndroidTest {

  @Test
  fun packReliableEncodesSevenByteAtomicClick() {
    val cmd = JSONObject()
      .put("t", "down")
      .put("b", "right")
      .put("n", 2)
      .put("m", JSONArray().put("cmd").put("shift"))
      .put("x", 0.5)
      .put("y", 1.0)
    val packed = NativeCompactInputAndroid.packReliable(cmd)
    assertEquals(1, packed.size)
    assertEquals(NativeInputKind.MOUSE_DOWN, packed[0].first)
    val bytes = packed[0].second
    assertEquals(7, bytes.size)
    assertEquals(2, bytes[0].toInt() and 0xFF) // right button
    assertEquals(2, bytes[1].toInt() and 0xFF) // double click
    assertEquals(NativeModFlags.CMD or NativeModFlags.SHIFT, bytes[2].toInt() and 0xFF)
    val xU16 = ((bytes[3].toInt() and 0xFF) shl 8) or (bytes[4].toInt() and 0xFF)
    val yU16 = ((bytes[5].toInt() and 0xFF) shl 8) or (bytes[6].toInt() and 0xFF)
    assertEquals(32768, xU16)
    assertEquals(65535, yU16)
  }

  @Test
  fun packReliableEncodesScrollPhysicalKeysAndUtf8TextChunks() {
    val scroll = JSONObject()
      .put("t", "scroll")
      .put("dx", -12.3)
      .put("dy", 45.6)
      .put("m", JSONArray().put("ctrl"))
      .put("c", true)
      .put("p", 2)
      .put("mp", 1)
    val sPacked = NativeCompactInputAndroid.packReliable(scroll)
    assertEquals(1, sPacked.size)
    assertEquals(NativeInputKind.SCROLL, sPacked[0].first)
    val sb = sPacked[0].second
    assertEquals(8, sb.size)
    val dxi = ((sb[0].toInt() shl 8) or (sb[1].toInt() and 0xFF)).toShort()
    val dyi = ((sb[2].toInt() shl 8) or (sb[3].toInt() and 0xFF)).toShort()
    assertEquals((-123).toShort(), dxi)
    assertEquals(456.toShort(), dyi)
    assertEquals(NativeModFlags.CTRL, sb[4].toInt() and 0xFF)
    assertEquals(1, sb[5].toInt() and 0xFF)
    assertEquals(2, sb[6].toInt() and 0xFF)
    assertEquals(1, sb[7].toInt() and 0xFF)

    val kd = NativeCompactInputAndroid.packReliable(JSONObject().put("t", "keydown").put("c", "KeyA").put("r", true))
    assertEquals(1, kd.size)
    assertEquals(NativeInputKind.KEY_DOWN, kd[0].first)
    assertArrayEquals(byteArrayOf(1, 'K'.code.toByte(), 'e'.code.toByte(), 'y'.code.toByte(), 'A'.code.toByte()), kd[0].second)

    // Multi-byte UTF-8 text (3-byte CJK + 4-byte emoji) > 768 bytes must split cleanly on codepoint boundaries.
    val longText = "你好世界🚀".repeat(120)
    val textFrames = NativeCompactInputAndroid.packReliable(JSONObject().put("t", "text").put("s", longText))
    assertTrue(textFrames.size >= 2)
    val reassembled = StringBuilder()
    for ((kind, chunk) in textFrames) {
      assertEquals(NativeInputKind.TEXT, kind)
      assertTrue(chunk.size in 1..768)
      reassembled.append(String(chunk, Charsets.UTF_8))
    }
    assertEquals(longText, reassembled.toString())
  }

  @Test
  fun inspectIceServersDistinguishesTurnAndExtractsChinaStun() {
    // Mixed Gateway TURN + STUN list
    val mixed = JSONArray()
      .put(JSONObject().put("urls", JSONArray().put("stun://turn-cn.itool.tech:3478").put("stun:stun.cloudflare.com")))
      .put(
        JSONObject()
          .put("urls", JSONArray().put("turn:turn-cn.itool.tech:3478?transport=udp").put("turn:turn-cn.itool.tech:3478?transport=tcp"))
          .put("username", "u1")
          .put("credential", "p1"),
      )
      .put(JSONObject().put("urls", "stun:TURN-CN.ITOOL.TECH:3478"))
    val res1 = NativeTransportAndroid.inspectIceServers(mixed)
    assertTrue(res1.hasTurnRelay)
    assertTrue(!res1.turnServersJson.isNullOrEmpty())
    assertEquals("turn-cn.itool.tech:3478,stun.cloudflare.com:3478", res1.stunServersCsv)

    // STUN-only (turn=0) + TCP-only / credential-less TURN must NOT trigger hasTurnRelay
    val stunOnly = JSONArray()
      .put(JSONObject().put("urls", JSONArray().put("stun:stun.cloudflare.com:3478")))
      .put(JSONObject().put("urls", "turn:example.com:3478?transport=tcp").put("username", "u").put("credential", "p"))
      .put(JSONObject().put("urls", "turns:example.com:5349").put("username", "u").put("credential", "p"))
      .put(JSONObject().put("urls", "turn:example.com:3478"))
    val res2 = NativeTransportAndroid.inspectIceServers(stunOnly)
    assertFalse(res2.hasTurnRelay)
    assertNull(res2.turnServersJson)
    assertEquals("stun.cloudflare.com:3478", res2.stunServersCsv)
  }

  @Test
  fun globalUnicastIpv6FilterAcceptsOnlyRoutable2000Slash3() {
    assertTrue(NativeTransportAndroid.isGlobalUnicastIpv6(InetAddress.getByName("240e:3b7:1234::1").address))
    assertTrue(NativeTransportAndroid.isGlobalUnicastIpv6(InetAddress.getByName("2606:4700:4700::1111").address))
    assertFalse(NativeTransportAndroid.isGlobalUnicastIpv6(InetAddress.getByName("::1").address))
    assertFalse(NativeTransportAndroid.isGlobalUnicastIpv6(InetAddress.getByName("fe80::1").address))
    assertFalse(NativeTransportAndroid.isGlobalUnicastIpv6(InetAddress.getByName("fc00::1").address))
    assertFalse(NativeTransportAndroid.isGlobalUnicastIpv6(InetAddress.getByName("fd7a:115c:a1e0::ab12").address))
    assertFalse(NativeTransportAndroid.isGlobalUnicastIpv6(InetAddress.getByName("2001:db8::1").address))
    assertFalse(NativeTransportAndroid.isGlobalUnicastIpv6(InetAddress.getByName("2001:0::1").address))
    assertFalse(NativeTransportAndroid.isGlobalUnicastIpv6(InetAddress.getByName("2002:c000:0201::1").address))
  }

  @Test
  fun annexBParserExtractsHevcVpsSpsPpsAndIdr() {
    val hevcAu = byteArrayOf(
      0, 0, 0, 1, 0x40, 0x01, 0x0C, // VPS (type 32)
      0, 0, 1, 0x42, 0x01, 0x03, // SPS (type 33, 3-byte start code)
      0, 0, 0, 1, 0x44, 0x01, 0xC0.toByte(), // PPS (type 34)
      0, 0, 0, 1, 0x26, 0x01, 0xAF.toByte(), 0x06, // IDR_W_RADL (type 19)
    )
    val nals = NativeVideoDecoderAndroid.parseAnnexBNals(hevcAu, NativeVideoCodec.HEVC)
    assertEquals(4, nals.size)
    assertEquals(32, nals[0].kind)
    assertEquals(33, nals[1].kind)
    assertEquals(34, nals[2].kind)
    assertEquals(19, nals[3].kind)
    assertTrue(NativeVideoDecoderAndroid.isKey(nals[3].kind, NativeVideoCodec.HEVC))
    assertTrue(NativeVideoDecoderAndroid.isPicture(nals[3].kind, NativeVideoCodec.HEVC))
  }

  @Test
  fun surfaceOutputRendersZeroSizeCodec2FramesButSkipsEmptyEosAndInvalidSurface() {
    // Codec2 hardware decoders routinely return info.size == 0 for valid Surface GraphicBuffers.
    assertTrue(NativeVideoDecoderAndroid.shouldRenderSurfaceOutput(bufferFlags = 0, bufferSize = 0, surfaceValid = true))
    assertTrue(NativeVideoDecoderAndroid.shouldRenderSurfaceOutput(bufferFlags = 0, bufferSize = 1024, surfaceValid = true))
    // Empty EOS marker (BUFFER_FLAG_END_OF_STREAM == 4) must not be rendered.
    assertFalse(NativeVideoDecoderAndroid.shouldRenderSurfaceOutput(bufferFlags = 4, bufferSize = 0, surfaceValid = true))
    // Non-empty EOS frame with valid surface still renders.
    assertTrue(NativeVideoDecoderAndroid.shouldRenderSurfaceOutput(bufferFlags = 4, bufferSize = 64, surfaceValid = true))
    // Invalid surface must never render.
    assertFalse(NativeVideoDecoderAndroid.shouldRenderSurfaceOutput(bufferFlags = 0, bufferSize = 0, surfaceValid = false))

    // KEY_MAX_INPUT_SIZE sizing clamps cleanly between 2 MiB (720p/1080p) and 8 MiB (5K).
    assertEquals(2 * 1024 * 1024, NativeVideoDecoderAndroid.computeMaxInputSize(1280, 720))
    assertEquals(2 * 1024 * 1024, NativeVideoDecoderAndroid.computeMaxInputSize(1920, 1080))
    assertEquals(2560 * 1440, NativeVideoDecoderAndroid.computeMaxInputSize(2560, 1440))
    assertEquals(3840 * 2160, NativeVideoDecoderAndroid.computeMaxInputSize(3840, 2160))
    assertEquals(8 * 1024 * 1024, NativeVideoDecoderAndroid.computeMaxInputSize(5120, 2880))
  }

  @Test
  fun audioReorderBufferHandlesWraparoundAndMinorUdpReorderingWithoutFlush() {
    assertEquals(1, ScreenAudioSpec.seqDiff(0, 65535))
    assertEquals(-1, ScreenAudioSpec.seqDiff(65535, 0))
    assertEquals(-1, ScreenAudioSpec.seqDiff(10, 11))
    assertEquals(2, ScreenAudioSpec.seqDiff(12, 10))
    assertEquals(-400, ScreenAudioSpec.seqDiff(100, 500))

    fun pkt(seq: Int) = ScreenAudioPacketData(
      codec = ScreenAudioSpec.CODEC_OPUS,
      seq = seq,
      timestampMs = seq.toLong() * 20L,
      payload = byteArrayOf(1, 2, 3),
    )

    val reorder = ScreenAudioReorderBuffer()
    // 65535 arrives in order -> plays immediately.
    val r0 = reorder.push(pkt(65535))
    assertEquals(listOf(65535), r0.ready.map { it.seq })
    assertFalse(r0.flushDecoder)

    // 1 arrives ahead of 0 (1-packet reorder across 16-bit wraparound) -> buffered, NO flush!
    val r1 = reorder.push(pkt(1))
    assertTrue(r1.ready.isEmpty())
    assertFalse(r1.flushDecoder)
    assertTrue(r1.needsDrainTimer)

    // 0 arrives next -> drains 0 then 1 in exact order, NO flush!
    val r2 = reorder.push(pkt(0))
    assertEquals(listOf(0, 1), r2.ready.map { it.seq })
    assertFalse(r2.flushDecoder)
    assertFalse(r2.needsDrainTimer)

    // Late duplicate 65535 is dropped cleanly without flushing or playing backwards.
    val rDup = reorder.push(pkt(65535))
    assertTrue(rDup.ready.isEmpty())
    assertFalse(rDup.flushDecoder)

    // Large stream jump (>300) resets buffer and requests decoder flush.
    val rJump = reorder.push(pkt(1000))
    assertEquals(listOf(1000), rJump.ready.map { it.seq })
    assertTrue(rJump.flushDecoder)
  }

  @Test
  fun inFlightLtrTrackerMatchesPtsAcrossMediaCodecPipelineLatency() {
    val tracker = InFlightLtrTracker()
    // Scenario 1: Frame 10 carries LTR token 7, MediaCodec has 1-frame latency so output arrives
    // during Frame 11 (ltrToken = 0). Token 7 must be acknowledged when pts=1000 renders!
    tracker.recordInput(ptsUs = 1_000L, frameId = 10, ltrToken = 7)
    tracker.recordInput(ptsUs = 17_000L, frameId = 11, ltrToken = 0)
    assertEquals(10 to 7, tracker.onOutputRendered(1_000L))
    assertNull(tracker.onOutputRendered(17_000L))

    // Scenario 2: Frame 20 (ltr=0), Frame 21 (ltr=9). Rendering Frame 20 must NOT prematurely ACK 9;
    // Frame 21's render later confirms 9.
    tracker.recordInput(ptsUs = 33_000L, frameId = 20, ltrToken = 0)
    tracker.recordInput(ptsUs = 49_000L, frameId = 21, ltrToken = 9)
    assertNull(tracker.onOutputRendered(33_000L))
    assertEquals(21 to 9, tracker.onOutputRendered(49_000L))

    // Scenario 3: Decoder skips Frame 30 (ltr=11) and renders Frame 31 (ltr=0) directly:
    // must NOT falsely acknowledge skipped Frame 30's LTR token.
    tracker.recordInput(ptsUs = 65_000L, frameId = 30, ltrToken = 11)
    tracker.recordInput(ptsUs = 81_000L, frameId = 31, ltrToken = 0)
    assertNull(tracker.onOutputRendered(81_000L))
  }
}
