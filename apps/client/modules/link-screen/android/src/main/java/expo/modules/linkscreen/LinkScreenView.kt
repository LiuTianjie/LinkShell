package expo.modules.linkscreen

import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.view.Gravity
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import org.json.JSONObject
import java.security.SecureRandom
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Hosts zero-copy native Android hardware video (`SurfaceView` + `MediaCodec`) underneath the
 * transparent React Native viewer `WebView`, bridging viewer pointer/keyboard controls directly
 * to `ScreenConnectionAndroid` over the Rust encrypted UDP transport (zero WebRTC).
 */
class LinkScreenView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {

  val onState by EventDispatcher()

  private val mainHandler = Handler(Looper.getMainLooper())
  private val rendererContainer = FrameLayout(context).apply {
    setBackgroundColor(Color.BLACK)
  }
  private val liveOverlayView = LiveOverlayViewAndroid(context)

  private var liveVoice: Boolean = false
  private var liveMode: String = "tutor"
  private var liveVoiceMode: String = "handsfree"
  private var liveTalking: Boolean = false
  private var liveBargeInToken: Int = 0
  private var liveSpeechEndToken: Int = 0
  private var liveOverlayEpoch: Int = 0

  private var surfaceView: SurfaceView? = null
  private var surfaceCallback: SurfaceHolder.Callback? = null
  private var connection: ScreenConnectionAndroid? = null

  private var url: String = ""
  private var expectedPort: Int = -1
  private var maxFps: Int = 120
  private var active: Boolean = true
  private var audio: Boolean = false
  private var audioAvailable: Boolean = false
  private var micEnabled: Boolean = false
  private var micMode: String = "handsfree"
  private var micTalking: Boolean = false
  private var micAutoSwitch: Boolean = true
  private var micInstallToken: Int = 0
  private var micAvailable: Boolean = false
  private var micStatusMap: Map<String, Any>? = null
  private var lastEmittedMicLevel: Double? = null
  private var connectionPath: String? = null
  private var connectionRelayed: Boolean? = null
  private var applicationActive: Boolean = true
  private var paused: Boolean = false
  private var deferredFailure: String? = null
  private var capabilitiesReceived: Boolean = false
  private var connectedRate: Int = 0
  private var supportsConfiguration: Boolean = false
  private var supportsPause: Boolean = false
  private var controlsReady: Boolean = false
  private val pendingMessages = ArrayList<JSONObject>()
  private var pendingCursorMessage: JSONObject? = null
  private var pendingMicOffSync: Boolean = false
  private var latestStats: JSONObject? = null
  private var disposed: Boolean = false

  private var lastPictureWidth: Int = 0
  private var lastPictureHeight: Int = 0
  private var lastLayoutWidth: Int = 0
  private var lastLayoutHeight: Int = 0
  private var firstFrameSeen: Boolean = false
  private var reportedPictureWidth: Int = 0
  private var reportedPictureHeight: Int = 0
  private var pictureRectCss: PictureRect? = null

  private var attachedWebView: WebView? = null
  private var documentStartScript: ScriptHandler? = null
  private var usedWebMessageListener: Boolean = false
  private var fallbackBridgeToken: String? = null
  private var reloadedForBridge: Boolean = false
  private var attachStartMs: Long = 0L
  private var attachRunnable: Runnable? = null

  private data class PictureRect(
    val x: Double,
    val y: Double,
    val w: Double,
    val h: Double,
    val viewportW: Double? = null,
    val viewportH: Double? = null,
  )

  private inner class AndroidScreenBridge(private val expectedToken: String) {
    @JavascriptInterface
    fun postMessage(token: String?, rawJson: String?) {
      if (token != expectedToken || rawJson.isNullOrEmpty()) return
      mainHandler.post {
        if (disposed || fallbackBridgeToken != expectedToken) return@post
        val webView = attachedWebView ?: return@post
        if (!isExpectedOrigin(webView.url)) return@post
        val message = runCatching { JSONObject(rawJson) }.getOrNull() ?: return@post
        handleControlMessage(message)
      }
    }
  }

