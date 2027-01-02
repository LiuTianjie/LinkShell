package expo.modules.linkscreen

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.view.Surface
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.round

internal sealed class ScreenConfigurationAction {
  object Ignored : ScreenConfigurationAction()
  data class Send(val payload: JSONObject) : ScreenConfigurationAction()
  data class AlreadyApplied(val configured: JSONObject) : ScreenConfigurationAction()
}

internal class ScreenSessionStateAndroid {
  private data class AppliedTarget(
    val display: Int,
    val width: Int?,
    val maxFps: Int?,
    val paused: Boolean,
  )

  var active: Boolean = true
    private set
  var supportsConfiguration: Boolean = false
    private set
  var supportsPause: Boolean = false
    private set
  var latestRequestId: Int? = null
    private set
  private var awaitingConfiguration = false
  private var needsConfiguration = false
  private var requestedPaused = false
  private var requestedDisplay: Int? = null
  private var generation: Int? = null
  private var initialApplied: AppliedTarget? = null

  val currentGeneration: Int?
    get() = generation

  val allowsInput: Boolean
    get() = active && !awaitingConfiguration && (!supportsConfiguration || generation != null)

  fun acceptsInput(message: JSONObject): Boolean {
    return allowsInput && (!supportsConfiguration || jsonInt(message, "screenGeneration") == generation)
  }

  fun setActive(value: Boolean) {
    if (active == value) return
    active = value
    if (supportsConfiguration) {
      awaitingConfiguration = true
      initialApplied = null
      if (!value) needsConfiguration = true
    }
  }

  fun receive(session: JSONObject) {
    when (session.optString("t")) {
      "capabilities" -> {
        if (jsonInt(session, "version") != 1) return
        supportsConfiguration = jsonBool(session, "configure") == true
        supportsPause = supportsConfiguration && jsonBool(session, "pause") == true
        if (!supportsConfiguration) {
          generation = null
          initialApplied = null
          return
        }
        // New hosts advertise the initial stream target + input generation in `capabilities` so
        // Android adopts them immediately and skips the redundant startup `screen.configure` RTT.
        if (needsConfiguration || awaitingConfiguration || latestRequestId != null) return
        val gen = jsonInt(session, "generation") ?: return
        if (gen < 0) return
        val display = jsonInt(session, "display") ?: return
        if (display < 0) return
        val paused = jsonBool(session, "paused") ?: return
        val width = normalizedWidth(session.opt("width"))
        val maxFps = jsonInt(session, "maxFps")?.takeIf { it in listOf(30, 60, 120) }
        generation = gen
        awaitingConfiguration = paused || !active
        initialApplied = AppliedTarget(display = display, width = width, maxFps = maxFps, paused = paused)
      }
      "configured" -> {
        if (needsConfiguration) return
        val requestId = jsonInt(session, "requestId") ?: return
        if (requestId != latestRequestId) return
        val display = jsonInt(session, "display") ?: return
        if (display != requestedDisplay) return
        val gen = jsonInt(session, "generation") ?: return
        if (gen < 0) return
        val paused = jsonBool(session, "paused") ?: return
        if (paused != requestedPaused) return
        generation = gen
        initialApplied = null
        awaitingConfiguration = paused || !active
      }
    }
  }

  fun prepareConfiguration(message: JSONObject, maxFps: Int): ScreenConfigurationAction {
    if (message.optString("t") != "screen.configure") return ScreenConfigurationAction.Ignored
    val requestId = jsonInt(message, "requestId") ?: return ScreenConfigurationAction.Ignored
    if (requestId < 0 || requestId <= (latestRequestId ?: -1)) return ScreenConfigurationAction.Ignored
    val display = jsonInt(message, "display") ?: return ScreenConfigurationAction.Ignored
    if (display < 0) return ScreenConfigurationAction.Ignored
    val paused = jsonBool(message, "paused") ?: return ScreenConfigurationAction.Ignored

    val rawWidth = message.opt("width")
    val normalizedWidth = normalizedWidth(rawWidth) ?: return ScreenConfigurationAction.Ignored
    val widthValue: Any = if (rawWidth == "native") "native" else normalizedWidth

    val requestedFps = if (!message.has("maxFps") || message.isNull("maxFps")) {
      maxFps
    } else {
      jsonInt(message, "maxFps") ?: return ScreenConfigurationAction.Ignored
    }
    if (requestedFps !in listOf(30, 60, 120) || maxFps !in listOf(30, 60, 120)) return ScreenConfigurationAction.Ignored
    val effectiveFps = minOf(requestedFps, maxFps)

    val gen = generation
    val applied = initialApplied
    if (
      supportsConfiguration &&
      latestRequestId == null &&
      !needsConfiguration &&
      active &&
      !paused &&
      gen != null &&
      applied != null &&
      applied.display == display &&
      applied.paused == paused &&
      applied.width == normalizedWidth &&
      (applied.maxFps == null || applied.maxFps == effectiveFps)
    ) {
      latestRequestId = requestId
      requestedPaused = paused
      requestedDisplay = display
      awaitingConfiguration = false
      initialApplied = null
      return ScreenConfigurationAction.AlreadyApplied(
        JSONObject().apply {
          put("t", "configured")
          put("requestId", requestId)
          put("display", display)
          put("width", normalizedWidth)
          put("maxFps", effectiveFps)
          put("paused", false)
          put("generation", gen)
        },
      )
    }

    latestRequestId = requestId
    requestedPaused = paused
    requestedDisplay = display
    awaitingConfiguration = true
    needsConfiguration = false
    initialApplied = null

    return ScreenConfigurationAction.Send(
      JSONObject().apply {
        put("t", "screen.configure")
        put("requestId", requestId)
        put("display", display)
        put("width", widthValue)
        put("maxFps", effectiveFps)
        put("paused", requestedPaused)
      },
    )
  }

  fun configuration(message: JSONObject, maxFps: Int): JSONObject? {
    return (prepareConfiguration(message, maxFps) as? ScreenConfigurationAction.Send)?.payload
  }

  companion object {
    private const val NATIVE_WIDTH_PIXELS = 3840

    fun normalizedWidth(raw: Any?): Int? {
      return when (raw) {
        "native" -> NATIVE_WIDTH_PIXELS
        is Boolean -> null
        is Number -> {
          val d = raw.toDouble()
          if (!d.isFinite() || d % 1.0 != 0.0) return null
          val v = d.toInt()
          v.takeIf { it in 640..NATIVE_WIDTH_PIXELS }
        }
        is String -> raw.toIntOrNull()?.takeIf { it in 640..NATIVE_WIDTH_PIXELS }
        else -> null
      }
    }

    fun jsonInt(obj: JSONObject, key: String): Int? {
      if (!obj.has(key) || obj.isNull(key)) return null
      val value = obj.opt(key)
      if (value is Boolean || value !is Number) return null
      val d = value.toDouble()
      if (!d.isFinite() || d % 1.0 != 0.0 || abs(d) > 9_007_199_254_740_991.0) return null
      return d.toInt()
    }

    fun jsonBool(obj: JSONObject, key: String): Boolean? {
      if (!obj.has(key) || obj.isNull(key)) return null
      return obj.opt(key) as? Boolean
    }
  }
}

