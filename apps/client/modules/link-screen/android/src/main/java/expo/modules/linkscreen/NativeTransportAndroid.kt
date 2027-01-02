package expo.modules.linkscreen

import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.NetworkInterface
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.math.roundToInt

internal enum class NativeTransportState(val raw: Int) {
  IDLE(0),
  CONNECTING(1),
  CONNECTED(2),
  DISCONNECTED(3),
  FAILED(4);

  companion object {
    fun fromRaw(raw: Int): NativeTransportState = entries.firstOrNull { it.raw == raw } ?: IDLE
  }
}

internal enum class NativeVideoCodec(val raw: Int, val label: String, val mimeType: String) {
  H264(1, "H264", "video/avc"),
  HEVC(2, "H265", "video/hevc");

  companion object {
    fun fromRaw(raw: Int): NativeVideoCodec = if (raw == HEVC.raw) HEVC else H264
  }
}

internal enum class NativeChromaMode(val raw: Int, val label: String) {
  YUV420(0, "4:2:0"),
  YUV444(1, "4:4:4");

  companion object {
    fun fromRaw(raw: Int): NativeChromaMode = if (raw == YUV444.raw) YUV444 else YUV420
  }
}

internal object NativeFrameFlags {
  const val KEY = 1 shl 0
  const val LTR_REFRESH = 1 shl 1
  const val LTR_MARK = 1 shl 2
  const val YUV444 = 1 shl 3
}

internal object NativeDecodeStatus {
  /** Hard decode error / cold start -> invalidates LTR DPB and forces a true IDR. */
  const val ERROR = 0
  /** Clean decode (or parameter sets stored) -> acknowledges frameId / ltrToken. */
  const val OK = 1
  /** Soft discontinuity (queue shed / refFrameId gap with intact DPB) -> LTR-preserving recovery. */
  const val DISCONTINUITY = 2
}

internal object NativeInputKind {
  const val MOUSE_DOWN = 1
  const val MOUSE_UP = 2
  const val SCROLL = 3
  const val KEY_PRESS = 4
  const val KEY_DOWN = 5
  const val KEY_UP = 6
  const val TEXT = 7
  const val RELEASE_ALL = 8
  const val JSON_COMPAT = 9
  const val LIVE_BARGE_IN = 10
}

internal object LiveBargeInReason {
  const val TOUCH_OR_MOUSE = 0
  const val KEYBOARD = 1
  const val EMERGENCY_STOP = 2
  const val SPEECH_END = 3
}

internal object LiveAudioChannel {
  const val DESKTOP = 0
  const val VIRTUAL_MIC = 1
  const val LIVE_AI = 2
  const val LIVE_MIC = 3
}

internal object NativePointerFlags {
  const val REPLACEABLE = 1 shl 0
  const val HAS_SCROLL = 1 shl 1
}

internal object NativeModFlags {
  const val CMD = 1 shl 0
  const val SHIFT = 1 shl 1
  const val ALT = 1 shl 2
  const val CTRL = 1 shl 3
}

internal data class NativeFrameMeta(
  val frameId: Int,
  val refFrameId: Int,
  val ltrToken: Int,
  val capturedUs: Long,
  val width: Int,
  val height: Int,
  val codec: NativeVideoCodec,
  val chroma: NativeChromaMode,
  val flags: Int,
  val dirtyPct: Int,
) {
  val isKey: Boolean get() = (flags and NativeFrameFlags.KEY) != 0
  val isLtrRefresh: Boolean get() = (flags and NativeFrameFlags.LTR_REFRESH) != 0
  val isLtrMark: Boolean get() = (flags and NativeFrameFlags.LTR_MARK) != 0
  val isYuv444: Boolean get() = chroma == NativeChromaMode.YUV444 || (flags and NativeFrameFlags.YUV444) != 0
}

internal data class NativeTransportConfig(
  val bindAddr: String = "0.0.0.0:0",
  val advertisedIps: List<String> = emptyList(),
  val stunServers: String? = null,
  val turnServersJson: String? = null,
  val turnMaxKbps: Int = 0,
  val initialBitrateBps: Int = 12_000_000,
  val minBitrateBps: Int = 300_000,
  val maxBitrateBps: Int = 45_000_000,
  val handshakeTimeoutMs: Int = 2500,
  val frameDeadlineMs: Int = 400,
  val supportsHevc: Boolean = true,
  val supportsYuv444: Boolean = false,
  val supportsLtr: Boolean = true,
)