  init {
    clipChildren = true
    clipToPadding = false
    // Index 0 = native video container, index 1 = full-viewport native 120Hz Live overlay;
    // RN children (WebView) start at index 2 so 8x zoom never exceeds Android GPU layer limits.
    addView(rendererContainer, 0, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    addView(liveOverlayView, 1, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  fun setLiveVoice(value: Boolean) {
    if (liveVoice == value) return
    liveVoice = value
    if (!value) liveOverlayView.reset()
    connection?.setLiveVoice(liveVoice, liveVoiceMode, liveTalking)
  }

  fun setLiveMode(value: String) {
    liveMode = if (value == "copilot") "copilot" else "tutor"
  }

  fun setLiveVoiceMode(value: String) {
    val normalized = if (value == "ptt") "ptt" else "handsfree"
    if (liveVoiceMode == normalized) return
    liveVoiceMode = normalized
    connection?.setLiveVoice(liveVoice, liveVoiceMode, liveTalking)
  }

  fun setLiveTalking(value: Boolean) {
    if (liveTalking == value) return
    liveTalking = value
    connection?.setLiveVoice(liveVoice, liveVoiceMode, liveTalking)
  }

  fun setLiveBargeInToken(value: Int) {
    if (value == liveBargeInToken) return
    liveBargeInToken = value
    if (value > 0) {
      liveOverlayView.optimisticDim()
      connection?.sendLiveBargeIn(LiveBargeInReason.EMERGENCY_STOP)
    }
  }

  fun setLiveSpeechEndToken(value: Int) {
    if (value == liveSpeechEndToken) return
    liveSpeechEndToken = value
    if (value > 0) {
      connection?.sendLiveBargeIn(LiveBargeInReason.SPEECH_END)
    }
  }

  fun setLiveOverlayEpoch(value: Int) {
    if (value == liveOverlayEpoch) return
    liveOverlayEpoch = value
    liveOverlayView.setMinimumEpoch(value)
  }

  fun setUrl(value: String) {
    if (url == value) return
    disconnect()
    detachControls()
    url = value
    expectedPort = parseExpectedLoopbackPort(value)
    controlsReady = false
    pendingMessages.clear()
    pendingCursorMessage = null
    pendingMicOffSync = false
    latestStats = null
    pictureRectCss = null
    audioAvailable = false
    micAvailable = false
    micStatusMap = null
    lastEmittedMicLevel = null
    connectionPath = null
    connectionRelayed = null
    reloadedForBridge = false
    attachStartMs = SystemClock.elapsedRealtime()
    layoutRendererNow()
    attachControls()
    // Start native UDP signaling & handshake immediately in parallel with WebView HTML/JS load.
    connect()
  }

  fun setMaxFps(value: Int) {
    if (value != 60 && value != 120) return
    if (maxFps == value) return
    maxFps = value
    updateReceiverRate()
  }

  fun setActive(value: Boolean) {
    if (active == value) return
    active = value
    if (!value) {
      pauseSession(disconnectIfUnsupported = applicationActive, hideSurface = true)
    } else {
      resumeOrConnect()
    }
  }

  fun setAudio(value: Boolean) {
    if (audio == value) return
    audio = value
    connection?.setAudio(value)
  }

  fun setMicEnabled(value: Boolean) {
    if (micEnabled == value) return
    micEnabled = value
    if (value) {
      pendingMicOffSync = false
    } else {
      lastEmittedMicLevel = null
    }
    syncMicToConnection()
  }

  fun setMicMode(value: String) {
    val normalized = if (value == "ptt") "ptt" else "handsfree"
    if (micMode == normalized) return
    micMode = normalized
    syncMicToConnection()
  }

  fun setMicTalking(value: Boolean) {
    if (micTalking == value) return
    micTalking = value
    syncMicToConnection()
  }

  fun setMicAutoSwitch(value: Boolean) {
    if (micAutoSwitch == value) return
    micAutoSwitch = value
    syncMicToConnection()
  }

  fun setMicInstallToken(value: Int) {
    if (value <= 0 || value == micInstallToken) return
    micInstallToken = value
    connection?.installMic()
  }

  private fun syncMicToConnection() {
    connection?.setMic(micEnabled, micMode, micTalking, micAutoSwitch)
  }

  private fun handleNativeMicDisabled() {
    val wasEnabled = micEnabled || micTalking || lastEmittedMicLevel != null
    micEnabled = false
    micTalking = false
    lastEmittedMicLevel = null
    if (!wasEnabled) return
    if (controlsReady) {
      pendingMicOffSync = false
      syncMicDisabledToControls()
    } else {
      pendingMicOffSync = true
    }
    val payload = HashMap<String, Any>()
    payload["state"] = if (reportedPictureWidth > 0 && reportedPictureHeight > 0) "ready" else "receiving"
    payload["micEnabled"] = false
    payload["micLevel"] = 0.0
    micStatusMap?.let { payload["micStatus"] = it }
    onState(payload)
  }

  private fun syncMicDisabledToControls() {
    val webView = attachedWebView ?: return
    if (!isExpectedOrigin(webView.url)) return
    val autoLiteral = if (micAutoSwitch) "true" else "false"
    val script =
      "(function(){try{if(typeof window.linkshellMicState==='function'){window.linkshellMicState({active:false,autoSwitch:$autoLiteral,notify:false});}if(window.ReactNativeWebView&&typeof window.ReactNativeWebView.postMessage==='function'){window.ReactNativeWebView.postMessage(JSON.stringify({type:'micState',enabled:false}));}}catch(e){}})();"
    webView.evaluateJavascript(script, null)
  }

  private fun jsonToMap(obj: JSONObject): Map<String, Any> {
    val map = HashMap<String, Any>()
    val keys = obj.keys()
    while (keys.hasNext()) {
      val k = keys.next()
      val v = obj.opt(k)
      if (v != null && v !== JSONObject.NULL) {
        map[k] = v
      }
    }
    return map
  }

  private fun emitState(extra: Map<String, Any> = emptyMap()) {
    if (!active) return
    val payload = HashMap<String, Any>()
    payload["state"] = if (reportedPictureWidth > 0 && reportedPictureHeight > 0) "ready" else "receiving"
    if (reportedPictureWidth > 0 && reportedPictureHeight > 0) {
      payload["width"] = reportedPictureWidth
      payload["height"] = reportedPictureHeight
    }
    payload["maxFps"] = receiverRate()
    payload["audioAvailable"] = audioAvailable
    payload["micAvailable"] = micAvailable
    connectionPath?.let { payload["path"] = it }
    connectionRelayed?.let { payload["relayed"] = it }
    micStatusMap?.let { payload["micStatus"] = it }
    payload.putAll(extra)
    onState(payload)
  }

  fun setApplicationActive(activeState: Boolean) {
    if (applicationActive == activeState) return
    applicationActive = activeState
    if (!activeState) {
      pauseSession(disconnectIfUnsupported = false, hideSurface = false)
    } else {
      resumeOrConnect()
    }
  }

  private fun pauseSession(disconnectIfUnsupported: Boolean, hideSurface: Boolean) {
    if (micEnabled || micTalking) {
      handleNativeMicDisabled()
    }
    if (disconnectIfUnsupported && !supportsPause) {
      disconnect()
      return
    }
    if (hideSurface) {
      // Hide SurfaceView so its hardware Surface never punches a frozen hole through other screens during the 120s reuse window.
      surfaceView?.visibility = View.GONE
      rendererContainer.visibility = View.GONE
    }
    if (paused) return
    paused = true
    connection?.setActive(false)
    if (supportsPause) {
      controlsSession(JSONObject().put("active", false).put("maxFps", receiverRate()))
    }
  }

  private fun resumeOrConnect() {
    if (disposed || !active || !applicationActive || !isAttachedToWindow) return
    val failure = deferredFailure
    if (failure != null) {
      deferredFailure = null
      onState(mapOf("state" to "failed", "message" to failure))
      return
    }
    val existing = connection
    if (existing != null) {
      rendererContainer.visibility = View.VISIBLE
      surfaceView?.visibility = View.VISIBLE
      layoutRendererNow()
      val currentSurface = surfaceView?.holder?.surface
      if (currentSurface != null && currentSurface.isValid) {
        existing.attachSurface(currentSurface)
      }
      if (!paused) return
      paused = false
      existing.setActive(true)
      if (micEnabled) {
        syncMicToConnection()
      }
      if (supportsPause) {
        controlsSession(JSONObject().put("active", true).put("maxFps", receiverRate()))
      }
    } else {
      paused = false
      attachStartMs = SystemClock.elapsedRealtime()
      attachControls()
      connect()
    }
  }

  fun dispose() {
    if (disposed) return
    disposed = true
    disconnect()
    detachControls()
  }

  // GroupView child bridging around index-0 rendererContainer + index-1 liveOverlayView
  fun addRnChild(child: View, index: Int) {
    val targetIndex = (index + NATIVE_CHILD_OFFSET).coerceIn(NATIVE_CHILD_OFFSET, childCount)
    addView(child, targetIndex)
    attachStartMs = SystemClock.elapsedRealtime()
    attachControls()
    if (attachedWebView == null) {
      post { attachControls() }
    }
  }

  fun getRnChildCount(): Int = (childCount - NATIVE_CHILD_OFFSET).coerceAtLeast(0)

  fun getRnChildAt(index: Int): View? {
    val physical = index + NATIVE_CHILD_OFFSET
    return if (physical in NATIVE_CHILD_OFFSET until childCount) getChildAt(physical) else null
  }

  fun removeRnChildAt(index: Int) {
    val physical = index + NATIVE_CHILD_OFFSET
    if (physical !in NATIVE_CHILD_OFFSET until childCount) return
    val removing = getChildAt(physical)
    if (removing != null && attachedWebView != null && isAncestorOf(removing, attachedWebView!!)) {
      detachControls()
    }
    removeViewAt(physical)
  }

  fun removeRnChild(child: View) {
    if (child === rendererContainer || child === liveOverlayView) return
    if (attachedWebView != null && isAncestorOf(child, attachedWebView!!)) {
      detachControls()
    }
    removeView(child)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attachStartMs = SystemClock.elapsedRealtime()
    attachControls()
    if (connection == null) connect() else resumeOrConnect()
  }

  override fun onDetachedFromWindow() {
    cancelAttachPolling()
    detachControls()
    if (!applicationActive || (!active && supportsPause)) {
      connection?.detachSurface()
      surfaceView?.visibility = View.GONE
      rendererContainer.visibility = View.GONE
    } else {
      disconnect()
    }
    super.onDetachedFromWindow()
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val width = MeasureSpec.getSize(widthMeasureSpec)
    val height = MeasureSpec.getSize(heightMeasureSpec)
    val rect = resolveRendererPixels(width, height)
    val rW = (rect.right - rect.left).coerceAtLeast(1)
    val rH = (rect.bottom - rect.top).coerceAtLeast(1)
    updateSurfaceAspectLayoutParams(rW, rH)
    rendererContainer.measure(
      MeasureSpec.makeMeasureSpec(rW, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(rH, MeasureSpec.EXACTLY),
    )

    val fullW = MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY)
    val fullH = MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY)
    for (i in 1 until childCount) {
      getChildAt(i).measure(fullW, fullH)
    }
    setMeasuredDimension(width, height)
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    val width = right - left
    val height = bottom - top
    val sizeChanged = width != lastLayoutWidth || height != lastLayoutHeight
    if (sizeChanged) {
      // Discard any CSS frame rect computed for the previous viewport size/orientation so
      // rotation never applies portrait coordinates inside a landscape bounds (or vice versa).
      if (lastLayoutWidth > 0 && lastLayoutHeight > 0) {
        pictureRectCss = null
      }
      lastLayoutWidth = width
      lastLayoutHeight = height
    }
    layoutRendererNow(width, height)
    val fullW = MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY)
    val fullH = MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY)
    for (i in 1 until childCount) {
      val child = getChildAt(i)
      child.measure(fullW, fullH)
      child.layout(0, 0, width, height)
    }
    attachControls()
    if (sizeChanged && controlsReady) {
      attachedWebView?.let { wv ->
        if (isExpectedOrigin(wv.url)) {
          wv.evaluateJavascript("(function(){try{window.dispatchEvent(new Event('resize'));}catch(e){}})();", null)
        }
      }
    }
  }