/**
 * Owns WebSocket signaling (`?video=1&transport=native&turn=1&...`), Rust encrypted UDP transport
 * (`NativeTransportAndroid` with Dual-STUN/Global-IPv6/RFC5766-TURN + trickle `native.candidate`
 * + `native.path`), zero-copy `MediaCodec` video decoding (`NativeVideoDecoderAndroid`), compact
 * binary input, and full-duplex audio/mic streaming (`ScreenAudioPlayerAndroid` +
 * `ScreenMicCapturerAndroid`) with zero WebRTC dependencies.
 */
internal class ScreenConnectionAndroid private constructor(
  private val appContext: Context,
  private val wsUrl: String,
  private var maxFps: Int,
  private val diagnosticsEnabled: Boolean,
  initialAudio: Boolean,
) : NativeTransportListener {

  companion object {
    private const val PATIENCE_SECONDS = 25L
    private const val MAX_QUEUED_CANDIDATES = 64
    private const val MAX_CANDIDATE_JSON_BYTES = 8_192
    private const val MAX_CONTROL_JSON_BYTES = 256_000
    private const val SCROLL_COALESCE_MS = 4L
    private const val CURSOR_ECHO_SUPPRESS_MS = 250L
    private const val MIC_ACTIVITY_THROTTLE_MS = 15_000L
    private const val HANDSHAKE_TIMEOUT_DIRECT_MS = 2_500
    private const val HANDSHAKE_TIMEOUT_TURN_MS = 6_000
    private val STRIPPED_QUERY_KEYS = setOf(
      "video",
      "transport",
      "maxFps",
      "diagnostics",
      "codec",
      "chroma",
      "turn",
      "audio",
    )

    private val sharedHttpClient: OkHttpClient by lazy {
      OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    }

    fun create(
      context: Context,
      url: String,
      maxFps: Int,
      audio: Boolean = false,
    ): ScreenConnectionAndroid? {
      val parsed = runCatching { Uri.parse(url) }.getOrNull() ?: return null
      if (parsed.scheme != "http" || parsed.host != "127.0.0.1" || parsed.port <= 0) return null

      val diagnostics = parsed.getQueryParameter("diagnostics") == "1"
      val builder = Uri.Builder()
        .scheme("ws")
        .encodedAuthority("127.0.0.1:${parsed.port}")
        .path("/stream")

      for (name in parsed.queryParameterNames) {
        if (name in STRIPPED_QUERY_KEYS) continue
        for (value in parsed.getQueryParameters(name)) {
          builder.appendQueryParameter(name, value)
        }
      }
      builder.appendQueryParameter("video", "1")
      builder.appendQueryParameter("transport", "native")
      builder.appendQueryParameter("turn", "1")
      builder.appendQueryParameter("maxFps", maxFps.toString())
      builder.appendQueryParameter("diagnostics", if (diagnostics) "1" else "0")
      builder.appendQueryParameter("audio", if (audio) "1" else "0")
      builder.appendQueryParameter("chroma", "auto")
      if (NativeVideoDecoderAndroid.hasHardwareHevcDecoder()) {
        builder.appendQueryParameter("codec", "hevc")
      }

      return ScreenConnectionAndroid(
        appContext = context.applicationContext,
        wsUrl = builder.build().toString(),
        maxFps = maxFps,
        diagnosticsEnabled = diagnostics,
        initialAudio = audio,
      )
    }
  }

  var onMessage: ((JSONObject) -> Unit)? = null
  var onLiveOverlayMessage: ((JSONObject) -> Unit)? = null
  var onLiveVoiceMessage: ((JSONObject) -> Unit)? = null
  var onLiveAudioFlush: ((Int) -> Unit)? = null
  var onReceiving: (() -> Unit)? = null
  var onFailure: ((String) -> Unit)? = null
  var onStats: ((JSONObject) -> Unit)? = null
  var onPictureRendered: ((Int, Int) -> Unit)? = null
  var onPathChanged: ((String, Boolean) -> Unit)? = null
  var onAudioAvailable: ((Boolean) -> Unit)? = null
  var onMicAvailable: ((Boolean) -> Unit)? = null
  var onMicStatus: ((JSONObject) -> Unit)? = null
  var onMicLevel: ((Double) -> Unit)? = null
  var onMicPermissionDenied: (() -> Unit)? = null
  var onMicDisabled: (() -> Unit)? = null

  private val executor = Executors.newSingleThreadScheduledExecutor { runnable ->
    Thread(runnable, "LinkShellScreenConn")
  }
  private val audioPlayer = ScreenAudioPlayerAndroid(initialMuted = !initialAudio)
  private val micCapturer = ScreenMicCapturerAndroid(
    context = appContext,
    onPacket = { packet -> sendMicPacket(packet) },
    onLevel = { level -> onMicLevel?.invoke(level) },
    onPermissionDenied = {
      post {
        if (closed) return@post
        micEnabled = false
        micTalking = false
        audioPlayer.setVoiceCommunicationMode(false)
        audioPlayer.setDucking(false)
        if (ready) {
          signal(JSONObject().put("t", "mic").put("enabled", false).put("autoSwitch", micAutoSwitch))
        }
        onMicPermissionDenied?.invoke()
      }
    },
    onCaptureError = {
      post {
        if (closed) return@post
        val wasEnabled = micEnabled || micTalking
        micEnabled = false
        micTalking = false
        audioPlayer.setVoiceCommunicationMode(false)
        audioPlayer.setDucking(false)
        if (wasEnabled) {
          if (ready) {
            signal(JSONObject().put("t", "mic").put("enabled", false).put("autoSwitch", micAutoSwitch))
          }
          onMicDisabled?.invoke()
        }
      }
    },
    isAiSpeaking = { audioPlayer.isLiveAiSpeaking() },
  )
  private val session = ScreenSessionStateAndroid()

  @Volatile private var activeTransport: NativeTransportAndroid? = null
  @Volatile private var sessionActiveVolatile: Boolean = true
  @Volatile private var audioEnabledVolatile: Boolean = initialAudio

  private val videoDecoder = NativeVideoDecoderAndroid(
    maxFps = maxFps,
    onDecodeFeedback = { frameId, ltrToken, decodeOk ->
      activeTransport?.notifyFrameDecodedStatus(frameId, ltrToken, decodeOk)
    },
    onFrameRendered = { w, h, codec ->
      lastDecodedWidth = w
      lastDecodedHeight = h
      lastDecodedCodec = codec
      onPictureRendered?.invoke(w, h)
    },
    onTerminalFailure = { reason ->
      post {
        if (!closed) {
          fail(if (reason == HARDWARE_DECODE_FAILED) ScreenText.text(appContext, "硬件视频解码失败", "Hardware video decoding failed", "ハードウェア映像デコードに失敗しました") else reason)
        }
      }
    },
  )

  private var webSocket: WebSocket? = null
  private var transport: NativeTransportAndroid? = null
  private var monitorFuture: ScheduledFuture<*>? = null
  private var scrollFlushFuture: ScheduledFuture<*>? = null

  private val pendingRemoteCandidates = ArrayList<String>()
  private val pendingLocalCandidates = ArrayList<String>()
  private var configuredTurnServersJson: String? = null
  private var configuredHasTurnRelay: Boolean = false
  private var configuredStunServersCsv: String? = null
  private var configuredRelayKbps: Int = 0
  private var configuredFastRelay: Boolean = false
  private var answerSent = false
  private var transportConnected = false
  private var lastTransportState = NativeTransportState.IDLE
  private var lastReportedLocalRelayed: Boolean? = null
  private var lastLocalRelayed = false
  private var remoteRelayed = false
  private var lastPublishedPath: String? = null
  private var lastPublishedRelayed: Boolean? = null
  private var lastIsLan = false
  private var lastRttUs = 0L

  @Volatile private var closed = false
  private var ready = false
  private var trusted = false
  private var controlRequested = false
  private var controlMessage = JSONObject().put("t", "control")
  private var pendingConfiguration: JSONObject? = null
  private var receivedPicture = false
  private var audioEnabled = initialAudio
  private var audioAvailable = false
  private var audioSyncPending = false
  private var micEnabled = false
  private var micMode = "handsfree"
  private var micTalking = false
  private var micAutoSwitch = true
  private var micAvailable = false
  private var micSyncPending = false
  private var micHostInstalled = false
  private var liveVoiceEnabled = false
  private var liveVoiceMode = "handsfree"
  private var liveVoiceTalking = false
  private var lastMicActivityAtMs = -100_000L

  // Pointer & continuous scroll state (mirrors macOS NativeDirectReceiver)
  private var lastPointerX = 0.5
  private var lastPointerY = 0.5
  private var hasLastPointer = false
  private var lastLocalMoveAtMs = -10_000L
  private var lastCursorSeq = 0L
  private var scrollAccumDx = 0.0
  private var scrollAccumDy = 0.0
  private var scrollAccumMods = 0
  private var scrollAccumGen = 0
  private var lastScrollSentAtMs = -10_000L

  // Telemetry counters
  private var startedAtMs = 0L
  private var disconnectedAtMs: Long? = null
  private var previousStatsAtMs = 0L
  private var previousStatsBytes = 0L
  private var previousDecodedFrames = 0L
  @Volatile private var lastDecodedWidth = 0
  @Volatile private var lastDecodedHeight = 0
  @Volatile private var lastDecodedCodec = NativeVideoCodec.H264
  private var senderStats: JSONObject? = null

  private fun post(block: () -> Unit) {
    if (executor.isShutdown) return
    try {
      executor.execute(block)
    } catch (_: RejectedExecutionException) {
    }
  }

  private fun postDelayed(delayMs: Long, block: () -> Unit): ScheduledFuture<*>? {
    if (executor.isShutdown) return null
    return try {
      executor.schedule(block, delayMs, TimeUnit.MILLISECONDS)
    } catch (_: RejectedExecutionException) {
      null
    }
  }

  fun attachSurface(surface: Surface?) {
    if (closed) return
    val needsFreshKey = videoDecoder.attachSurface(surface)
    if (needsFreshKey) {
      post {
        if (!closed && transportConnected && surface != null && surface.isValid) {
          transport?.resetRecovery()
        }
      }
    }
  }

  fun detachSurface() {
    // Synchronous teardown guarantees MediaCodec releases the Surface before surfaceDestroyed returns.
    videoDecoder.detachSurface()
  }

  fun start() {
    post {
      if (closed || webSocket != null) return@post
      startedAtMs = SystemClock.elapsedRealtime()
      previousStatsAtMs = startedAtMs
      monitorFuture = runCatching {
        executor.scheduleWithFixedDelay(
          { checkHealthAndStats(requested = false) },
          500L,
          500L,
          TimeUnit.MILLISECONDS,
        )
      }.getOrNull()

      val request = Request.Builder().url(wsUrl).build()
      webSocket = sharedHttpClient.newWebSocket(
        request,
        object : WebSocketListener() {
          override fun onOpen(ws: WebSocket, response: Response) {
            post {
              if (closed || webSocket !== ws) return@post
              ready = true
              if (controlRequested) signal(controlMessage)
              if (audioSyncPending) {
                audioSyncPending = false
                signal(JSONObject().put("t", "audio").put("enabled", audioEnabled))
              }
              if (micSyncPending) {
                micSyncPending = false
                signal(JSONObject().put("t", "mic").put("enabled", micEnabled && session.active).put("autoSwitch", micAutoSwitch))
              }
              flushConfiguration()
            }
          }

          override fun onMessage(ws: WebSocket, text: String) {
            post {
              if (closed || webSocket !== ws) return@post
              val parsed = runCatching { JSONObject(text) }.getOrNull() ?: return@post
              handleSignalingMessage(parsed)
            }
          }

          override fun onMessage(ws: WebSocket, bytes: ByteString) {
            post {
              if (closed || webSocket !== ws) return@post
              fail(ScreenText.text(appContext, "当前链路不支持原生视频", "This connection doesn't support native video", "この接続はネイティブ映像に対応していません"))
            }
          }

          override fun onClosing(ws: WebSocket, code: Int, reason: String) {
            ws.close(1000, null)
            post {
              if (closed || webSocket !== ws) return@post
              fail(ScreenText.text(appContext, "屏幕连接已结束", "The screen connection ended", "画面の接続が終了しました"))
            }
          }

          override fun onClosed(ws: WebSocket, code: Int, reason: String) {
            post {
              if (closed || webSocket !== ws) return@post
              fail(ScreenText.text(appContext, "屏幕连接已结束", "The screen connection ended", "画面の接続が終了しました"))
            }
          }

          override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
            post {
              if (closed || webSocket !== ws) return@post
              fail(ScreenText.text(appContext, "屏幕连接已中断", "The screen connection dropped", "画面の接続が切れました"))
            }
          }
        },
      )
    }
  }

  fun stop() {
    post { close() }
    runCatching { executor.shutdown() }
  }

  fun pictureArrived() {
    post {
      if (!closed) {
        receivedPicture = true
      }
    }
  }

  fun setAudio(enabled: Boolean) {
    post {
      if (closed) return@post
      val changed = audioEnabled != enabled
      audioEnabled = enabled
      audioEnabledVolatile = enabled
      audioPlayer.setMuted(!(enabled && session.active))
      if (ready) {
        if (changed || audioSyncPending) {
          audioSyncPending = false
          signal(JSONObject().put("t", "audio").put("enabled", enabled))
        }
      } else if (changed) {
        audioSyncPending = true
      }
    }
  }

  fun setMic(enabled: Boolean, mode: String, talking: Boolean, autoSwitch: Boolean) {
    post {
      if (closed) return@post
      val normalizedMode = if (mode == "ptt") "ptt" else "handsfree"
      val hostChanged = micEnabled != enabled || micAutoSwitch != autoSwitch
      micEnabled = enabled
      micMode = normalizedMode
      micTalking = talking
      micAutoSwitch = autoSwitch
      val activeLocal = liveVoiceEnabled || (enabled && session.active && micHostInstalled)
      val effMode = if (liveVoiceEnabled) liveVoiceMode else normalizedMode
      val effTalking = if (liveVoiceEnabled) liveVoiceTalking else talking
      audioPlayer.setVoiceCommunicationMode(activeLocal && session.active)
      audioPlayer.setDucking(activeLocal && session.active && effMode == "ptt" && effTalking)
      micCapturer.updateState(activeLocal && session.active, effMode, effTalking)
      if (hostChanged) {
        if (ready) {
          micSyncPending = false
          signal(JSONObject().put("t", "mic").put("enabled", enabled && session.active).put("autoSwitch", autoSwitch))
        } else {
          micSyncPending = true
        }
      }
    }
  }

  fun installMic() {
    post {
      if (closed || !ready) return@post
      signal(JSONObject().put("t", "mic.install"))
    }
  }

  fun setLiveVoice(enabled: Boolean, mode: String, talking: Boolean) {
    post {
      if (closed) return@post
      val normalizedMode = if (mode == "ptt") "ptt" else "handsfree"
      liveVoiceEnabled = enabled
      liveVoiceMode = normalizedMode
      liveVoiceTalking = talking
      val activeLocal = (enabled || (micEnabled && micHostInstalled)) && session.active
      val effMode = if (enabled) normalizedMode else micMode
      val effTalking = if (enabled) talking else micTalking
      audioPlayer.setVoiceCommunicationMode(activeLocal)
      audioPlayer.setDucking(activeLocal && effMode == "ptt" && effTalking)
      micCapturer.updateState(activeLocal, effMode, effTalking)
    }
  }

  fun flushLiveAiAudio() {
    audioPlayer.flushLiveAiAudio()
  }

  /** Sends compact binary `LIVE_BARGE_IN` (`kind = 10`, payload `[reason]`), bypassing generation gate.
   * Only `EMERGENCY_STOP` flushes local AI speech immediately; casual touch/key inputs defer to Mac
   * `InputArbiter` / Host (`live.audioFlush`) so tapping while Dive is idle/speaking never cuts voice. */
  fun sendLiveBargeIn(reason: Int) {
    if (reason == LiveBargeInReason.EMERGENCY_STOP) {
      audioPlayer.flushLiveAiAudio()
    }
    post {
      if (closed || !transportConnected) return@post
      transport?.sendInput(0, NativeInputKind.LIVE_BARGE_IN, byteArrayOf((reason and 0xFF).toByte()))
    }
  }

  private fun sendMicPacket(bytes: ByteArray) {
    post {
      if (closed || !session.active || !transportConnected) return@post
      val channel = when {
        liveVoiceEnabled -> LiveAudioChannel.LIVE_MIC
        micEnabled -> LiveAudioChannel.VIRTUAL_MIC
        else -> return@post
      }
      if (transport?.sendAudio(channel = channel, data = bytes) == true && ready) {
        val nowMs = SystemClock.elapsedRealtime()
        if (nowMs - lastMicActivityAtMs >= MIC_ACTIVITY_THROTTLE_MS) {
          lastMicActivityAtMs = nowMs
          signal(JSONObject().put("t", "activity"))
        }
      }
    }
  }

  fun setActive(active: Boolean) {
    post {
      if (closed || session.active == active) return@post
      session.setActive(active)
      sessionActiveVolatile = active
      videoDecoder.setPaused(!active)
      audioPlayer.setMuted(!(active && audioEnabled))
      if (!active && micEnabled) {
        micEnabled = false
        micTalking = false
        audioPlayer.setVoiceCommunicationMode(false)
        audioPlayer.setDucking(false)
        micCapturer.stop()
        if (ready) {
          signal(JSONObject().put("t", "mic").put("enabled", false).put("autoSwitch", micAutoSwitch))
        }
        onMicDisabled?.invoke()
      } else if (!active && liveVoiceEnabled) {
        audioPlayer.setVoiceCommunicationMode(false)
        audioPlayer.setDucking(false)
        micCapturer.updateState(false, liveVoiceMode, false)
      } else if (active && liveVoiceEnabled) {
        audioPlayer.setVoiceCommunicationMode(true)
        audioPlayer.setDucking(liveVoiceMode == "ptt" && liveVoiceTalking)
        micCapturer.updateState(true, liveVoiceMode, liveVoiceTalking)
      }
      if (!active) {
        resetScrollAccumulator()
        sendReleaseAll()
        trusted = false
        controlRequested = false
        if (session.supportsPause) {
          signal(JSONObject().put("t", "hidden"))
        }
      } else {
        startedAtMs = SystemClock.elapsedRealtime()
        when (lastTransportState) {
          NativeTransportState.FAILED -> {
            fail(ScreenText.text(appContext, "视频直连已中断，请重新连接", "The video connection dropped. Reconnect", "映像の直接接続が切れました。再接続してください"))
            return@post
          }
          NativeTransportState.DISCONNECTED -> {
            disconnectedAtMs = SystemClock.elapsedRealtime()
          }
          else -> {
            disconnectedAtMs = null
          }
        }
        transport?.resetRecovery()
        videoDecoder.markNeedsRecovery()
        flushConfiguration()
      }
    }
  }

  fun configure(message: JSONObject, maxFps: Int) {
    post {
      if (closed) return@post
      when (val action = session.prepareConfiguration(message, maxFps)) {
        ScreenConfigurationAction.Ignored -> return@post
        is ScreenConfigurationAction.AlreadyApplied -> {
          this.maxFps = action.configured.optInt("maxFps", maxFps)
          pendingConfiguration = null
          onMessage?.invoke(JSONObject().put("session", action.configured))
        }
        is ScreenConfigurationAction.Send -> {
          this.maxFps = action.payload.optInt("maxFps", maxFps)
          resetScrollAccumulator()
          hasLastPointer = false
          sendReleaseAll()
          transport?.resetRecovery()
          videoDecoder.requestReset()
          pendingConfiguration = action.payload
          flushConfiguration()
        }
      }
    }
  }

  fun activity() {
    post {
      if (closed || !ready || !session.active) return@post
      signal(JSONObject().put("t", "activity"))
    }
  }

  fun clipboard(message: JSONObject) {
    post {
      if (closed || !ready || !session.active) return@post
      val kind = message.optString("t")
      if (kind == "clipboard.read" || kind == "clipboard.write") {
        signal(message)
      }
    }
  }

  fun privacy(message: JSONObject) {
    post {
      if (closed || !ready || !session.active) return@post
      if (message.optString("t") == "screen.privacy") {
        signal(message)
      }
    }
  }

  fun requestControl(message: JSONObject) {
    post {
      if (closed || !session.active || message.optString("t") != "control") return@post
      val nextGen = ScreenSessionStateAndroid.jsonInt(message, "screenGeneration")
      val prevGen = ScreenSessionStateAndroid.jsonInt(controlMessage, "screenGeneration")
      if (controlRequested && nextGen == prevGen) return@post
      controlRequested = true
      controlMessage = message
      if (ready) signal(message)
    }
  }

  fun requestStats() {
    post { checkHealthAndStats(requested = true) }
  }

  fun input(message: JSONObject, replaceable: Boolean) {
    post {
      if (closed) return@post
      val kind = message.optString("t")
      // Host handles Accessibility permission prompts over signaling WS even before `trusted == true`
      // or initial `screen.configure` generation completes (matching iOS `ScreenConnection.input`).
      if (kind == "prompt") {
        if (ready && session.active) signal(message)
        return@post
      }
      if (!session.acceptsInput(message)) return@post
      if (!trusted || !transportConnected) return@post
      val tr = transport ?: return@post
      val generation = session.currentGeneration
        ?: ScreenSessionStateAndroid.jsonInt(message, "screenGeneration")
        ?: 0

      if (kind == "move") {
        val x = message.optDouble("x", Double.NaN)
        val y = message.optDouble("y", Double.NaN)
        if (!x.isFinite() || !y.isFinite()) return@post
        sendPointerWithPendingScroll(tr, generation, x, y, replaceable)
        return@post
      }

      if (kind == "scroll" && replaceable) {
        val dx = message.optDouble("dx", Double.NaN)
        val dy = message.optDouble("dy", Double.NaN)
        if (dx.isFinite() && dy.isFinite()) {
          val x = message.optDouble("x", Double.NaN)
          val y = message.optDouble("y", Double.NaN)
          if (x.isFinite() && y.isFinite()) {
            lastPointerX = x
            lastPointerY = y
            hasLastPointer = true
          }
          if (hasLastPointer) {
            val mods = NativeCompactInputAndroid.encodeModifiers(message.optJSONArray("m"))
            enqueueContinuousScroll(tr, generation, dx, dy, mods)
            return@post
          }
          // Fall through to reliable LS_INPUT_SCROLL if no pointer coordinate is known yet.
        }
      }

      // Preserve strict ordering: flush any buffered continuous scroll before reliable input.
      flushAccumulatedScroll(tr)
      if (kind == "scroll") {
        val phase = ScreenSessionStateAndroid.jsonInt(message, "p") ?: 0
        val momentum = ScreenSessionStateAndroid.jsonInt(message, "mp") ?: 0
        if (phase == 4 || phase == 8 || momentum == 3) {
          resetScrollAccumulator()
        }
      } else if (kind == "releaseAll") {
        resetScrollAccumulator()
      }

      var outgoing = message
      if (kind == "down" || kind == "up") {
        val x = message.optDouble("x", Double.NaN)
        val y = message.optDouble("y", Double.NaN)
        if (x.isFinite() && y.isFinite()) {
          lastPointerX = x
          lastPointerY = y
          hasLastPointer = true
        } else if (hasLastPointer) {
          outgoing = JSONObject(message.toString()).apply {
            put("x", lastPointerX)
            put("y", lastPointerY)
          }
        }
      }

      val frames = NativeCompactInputAndroid.packReliable(outgoing)
      for ((inputKind, payload) in frames) {
        tr.sendInput(generation, inputKind, payload)
      }
    }
  }

  private fun sendPointerWithPendingScroll(
    tr: NativeTransportAndroid,
    generation: Int,
    x: Double,
    y: Double,
    replaceable: Boolean,
  ) {
    val nowMs = SystemClock.elapsedRealtime()
    lastLocalMoveAtMs = nowMs
    lastPointerX = x
    lastPointerY = y
    hasLastPointer = true

    val dxi = NativeCompactInputAndroid.encodeScrollDelta(scrollAccumDx)
    val dyi = NativeCompactInputAndroid.encodeScrollDelta(scrollAccumDy)
    var mods = 0
    if (dxi.toInt() != 0 || dyi.toInt() != 0) {
      scrollAccumDx -= dxi.toDouble() / 10.0
      scrollAccumDy -= dyi.toDouble() / 10.0
      mods = scrollAccumMods
      lastScrollSentAtMs = nowMs
      scrollFlushFuture?.cancel(false)
      scrollFlushFuture = null
    }

    tr.sendPointer(
      generation = generation,
      xNorm = x,
      yNorm = y,
      buttonsMask = 0,
      modsMask = mods,
      scrollDx = dxi,
      scrollDy = dyi,
      replaceable = replaceable,
    )
  }

  private fun enqueueContinuousScroll(
    tr: NativeTransportAndroid,
    generation: Int,
    dx: Double,
    dy: Double,
    mods: Int,
  ) {
    if (
      (mods != scrollAccumMods || generation != scrollAccumGen) &&
      (NativeCompactInputAndroid.encodeScrollDelta(scrollAccumDx).toInt() != 0 ||
        NativeCompactInputAndroid.encodeScrollDelta(scrollAccumDy).toInt() != 0)
    ) {
      flushAccumulatedScroll(tr)
    }
    scrollAccumMods = mods
    scrollAccumGen = generation
    scrollAccumDx += dx
    scrollAccumDy += dy

    val nowMs = SystemClock.elapsedRealtime()
    if (nowMs - lastScrollSentAtMs >= SCROLL_COALESCE_MS) {
      flushAccumulatedScroll(tr)
      return
    }
    if (scrollFlushFuture != null) return
    val delayMs = max(1L, SCROLL_COALESCE_MS - (nowMs - lastScrollSentAtMs))
    scrollFlushFuture = postDelayed(delayMs) {
      scrollFlushFuture = null
      if (closed || !trusted || !transportConnected) return@postDelayed
      val current = transport ?: return@postDelayed
      flushAccumulatedScroll(current)
    }
  }

  private fun flushAccumulatedScroll(tr: NativeTransportAndroid) {
    scrollFlushFuture?.cancel(false)
    scrollFlushFuture = null
    val dxi = NativeCompactInputAndroid.encodeScrollDelta(scrollAccumDx)
    val dyi = NativeCompactInputAndroid.encodeScrollDelta(scrollAccumDy)
    if (dxi.toInt() == 0 && dyi.toInt() == 0) return
    scrollAccumDx -= dxi.toDouble() / 10.0
    scrollAccumDy -= dyi.toDouble() / 10.0
    lastScrollSentAtMs = SystemClock.elapsedRealtime()
    tr.sendPointer(
      generation = scrollAccumGen,
      xNorm = lastPointerX,
      yNorm = lastPointerY,
      buttonsMask = 0,
      modsMask = scrollAccumMods,
      scrollDx = dxi,
      scrollDy = dyi,
      replaceable = true,
    )
  }

  private fun resetScrollAccumulator() {
    scrollFlushFuture?.cancel(false)
    scrollFlushFuture = null
    scrollAccumDx = 0.0
    scrollAccumDy = 0.0
    scrollAccumMods = 0
  }

  private fun sendReleaseAll() {
    val tr = transport ?: return
    if (!transportConnected) return
    val gen = session.currentGeneration ?: 0
    tr.sendInput(gen, NativeInputKind.RELEASE_ALL, null)
  }

  private fun flushConfiguration() {
    if (!ready || !session.supportsConfiguration) return
    val configuration = pendingConfiguration ?: return
    if (!session.active && !configuration.optBoolean("paused", false)) return
    pendingConfiguration = null
    if (!configuration.optBoolean("paused", false) && (lastLocalRelayed || remoteRelayed)) {
      transport?.reprobeDirect()
      signal(JSONObject().put("t", "native.reprobe"))
    }
    signal(configuration)
  }

  private fun signal(message: JSONObject) {
    if (closed) return
    val ws = webSocket ?: return
    if (!ws.send(message.toString())) {
      fail(ScreenText.text(appContext, "屏幕信令连接已中断", "The screen's signaling connection dropped", "画面のシグナリング接続が切れました"))
    }
  }

  private fun handleSignalingMessage(message: JSONObject) {
    val error = message.optString("error").takeIf { message.has("error") && !message.isNull("error") && it.isNotEmpty() }
    if (error != null) {
      fail(error)
      return
    }
    message.optJSONObject("session")?.let { state ->
      session.receive(state)
      flushConfiguration()
      onMessage?.invoke(JSONObject().put("session", state))
    }
    message.optJSONObject("control")?.let { state ->
      val wasTrusted = trusted
      trusted = state.optBoolean("available", false) && state.optBoolean("trusted", false)
      if (wasTrusted && !trusted) {
        resetScrollAccumulator()
        sendReleaseAll()
      }
      onMessage?.invoke(JSONObject().put("control", state))
    }
    message.optJSONObject("clipboard")?.let { clip ->
      onMessage?.invoke(JSONObject().put("clipboard", clip))
    }
    message.optJSONObject("clipboardResult")?.let { res ->
      onMessage?.invoke(JSONObject().put("clipboardResult", res))
    }
    message.optJSONObject("privacy")?.let { priv ->
      onMessage?.invoke(JSONObject().put("privacy", priv))
    }
    message.optJSONObject("mic")?.let { mic ->
      val wasInstalled = micHostInstalled
      val installed = mic.optBoolean("installed", false)
      val hostActive = mic.optBoolean("active", false)
      micHostInstalled = installed
      val activeLocal = (liveVoiceEnabled || (micEnabled && installed)) && session.active
      val effMode = if (liveVoiceEnabled) liveVoiceMode else micMode
      val effTalking = if (liveVoiceEnabled) liveVoiceTalking else micTalking
      audioPlayer.setVoiceCommunicationMode(activeLocal)
      audioPlayer.setDucking(activeLocal && effMode == "ptt" && effTalking)
      micCapturer.updateState(activeLocal, effMode, effTalking)
      if (!wasInstalled && micEnabled && session.active && installed && !hostActive && ready) {
        signal(JSONObject().put("t", "mic").put("enabled", true).put("autoSwitch", micAutoSwitch))
      }
      onMicStatus?.invoke(mic)
      onMessage?.invoke(JSONObject().put("mic", mic))
    }

    // Legacy non-native hosts ignore `transport=native` and emit `{ rtc: { t: "offer" } }` (or `off`).
    // Fail cleanly so NativeScreenPane immediately falls back to WebView (`standard` -> `relay`).
    val rtc = message.optJSONObject("rtc")
    if (rtc != null) {
      val rtcType = rtc.optString("t")
      if (rtcType == "offer" || rtcType == "off") {
        fail(ScreenText.text(appContext, "当前电脑暂不支持原生视频", "This computer doesn't support native video yet", "このコンピュータはまだネイティブ映像に対応していません"))
        return
      }
    }

    val native = message.optJSONObject("native") ?: return
    when (native.optString("t")) {
      "config" -> {
        parseTurnConfig(native)
      }
      "offer" -> {
        parseTurnConfig(native)
        acceptNativeOffer(native)
      }
      "candidate" -> {
        val candidate = native.optString("candidate")
        if (candidate.isEmpty() || candidate.toByteArray(Charsets.UTF_8).size > MAX_CANDIDATE_JSON_BYTES) return
        val current = transport
        if (current != null) {
          current.addRemoteCandidateJson(candidate)
        } else if (pendingRemoteCandidates.size < MAX_QUEUED_CANDIDATES) {
          pendingRemoteCandidates.add(candidate)
        }
      }
      "path" -> {
        remoteRelayed = native.optBoolean("relayed", false)
        if (transportConnected) {
          publishEffectivePath(lastLocalRelayed, lastIsLan)
        }
      }
      "stats" -> {
        senderStats = native
      }
      "off" -> {
        fail(ScreenText.text(appContext, "当前电脑暂不支持原生视频", "This computer doesn't support native video yet", "このコンピュータはまだネイティブ映像に対応していません"))
      }
    }
  }

  private fun parseTurnConfig(obj: JSONObject) {
    val serversArr: JSONArray? = obj.optJSONArray("turnServers")
      ?: if (obj.has("turnServers") && !obj.isNull("turnServers")) {
        val rawStr = obj.optString("turnServers").trim()
        if (rawStr.startsWith("[")) runCatching { JSONArray(rawStr) }.getOrNull() else null
      } else {
        null
      }
    if (serversArr != null && serversArr.length() > 0) {
      val inspected = NativeTransportAndroid.inspectIceServers(serversArr)
      configuredTurnServersJson = inspected.turnServersJson
      configuredHasTurnRelay = inspected.hasTurnRelay
      if (inspected.stunServersCsv != null) {
        configuredStunServersCsv = inspected.stunServersCsv
      }
    }
    val kbps = ScreenSessionStateAndroid.jsonInt(obj, "relayKbps")
    if (kbps != null && kbps > 0) {
      configuredRelayKbps = kbps
    }
    if (obj.has("fastRelay") && !obj.isNull("fastRelay")) {
      configuredFastRelay = obj.optBoolean("fastRelay", configuredFastRelay)
    }
  }

  private fun acceptNativeOffer(native: JSONObject) {
    if (transport != null || closed) return
    val offerJson = native.optString("offer")
    if (offerJson.isEmpty() || offerJson.toByteArray(Charsets.UTF_8).size >= 128_000) {
      fail(ScreenText.text(appContext, "电脑返回了无效的视频协商信息", "The computer sent invalid video negotiation", "コンピュータから無効な映像ネゴシエーションが返されました"))
      return
    }
    if (!NativeTransportAndroid.isAvailable()) {
      fail(ScreenText.text(appContext, "当前设备缺少原生传输组件", "This device is missing the native transport", "このデバイスにはネイティブ転送コンポーネントがありません"))
      return
    }

    val localIps = NativeTransportAndroid.localCandidateIPs()
    val hasTurn = configuredHasTurnRelay && !configuredTurnServersJson.isNullOrEmpty()
    val cfg = NativeTransportConfig(
      bindAddr = "0.0.0.0:0",
      advertisedIps = localIps,
      stunServers = configuredStunServersCsv,
      turnServersJson = if (hasTurn) configuredTurnServersJson else null,
      turnMaxKbps = if (hasTurn) configuredRelayKbps else 0,
      handshakeTimeoutMs = if (hasTurn) HANDSHAKE_TIMEOUT_TURN_MS else HANDSHAKE_TIMEOUT_DIRECT_MS,
      frameDeadlineMs = 400,
      supportsHevc = NativeVideoDecoderAndroid.hasHardwareHevcDecoder(),
      // Android hardware MediaCodec decoders are 4:2:0; advertise false so sender selects crisp hardware 4:2:0.
      supportsYuv444 = false,
      supportsLtr = true,
    )

    val created = NativeTransportAndroid.createReceiver(cfg, this)
    if (created == null) {
      fail(ScreenText.text(appContext, "原生视频连接无法启动", "Native video couldn't start", "ネイティブ映像の接続を開始できません"))
      return
    }

    if (configuredFastRelay) {
      created.enableRelayFastStart()
    }
    val answerJson = created.connectOfferJson(offerJson)
    if (answerJson.isNullOrEmpty()) {
      created.close()
      fail(ScreenText.text(appContext, "视频连接应答失败", "Couldn't answer the video connection", "映像接続に応答できませんでした"))
      return
    }

    transport = created
    activeTransport = created

    // Emit native.answer strictly BEFORE any trickled local candidates so the host routes them cleanly.
    signal(JSONObject().put("t", "native.answer").put("answer", answerJson))
    answerSent = true

    if (pendingLocalCandidates.isNotEmpty()) {
      val localBuffered = ArrayList(pendingLocalCandidates)
      pendingLocalCandidates.clear()
      for (candidate in localBuffered) {
        signal(JSONObject().put("t", "native.candidate").put("candidate", candidate))
      }
    }

    if (pendingRemoteCandidates.isNotEmpty()) {
      val remoteBuffered = ArrayList(pendingRemoteCandidates)
      pendingRemoteCandidates.clear()
      for (candidate in remoteBuffered) {
        created.addRemoteCandidateJson(candidate)
      }
    }
  }

  private fun maybeReportLocalRelayedPath(localRelayed: Boolean) {
    if (closed || !ready) return
    if (lastReportedLocalRelayed == localRelayed) return
    lastReportedLocalRelayed = localRelayed
    signal(JSONObject().put("t", "native.path").put("relayed", localRelayed))
  }

  private fun publishEffectivePath(localRelayed: Boolean, isLan: Boolean) {
    if (closed) return
    val effectiveRelayed = localRelayed || remoteRelayed
    val path = when {
      effectiveRelayed -> "relay"
      isLan -> "lan"
      else -> "direct"
    }
    if (lastPublishedPath == path && lastPublishedRelayed == effectiveRelayed) return
    lastPublishedPath = path
    lastPublishedRelayed = effectiveRelayed
    onPathChanged?.invoke(path, effectiveRelayed)
  }

  private fun updateMediaAvailability(available: Boolean) {
    if (audioAvailable != available) {
      audioAvailable = available
      onAudioAvailable?.invoke(available)
    }
    if (micAvailable != available) {
      micAvailable = available
      onMicAvailable?.invoke(available)
    }
  }

  private fun checkHealthAndStats(requested: Boolean) {
    if (closed) return
    val nowMs = SystemClock.elapsedRealtime()
    if (session.active && !receivedPicture && nowMs - startedAtMs > PATIENCE_SECONDS * 1000L) {
      fail(ScreenText.text(appContext, "视频直连超时", "The video connection timed out", "映像の直接接続がタイムアウトしました"))
      return
    }
    val disconnected = disconnectedAtMs
    if (session.active && disconnected != null && nowMs - disconnected > 4_000L) {
      fail(ScreenText.text(appContext, "视频直连已中断，请重新连接", "The video connection dropped. Reconnect", "映像の直接接続が切れました。再接続してください"))
      return
    }
    val current = transport ?: return
    val stats = current.getStats() ?: return

    if (transportConnected) {
      lastLocalRelayed = stats.isRelayed
      lastIsLan = stats.isLan
      maybeReportLocalRelayedPath(stats.isRelayed)
      publishEffectivePath(stats.isRelayed, stats.isLan)
    }

    if (!session.active || (!diagnosticsEnabled && !requested)) return
    val minIntervalMs = if (requested) 1_000L else 5_000L
    if (nowMs - previousStatsAtMs < minIntervalMs) return

    val dtSec = max(0.1, (nowMs - previousStatsAtMs).toDouble() / 1000.0)
    previousStatsAtMs = nowMs

    val deltaBytes = if (stats.bytesReceived >= previousStatsBytes) stats.bytesReceived - previousStatsBytes else 0L
    previousStatsBytes = stats.bytesReceived
    val bitrateMbps = round((deltaBytes.toDouble() * 8.0 / dtSec / 1_000_000.0) * 10.0) / 10.0

    val totalDecoded = videoDecoder.decodedFramesTotal
    val deltaFrames = if (totalDecoded >= previousDecodedFrames) totalDecoded - previousDecodedFrames else 0L
    previousDecodedFrames = totalDecoded
    val decodedFps = deltaFrames.toDouble() / dtSec

    val effectiveRelayed = stats.isRelayed || remoteRelayed
    val path = when {
      effectiveRelayed -> "relay"
      stats.isLan -> "lan"
      else -> "direct"
    }

    val payload = JSONObject().apply {
      put("transport", "native-udp")
      put("requestedFps", maxFps)
      put("path", path)
      put("relayed", effectiveRelayed)
      put("rttMs", stats.rttUs.toDouble() / 1000.0)
      put("decodedFps", decodedFps)
      put("bitrateMbps", bitrateMbps)
      put("codec", lastDecodedCodec.label)
      put("fecRecovered", stats.fecRecoveredShards)
      put("ltrRecoveries", stats.ltrRecoveries)
      put("framesDropped", videoDecoder.decodeShedCount)
      put("packetsLost", stats.nackRetransmits)
      if (lastDecodedWidth > 0 && lastDecodedHeight > 0) {
        put("width", lastDecodedWidth)
        put("height", lastDecodedHeight)
      }
      current.activePeerAddr()?.let { put("peer", it) }
      senderStats?.let { put("sender", it) }
    }
    onStats?.invoke(payload)
  }

  private fun fail(message: String) {
    if (closed) return
    close()
    onFailure?.invoke(message)
  }

  private fun close() {
    if (closed) return
    closed = true
    transportConnected = false
    answerSent = false
    lastReportedLocalRelayed = null
    lastLocalRelayed = false
    remoteRelayed = false
    lastPublishedPath = null
    lastPublishedRelayed = null
    audioAvailable = false
    micAvailable = false
    micEnabled = false
    micTalking = false
    resetScrollAccumulator()
    monitorFuture?.cancel(false)
    monitorFuture = null
    micCapturer.release()
    audioPlayer.stop()

    // Stop Rust UDP I/O thread strictly BEFORE stopping videoDecoder so no further callbacks enter.
    val tr = transport
    transport = null
    activeTransport = null
    tr?.close()

    videoDecoder.stop()

    pendingRemoteCandidates.clear()
    pendingLocalCandidates.clear()
    runCatching { webSocket?.close(1000, null) }
    webSocket = null
  }

  /* ── NativeTransportListener (called from Rust LinkShellTransportIO thread) ─ */

  override fun onStateChanged(state: NativeTransportState, rttUs: Long, isLan: Boolean) {
    post {
      if (closed) return@post
      lastTransportState = state
      lastRttUs = rttUs
      lastIsLan = isLan
      when (state) {
        NativeTransportState.CONNECTED -> {
          transportConnected = true
          disconnectedAtMs = null
          updateMediaAvailability(true)
          val st = transport?.getStats()
          val localRelayedNow = st?.isRelayed == true
          val lanNow = st?.isLan ?: isLan
          lastLocalRelayed = localRelayedNow
          lastIsLan = lanNow
          maybeReportLocalRelayedPath(localRelayedNow)
          publishEffectivePath(localRelayedNow, lanNow)
          if (!receivedPicture) onReceiving?.invoke()
        }
        NativeTransportState.DISCONNECTED -> {
          transportConnected = false
          if (disconnectedAtMs == null) disconnectedAtMs = SystemClock.elapsedRealtime()
        }
        NativeTransportState.FAILED -> {
          transportConnected = false
          if (!receivedPicture) {
            fail(ScreenText.text(appContext, "当前网络无法建立视频直连", "Can't make a direct video connection on this network", "このネットワークでは映像の直接接続を確立できません"))
          } else {
            fail(ScreenText.text(appContext, "视频直连已中断，请重新连接", "The video connection dropped. Reconnect", "映像の直接接続が切れました。再接続してください"))
          }
        }
        else -> {}
      }
    }
  }

  override fun onVideoFrame(meta: NativeFrameMeta, data: ByteArray) {
    if (closed) return
    videoDecoder.enqueueFrame(meta, data)
  }

  override fun onCursorEvent(seq: Long, xNorm: Double, yNorm: Double, flags: Int) {
    post {
      if (closed || seq <= lastCursorSeq) return@post
      lastCursorSeq = seq
      if (trusted && SystemClock.elapsedRealtime() - lastLocalMoveAtMs < CURSOR_ECHO_SUPPRESS_MS) {
        return@post
      }
      onMessage?.invoke(
        JSONObject()
          .put("t", "cursor")
          .put("x", xNorm)
          .put("y", yNorm)
          .put("i", seq),
      )
    }
  }

  override fun onAudioPacket(channel: Int, data: ByteArray) {
    if (closed || !sessionActiveVolatile) return
    if (data.size <= ScreenAudioSpec.HEADER_BYTES || data.size > ScreenAudioSpec.MAX_PACKET_BYTES) return
    if (channel == LiveAudioChannel.LIVE_AI) {
      audioPlayer.enqueueLiveAi(data)
      return
    }
    if (channel == LiveAudioChannel.DESKTOP && audioEnabledVolatile) {
      audioPlayer.enqueue(data)
    }
  }

  override fun onControlMessage(data: ByteArray) {
    if (closed || data.isEmpty() || data.size > MAX_CONTROL_JSON_BYTES) return
    post {
      if (closed) return@post
      val msg = runCatching { JSONObject(String(data, Charsets.UTF_8)) }.getOrNull() ?: return@post
      when (msg.optString("t")) {
        // Native Live fast path — NEVER forwarded to WebView evaluateJavaScript!
        "live.overlay" -> {
          onLiveOverlayMessage?.invoke(msg)
          return@post
        }
        "live.audioFlush" -> {
          audioPlayer.flushLiveAiAudio()
          if (msg.has("audioEpoch")) {
            onLiveAudioFlush?.invoke(msg.optInt("audioEpoch", 0))
          }
          return@post
        }
        "live.voice" -> {
          onLiveVoiceMessage?.invoke(msg)
          return@post
        }
      }
      onMessage?.invoke(msg)
    }
  }

  override fun onLocalCandidate(candidateJson: String) {
    if (closed || candidateJson.isEmpty()) return
    post {
      if (closed) return@post
      if (answerSent && ready) {
        signal(JSONObject().put("t", "native.candidate").put("candidate", candidateJson))
      } else if (pendingLocalCandidates.size < MAX_QUEUED_CANDIDATES) {
        pendingLocalCandidates.add(candidateJson)
      }
    }
  }
}