internal data class NativeTransportStats(
  val state: NativeTransportState,
  val isLan: Boolean,
  val rttUs: Long,
  val minRttUs: Long,
  val owdExcessUs: Long,
  val targetBitrateBps: Long,
  val pacingBitrateBps: Long,
  val deliveredBitrateBps: Long,
  val fecOverheadPct: Long,
  val randomLossRate: Float,
  val congestionLossRate: Float,
  val packetsSent: Long,
  val packetsReceived: Long,
  val bytesSent: Long,
  val bytesReceived: Long,
  val framesSent: Long,
  val framesReceived: Long,
  val fecRecoveredShards: Long,
  val nackRetransmits: Long,
  val ltrRecoveries: Long,
  val keyframeRecoveries: Long,
  val replayRejects: Long,
  val authRejects: Long,
  val isRelayed: Boolean,
)

internal interface NativeTransportListener {
  fun onStateChanged(state: NativeTransportState, rttUs: Long, isLan: Boolean)
  fun onVideoFrame(meta: NativeFrameMeta, data: ByteArray)
  fun onCursorEvent(seq: Long, xNorm: Double, yNorm: Double, flags: Int)
  fun onAudioPacket(channel: Int, data: ByteArray)
  fun onControlMessage(data: ByteArray)
  fun onLocalCandidate(candidateJson: String)
}

/**
 * Compact binary input codec byte-for-byte compatible with macOS `NativeCompactInput` and
 * Windows `linkshell::native_core` (`PackClickPayload`, `ScaleScrollToI16`, `ChunkUtf8Text`).
 */
internal object NativeCompactInputAndroid {
  private const val MAX_TEXT_CHUNK_UTF8_BYTES = 768
  private const val MAX_KEY_CODE_UTF8_BYTES = 64
  private const val MAX_KEY_NAME_UTF8_BYTES = 32
  private const val MAX_JSON_COMPAT_BYTES = 850

  fun encodeNormalized(value: Double): Int {
    if (!value.isFinite()) return 0
    return (value.coerceIn(0.0, 1.0) * 65535.0).roundToInt().coerceIn(0, 65535)
  }

  fun decodeNormalized(rawU16: Int): Double = (rawU16 and 0xFFFF).toDouble() / 65535.0

  fun buttonCode(name: String): Int = when (name) {
    "left" -> 1
    "right" -> 2
    "middle" -> 3
    else -> 0
  }

  fun encodeModifiers(mods: JSONArray?): Int {
    if (mods == null) return 0
    var mask = 0
    for (i in 0 until mods.length()) {
      when (mods.optString(i)) {
        "cmd" -> mask = mask or NativeModFlags.CMD
        "shift" -> mask = mask or NativeModFlags.SHIFT
        "alt" -> mask = mask or NativeModFlags.ALT
        "ctrl" -> mask = mask or NativeModFlags.CTRL
      }
    }
    return mask
  }

  fun encodeScrollDelta(pixels: Double): Short {
    if (!pixels.isFinite()) return 0
    return (pixels * 10.0).roundToInt().coerceIn(-32767, 32767).toShort()
  }

  /**
   * Splits a UTF-8 string into byte arrays of at most [maxChunkBytes] bytes each without ever
   * cutting in the middle of a multi-byte UTF-8 sequence.
   */
  fun chunkUtf8Text(text: String, maxChunkBytes: Int = MAX_TEXT_CHUNK_UTF8_BYTES): List<ByteArray> {
    if (text.isEmpty() || maxChunkBytes <= 0) return emptyList()
    val utf8 = text.toByteArray(Charsets.UTF_8)
    if (utf8.size <= maxChunkBytes) return listOf(utf8)
    val chunks = ArrayList<ByteArray>((utf8.size + maxChunkBytes - 1) / maxChunkBytes)
    var pos = 0
    while (pos < utf8.size) {
      var end = minOf(utf8.size, pos + maxChunkBytes)
      if (end < utf8.size) {
        var safe = end
        // Back up off UTF-8 continuation bytes (10xxxxxx).
        while (safe > pos && (utf8[safe].toInt() and 0xC0) == 0x80) {
          safe -= 1
        }
        if (safe > pos) end = safe
      }
      chunks.add(utf8.copyOfRange(pos, end))
      pos = end
    }
    return chunks
  }