  /**
   * Synchronously measures and lays out `rendererContainer` and its `SurfaceView`.
   * React Native's root layout suppresses Android `requestLayout()` from child `ViewGroup`s, so
   * dynamic updates (first decoded frame resolution, WebView CSS `frame` rect, pinch-zoom, and
   * orientation changes) MUST measure and lay out the native video surface directly here.
   */
  private fun layoutRendererNow(viewW: Int = width, viewH: Int = height) {
    if (disposed || viewW <= 0 || viewH <= 0) return
    val rect = resolveRendererPixels(viewW, viewH)
    val rW = (rect.right - rect.left).coerceAtLeast(1)
    val rH = (rect.bottom - rect.top).coerceAtLeast(1)
    updateSurfaceAspectLayoutParams(rW, rH)
    rendererContainer.measure(
      MeasureSpec.makeMeasureSpec(rW, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(rH, MeasureSpec.EXACTLY),
    )
    rendererContainer.layout(rect.left, rect.top, rect.right, rect.bottom)
    liveOverlayView.measure(
      MeasureSpec.makeMeasureSpec(viewW, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(viewH, MeasureSpec.EXACTLY),
    )
    liveOverlayView.layout(0, 0, viewW, viewH)
    val sv = surfaceView
    if (sv != null) {
      val lp = sv.layoutParams
      val svW = if (lp != null && lp.width > 0) lp.width else rW
      val svH = if (lp != null && lp.height > 0) lp.height else rH
      val svL = ((rW - svW) / 2).coerceAtLeast(0)
      val svT = ((rH - svH) / 2).coerceAtLeast(0)
      sv.measure(
        MeasureSpec.makeMeasureSpec(svW, MeasureSpec.EXACTLY),
        MeasureSpec.makeMeasureSpec(svH, MeasureSpec.EXACTLY),
      )
      sv.layout(svL, svT, svL + svW, svT + svH)
      liveOverlayView.setVideoProjection(
        (rect.left + svL).toFloat(),
        (rect.top + svT).toFloat(),
        svW.toFloat(),
        svH.toFloat(),
      )
    } else {
      liveOverlayView.setVideoProjection(rect.left.toFloat(), rect.top.toFloat(), rW.toFloat(), rH.toFloat())
    }
  }

  private fun resolveRendererPixels(width: Int, height: Int): android.graphics.Rect {
    val rect = pictureRectCss ?: return android.graphics.Rect(0, 0, width, height)
    val density = resources.displayMetrics.density.toDouble().coerceAtLeast(0.5)
    val scaleX = if (rect.viewportW != null && rect.viewportW > 0.0) width.toDouble() / rect.viewportW else density
    val scaleY = if (rect.viewportH != null && rect.viewportH > 0.0) height.toDouble() / rect.viewportH else density
    // Allow zoomed/panned rectangles to extend past [0, width] x [0, height]; LinkScreenView clips them.
    val maxSpan = maxOf(width, height) * 10
    val l = (rect.x * scaleX).roundToInt().coerceIn(-maxSpan, maxSpan)
    val t = (rect.y * scaleY).roundToInt().coerceIn(-maxSpan, maxSpan)
    val w = (rect.w * scaleX).roundToInt().coerceIn(1, maxSpan)
    val h = (rect.h * scaleY).roundToInt().coerceIn(1, maxSpan)
    return android.graphics.Rect(l, t, l + w, t + h)
  }

  private fun isViewportCompatible(vw: Double, vh: Double): Boolean {
    if (width <= 0 || height <= 0 || vw <= 0.0 || vh <= 0.0) return true
    val viewIsLandscape = width >= height
    val cssIsLandscape = vw >= vh
    if (viewIsLandscape != cssIsLandscape) return false
    val viewAspect = width.toDouble() / height.toDouble()
    val cssAspect = vw / vh
    return abs(viewAspect - cssAspect) / maxOf(viewAspect, cssAspect) <= 0.25
  }

  /**
   * Computes aspect-fit sizing for the native `SurfaceView` inside `rendererContainer` so the
   * hardware video picture is never distorted even before the WebView reports its CSS `frame` rect.
   */
  private fun updateSurfaceAspectLayoutParams(containerW: Int, containerH: Int) {
    val sv = surfaceView ?: return
    val lp = (sv.layoutParams as? FrameLayout.LayoutParams)
      ?: FrameLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT, Gravity.CENTER)
    val picW = lastPictureWidth
    val picH = lastPictureHeight
    val targetW: Int
    val targetH: Int
    if (containerW > 0 && containerH > 0 && picW > 0 && picH > 0) {
      val containerAspect = containerW.toDouble() / containerH.toDouble()
      val pictureAspect = picW.toDouble() / picH.toDouble()
      if (pictureAspect > containerAspect) {
        targetW = containerW
        targetH = (containerW.toDouble() / pictureAspect).roundToInt().coerceIn(1, containerH)
      } else {
        targetH = containerH
        targetW = (containerH.toDouble() * pictureAspect).roundToInt().coerceIn(1, containerW)
      }
    } else {
      targetW = LayoutParams.MATCH_PARENT
      targetH = LayoutParams.MATCH_PARENT
    }
    if (lp.width != targetW || lp.height != targetH || lp.gravity != Gravity.CENTER) {
      lp.width = targetW
      lp.height = targetH
      lp.gravity = Gravity.CENTER
      sv.layoutParams = lp
    }
  }

  private fun updateReceiverRate() {
    if (connection == null) return
    // Wait for capability negotiation before deciding whether rate changes need a reconnect.
    if (!capabilitiesReceived) return
    val desiredRate = receiverRate()
    if (!supportsConfiguration) {
      if (desiredRate != connectedRate) {
        disconnect()
        connect()
      }
      return
    }
    connectedRate = desiredRate
    controlsSession(JSONObject().put("maxFps", desiredRate))
  }

  private fun receiverRate(): Int {
    val displayHz = currentDisplayRefreshRate()
    val constrained = isPowerConstrained()
    return minOf(maxFps, if (!constrained && displayHz >= 119f) 120 else 60)
  }

  private fun currentDisplayRefreshRate(): Float {
    return runCatching {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        context.display?.refreshRate ?: 60f
      } else {
        @Suppress("DEPRECATION")
        (appContext.currentActivity ?: context as? Activity)?.windowManager?.defaultDisplay?.refreshRate ?: 60f
      }
    }.getOrDefault(60f)
  }

