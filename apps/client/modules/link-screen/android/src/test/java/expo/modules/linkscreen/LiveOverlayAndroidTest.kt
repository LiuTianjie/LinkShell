package expo.modules.linkscreen

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveOverlayAndroidTest {
  @Test
  fun parseScreenAudioPacketAcceptsMonoAndStereoCodecs() {
    fun build(codec: Int, payload: ByteArray): ByteArray {
      val out = ByteArray(ScreenAudioSpec.HEADER_BYTES + payload.size)
      out[0] = ScreenAudioSpec.VERSION.toByte()
      out[1] = codec.toByte()
      out[2] = 0
      out[3] = 7
      payload.copyInto(out, ScreenAudioSpec.HEADER_BYTES)
      return out
    }
    val monoPcm = parseScreenAudioPacket(build(ScreenAudioSpec.CODEC_PCM16_MONO, ByteArray(1920)))
    assertEquals(ScreenAudioSpec.CODEC_PCM16_MONO, monoPcm?.codec)
    val monoOpus = parseScreenAudioPacket(build(ScreenAudioSpec.CODEC_OPUS_MONO, ByteArray(48)))
    assertEquals(ScreenAudioSpec.CODEC_OPUS_MONO, monoOpus?.codec)
    assertEquals(7, monoOpus?.seq)
  }

  @Test
  fun stereoPcmRingMixesAndClearsCleanly() {
    val ring = StereoPcmRing(1024)
    val mono = ByteArray(4)
    // 1000 LE, -1000 LE
    mono[0] = (1000 and 0xFF).toByte()
    mono[1] = ((1000 ushr 8) and 0xFF).toByte()
    val neg = (-1000).toShort().toInt()
    mono[2] = (neg and 0xFF).toByte()
    mono[3] = ((neg ushr 8) and 0xFF).toByte()
    ring.writeMonoBytesAsStereo(mono)
    assertEquals(4, ring.available())
    val dst = ShortArray(4)
    assertEquals(4, ring.readInto(dst, 4))
    assertEquals(1000.toShort(), dst[0])
    assertEquals(1000.toShort(), dst[1])
    assertEquals((-1000).toShort(), dst[2])
    assertEquals((-1000).toShort(), dst[3])
    ring.writeMonoBytesAsStereo(mono)
    ring.clear()
    assertEquals(0, ring.available())
  }

  @Test
  fun springConvergesAndModelRejectsStaleEpochs() {
    val spring = LiveSpring2DAndroid()
    spring.setTarget(0.1, 0.2)
    spring.setTarget(0.8, 0.7)
    var moving = true
    var steps = 0
    while (moving && steps < 200) {
      moving = spring.step(1.0 / 120.0)
      steps += 1
    }
    assertFalse(moving)
    assertEquals(0.8, spring.x, 0.002)
    assertEquals(0.7, spring.y, 0.002)

    val model = LiveOverlayModelAndroid()
    val msg = JSONObject()
      .put("t", "live.overlay")
      .put("epoch", 3)
      .put("seq", 1)
      .put(
        "items",
        JSONArray().put(JSONObject().put("k", "cursor").put("x", 0.3).put("y", 0.4).put("s", "move")),
      )
    assertTrue(model.apply(msg, 1000L))
    assertEquals(0.3, model.cursor?.x ?: -1.0, 0.0001)
    assertFalse(model.apply(JSONObject().put("epoch", 2).put("seq", 99).put("items", JSONArray()), 1010L))
    assertFalse(model.apply(JSONObject().put("epoch", 3).put("seq", 1).put("items", JSONArray()), 1010L))
    model.optimisticDim()
    assertTrue(model.dimmed)
    assertEquals(4, model.epoch)
    assertFalse(model.hasAnyItems())
  }

  @Test
  fun overlayModelParsesPathHexFillOpacityAndPrunesExpiry() {
    val model = LiveOverlayModelAndroid()
    val pts = JSONArray()
      .put(JSONArray().put(0.2).put(0.3))
      .put(JSONArray().put(0.6).put(0.3))
      .put(JSONArray().put(0.6).put(0.7))
    val pathItem = JSONObject()
      .put("k", "path")
      .put("id", "cat")
      .put("pts", pts)
      .put("c", "warn")
      .put("hex", "#FF9500")
      .put("closed", true)
      .put("fill", true)
      .put("fillOpacity", 0.85)
      .put("w", 4.0)
      .put("ttl", 1000L)
    val msg = JSONObject()
      .put("t", "live.overlay")
      .put("epoch", 1)
      .put("seq", 1)
      .put("items", JSONArray().put(pathItem))
    assertTrue(model.apply(msg, 1000L))
    assertEquals(1, model.paths.size)
    assertEquals("#FF9500", model.paths[0].hex)
    assertEquals(0.85f, model.paths[0].fillOpacity ?: -1f, 0.001f)
    assertFalse(model.pruneExpired(1500L))
    assertTrue(model.pruneExpired(2000L))
    assertEquals(0, model.paths.size)
  }
}