  /**
   * Packs a reliable input command JSON into one or more `(LsInputKind, payload)` binary frames.
   * Long `"text"` payloads are split across multiple 768-byte UTF-8-safe `LS_INPUT_TEXT` frames.
   */
  fun packReliable(command: JSONObject): List<Pair<Int, ByteArray>> {
    return when (val kind = command.optString("t")) {
      "down", "up" -> {
        val bCode = buttonCode(command.optString("b"))
        if (bCode == 0) return emptyList()
        val clicks = (ScreenSessionStateAndroid.jsonInt(command, "n") ?: 1).coerceIn(1, 3)
        val mods = encodeModifiers(command.optJSONArray("m"))
        val inputKind = if (kind == "down") NativeInputKind.MOUSE_DOWN else NativeInputKind.MOUSE_UP
        val x = command.optDouble("x", Double.NaN)
        val y = command.optDouble("y", Double.NaN)
        val payload = if (x.isFinite() && y.isFinite()) {
          val xu = encodeNormalized(x)
          val yu = encodeNormalized(y)
          byteArrayOf(
            bCode.toByte(),
            clicks.toByte(),
            mods.toByte(),
            ((xu ushr 8) and 0xFF).toByte(),
            (xu and 0xFF).toByte(),
            ((yu ushr 8) and 0xFF).toByte(),
            (yu and 0xFF).toByte(),
          )
        } else {
          byteArrayOf(bCode.toByte(), clicks.toByte(), mods.toByte())
        }
        listOf(inputKind to payload)
      }
      "scroll" -> {
        val dx = command.optDouble("dx", Double.NaN)
        val dy = command.optDouble("dy", Double.NaN)
        if (!dx.isFinite() || !dy.isFinite()) return emptyList()
        val dxi = encodeScrollDelta(dx).toInt()
        val dyi = encodeScrollDelta(dy).toInt()
        val mods = encodeModifiers(command.optJSONArray("m"))
        val continuous = if (command.optBoolean("c", false)) 1 else 0
        val phase = (ScreenSessionStateAndroid.jsonInt(command, "p") ?: 0).coerceIn(0, 255)
        val momentum = (ScreenSessionStateAndroid.jsonInt(command, "mp") ?: 0).coerceIn(0, 255)
        val payload = byteArrayOf(
          ((dxi ushr 8) and 0xFF).toByte(),
          (dxi and 0xFF).toByte(),
          ((dyi ushr 8) and 0xFF).toByte(),
          (dyi and 0xFF).toByte(),
          mods.toByte(),
          continuous.toByte(),
          phase.toByte(),
          momentum.toByte(),
        )
        listOf(NativeInputKind.SCROLL to payload)
      }
      "keydown", "keyup" -> {
        val code = command.optString("c")
        if (code.isEmpty()) return emptyList()
        val codeBytes = code.toByteArray(Charsets.UTF_8)
        if (codeBytes.isEmpty() || codeBytes.size > MAX_KEY_CODE_UTF8_BYTES) return emptyList()
        val repeated = if (command.optBoolean("r", false)) 1 else 0
        val payload = ByteArray(1 + codeBytes.size)
        payload[0] = repeated.toByte()
        System.arraycopy(codeBytes, 0, payload, 1, codeBytes.size)
        val inputKind = if (kind == "keydown") NativeInputKind.KEY_DOWN else NativeInputKind.KEY_UP
        listOf(inputKind to payload)
      }
      "key" -> {
        val key = command.optString("k")
        if (key.isEmpty()) return emptyList()
        val keyBytes = key.toByteArray(Charsets.UTF_8)
        if (keyBytes.isEmpty() || keyBytes.size > MAX_KEY_NAME_UTF8_BYTES) return emptyList()
        val mods = encodeModifiers(command.optJSONArray("m"))
        val payload = ByteArray(1 + keyBytes.size)
        payload[0] = mods.toByte()
        System.arraycopy(keyBytes, 0, payload, 1, keyBytes.size)
        listOf(NativeInputKind.KEY_PRESS to payload)
      }
      "text" -> {
        val text = command.optString("s")
        if (text.isEmpty()) return emptyList()
        chunkUtf8Text(text, MAX_TEXT_CHUNK_UTF8_BYTES).map { NativeInputKind.TEXT to it }
      }
      "releaseAll" -> listOf(NativeInputKind.RELEASE_ALL to ByteArray(0))
      "prompt" -> {
        val json = command.toString().toByteArray(Charsets.UTF_8)
        if (json.isEmpty() || json.size > MAX_JSON_COMPAT_BYTES) return emptyList()
        listOf(NativeInputKind.JSON_COMPAT to json)
      }
      else -> emptyList()
    }
  }
}