  private fun isPowerConstrained(): Boolean {
    val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
    if (pm.isPowerSaveMode) return true
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val thermal = pm.currentThermalStatus
      if (thermal >= PowerManager.THERMAL_STATUS_SEVERE) return true
    }
    return false
  }

  private fun connect() {
    if (disposed || !active || !applicationActive || !isAttachedToWindow || connection != null || url.isEmpty()) {
      return
    }
    paused = false
    deferredFailure = null
    firstFrameSeen = false
    lastPictureWidth = 0
    lastPictureHeight = 0
    reportedPictureWidth = 0
    reportedPictureHeight = 0

    val rate = receiverRate()
    connectedRate = rate
    capabilitiesReceived = false
    val conn = ScreenConnectionAndroid.create(
      context = context,
      url = url,
      maxFps = rate,
      audio = audio,
    )
    if (conn == null) {
      onState(mapOf("state" to "failed", "message" to ScreenText.text(context, "屏幕地址无效，请重新连接", "Invalid screen address. Reconnect", "画面のアドレスが無効です。再接続してください")))
      return
    }
    connection = conn

    val sv = SurfaceView(context)
    sv.setZOrderMediaOverlay(false)
    sv.setZOrderOnTop(false)
    surfaceView = sv

    val cb = object : SurfaceHolder.Callback {
      override fun surfaceCreated(holder: SurfaceHolder) {
        if (!disposed && connection === conn) {
          conn.attachSurface(holder.surface)
        }
      }

      override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        if (!disposed && connection === conn) {
          conn.attachSurface(holder.surface)
        }
      }

      override fun surfaceDestroyed(holder: SurfaceHolder) {
        // Synchronously detach Surface before returning so MediaCodec never writes to a dead BufferQueue.
        conn.detachSurface()
      }
    }
    surfaceCallback = cb
    sv.holder.addCallback(cb)

    val surfaceVisibility = if (active) View.VISIBLE else View.GONE
    rendererContainer.visibility = surfaceVisibility
    sv.visibility = surfaceVisibility
    rendererContainer.removeAllViews()
    rendererContainer.addView(
      sv,
      FrameLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT, Gravity.CENTER),
    )
    layoutRendererNow()

    val existingSurface = sv.holder.surface
    if (existingSurface != null && existingSurface.isValid) {
      conn.attachSurface(existingSurface)
    }

    conn.onPictureRendered = { w, h ->
      mainHandler.post {
        if (disposed || connection !== conn || w <= 0 || h <= 0) return@post
        val sizeChanged = lastPictureWidth != w || lastPictureHeight != h
        val wasFirst = !firstFrameSeen
        firstFrameSeen = true
        lastPictureWidth = w
        lastPictureHeight = h
        conn.pictureArrived()
        if (sizeChanged || wasFirst) {
          layoutRendererNow()
        }
        maybeNotifyPicture(conn)
      }
    }

    conn.onReceiving = {
      mainHandler.post {
        if (disposed || connection !== conn || !active || reportedPictureWidth > 0) return@post
        emitState()
      }
    }

    conn.onPathChanged = { path, relayed ->
      mainHandler.post {
        if (disposed || connection !== conn) return@post
        if (connectionPath == path && connectionRelayed == relayed) return@post
        connectionPath = path
        connectionRelayed = relayed
        emitState()
      }
    }

    conn.onAudioAvailable = { available ->
      mainHandler.post {
        if (disposed || connection !== conn || audioAvailable == available) return@post
        audioAvailable = available
        if (reportedPictureWidth > 0 && reportedPictureHeight > 0) {
          emitState()
        }
      }
    }

    conn.onMicAvailable = { available ->
      mainHandler.post {
        if (disposed || connection !== conn || micAvailable == available) return@post
        micAvailable = available
        emitState()
      }
    }

    conn.onMicStatus = { status ->
      mainHandler.post {
        if (disposed || connection !== conn) return@post
        micStatusMap = jsonToMap(status)
        emitState()
      }
    }

    conn.onMicLevel = { level ->
      mainHandler.post {
        if (disposed || connection !== conn || !active) return@post
        if (lastEmittedMicLevel == level) return@post
        lastEmittedMicLevel = level
        val state = if (reportedPictureWidth > 0 && reportedPictureHeight > 0) "ready" else "receiving"
        onState(mapOf("state" to state, "micLevel" to level))
      }
    }

    conn.onMicPermissionDenied = {
      mainHandler.post {
        if (disposed || connection !== conn) return@post
        micEnabled = false
        micTalking = false
        emitState(mapOf("micPermission" to "denied"))
      }
    }

    conn.onMicDisabled = {
      mainHandler.post {
        if (disposed || connection !== conn) return@post
        handleNativeMicDisabled()
      }
    }

    conn.onFailure = { message ->
      mainHandler.post {
        if (disposed || connection !== conn) return@post
        val wasBackgrounded = !applicationActive
        disconnect()
        if (wasBackgrounded) {
          if (message == SCREEN_TAKEN_MESSAGE || message == SCREEN_IDLE_MESSAGE) {
            deferredFailure = message
          }
          return@post
        }
        if (active) {
          onState(mapOf("state" to "failed", "message" to message))
        }
      }
    }

    conn.onLiveOverlayMessage = { msg ->
      mainHandler.post {
        if (disposed || connection !== conn) return@post
        liveOverlayView.applyOverlayMessage(msg)
      }
    }
    conn.onLiveAudioFlush = {
      // Audio flush only interrupts AI speech (already flushed in ScreenConnectionAndroid); preserve sketches.
    }
    conn.onLiveVoiceMessage = { msg ->
      mainHandler.post {
        if (disposed || connection !== conn) return@post
        if (msg.has("active")) {
          liveVoice = msg.optBoolean("active", liveVoice)
          if (!liveVoice) {
            liveTalking = false
            liveOverlayView.reset()
          }
        }
        // Never overwrite `liveVoiceMode` with Mac's default `"handsfree"` hint; React Native owns PTT choice.
        connection?.setLiveVoice(liveVoice, liveVoiceMode, liveTalking)
      }
    }
    if (liveVoice) {
      conn.setLiveVoice(liveVoice, liveVoiceMode, liveTalking)
    }
    conn.onMessage = { message ->
      mainHandler.post {
        if (disposed || connection !== conn) return@post
        val sess = message.optJSONObject("session")
        if (sess != null && sess.optString("t") == "capabilities" && sess.optInt("version", -1) == 1) {
          capabilitiesReceived = true
          supportsConfiguration = sess.optBoolean("configure", false)
          supportsPause = supportsConfiguration && sess.optBoolean("pause", false)
          val desiredRate = receiverRate()
          if (desiredRate != connectedRate) {
            if (supportsConfiguration) {
              connectedRate = desiredRate
              if (controlsReady) {
                controlsSession(JSONObject().put("maxFps", desiredRate))
              }
            } else {
              disconnect()
              connect()
              return@post
            }
          }
        }
        if (controlsReady) {
          controlsCall("message", message)
        } else if (message.optString("t") == "cursor") {
          // Keep only the latest cursor sample so 120Hz cursor updates never evict critical
          // session/control/mic/privacy messages before WebView readiness.
          pendingCursorMessage = message
        } else {
          if (pendingMessages.size >= 128) {
            val dropIdx = pendingMessages.indexOfFirst {
              !it.has("session") && !it.has("control") && !it.has("mic") && !it.has("privacy")
            }
            if (dropIdx >= 0) pendingMessages.removeAt(dropIdx)
          }
          if (pendingMessages.size < 128) {
            pendingMessages.add(message)
          }
        }
      }
    }

    conn.onStats = { stats ->
      mainHandler.post {
        if (disposed || connection !== conn) return@post
        latestStats = stats
        if (controlsReady) {
          controlsCall("stats", stats)
        }
      }
    }

    onState(mapOf("state" to "connecting", "maxFps" to rate))
    conn.start()
    if (micEnabled) {
      syncMicToConnection()
    }
    if (controlsReady) {
      controlsCall("connecting", JSONObject())
      controlsSession(JSONObject().put("active", active).put("maxFps", rate))
    }
  }

  private fun maybeNotifyPicture(conn: ScreenConnectionAndroid) {
    if (!firstFrameSeen || lastPictureWidth <= 0 || lastPictureHeight <= 0 || connection !== conn) return
    val changed = lastPictureWidth != reportedPictureWidth || lastPictureHeight != reportedPictureHeight
    if (!changed) return
    reportedPictureWidth = lastPictureWidth
    reportedPictureHeight = lastPictureHeight
    if (controlsReady) {
      controlsCall("picture", JSONObject().put("width", reportedPictureWidth).put("height", reportedPictureHeight))
    }
    if (active) {
      emitState()
    }
  }

  private fun disconnect() {
    paused = false
    deferredFailure = null
    val sv = surfaceView
    val cb = surfaceCallback
    if (sv != null && cb != null) {
      runCatching { sv.holder.removeCallback(cb) }
    }
    surfaceCallback = null
    // Detach Surface synchronously before removing SurfaceView or stopping the connection.
    connection?.detachSurface()
    connection?.stop()
    connection = null
    capabilitiesReceived = false
    connectedRate = 0
    supportsConfiguration = false
    supportsPause = false
    audioAvailable = false
    micAvailable = false
    micStatusMap = null
    lastEmittedMicLevel = null
    connectionPath = null
    connectionRelayed = null
    firstFrameSeen = false
    lastPictureWidth = 0
    lastPictureHeight = 0
    reportedPictureWidth = 0
    reportedPictureHeight = 0
    pendingMessages.clear()
    pendingCursorMessage = null
    pendingMicOffSync = false
    latestStats = null
    rendererContainer.removeAllViews()
    surfaceView = null
    liveOverlayView.reset()
  }

  private fun handleControlMessage(message: JSONObject) {
    when (message.optString("kind")) {
      "ready" -> {
        if (ScreenSessionStateAndroid.jsonInt(message, "version") != 1) return
        controlsReady = true
        cancelAttachPolling()
        if (connection == null) {
          connect()
        } else {
          if (reportedPictureWidth <= 0) {
            controlsCall("connecting", JSONObject())
          }
          controlsSession(JSONObject().put("active", active).put("maxFps", receiverRate()))
          val buffered = ArrayList(pendingMessages)
          pendingMessages.clear()
          for (item in buffered) controlsCall("message", item)
          pendingCursorMessage?.let { cursorMsg ->
            pendingCursorMessage = null
            controlsCall("message", cursorMsg)
          }
          if (pendingMicOffSync) {
            pendingMicOffSync = false
            syncMicDisabledToControls()
          }
          if (reportedPictureWidth > 0 && reportedPictureHeight > 0) {
            controlsCall("picture", JSONObject().put("width", reportedPictureWidth).put("height", reportedPictureHeight))
          }
          latestStats?.let { controlsCall("stats", it) }
        }
      }
      "frame" -> {
        val rect = message.optJSONObject("rect") ?: return
        val x = rect.optDouble("x", Double.NaN)
        val y = rect.optDouble("y", Double.NaN)
        val w = rect.optDouble("w", Double.NaN)
        val h = rect.optDouble("h", Double.NaN)
        if (!x.isFinite() || !y.isFinite() || !w.isFinite() || !h.isFinite()) return
        if (abs(x) >= 100_000 || abs(y) >= 100_000 || w <= 0 || h <= 0 || w >= 100_000 || h >= 100_000) return
        val vp = message.optJSONObject("viewport")
        val vw = vp?.optDouble("w", Double.NaN)?.takeIf { it.isFinite() && it > 0.0 }
        val vh = vp?.optDouble("h", Double.NaN)?.takeIf { it.isFinite() && it > 0.0 }
        if (vw != null && vh != null && !isViewportCompatible(vw, vh)) return
        pictureRectCss = PictureRect(x, y, w, h, vw, vh)
        layoutRendererNow()
      }
      "input" -> {
        if (!active || !applicationActive) return
        val input = message.optJSONObject("message") ?: return
        val kind = input.optString("t")
        if (kind !in ALLOWED_INPUT_KINDS) return
        val replaceable = message.optBoolean("replaceable", false) && (kind == "move" || kind == "scroll")
        if (liveVoice && liveMode == "copilot") {
          if (kind == "down") {
            connection?.sendLiveBargeIn(LiveBargeInReason.TOUCH_OR_MOUSE)
          } else if (kind == "keydown" || kind == "key" || kind == "text") {
            connection?.sendLiveBargeIn(LiveBargeInReason.KEYBOARD)
          }
        }
        connection?.input(input, replaceable)
      }
      "signal" -> {
        val signal = message.optJSONObject("message") ?: return
        when (signal.optString("t")) {
          "screen.configure" -> connection?.configure(signal, receiverRate())
          "audio" -> if (signal.has("enabled") && !signal.isNull("enabled")) {
            setAudio(signal.optBoolean("enabled", audio))
          }
          "mic" -> if (signal.has("enabled") && !signal.isNull("enabled")) {
            var changed = false
            if (signal.has("autoSwitch") && !signal.isNull("autoSwitch")) {
              val nextAuto = signal.optBoolean("autoSwitch", micAutoSwitch)
              if (micAutoSwitch != nextAuto) {
                micAutoSwitch = nextAuto
                changed = true
              }
            }
            val nextEnabled = signal.optBoolean("enabled", micEnabled)
            if (micEnabled != nextEnabled) {
              micEnabled = nextEnabled
              if (!nextEnabled) lastEmittedMicLevel = null
              changed = true
            }
            if (changed) syncMicToConnection()
          }
          "mic.install" -> connection?.installMic()
          "control" -> if (active && applicationActive) connection?.requestControl(signal)
          "prompt" -> if (active && applicationActive) connection?.input(signal, replaceable = false)
          "activity" -> if (active && applicationActive) connection?.activity()
          "clipboard.read", "clipboard.write" -> if (active && applicationActive) connection?.clipboard(signal)
          "screen.privacy" -> if (active && applicationActive) connection?.privacy(signal)
        }
      }
      "stats" -> connection?.requestStats()
    }
  }

  private fun attachControls() {
    if (disposed) return
    val expectedOrigin = expectedOriginString()
    val webView = findWebView(this)
    if (webView != null && expectedOrigin != null) {
      if (attachedWebView !== webView) {
        detachControls()
        attachedWebView = webView
        webView.setBackgroundColor(Color.TRANSPARENT)
        webView.settings.javaScriptEnabled = true
        val allowedOrigins = setOf(expectedOrigin)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
          runCatching {
            WebViewCompat.addWebMessageListener(
              webView,
              BRIDGE_NAME,
              allowedOrigins,
            ) { view, message, sourceOrigin, isMainFrame, _ ->
              if (disposed || attachedWebView !== view || !isMainFrame) return@addWebMessageListener
              if (!isExpectedOriginUri(sourceOrigin)) return@addWebMessageListener
              val rawJson = message.data ?: return@addWebMessageListener
              val parsed = runCatching { JSONObject(rawJson) }.getOrNull() ?: return@addWebMessageListener
              handleControlMessage(parsed)
            }
            usedWebMessageListener = true
          }
        }
        if (!usedWebMessageListener) {
          val token = generateBridgeToken()
          fallbackBridgeToken = token
          webView.addJavascriptInterface(AndroidScreenBridge(token), BRIDGE_NAME)
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
          val shim = buildShimScript(
            token = if (usedWebMessageListener) null else fallbackBridgeToken,
            expectedOrigin = expectedOrigin,
          )
          runCatching {
            documentStartScript = WebViewCompat.addDocumentStartJavaScript(webView, shim, allowedOrigins)
          }
        }
      }
      if (isAttachedToWindow && url.isNotEmpty()) {
        ensureBridgeActiveInPage(webView)
      }
      if (controlsReady) {
        cancelAttachPolling()
        return
      }
    }

    if (!isAttachedToWindow || url.isEmpty()) return
    if (attachRunnable != null) return
    if (SystemClock.elapsedRealtime() - attachStartMs > 5_000L) {
      if (active && !controlsReady) {
        onState(mapOf("state" to "failed", "message" to ScreenText.text(context, "屏幕控制界面未能加载", "The screen controls didn't load", "画面操作の UI を読み込めませんでした")))
      }
      return
    }
    val next = Runnable {
      attachRunnable = null
      attachControls()
    }
    attachRunnable = next
    mainHandler.postDelayed(next, 50L)
  }

  private fun ensureBridgeActiveInPage(webView: WebView) {
    val expectedOrigin = expectedOriginString() ?: return
    if (!isExpectedOrigin(webView.url)) return
    val ensureScript = buildEnsureShimScript(
      token = if (usedWebMessageListener) null else fallbackBridgeToken,
      expectedOrigin = expectedOrigin,
    )
    webView.evaluateJavascript(ensureScript) { result ->
      if (disposed || attachedWebView !== webView) return@evaluateJavascript
      val status = result?.trim('"')
      if (status == "need-reload" && !reloadedForBridge && isExpectedOrigin(webView.url)) {
        reloadedForBridge = true
        webView.reload()
      }
    }
  }

  private fun detachControls() {
    cancelAttachPolling()
    runCatching { documentStartScript?.remove() }
    documentStartScript = null
    val hadWebMessageListener = usedWebMessageListener
    val hadFallbackBridge = fallbackBridgeToken != null
    usedWebMessageListener = false
    fallbackBridgeToken = null
    attachedWebView?.let { wv ->
      if (hadWebMessageListener && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        runCatching { WebViewCompat.removeWebMessageListener(wv, BRIDGE_NAME) }
      }
      if (hadFallbackBridge) {
        runCatching { wv.removeJavascriptInterface(BRIDGE_NAME) }
      }
    }
    attachedWebView = null
  }

  private fun cancelAttachPolling() {
    attachRunnable?.let { mainHandler.removeCallbacks(it) }
    attachRunnable = null
  }

  private fun controlsCall(method: String, payload: JSONObject) {
    val webView = attachedWebView ?: return
    if (!isExpectedOrigin(webView.url)) return
    val methodLiteral = JSONObject.quote(method)
    val script =
      "(function(){try{var n=window.linkshellNative;if(n&&typeof n[$methodLiteral]==='function'){n[$methodLiteral](${payload});}}catch(e){}})();"
    webView.evaluateJavascript(script, null)
  }

  private fun controlsSession(payload: JSONObject) {
    val webView = attachedWebView ?: return
    if (!isExpectedOrigin(webView.url)) return
    val script =
      "(function(){try{var p=${payload};if(typeof window.linkshellSession==='function'){window.linkshellSession(p);}var n=window.linkshellNative;if(n&&typeof n.session==='function'){n.session(p);}}catch(e){}})();"
    webView.evaluateJavascript(script, null)
  }

  private fun expectedOriginString(): String? =
    if (expectedPort > 0) "http://127.0.0.1:$expectedPort" else null

  private fun isExpectedOriginUri(uri: Uri?): Boolean {
    if (expectedPort <= 0 || uri == null) return false
    return uri.scheme == "http" && uri.host == "127.0.0.1" && uri.port == expectedPort
  }

  private fun isExpectedOrigin(candidateUrl: String?): Boolean {
    if (expectedPort <= 0 || candidateUrl.isNullOrEmpty()) return false
    val uri = runCatching { Uri.parse(candidateUrl) }.getOrNull() ?: return false
    return isExpectedOriginUri(uri)
  }

  private fun parseExpectedLoopbackPort(value: String): Int {
    val uri = runCatching { Uri.parse(value) }.getOrNull() ?: return -1
    if (uri.scheme != "http" || uri.host != "127.0.0.1") return -1
    return uri.port
  }

  private fun findWebView(root: ViewGroup): WebView? {
    for (i in 0 until root.childCount) {
      val child = root.getChildAt(i)
      if (child === rendererContainer || child === liveOverlayView) continue
      if (child is WebView) return child
      if (child is ViewGroup) {
        val nested = findWebView(child)
        if (nested != null) return nested
      }
    }
    return null
  }

  private fun isAncestorOf(parent: View, child: View): Boolean {
    if (parent === child) return true
    if (parent !is ViewGroup) return false
    for (i in 0 until parent.childCount) {
      if (isAncestorOf(parent.getChildAt(i), child)) return true
    }
    return false
  }

  companion object {
    private const val NATIVE_CHILD_OFFSET = 2
    private const val BRIDGE_NAME = "linkshellAndroidScreen"
    // The host's words, kept as they are: the app compares them (`lib/screen-session.tsx`) and shows them in its own language.
    private const val SCREEN_TAKEN_MESSAGE = "屏幕画面被另一台设备接手了"
    private const val SCREEN_IDLE_MESSAGE = "长时间没有操作，画面已断开"
    private val ALLOWED_INPUT_KINDS = setOf(
      "move",
      "scroll",
      "down",
      "up",
      "key",
      "keydown",
      "keyup",
      "text",
      "prompt",
      "releaseAll",
    )

    private val bridgeRandom = SecureRandom()

    private fun generateBridgeToken(): String {
      val bytes = ByteArray(16)
      bridgeRandom.nextBytes(bytes)
      val sb = StringBuilder(32)
      for (b in bytes) {
        val v = b.toInt() and 0xFF
        sb.append("0123456789abcdef"[v ushr 4])
        sb.append("0123456789abcdef"[v and 0x0F])
      }
      return sb.toString()
    }

    private fun buildShimScript(token: String?, expectedOrigin: String): String {
      val originLiteral = JSONObject.quote(expectedOrigin)
      val postExpr = if (token != null) {
        val tokenLiteral = JSONObject.quote(token)
        "window.linkshellAndroidScreen.postMessage($tokenLiteral, JSON.stringify(msg));"
      } else {
        "window.linkshellAndroidScreen.postMessage(JSON.stringify(msg));"
      }
      return """
        (function() {
          try {
            if (window !== window.top) return;
            if (window.location && window.location.origin !== $originLiteral) return;
            if (!window.linkshellAndroidScreen) return;
            if (!window.__linkshellChrome || typeof window.__linkshellChrome !== 'object') {
              window.__linkshellChrome = {};
            }
            window.__linkshellChrome.nativePicture = true;
            window.__linkshellChrome.nativeLoading = true;
            if (!window.webkit) window.webkit = {};
            if (!window.webkit.messageHandlers) window.webkit.messageHandlers = {};
            if (!window.webkit.messageHandlers.linkshellScreen) {
              window.webkit.messageHandlers.linkshellScreen = {
                postMessage: function(msg) {
                  $postExpr
                }
              };
            }
            window.__linkshellScreenAndroidReady = true;
          } catch (e) {}
        })();
      """.trimIndent()
    }

    private fun buildEnsureShimScript(token: String?, expectedOrigin: String): String {
      val originLiteral = JSONObject.quote(expectedOrigin)
      val postExpr = if (token != null) {
        val tokenLiteral = JSONObject.quote(token)
        "window.linkshellAndroidScreen.postMessage($tokenLiteral, JSON.stringify(msg));"
      } else {
        "window.linkshellAndroidScreen.postMessage(JSON.stringify(msg));"
      }
      return """
        (function() {
          try {
            if (window !== window.top) return 'ignored';
            if (window.location && window.location.origin !== $originLiteral) return 'ignored';
            if (!window.linkshellAndroidScreen) return 'need-reload';
            if (
              window.__linkshellScreenAndroidReady &&
              window.webkit &&
              window.webkit.messageHandlers &&
              window.webkit.messageHandlers.linkshellScreen &&
              window.linkshellNative
            ) {
              return 'ready';
            }
            if (!window.__linkshellChrome || typeof window.__linkshellChrome !== 'object') {
              window.__linkshellChrome = {};
            }
            window.__linkshellChrome.nativePicture = true;
            window.__linkshellChrome.nativeLoading = true;
            if (!window.webkit) window.webkit = {};
            if (!window.webkit.messageHandlers) window.webkit.messageHandlers = {};
            if (!window.webkit.messageHandlers.linkshellScreen) {
              window.webkit.messageHandlers.linkshellScreen = {
                postMessage: function(msg) {
                  $postExpr
                }
              };
            }
            return (window.__linkshellScreenAndroidReady && window.linkshellNative) ? 'ready' : 'need-reload';
          } catch (e) {
            return 'error';
          }
        })();
      """.trimIndent()
    }
  }
}
