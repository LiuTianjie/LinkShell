package expo.modules.linkscreen

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.view.Surface
import java.nio.ByteBuffer
import java.util.ArrayDeque
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock

/**
 * Zero-copy low-latency hardware video decoder (`video/hevc` + `video/avc`) backed by Android
 * `MediaCodec` rendering directly to a `SurfaceView`'s `Surface`.
 *
 * Key invariants:
 * - 24-frame / 150 ms bounded decode mailbox with instant KEY/LTR backlog superseding and
 *   front-anchor preservation when trailing delta frames overflow.
 * - `refFrameId` continuity check before feeding hardware MediaCodec: missing predecessors report
 *   soft `NativeDecodeStatus.DISCONTINUITY` (`decode_ok = 2`) preserving LTR DPB, while cold start,
 *   parameter-set mismatch, or actual `MediaCodec` errors report `NativeDecodeStatus.ERROR` (`decode_ok = 0`).
 * - Synchronous `detachSurface()` releases `MediaCodec` before `SurfaceHolder.Callback.surfaceDestroyed`
 *   returns so SurfaceFlinger never encounters a dangling BufferQueue producer.
 */
internal class NativeVideoDecoderAndroid(
  private val maxFps: Int,
  private val onDecodeFeedback: (frameId: Int, ltrToken: Int, decodeOk: Int) -> Unit,
  private val onFrameRendered: (width: Int, height: Int, codec: NativeVideoCodec) -> Unit,
  private val onTerminalFailure: (reason: String) -> Unit,
) {
  companion object {
    const val MAX_PENDING_DECODE_FRAMES = 24
    const val MAX_PENDING_DECODE_AGE_MS = 150L
    private const val MAX_CONSECUTIVE_KEY_FAILURES = 3
    private const val INPUT_DEQUEUE_TIMEOUT_US = 8_000L
    private const val OUTPUT_FIRST_POLL_KEY_US = 8_000L
    private const val OUTPUT_FIRST_POLL_DELTA_US = 2_000L

    private val ANNEX_B_START_CODE = byteArrayOf(0, 0, 0, 1)

    private val cachedHardwareHevc: Boolean by lazy {
      probeHardwareDecoder(MediaFormat.MIMETYPE_VIDEO_HEVC)
    }

    fun hasHardwareHevcDecoder(): Boolean = cachedHardwareHevc

    private fun isHardwareCodecInfo(info: MediaCodecInfo): Boolean {
      return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        info.isHardwareAccelerated
      } else {
        !info.name.startsWith("OMX.google.", ignoreCase = true) &&
          !info.name.startsWith("c2.android.", ignoreCase = true)
      }
    }

    private fun probeHardwareDecoder(mimeType: String): Boolean {
      return runCatching {
        val list = MediaCodecList(MediaCodecList.REGULAR_CODECS)
        list.codecInfos.any { info ->
          !info.isEncoder &&
            info.supportedTypes.any { it.equals(mimeType, ignoreCase = true) } &&
            isHardwareCodecInfo(info)
        }
      }.getOrDefault(false)
    }

    private fun findPreferredHardwareDecoderName(mimeType: String): String? {
      return runCatching {
        val list = MediaCodecList(MediaCodecList.REGULAR_CODECS)
        val candidates = list.codecInfos.filter { info ->
          !info.isEncoder &&
            info.supportedTypes.any { it.equals(mimeType, ignoreCase = true) } &&
            isHardwareCodecInfo(info)
        }
        // Prefer Codec2 hardware decoders (`c2.*`) when available, then any hardware decoder.
        candidates.firstOrNull { it.name.startsWith("c2.", ignoreCase = true) }?.name
          ?: candidates.firstOrNull()?.name
      }.getOrNull()
    }
    internal data class NalSlice(
      val offset: Int,
      val length: Int,
      val kind: Int,
    )

    internal fun parseAnnexBNals(data: ByteArray, codec: NativeVideoCodec): List<NalSlice> {
      val n = data.size
      if (n < 4) return emptyList()
      val result = ArrayList<NalSlice>(6)
      var i = 0
      var nalStart = -1

      fun flushNal(limit: Int) {
        if (nalStart < 0) return
        var end = limit
        while (end > nalStart && data[end - 1].toInt() == 0) end -= 1
        val len = end - nalStart
        if (len > 0) {
          val kind = extractNalKind(data, nalStart, len, codec)
          if (kind >= 0) {
            result.add(NalSlice(offset = nalStart, length = len, kind = kind))
          }
        }
      }

      while (i + 2 < n) {
        if (data[i].toInt() == 0 && data[i + 1].toInt() == 0 && data[i + 2].toInt() == 1) {
          flushNal(i)
          i += 3
          nalStart = i
        } else {
          i += 1
        }
      }
      flushNal(n)
      return result
    }

    internal fun extractNalKind(data: ByteArray, offset: Int, len: Int, codec: NativeVideoCodec): Int {
      if (len <= 0) return -1
      val first = data[offset].toInt() and 0xFF
      if ((first and 0x80) != 0) return -1
      return if (codec == NativeVideoCodec.H264) {
        first and 0x1F
      } else {
        if (len < 2 || ((data[offset + 1].toInt() and 0x07) == 0)) return -1
        (first ushr 1) and 0x3F
      }
    }

    internal fun isPicture(kind: Int, codec: NativeVideoCodec): Boolean =
      if (codec == NativeVideoCodec.H264) kind in 1..5 else kind in 0..31

    internal fun isKey(kind: Int, codec: NativeVideoCodec): Boolean =
      if (codec == NativeVideoCodec.H264) kind == 5 else kind in 16..21

    internal fun isDelimiter(kind: Int, codec: NativeVideoCodec): Boolean =
      kind == (if (codec == NativeVideoCodec.H264) 9 else 35)
  }

  private data class PendingFrame(
    val meta: NativeFrameMeta,
    val data: ByteArray,
    val enqueuedAtMs: Long,
  )

  private enum class SingleFrameOutcome {
    DECODED,
    PARAMETER_SETS_ONLY,
    DISCONTINUITY,
    ERROR,
    NO_SURFACE,
  }

  private val mailboxLock = ReentrantLock()
  private val mailboxSignal = mailboxLock.newCondition()
  private val pendingFrames = ArrayDeque<PendingFrame>(MAX_PENDING_DECODE_FRAMES + 2)
  private var pendingReset = false
  private var pendingRecovery = false

  private val codecLock = ReentrantLock()
  private var activeSurface: Surface? = null
  private var deferredKeyframe: PendingFrame? = null
  private var mediaCodec: MediaCodec? = null
  private var activeCodec: NativeVideoCodec = NativeVideoCodec.H264
  private var activeChroma: NativeChromaMode = NativeChromaMode.YUV420
  private var configuredWidth = 0
  private var configuredHeight = 0
  private var outputWidth = 0
  private var outputHeight = 0
  private val parameters = HashMap<Int, ByteArray>()
  private val pendingParameters = HashMap<Int, ByteArray>()
  private var needsKey = true
  private var recoveryRequiresTrueKey = true
  private var lastDecodedFrameId: Int? = null
  private var consecutiveKeyFailures = 0
  private var terminalFailureEmitted = false
  private var lastPtsUs = 0L
  private var framePtsStepIndex = 0L

  private val paused = AtomicBoolean(false)
  private val stopped = AtomicBoolean(false)
  private val shedCount = AtomicLong(0L)
  private val renderedFramesCount = AtomicLong(0L)

  private val workerThread: Thread = Thread({
    runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_DISPLAY) }
    decodeLoop()
  }, "LinkShellVideoDecode").apply {
    isDaemon = true
    start()
  }

  val decodeShedCount: Long get() = shedCount.get()
  val decodedFramesTotal: Long get() = renderedFramesCount.get()

  fun setPaused(isPaused: Boolean) {
    val prev = paused.getAndSet(isPaused)
    if (prev == isPaused) return
    if (isPaused) {
      mailboxLock.lock()
      try {
        pendingFrames.clear()
        pendingRecovery = true
      } finally {
        mailboxLock.unlock()
      }
    } else {
      markNeedsRecovery()
    }
  }

  fun attachSurface(surface: Surface?) {
    if (stopped.get() || surface == null || !surface.isValid) return
    var replayKey: PendingFrame? = null
    codecLock.lock()
    try {
      if (activeSurface === surface && mediaCodec != null) return
      activeSurface = surface
      val existing = mediaCodec
      if (existing != null) {
        val switched = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          runCatching {
            existing.setOutputSurface(surface)
            true
          }.getOrDefault(false)
        } else {
          false
        }
        if (!switched) {
          invalidateCodecLocked()
        }
      }
      if (mediaCodec == null && deferredKeyframe != null) {
        replayKey = deferredKeyframe
        deferredKeyframe = null
      }
    } finally {
      codecLock.unlock()
    }
    if (replayKey != null) {
      enqueueFrame(replayKey.meta, replayKey.data)
    }
  }

  /**
   * Synchronously detaches the output `Surface` and releases `MediaCodec` before
   * `SurfaceHolder.Callback.surfaceDestroyed` returns so SurfaceFlinger never holds a stale producer.
   */
  fun detachSurface() {
    codecLock.lock()
    try {
      activeSurface = null
      invalidateCodecLocked()
    } finally {
      codecLock.unlock()
    }
  }

  fun requestReset() {
    mailboxLock.lock()
    try {
      pendingFrames.clear()
      pendingRecovery = false
      pendingReset = true
      mailboxSignal.signal()
    } finally {
      mailboxLock.unlock()
    }
  }

  fun markNeedsRecovery() {
    mailboxLock.lock()
    try {
      pendingRecovery = true
      mailboxSignal.signal()
    } finally {
      mailboxLock.unlock()
    }
  }

  fun enqueueFrame(meta: NativeFrameMeta, data: ByteArray) {
    if (stopped.get() || paused.get() || data.isEmpty()) return
    val nowMs = SystemClock.elapsedRealtime()
    var shedFrameId: Int? = null

    mailboxLock.lock()
    try {
      if (stopped.get()) return
      val entry = PendingFrame(meta = meta, data = data, enqueuedAtMs = nowMs)
      if (meta.isKey || meta.isLtrRefresh) {
        // Independent frame immediately supersedes any queued stale backlog.
        pendingFrames.clear()
        pendingFrames.addLast(entry)
      } else {
        var oldestDeltaAgeMs = 0L
        for (queued in pendingFrames) {
          if (!queued.meta.isKey && !queued.meta.isLtrRefresh) {
            oldestDeltaAgeMs = nowMs - queued.enqueuedAtMs
            break
          }
        }
        val countOverflow = pendingFrames.size >= MAX_PENDING_DECODE_FRAMES
        val ageOverflow = oldestDeltaAgeMs > MAX_PENDING_DECODE_AGE_MS
        if (!countOverflow && !ageOverflow) {
          pendingFrames.addLast(entry)
        } else {
          // Preserve an unread front KEY/LTR anchor when trailing delta frames overflow behind it.
          val front = pendingFrames.peekFirst()
          val frontAnchor = if (front != null && (front.meta.isKey || front.meta.isLtrRefresh)) front else null
          pendingFrames.clear()
          if (frontAnchor != null) {
            pendingFrames.addLast(frontAnchor)
          } else {
            pendingRecovery = true
          }
          shedCount.incrementAndGet()
          shedFrameId = meta.frameId
        }
      }
      mailboxSignal.signal()
    } finally {
      mailboxLock.unlock()
    }

    if (shedFrameId != null) {
      onDecodeFeedback(shedFrameId, 0, NativeDecodeStatus.DISCONTINUITY)
    }
  }

  fun stop() {
    if (!stopped.compareAndSet(false, true)) return
    mailboxLock.lock()
    try {
      pendingFrames.clear()
      mailboxSignal.signalAll()
    } finally {
      mailboxLock.unlock()
    }
    if (Thread.currentThread() !== workerThread) {
      runCatching { workerThread.join(600L) }
    }
    codecLock.lock()
    try {
      activeSurface = null
      deferredKeyframe = null
      resetStateLocked()
    } finally {
      codecLock.unlock()
    }
  }

  private fun decodeLoop() {
    while (!stopped.get()) {
      var doReset = false
      var doMarkRecovery = false
      var staleShedFrameId: Int? = null
      var next: PendingFrame? = null

      mailboxLock.lock()
      try {
        while (!stopped.get() && !pendingReset && !pendingRecovery && pendingFrames.isEmpty()) {
          runCatching { mailboxSignal.await() }
        }
        if (stopped.get()) break

        doReset = pendingReset
        pendingReset = false
        doMarkRecovery = !doReset && pendingRecovery
        pendingRecovery = false

        if (pendingFrames.isNotEmpty()) {
          val head = pendingFrames.removeFirst()
          val nowMs = SystemClock.elapsedRealtime()
          if (
            !doReset &&
            !head.meta.isKey &&
            !head.meta.isLtrRefresh &&
            pendingFrames.isNotEmpty() &&
            (nowMs - head.enqueuedAtMs) > MAX_PENDING_DECODE_AGE_MS
          ) {
            val newestId = pendingFrames.peekLast()?.meta?.frameId ?: head.meta.frameId
            pendingFrames.clear()
            shedCount.incrementAndGet()
            doMarkRecovery = true
            staleShedFrameId = newestId
          } else {
            next = head
          }
        }
      } finally {
        mailboxLock.unlock()
      }

      if (doReset) {
        codecLock.lock()
        try {
          resetStateLocked()
        } finally {
          codecLock.unlock()
        }
      } else if (doMarkRecovery) {
        codecLock.lock()
        try {
          needsKey = true
          if (mediaCodec == null) {
            recoveryRequiresTrueKey = true
          }
        } finally {
          codecLock.unlock()
        }
      }

      if (staleShedFrameId != null) {
        onDecodeFeedback(staleShedFrameId, 0, NativeDecodeStatus.DISCONTINUITY)
        continue
      }

      val item = next ?: continue
      if (paused.get() || stopped.get()) continue

      var outcome = SingleFrameOutcome.ERROR
      var renderedCount = 0
      var renderedW = 0
      var renderedH = 0
      var terminalFailNow = false

      codecLock.lock()
      try {
        val result = decodeFrameLocked(item)
        outcome = result.first
        renderedCount = result.second
        renderedW = if (outputWidth > 0) outputWidth else item.meta.width
        renderedH = if (outputHeight > 0) outputHeight else item.meta.height
        if (outcome == SingleFrameOutcome.ERROR && consecutiveKeyFailures >= MAX_CONSECUTIVE_KEY_FAILURES && !terminalFailureEmitted) {
          terminalFailureEmitted = true
          terminalFailNow = true
        }
      } finally {
        codecLock.unlock()
      }

      when (outcome) {
        SingleFrameOutcome.DECODED -> {
          onDecodeFeedback(item.meta.frameId, item.meta.ltrToken, NativeDecodeStatus.OK)
          if (renderedCount > 0 && renderedW > 0 && renderedH > 0) {
            renderedFramesCount.addAndGet(renderedCount.toLong())
            onFrameRendered(renderedW, renderedH, item.meta.codec)
          }
        }
        SingleFrameOutcome.PARAMETER_SETS_ONLY -> {
          onDecodeFeedback(item.meta.frameId, 0, NativeDecodeStatus.OK)
        }
        SingleFrameOutcome.DISCONTINUITY -> {
          onDecodeFeedback(item.meta.frameId, 0, NativeDecodeStatus.DISCONTINUITY)
        }
        SingleFrameOutcome.ERROR -> {
          onDecodeFeedback(item.meta.frameId, 0, NativeDecodeStatus.ERROR)
        }
        SingleFrameOutcome.NO_SURFACE -> {
          // Surface is temporarily detached during layout/lifecycle transition; avoid false IDR failure count.
        }
      }

      if (terminalFailNow) {
        onTerminalFailure("硬件视频解码失败")
      }
    }
  }

  private fun decodeFrameLocked(item: PendingFrame): Pair<SingleFrameOutcome, Int> {
    val meta = item.meta
    if (meta.codec != activeCodec || meta.chroma != activeChroma) {
      resetStateLocked()
      activeCodec = meta.codec
      activeChroma = meta.chroma
    }

    val slices = parseAnnexBNals(item.data, activeCodec)
    val paramKinds = if (activeCodec == NativeVideoCodec.H264) intArrayOf(7, 8) else intArrayOf(32, 33, 34)
    val parsedParams = HashMap<Int, ByteArray>(4)
    val pictureSlices = ArrayList<NalSlice>(slices.size)
    var hasPicture = false
    var hasKey = false

    for (nal in slices) {
      if (nal.kind in paramKinds) {
        parsedParams[nal.kind] = item.data.copyOfRange(nal.offset, nal.offset + nal.length)
      } else if (!isDelimiter(nal.kind, activeCodec)) {
        pictureSlices.add(nal)
        if (isPicture(nal.kind, activeCodec)) hasPicture = true
        if (isKey(nal.kind, activeCodec)) hasKey = true
      }
    }

    for ((k, v) in parsedParams) {
      pendingParameters[k] = v
    }

    if (!hasPicture) {
      val outcome = if (parsedParams.isEmpty()) SingleFrameOutcome.ERROR else SingleFrameOutcome.PARAMETER_SETS_ONLY
      return outcome to 0
    }

    val surface = activeSurface
    if (surface == null || !surface.isValid) {
      if (hasKey) {
        deferredKeyframe = item
      }
      return SingleFrameOutcome.NO_SURFACE to 0
    }

    // Continuity & recovery gating BEFORE feeding MediaCodec so missing predecessors never corrupt DPB.
    if (mediaCodec == null) {
      if (!hasKey) return SingleFrameOutcome.ERROR to 0
    } else if (!hasKey && !meta.isLtrRefresh) {
      if (needsKey) {
        val outcome = if (recoveryRequiresTrueKey) SingleFrameOutcome.ERROR else SingleFrameOutcome.DISCONTINUITY
        return outcome to 0
      }
      val lastId = lastDecodedFrameId
      if (lastId != null) {
        if (meta.refFrameId != 0) {
          if (meta.refFrameId != lastId) {
            needsKey = true
            recoveryRequiresTrueKey = false
            return SingleFrameOutcome.DISCONTINUITY to 0
          }
        } else if (meta.frameId != 0 && meta.frameId != (lastId + 1)) {
          needsKey = true
          recoveryRequiresTrueKey = false
          return SingleFrameOutcome.DISCONTINUITY to 0
        }
      }
    }

    if (hasKey) {
      val candidate = HashMap(parameters)
      candidate.putAll(pendingParameters)
      if (!paramKinds.all { candidate.containsKey(it) }) {
        return SingleFrameOutcome.ERROR to 0
      }
      val dimensionsChanged =
        meta.width > 0 && meta.height > 0 &&
          (meta.width != configuredWidth || meta.height != configuredHeight)
      if (mediaCodec == null || !paramMapsEqual(candidate, parameters) || dimensionsChanged) {
        val targetW = if (meta.width > 0) meta.width else 1920
        val targetH = if (meta.height > 0) meta.height else 1080
        invalidateCodecLocked()
        if (!createAndConfigureCodecLocked(activeCodec, targetW, targetH, candidate, surface)) {
          consecutiveKeyFailures += 1
          invalidateCodecLocked()
          return SingleFrameOutcome.ERROR to 0
        }
        parameters.clear()
        parameters.putAll(candidate)
        configuredWidth = targetW
        configuredHeight = targetH
        outputWidth = targetW
        outputHeight = targetH
      }
      pendingParameters.clear()
    } else if (pendingParameters.isNotEmpty() && pendingParameters.any { (k, v) -> !v.contentEquals(parameters[k]) }) {
      needsKey = true
      recoveryRequiresTrueKey = true
      return SingleFrameOutcome.ERROR to 0
    }

    val codec = mediaCodec ?: return SingleFrameOutcome.ERROR to 0

    // Assemble Annex-B access unit (prepend current parameter sets on keyframes for maximum OEM compatibility).
    var totalBytes = 0
    if (hasKey) {
      for (k in paramKinds) {
        val ps = parameters[k] ?: continue
        totalBytes += 4 + ps.size
      }
    }
    for (nal in pictureSlices) {
      totalBytes += 4 + nal.length
    }
    if (totalBytes <= 0) return SingleFrameOutcome.ERROR to 0

    val ptsUs = nextPresentationTimeUs(meta.capturedUs)
    return try {
      var rendered = 0
      var inputIndex = codec.dequeueInputBuffer(INPUT_DEQUEUE_TIMEOUT_US)
      if (inputIndex < 0) {
        // Drain pending outputs once to free pipeline slots before retrying input dequeue.
        rendered += drainOutputBuffersLocked(codec, 0L)
        inputIndex = codec.dequeueInputBuffer(INPUT_DEQUEUE_TIMEOUT_US)
      }
      if (inputIndex < 0) {
        // Decoder stalled: trigger soft discontinuity without immediately destroying DPB unless keyframe.
        if (hasKey) {
          consecutiveKeyFailures += 1
          invalidateCodecLocked()
          return SingleFrameOutcome.ERROR to rendered
        }
        needsKey = true
        recoveryRequiresTrueKey = false
        return SingleFrameOutcome.DISCONTINUITY to rendered
      }

      val inputBuffer = codec.getInputBuffer(inputIndex) ?: run {
        invalidateCodecLocked()
        if (hasKey) consecutiveKeyFailures += 1
        return SingleFrameOutcome.ERROR to rendered
      }
      if (inputBuffer.capacity() < totalBytes) {
        codec.queueInputBuffer(inputIndex, 0, 0, ptsUs, 0)
        invalidateCodecLocked()
        if (hasKey) consecutiveKeyFailures += 1
        return SingleFrameOutcome.ERROR to rendered
      }

      inputBuffer.clear()
      if (hasKey) {
        for (k in paramKinds) {
          val ps = parameters[k] ?: continue
          inputBuffer.put(ANNEX_B_START_CODE)
          inputBuffer.put(ps)
        }
      }
      for (nal in pictureSlices) {
        inputBuffer.put(ANNEX_B_START_CODE)
        inputBuffer.put(item.data, nal.offset, nal.length)
      }

      val bufferFlags = if (hasKey) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
      codec.queueInputBuffer(inputIndex, 0, totalBytes, ptsUs, bufferFlags)

      val firstPollUs = if (hasKey) OUTPUT_FIRST_POLL_KEY_US else OUTPUT_FIRST_POLL_DELTA_US
      rendered += drainOutputBuffersLocked(codec, firstPollUs)

      needsKey = false
      recoveryRequiresTrueKey = false
      consecutiveKeyFailures = 0
      if (meta.frameId != 0) {
        lastDecodedFrameId = meta.frameId
      }
      SingleFrameOutcome.DECODED to rendered
    } catch (_: Throwable) {
      if (hasKey) {
        consecutiveKeyFailures += 1
        invalidateCodecLocked()
      } else if (meta.isLtrRefresh) {
        invalidateCodecLocked()
      } else {
        // Hard MediaCodec exception on delta: release cleanly so next IDR recovers with a fresh codec.
        invalidateCodecLocked()
      }
      SingleFrameOutcome.ERROR to 0
    }
  }

  private fun drainOutputBuffersLocked(codec: MediaCodec, initialTimeoutUs: Long): Int {
    val info = MediaCodec.BufferInfo()
    var timeoutUs = initialTimeoutUs
    var iterations = 0
    var rendered = 0
    while (iterations < 8) {
      iterations += 1
      val outIndex = codec.dequeueOutputBuffer(info, timeoutUs)
      when {
        outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
          updateOutputResolutionFromFormat(codec.outputFormat)
          timeoutUs = 0L
        }
        outIndex >= 0 -> {
          val shouldRender = info.size > 0 && activeSurface?.isValid == true
          codec.releaseOutputBuffer(outIndex, shouldRender)
          if (shouldRender) rendered += 1
          timeoutUs = 0L
        }
        else -> break
      }
    }
    return rendered
  }

  private fun updateOutputResolutionFromFormat(format: MediaFormat) {
    val cropW = if (
      format.containsKey("crop-left") && format.containsKey("crop-right")
    ) {
      format.getInteger("crop-right") - format.getInteger("crop-left") + 1
    } else {
      0
    }
    val cropH = if (
      format.containsKey("crop-top") && format.containsKey("crop-bottom")
    ) {
      format.getInteger("crop-bottom") - format.getInteger("crop-top") + 1
    } else {
      0
    }
    val w = if (cropW > 0) cropW else if (format.containsKey(MediaFormat.KEY_WIDTH)) format.getInteger(MediaFormat.KEY_WIDTH) else 0
    val h = if (cropH > 0) cropH else if (format.containsKey(MediaFormat.KEY_HEIGHT)) format.getInteger(MediaFormat.KEY_HEIGHT) else 0
    if (w > 0 && h > 0) {
      outputWidth = w
      outputHeight = h
    }
  }

  private fun createAndConfigureCodecLocked(
    codecKind: NativeVideoCodec,
    width: Int,
    height: Int,
    paramSets: Map<Int, ByteArray>,
    surface: Surface,
  ): Boolean {
    val mime = codecKind.mimeType
    val hwName = findPreferredHardwareDecoderName(mime)

    // Attempt 1: hardware decoder with API 30+ KEY_LOW_LATENCY + vendor low-latency hints.
    if (tryConfigureCodec(mime, hwName, width, height, paramSets, surface, includeLowLatencyHints = true)) {
      return true
    }
    // Attempt 2: same hardware decoder with clean standard MediaFormat (strict OEM fallback).
    if (hwName != null && tryConfigureCodec(mime, hwName, width, height, paramSets, surface, includeLowLatencyHints = false)) {
      return true
    }
    // Attempt 3: system default decoder by MIME without vendor hints.
    return tryConfigureCodec(mime, null, width, height, paramSets, surface, includeLowLatencyHints = false)
  }

  private fun tryConfigureCodec(
    mime: String,
    codecName: String?,
    width: Int,
    height: Int,
    paramSets: Map<Int, ByteArray>,
    surface: Surface,
    includeLowLatencyHints: Boolean,
  ): Boolean {
    var codec: MediaCodec? = null
    return try {
      codec = if (codecName != null) {
        MediaCodec.createByCodecName(codecName)
      } else {
        MediaCodec.createDecoderByType(mime)
      }
      val format = MediaFormat.createVideoFormat(mime, width, height)
      attachCsdBuffers(format, mime, paramSets)
      if (includeLowLatencyHints) {
        applyLowLatencyHints(format, maxFps)
      }
      codec.configure(format, surface, null, 0)
      codec.start()
      mediaCodec = codec
      true
    } catch (_: Throwable) {
      runCatching { codec?.release() }
      false
    }
  }

  private fun attachCsdBuffers(format: MediaFormat, mime: String, paramSets: Map<Int, ByteArray>) {
    if (mime == MediaFormat.MIMETYPE_VIDEO_AVC) {
      val sps = paramSets[7]
      val pps = paramSets[8]
      if (sps != null) {
        format.setByteBuffer("csd-0", ByteBuffer.wrap(ANNEX_B_START_CODE + sps))
      }
      if (pps != null) {
        format.setByteBuffer("csd-1", ByteBuffer.wrap(ANNEX_B_START_CODE + pps))
      }
    } else if (mime == MediaFormat.MIMETYPE_VIDEO_HEVC) {
      val vps = paramSets[32]
      val sps = paramSets[33]
      val pps = paramSets[34]
      if (vps != null && sps != null && pps != null) {
        val combined = ByteArray(12 + vps.size + sps.size + pps.size)
        var pos = 0
        for (ps in arrayOf(vps, sps, pps)) {
          System.arraycopy(ANNEX_B_START_CODE, 0, combined, pos, 4)
          pos += 4
          System.arraycopy(ps, 0, combined, pos, ps.size)
          pos += ps.size
        }
        format.setByteBuffer("csd-0", ByteBuffer.wrap(combined))
      }
    }
  }

  private fun applyLowLatencyHints(format: MediaFormat, targetFps: Int) {
    runCatching {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
      }
    }
    runCatching { format.setInteger(MediaFormat.KEY_PRIORITY, 0) }
    runCatching { format.setInteger(MediaFormat.KEY_OPERATING_RATE, maxOf(120, targetFps)) }
    // Vendor low-latency hints (Qualcomm, MediaTek, HiSilicon, Exynos/RTC); ignored if unsupported.
    runCatching { format.setInteger("vendor.qti-ext-dec-low-latency.enable", 1) }
    runCatching { format.setInteger("vendor.qti-ext-dec-picture-order.enable", 1) }
    runCatching { format.setInteger("vendor.low-latency.enable", 1) }
    runCatching { format.setInteger("vendor.rtc-ext-dec-low-latency.enable", 1) }
    runCatching { format.setInteger("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req", 1) }
    runCatching { format.setInteger("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-rdy", -1) }
  }

  private fun nextPresentationTimeUs(capturedUs: Long): Long {
    val candidate = if (capturedUs > 0L) capturedUs else {
      framePtsStepIndex += 1L
      framePtsStepIndex * 16_666L
    }
    val monotonic = if (candidate > lastPtsUs) candidate else lastPtsUs + 1_000L
    lastPtsUs = monotonic
    return monotonic
  }

  private fun invalidateCodecLocked() {
    val codec = mediaCodec
    mediaCodec = null
    if (codec != null) {
      runCatching { codec.stop() }
      runCatching { codec.release() }
    }
    needsKey = true
    recoveryRequiresTrueKey = true
    lastDecodedFrameId = null
  }

  private fun resetStateLocked() {
    invalidateCodecLocked()
    parameters.clear()
    pendingParameters.clear()
    configuredWidth = 0
    configuredHeight = 0
    outputWidth = 0
    outputHeight = 0
    consecutiveKeyFailures = 0
    terminalFailureEmitted = false
  }

  private fun paramMapsEqual(a: Map<Int, ByteArray>, b: Map<Int, ByteArray>): Boolean {
    if (a.size != b.size) return false
    for ((k, v) in a) {
      val other = b[k] ?: return false
      if (!v.contentEquals(other)) return false
    }
    return true
  }
}