/**
 * Thread-safe JNI wrapper over `packages/transport-rs` (`liblinkshell_transport_jni.so`).
 *
 * Uses a `ReentrantReadWriteLock` so concurrent native calls take a shared read lock while
 * `close()` atomically swaps `nativePtr = 0L` under the write lock before releasing the lock
 * and calling `nativeDestroy(ptr)` (which joins the Rust I/O thread strictly before deleting
 * the JNI GlobalRef). This guarantees zero use-after-free and zero callback-thread deadlock.
 */
internal class NativeTransportAndroid private constructor(
  private val listener: NativeTransportListener,
) {
  companion object {
    private const val STATS_FIELD_COUNT = 24
    private const val MAX_CANDIDATE_IPS = 8
    private const val MAX_GLOBAL_IPV6_IPS = 2
    private val VIRTUAL_IFACE_PREFIXES = listOf(
      "lo",
      "dummy",
      "p2p",
      "ap",
      "bridge",
      "docker",
      "veth",
      "virbr",
      "vmnet",
      "sit",
      "ip6tnl",
      "gre",
    )

    private val libraryLoaded: Boolean by lazy {
      runCatching {
        System.loadLibrary("linkshell_transport_jni")
        true
      }.getOrDefault(false)
    }

    fun isAvailable(): Boolean = libraryLoaded

    fun createReceiver(
      config: NativeTransportConfig,
      listener: NativeTransportListener,
    ): NativeTransportAndroid? {
      if (!isAvailable()) return null
      val instance = NativeTransportAndroid(listener)
      if (!instance.open(config)) return null
      return instance
    }

    /**
     * Discovers reachable local LAN IPv4 and Global Unicast IPv6 (`2000::/3`, explicitly excluding
     * `fe80::/10`, `fc00::/7`, and Tailscale `fd7a:115c:a1e0::/48`) interface addresses for direct
     * UDP hole-punching and CGNAT bypass.
     */
    fun localCandidateIPs(): List<String> {
      data class RankedIp(val rank: Int, val ip: String)
      val ranked = ArrayList<RankedIp>()
      val seen = HashSet<String>()

      val interfaces = runCatching { NetworkInterface.getNetworkInterfaces() }.getOrNull()
        ?: return emptyList()

      while (interfaces.hasMoreElements()) {
        val iface = interfaces.nextElement() ?: continue
        val isUp = runCatching { iface.isUp && !iface.isLoopback }.getOrDefault(false)
        if (!isUp) continue
        val name = (iface.name ?: "").lowercase()
        if (VIRTUAL_IFACE_PREFIXES.any { name.startsWith(it) }) continue

        val isPrimaryLanIface = name.startsWith("wlan") || name.startsWith("eth") || name.startsWith("en")
        val isTunnelIface = name.startsWith("tun") || name.startsWith("wg") || name.startsWith("tailscale")

        val addrs = iface.inetAddresses
        while (addrs.hasMoreElements()) {
          val addr = addrs.nextElement() ?: continue
          when (addr) {
            is Inet4Address -> {
              val b = addr.address
              if (b.size != 4) continue
              val o0 = b[0].toInt() and 0xFF
              val o1 = b[1].toInt() and 0xFF
              // Skip unspecified, loopback, APIPA link-local, Clash/Surge Fake-IP, multicast/reserved.
              if (o0 == 0 || o0 == 127 || o0 >= 224) continue
              if (o0 == 169 && o1 == 254) continue
              if (o0 == 198 && (o1 == 18 || o1 == 19)) continue
              val ip = addr.hostAddress ?: continue
              if (!seen.add(ip)) continue
              val isRfc1918 = o0 == 10 || (o0 == 192 && o1 == 168) || (o0 == 172 && o1 in 16..31)
              val isCgnatOverlay = o0 == 100 && o1 in 64..127
              val rank = when {
                isTunnelIface || isCgnatOverlay -> 4
                isRfc1918 && isPrimaryLanIface -> 0
                isRfc1918 -> 1
                else -> 3
              }
              ranked.add(RankedIp(rank, ip))
            }
            is Inet6Address -> {
              val b = addr.address
              if (addr.isLoopbackAddress || addr.isAnyLocalAddress || addr.isLinkLocalAddress ||
                addr.isMulticastAddress || addr.isSiteLocalAddress
              ) {
                continue
              }
              if (!isGlobalUnicastIpv6(b)) continue
              val raw = addr.hostAddress ?: continue
              val ip = raw.substringBefore('%').lowercase()
              if (ip.isEmpty() || !seen.add(ip)) continue
              ranked.add(RankedIp(2, ip))
            }
          }
        }
      }

      val sorted = ranked.sortedWith(compareBy<RankedIp> { it.rank }.thenBy { it.ip })
      val out = ArrayList<String>(MAX_CANDIDATE_IPS)
      var v6Count = 0
      for (entry in sorted) {
        if (entry.ip.contains(':')) {
          if (v6Count >= MAX_GLOBAL_IPV6_IPS) continue
          v6Count += 1
        }
        out.add(entry.ip)
        if (out.size >= MAX_CANDIDATE_IPS) break
      }
      return out
    }

    /**
     * Returns true strictly for globally routable IPv6 unicast addresses (`2000::/3`), explicitly
     * excluding `fe80::/10`, `fc00::/7`, Tailscale `fd7a:115c:a1e0::/48`, Teredo (`2001:0::/32`),
     * documentation (`2001:db8::/32`), benchmarking (`2001:2::/48`), and 6to4 (`2002::/16`).
     */
    internal fun isGlobalUnicastIpv6(b: ByteArray): Boolean {
      if (b.size != 16) return false
      val b0 = b[0].toInt() and 0xFF
      val b1 = b[1].toInt() and 0xFF
      val s0 = (b0 shl 8) or b1
      val s1 = ((b[2].toInt() and 0xFF) shl 8) or (b[3].toInt() and 0xFF)
      val s2 = ((b[4].toInt() and 0xFF) shl 8) or (b[5].toInt() and 0xFF)
      if ((s0 and 0xFFC0) == 0xFE80) return false
      if ((b0 and 0xFE) == 0xFC) return false
      if (s0 == 0xFD7A && s1 == 0x115C && s2 == 0xA1E0) return false
      if ((b0 and 0xE0) != 0x20) return false
      if (s0 == 0x2001 && (s1 == 0x0000 || s1 == 0x0DB8 || (s1 == 0x0002 && s2 == 0x0000))) return false
      if (s0 == 0x2002) return false
      return true
    }

    internal data class IceServerInspection(
      val turnServersJson: String?,
      val hasTurnRelay: Boolean,
      val stunServersCsv: String?,
    )

    /**
     * Inspects a WebRTC-shaped `turnServers` JSON array (`[{ urls, username?, credential? }]`),
     * distinguishing authenticated UDP `turn:` relays (excluding `turns:` and `?transport=tcp`)
     * from STUN-only entries and extracting ordered, deduplicated UDP `stun:` servers (preserving
     * the gateway's China coturn STUN and custom `LINKSHELL_ICE_SERVERS`).
     */
    fun inspectIceServers(array: JSONArray?): IceServerInspection {
      if (array == null || array.length() == 0) {
        return IceServerInspection(turnServersJson = null, hasTurnRelay = false, stunServersCsv = null)
      }
      var hasTurnRelay = false
      val stunOrdered = ArrayList<String>()
      val stunSeen = HashSet<String>()

      for (i in 0 until array.length()) {
        val entry = array.optJSONObject(i) ?: continue
        val username = entry.optString("username").takeIf { entry.has("username") && !entry.isNull("username") }?.trim().orEmpty()
        val credential = entry.optString("credential").takeIf { entry.has("credential") && !entry.isNull("credential") }?.trim().orEmpty()
        val hasCreds = username.isNotEmpty() && credential.isNotEmpty()

        val urls = ArrayList<String>()
        val urlsArr = entry.optJSONArray("urls")
        if (urlsArr != null) {
          for (j in 0 until urlsArr.length()) {
            val u = urlsArr.optString(j).trim()
            if (u.isNotEmpty()) urls.add(u)
          }
        } else {
          entry.optString("urls").takeIf { entry.has("urls") && !entry.isNull("urls") }?.trim()?.takeIf { it.isNotEmpty() }?.let { urls.add(it) }
          entry.optString("url").takeIf { entry.has("url") && !entry.isNull("url") }?.trim()?.takeIf { it.isNotEmpty() }?.let { urls.add(it) }
        }

        for (rawUrl in urls) {
          val lower = rawUrl.lowercase()
          val isTcp = lower.contains("transport=tcp")
          if (lower.startsWith("turn:") && !isTcp && hasCreds) {
            hasTurnRelay = true
          } else if (lower.startsWith("stun:") && !isTcp) {
            val cleaned = rawUrl.substring(5).removePrefix("//").substringBefore('?').trim()
            val normalized = if (cleaned.isEmpty()) {
              ""
            } else if (cleaned.startsWith("[")) {
              if (cleaned.contains("]:")) cleaned else "$cleaned:3478"
            } else if (cleaned.contains(':')) {
              cleaned
            } else {
              "$cleaned:3478"
            }
            if (normalized.isNotEmpty() && stunSeen.add(normalized.lowercase())) {
              stunOrdered.add(normalized)
            }
          }
        }
      }

      return IceServerInspection(
        turnServersJson = if (hasTurnRelay) array.toString() else null,
        hasTurnRelay = hasTurnRelay,
        stunServersCsv = if (stunOrdered.isNotEmpty()) stunOrdered.joinToString(",") else null,
      )
    }
  }

  private val rwLock = ReentrantReadWriteLock()
  @Volatile private var nativePtr: Long = 0L

  private fun open(config: NativeTransportConfig): Boolean {
    val advertised = config.advertisedIps.joinToString(",").ifEmpty { null }
    val ptr = nativeCreateReceiver(
      bindAddr = config.bindAddr,
      advertisedIps = advertised,
      stunServers = config.stunServers,
      turnServersJson = config.turnServersJson?.takeIf { it.isNotEmpty() },
      turnMaxKbps = config.turnMaxKbps,
      initialBitrateBps = config.initialBitrateBps,
      minBitrateBps = config.minBitrateBps,
      maxBitrateBps = config.maxBitrateBps,
      handshakeTimeoutMs = config.handshakeTimeoutMs,
      frameDeadlineMs = config.frameDeadlineMs,
      supportsHevc = config.supportsHevc,
      supportsYuv444 = config.supportsYuv444,
      supportsLtr = config.supportsLtr,
    )
    if (ptr == 0L) return false
    rwLock.writeLock().lock()
    try {
      nativePtr = ptr
    } finally {
      rwLock.writeLock().unlock()
    }
    return true
  }

  val localPort: Int
    get() {
      rwLock.readLock().lock()
      try {
        val ptr = nativePtr
        if (ptr == 0L) return 0
        return nativeLocalPort(ptr)
      } finally {
        rwLock.readLock().unlock()
      }
    }

  fun connectOfferJson(offerJson: String): String? {
    val bytes = offerJson.toByteArray(Charsets.UTF_8)
    if (bytes.isEmpty()) return null
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return null
      val out = nativeConnectOfferJson(ptr, bytes) ?: return null
      return String(out, Charsets.UTF_8)
    } finally {
      rwLock.readLock().unlock()
    }
  }

  fun enableRelayFastStart(): Boolean {
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return false
      return nativeEnableRelayFastStart(ptr) == 0
    } finally {
      rwLock.readLock().unlock()
    }
  }

  fun reprobeDirect(): Boolean {
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return false
      return nativeReprobeDirect(ptr) == 0
    } finally {
      rwLock.readLock().unlock()
    }
  }

  fun addRemoteCandidateJson(candidateJson: String): Boolean {
    val bytes = candidateJson.toByteArray(Charsets.UTF_8)
    if (bytes.isEmpty()) return false
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return false
      return nativeAddRemoteCandidateJson(ptr, bytes) == 0
    } finally {
      rwLock.readLock().unlock()
    }
  }

  fun sendPointer(
    generation: Int,
    xNorm: Double,
    yNorm: Double,
    buttonsMask: Int = 0,
    modsMask: Int = 0,
    scrollDx: Short = 0,
    scrollDy: Short = 0,
    replaceable: Boolean = true,
  ): Boolean {
    val flags = (if (replaceable) NativePointerFlags.REPLACEABLE else 0) or
      (if (scrollDx.toInt() != 0 || scrollDy.toInt() != 0) NativePointerFlags.HAS_SCROLL else 0)
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return false
      return nativeSendPointer(
        ptr,
        generation,
        NativeCompactInputAndroid.encodeNormalized(xNorm),
        NativeCompactInputAndroid.encodeNormalized(yNorm),
        buttonsMask,
        modsMask,
        scrollDx,
        scrollDy,
        flags,
      ) == 0
    } finally {
      rwLock.readLock().unlock()
    }
  }

  fun sendInput(generation: Int, kind: Int, payload: ByteArray?): Boolean {
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return false
      return nativeSendInput(ptr, generation, kind, payload) == 0
    } finally {
      rwLock.readLock().unlock()
    }
  }

  @Volatile private var hasAudioChannelJni = true

  fun sendAudio(channel: Int, data: ByteArray): Boolean {
    if (data.isEmpty()) return false
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return false
      if (hasAudioChannelJni) {
        try {
          return nativeSendAudioChannel(ptr, channel, data) == 0
        } catch (_: UnsatisfiedLinkError) {
          hasAudioChannelJni = false
        }
      }
      return nativeSendAudio(ptr, channel != LiveAudioChannel.DESKTOP, data) == 0
    } finally {
      rwLock.readLock().unlock()
    }
  }

  fun sendAudio(isMic: Boolean, data: ByteArray): Boolean =
    sendAudio(if (isMic) LiveAudioChannel.VIRTUAL_MIC else LiveAudioChannel.DESKTOP, data)

  fun sendControl(data: ByteArray): Boolean {
    if (data.isEmpty()) return false
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return false
      return nativeSendControl(ptr, data) == 0
    } finally {
      rwLock.readLock().unlock()
    }
  }

  fun notifyFrameDecodedStatus(frameId: Int, ltrToken: Int, decodeOk: Int): Boolean {
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return false
      return nativeNotifyFrameDecodedStatus(ptr, frameId, ltrToken, decodeOk) == 0
    } finally {
      rwLock.readLock().unlock()
    }
  }

  fun resetRecovery(): Boolean {
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return false
      return nativeResetRecovery(ptr) == 0
    } finally {
      rwLock.readLock().unlock()
    }
  }

  fun getStats(): NativeTransportStats? {
    val fields = LongArray(STATS_FIELD_COUNT)
    val ok: Boolean
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return null
      ok = nativeGetStats(ptr, fields)
    } finally {
      rwLock.readLock().unlock()
    }
    if (!ok) return null
    return NativeTransportStats(
      state = NativeTransportState.fromRaw(fields[0].toInt()),
      isLan = fields[1] != 0L,
      rttUs = fields[2],
      minRttUs = fields[3],
      owdExcessUs = fields[4],
      targetBitrateBps = fields[5],
      pacingBitrateBps = fields[6],
      deliveredBitrateBps = fields[7],
      fecOverheadPct = fields[8],
      randomLossRate = Float.fromBits(fields[9].toInt()),
      congestionLossRate = Float.fromBits(fields[10].toInt()),
      packetsSent = fields[11],
      packetsReceived = fields[12],
      bytesSent = fields[13],
      bytesReceived = fields[14],
      framesSent = fields[15],
      framesReceived = fields[16],
      fecRecoveredShards = fields[17],
      nackRetransmits = fields[18],
      ltrRecoveries = fields[19],
      keyframeRecoveries = fields[20],
      replayRejects = fields[21],
      authRejects = fields[22],
      isRelayed = fields[23] != 0L,
    )
  }

  fun activePeerAddr(): String? {
    rwLock.readLock().lock()
    try {
      val ptr = nativePtr
      if (ptr == 0L) return null
      return nativeActivePeerAddr(ptr)
    } finally {
      rwLock.readLock().unlock()
    }
  }

  fun close() {
    val ptr: Long
    rwLock.writeLock().lock()
    try {
      ptr = nativePtr
      nativePtr = 0L
    } finally {
      rwLock.writeLock().unlock()
    }
    // Destroy outside rwLock so any in-flight Rust callback touching Kotlin cannot deadlock.
    if (ptr != 0L) {
      nativeDestroy(ptr)
    }
  }

  /* ── JNI Callback Targets (invoked from Rust LinkShellTransportIO thread) ─ */

  @Suppress("unused")
  private fun onNativeStateChanged(stateRaw: Int, rttUs: Int, isLan: Boolean) {
    listener.onStateChanged(
      NativeTransportState.fromRaw(stateRaw),
      rttUs.toLong() and 0xFFFFFFFFL,
      isLan,
    )
  }

  @Suppress("unused")
  private fun onNativeVideoFrame(
    frameId: Int,
    refFrameId: Int,
    ltrToken: Int,
    capturedUs: Long,
    width: Int,
    height: Int,
    codec: Int,
    chroma: Int,
    flags: Int,
    dirtyPct: Int,
    data: ByteArray,
  ) {
    val meta = NativeFrameMeta(
      frameId = frameId,
      refFrameId = refFrameId,
      ltrToken = ltrToken,
      capturedUs = capturedUs,
      width = width and 0xFFFF,
      height = height and 0xFFFF,
      codec = NativeVideoCodec.fromRaw(codec),
      chroma = NativeChromaMode.fromRaw(chroma),
      flags = flags and 0xFF,
      dirtyPct = dirtyPct and 0xFF,
    )
    listener.onVideoFrame(meta, data)
  }

  @Suppress("unused")
  private fun onNativeCursorEvent(seq: Int, xU16: Int, yU16: Int, flags: Int) {
    listener.onCursorEvent(
      seq.toLong() and 0xFFFFFFFFL,
      NativeCompactInputAndroid.decodeNormalized(xU16),
      NativeCompactInputAndroid.decodeNormalized(yU16),
      flags and 0xFF,
    )
  }

  @Suppress("unused")
  private fun onNativeAudioChannelPacket(channel: Int, data: ByteArray) {
    listener.onAudioPacket(channel, data)
  }

  @Suppress("unused")
  private fun onNativeAudioPacket(isMic: Boolean, data: ByteArray) {
    listener.onAudioPacket(if (isMic) LiveAudioChannel.VIRTUAL_MIC else LiveAudioChannel.DESKTOP, data)
  }

  @Suppress("unused")
  private fun onNativeControlMessage(data: ByteArray) {
    listener.onControlMessage(data)
  }

  @Suppress("unused")
  private fun onNativeLocalCandidate(jsonUtf8: ByteArray) {
    val json = String(jsonUtf8, Charsets.UTF_8)
    if (json.isNotEmpty()) {
      listener.onLocalCandidate(json)
    }
  }

  /* ── JNI External Declarations ─────────────────────────────────────────── */

  private external fun nativeCreateReceiver(
    bindAddr: String,
    advertisedIps: String?,
    stunServers: String?,
    turnServersJson: String?,
    turnMaxKbps: Int,
    initialBitrateBps: Int,
    minBitrateBps: Int,
    maxBitrateBps: Int,
    handshakeTimeoutMs: Int,
    frameDeadlineMs: Int,
    supportsHevc: Boolean,
    supportsYuv444: Boolean,
    supportsLtr: Boolean,
  ): Long

  private external fun nativeConnectOfferJson(ptr: Long, offerJsonUtf8: ByteArray): ByteArray?
  private external fun nativeEnableRelayFastStart(ptr: Long): Int
  private external fun nativeReprobeDirect(ptr: Long): Int
  private external fun nativeAddRemoteCandidateJson(ptr: Long, candidateJsonUtf8: ByteArray): Int
  private external fun nativeSendPointer(
    ptr: Long,
    generation: Int,
    xU16: Int,
    yU16: Int,
    buttonsMask: Int,
    modsMask: Int,
    scrollDx: Short,
    scrollDy: Short,
    flags: Int,
  ): Int
  private external fun nativeSendInput(ptr: Long, generation: Int, kind: Int, payload: ByteArray?): Int
  private external fun nativeSendAudio(ptr: Long, isMic: Boolean, data: ByteArray): Int
  private external fun nativeSendAudioChannel(ptr: Long, channel: Int, data: ByteArray): Int
  private external fun nativeSendControl(ptr: Long, data: ByteArray): Int
  private external fun nativeNotifyFrameDecodedStatus(ptr: Long, frameId: Int, ltrToken: Int, decodeOk: Int): Int
  private external fun nativeResetRecovery(ptr: Long): Int
  private external fun nativeGetStats(ptr: Long, outFields: LongArray): Boolean
  private external fun nativeActivePeerAddr(ptr: Long): String?
  private external fun nativeLocalPort(ptr: Long): Int
  private external fun nativeDestroy(ptr: Long)
}
