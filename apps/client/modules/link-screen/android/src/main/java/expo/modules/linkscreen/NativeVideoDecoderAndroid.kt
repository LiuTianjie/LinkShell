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
import java.util.concurrent.TimeUnit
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
/** The decoder's terminal failure; the connection words it in the app's language. */
internal const val HARDWARE_DECODE_FAILED = "hardware_decode_failed"

internal class NativeVideoDecoderAndroid(
  private val maxFps: Int,
  private val onDecodeFeedback: (frameId: Int, ltrToken: Int, decodeOk: Int) -> Unit,
  private val onFrameRendered: (width: Int, height: Int, codec: NativeVideoCodec) -> Unit,
  private val onTerminalFailure: (reason: String) -> Unit,
) {
  companion object {
    const val MAX_PENDING_DECODE_FRAMES = 24
    const val MAX_PENDING_DECODE_AGE_MS = 400L
    private const val MAX_CONSECUTIVE_KEY_FAILURES = 3
    private const val INPUT_DEQUEUE_TIMEOUT_US = 8_000L
    private const val OUTPUT_FIRST_POLL_KEY_US = 45_000L
    private const val OUTPUT_FIRST_POLL_DELTA_US = 2_000L
    private const val PENDING_OUTPUT_DRAIN_WAIT_MS = 8L
    private const val MAX_IDLE_OUTPUT_DRAIN_POLLS = 16
    private const val MIN_MAX_INPUT_BYTES = 2 * 1024 * 1024
    private const val MAX_MAX_INPUT_BYTES = 8 * 1024 * 1024

    internal fun computeMaxInputSize(width: Int, height: Int): Int {
      val pixels = width.coerceAtLeast(1).toLong() * height.coerceAtLeast(1).toLong()
      return pixels.coerceIn(MIN_MAX_INPUT_BYTES.toLong(), MAX_MAX_INPUT_BYTES.toLong()).toInt()
    }

    /**
     * In Android `MediaCodec` Surface output mode, hardware Codec2 decoders (`c2.qti.*`, Tensor,
     * Exynos, MediaTek) routinely report `info.size == 0` for valid GPU `GraphicBuffer` frames.
     * Never gate rendering on `info.size > 0`; only skip empty EOS markers or invalid surfaces.
     */
    internal fun shouldRenderSurfaceOutput(bufferFlags: Int, bufferSize: Int, surfaceValid: Boolean): Boolean {
      if (!surfaceValid) return false
      val isEos = (bufferFlags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0
      return !(isEos && bufferSize == 0)
    }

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

  private data class DrainResult(
    val renderedCount: Int = 0,
    val ackedLtrs: List<Pair<Int, Int>> = emptyList(),
  )

  private data class FrameDecodeStep(
    val outcome: SingleFrameOutcome,
    val renderedCount: Int = 0,
    val ackedLtrs: List<Pair<Int, Int>> = emptyList(),
  )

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
  @Volatile private var pendingOutputs = 0
  @Volatile private var idleDrainPolls = 0
  private val inFlightLtr = InFlightLtrTracker()
  private var lastQueuedCodec = NativeVideoCodec.H264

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

  /**
   * Attaches or updates the output `Surface`. Returns `true` ONLY when no live `MediaCodec` is
   * active and no buffered keyframe is queued/replayed (i.e. caller should request a fresh IDR).
   * Routine `surfaceChanged` callbacks on an already-attached live codec return `false` so layout
   * resizes, orientation changes, and keyboard toggles never trigger spurious IDR storms.
   */
  fun attachSurface(surface: Surface?): Boolean {
    if (stopped.get() || surface == null || !surface.isValid) return false
    var replayKey: PendingFrame? = null
    codecLock.lock()
    try {
      if (activeSurface === surface && mediaCodec != null) return false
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
        if (switched) return false
        invalidateCodecLocked()
      }
      if (mediaCodec == null && deferredKeyframe != null) {
        replayKey = deferredKeyframe
        deferredKeyframe = null
      }
    } finally {
      codecLock.unlock()
    }

    var needsFreshKey = true
    mailboxLock.lock()
    try {
      if (!stopped.get()) {
        if (pendingFrames.isEmpty()) {
          if (replayKey != null && !paused.get()) {
            pendingFrames.addLast(replayKey)
            mailboxSignal.signal()
            needsFreshKey = false
          }
        } else if (pendingFrames.peekFirst()?.meta?.isKey == true) {
          // A newer keyframe is already queued at the front; do not clobber it or force another IDR.
          needsFreshKey = false
        }
      }
    } finally {
      mailboxLock.unlock()
    }
    return needsFreshKey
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
      if (meta.isKey) {
        // True IDR immediately supersedes any queued stale backlog.
        pendingFrames.clear()
        pendingFrames.addLast(entry)
      } else if (meta.isLtrRefresh) {
        // Preserve an unread front true IDR so a subsequent non-IDR LTR refresh cannot evict it
        // while `recoveryRequiresTrueKey` is waiting on that IDR.
        val front = pendingFrames.peekFirst()
        val frontKey = if (front != null && front.meta.isKey) front else null
        pendingFrames.clear()
        if (frontKey != null) {
          pendingFrames.addLast(frontKey)
        }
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
      var drainPendingOnly = false

      mailboxLock.lock()
      try {
        while (!stopped.get() && !pendingReset && !pendingRecovery && pendingFrames.isEmpty()) {
          if (!paused.get() && pendingOutputs > 0 && idleDrainPolls < MAX_IDLE_OUTPUT_DRAIN_POLLS) {
            runCatching { mailboxSignal.await(PENDING_OUTPUT_DRAIN_WAIT_MS, TimeUnit.MILLISECONDS) }
            if (!stopped.get() && !pendingReset && !pendingRecovery && pendingFrames.isEmpty()) {
              drainPendingOnly = true
              break
            }
          } else {
            runCatching { mailboxSignal.await() }
          }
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

      if (drainPendingOnly && next == null && !doReset && !doMarkRecovery) {
        var drained = 0
        var drainedW = 0
        var drainedH = 0
        var drainedCodec = NativeVideoCodec.H264
        var deferredLtrAcks: List<Pair<Int, Int>> = emptyList()
        codecLock.lock()
        try {
          val codec = mediaCodec
          if (codec != null && !paused.get() && !stopped.get() && pendingOutputs > 0) {
            idleDrainPolls += 1
            val drainResult = runCatching { drainOutputBuffersLocked(codec, 0L) }.getOrDefault(DrainResult())
            drained = drainResult.renderedCount
            deferredLtrAcks = drainResult.ackedLtrs
            if (drained > 0) {
              pendingOutputs = maxOf(0, pendingOutputs - drained)
              idleDrainPolls = 0
              drainedW = outputWidth
              drainedH = outputHeight
              drainedCodec = lastQueuedCodec
            }
          } else {
            pendingOutputs = 0
            idleDrainPolls = 0
          }
        } finally {
          codecLock.unlock()
        }
        for ((ackFrameId, ackToken) in deferredLtrAcks) {
          onDecodeFeedback(ackFrameId, ackToken, NativeDecodeStatus.OK)
        }
        if (drained > 0 && drainedW > 0 && drainedH > 0) {
          renderedFramesCount.addAndGet(drained.toLong())
          onFrameRendered(drainedW, drainedH, drainedCodec)
        }
        continue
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

      var step = FrameDecodeStep(SingleFrameOutcome.ERROR)
      var renderedW = 0
      var renderedH = 0
      var terminalFailNow = false

      codecLock.lock()
      try {
        step = decodeFrameLocked(item)
        renderedW = if (outputWidth > 0) outputWidth else item.meta.width
        renderedH = if (outputHeight > 0) outputHeight else item.meta.height
        if (step.outcome == SingleFrameOutcome.ERROR && consecutiveKeyFailures >= MAX_CONSECUTIVE_KEY_FAILURES && !terminalFailureEmitted) {
          terminalFailureEmitted = true
          terminalFailNow = true
        }
      } finally {
        codecLock.unlock()
      }

      when (step.outcome) {
        SingleFrameOutcome.DECODED -> {
          // Acknowledge LTR tokens strictly by rendered output PTS so 1-2 frame MediaCodec
          // pipeline latency neither starves earlier LTR frames nor prematurely confirms newer ones.
          var currentFrameAckToken = 0
          for ((ackFrameId, ackToken) in step.ackedLtrs) {
            if (ackFrameId == item.meta.frameId) {
              currentFrameAckToken = ackToken
            } else {
              onDecodeFeedback(ackFrameId, ackToken, NativeDecodeStatus.OK)
            }
          }
          onDecodeFeedback(item.meta.frameId, currentFrameAckToken, NativeDecodeStatus.OK)
          if (step.renderedCount > 0 && renderedW > 0 && renderedH > 0) {
            renderedFramesCount.addAndGet(step.renderedCount.toLong())
            onFrameRendered(renderedW, renderedH, item.meta.codec)
          }
        }
        SingleFrameOutcome.PARAMETER_SETS_ONLY -> {
          onDecodeFeedback(item.meta.frameId, 0, NativeDecodeStatus.OK)
        }
        SingleFrameOutcome.DISCONTINUITY -> {
          for ((ackFrameId, ackToken) in step.ackedLtrs) {
            onDecodeFeedback(ackFrameId, ackToken, NativeDecodeStatus.OK)
          }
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
        onTerminalFailure(HARDWARE_DECODE_FAILED)
      }
    }
  }

  private fun decodeFrameLocked(item: PendingFrame): FrameDecodeStep {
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
      return FrameDecodeStep(outcome)
    }

    val surface = activeSurface
    if (surface == null || !surface.isValid) {
      if (hasKey) {
        deferredKeyframe = item
      }
      return FrameDecodeStep(SingleFrameOutcome.NO_SURFACE)
    }

    // Continuity & recovery gating BEFORE feeding MediaCodec so missing predecessors never corrupt DPB.
    if (mediaCodec == null) {
      if (!hasKey) return FrameDecodeStep(SingleFrameOutcome.ERROR)
    } else if (!hasKey) {
      if (needsKey) {
        // When DPB corruption or parameter-set mismatch demands a true IDR, reject even non-IDR LTR refreshes.
        if (recoveryRequiresTrueKey) {
          return FrameDecodeStep(SingleFrameOutcome.ERROR)
        }
        if (!meta.isLtrRefresh) {
          return FrameDecodeStep(SingleFrameOutcome.DISCONTINUITY)
        }
      } else if (!meta.isLtrRefresh) {
        val lastId = lastDecodedFrameId
        if (lastId != null) {
          if (meta.refFrameId != 0) {
            if (meta.refFrameId != lastId) {
              needsKey = true
              recoveryRequiresTrueKey = false
              return FrameDecodeStep(SingleFrameOutcome.DISCONTINUITY)
            }
          } else if (meta.frameId != 0 && meta.frameId != (lastId + 1)) {
            needsKey = true
            recoveryRequiresTrueKey = false
            return FrameDecodeStep(SingleFrameOutcome.DISCONTINUITY)
          }
        }
      }
    }

    if (hasKey) {
      val candidate = HashMap(parameters)
      candidate.putAll(pendingParameters)
      if (!paramKinds.all { candidate.containsKey(it) }) {
        return FrameDecodeStep(SingleFrameOutcome.ERROR)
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
          return FrameDecodeStep(SingleFrameOutcome.ERROR)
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
      return FrameDecodeStep(SingleFrameOutcome.ERROR)
    }

    val codec = mediaCodec ?: return FrameDecodeStep(SingleFrameOutcome.ERROR)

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
    if (totalBytes <= 0) return FrameDecodeStep(SingleFrameOutcome.ERROR)

    val ptsUs = nextPresentationTimeUs(meta.capturedUs)
    return try {
      var rendered = 0
      val ackedLtrs = ArrayList<Pair<Int, Int>>(2)
      var inputIndex = codec.dequeueInputBuffer(INPUT_DEQUEUE_TIMEOUT_US)
      if (inputIndex < 0) {
        // Drain pending outputs once to free pipeline slots before retrying input dequeue.
        val preDrain = drainOutputBuffersLocked(codec, 0L)
        rendered += preDrain.renderedCount
        ackedLtrs.addAll(preDrain.ackedLtrs)
        pendingOutputs = maxOf(0, pendingOutputs - preDrain.renderedCount)
        inputIndex = codec.dequeueInputBuffer(INPUT_DEQUEUE_TIMEOUT_US)
      }
      if (inputIndex < 0) {
        // Decoder stalled: trigger soft discontinuity without immediately destroying DPB unless keyframe.
        if (hasKey) {
          consecutiveKeyFailures += 1
          invalidateCodecLocked()
          return FrameDecodeStep(SingleFrameOutcome.ERROR, renderedCount = rendered)
        }
        needsKey = true
        recoveryRequiresTrueKey = false
        return FrameDecodeStep(SingleFrameOutcome.DISCONTINUITY, renderedCount = rendered, ackedLtrs = ackedLtrs)
      }

      val inputBuffer = codec.getInputBuffer(inputIndex) ?: run {
        invalidateCodecLocked()
        if (hasKey) consecutiveKeyFailures += 1
        return FrameDecodeStep(SingleFrameOutcome.ERROR, renderedCount = rendered)
      }
      if (inputBuffer.capacity() < totalBytes) {
        codec.queueInputBuffer(inputIndex, 0, 0, ptsUs, 0)
        invalidateCodecLocked()
        if (hasKey) consecutiveKeyFailures += 1
        return FrameDecodeStep(SingleFrameOutcome.ERROR, renderedCount = rendered)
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
      inFlightLtr.recordInput(ptsUs = ptsUs, frameId = meta.frameId, ltrToken = meta.ltrToken)
      pendingOutputs += 1
      idleDrainPolls = 0
      lastQueuedCodec = meta.codec

      val firstPollUs = if (hasKey || renderedFramesCount.get() == 0L) {
        OUTPUT_FIRST_POLL_KEY_US
      } else {
        OUTPUT_FIRST_POLL_DELTA_US
      }
      val postDrain = drainOutputBuffersLocked(codec, firstPollUs)
      rendered += postDrain.renderedCount
      ackedLtrs.addAll(postDrain.ackedLtrs)
      pendingOutputs = maxOf(0, pendingOutputs - postDrain.renderedCount)

      if (hasKey) {
        deferredKeyframe = null
      }
      needsKey = false
      recoveryRequiresTrueKey = false
      consecutiveKeyFailures = 0
      if (meta.frameId != 0) {
        lastDecodedFrameId = meta.frameId
      }
      FrameDecodeStep(SingleFrameOutcome.DECODED, renderedCount = rendered, ackedLtrs = ackedLtrs)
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
      FrameDecodeStep(SingleFrameOutcome.ERROR)
    }
  }

  private fun drainOutputBuffersLocked(codec: MediaCodec, initialTimeoutUs: Long): DrainResult {
    val info = MediaCodec.BufferInfo()
    val deadlineNs = System.nanoTime() + initialTimeoutUs * 1_000L
    var timeoutUs = initialTimeoutUs
    var iterations = 0
    var rendered = 0
    var ackedLtrs: MutableList<Pair<Int, Int>>? = null
    while (iterations < 8) {
      iterations += 1
      val outIndex = codec.dequeueOutputBuffer(info, timeoutUs)
      when {
        outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
          updateOutputResolutionFromFormat(codec.outputFormat)
          // Keep remaining wait budget after format change so cold-start frame #1 arrives on the same turn.
          timeoutUs = if (rendered > 0) 0L else maxOf(0L, (deadlineNs - System.nanoTime()) / 1_000L)
        }
        outIndex >= 0 -> {
          val shouldRender = shouldRenderSurfaceOutput(
            bufferFlags = info.flags,
            bufferSize = info.size,
            surfaceValid = activeSurface?.isValid == true,
          )
          val outputPtsUs = info.presentationTimeUs
          codec.releaseOutputBuffer(outIndex, shouldRender)
          if (shouldRender) {
            rendered += 1
            val matched = inFlightLtr.onOutputRendered(outputPtsUs)
            if (matched != null) {
              if (ackedLtrs == null) ackedLtrs = ArrayList(2)
              ackedLtrs.add(matched)
            }
          }
          timeoutUs = 0L
        }
        else -> break
      }
    }
    return DrainResult(renderedCount = rendered, ackedLtrs = ackedLtrs ?: emptyList())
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
      format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, computeMaxInputSize(width, height))
      attachCsdBuffers(format, mime, paramSets)
      if (includeLowLatencyHints) {
        applyLowLatencyHints(format, maxFps)
      }
      codec.configure(format, surface, null, 0)
      runCatching { codec.setVideoScalingMode(MediaCodec.VIDEO_SCALING_MODE_SCALE_TO_FIT) }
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
    pendingOutputs = 0
    idleDrainPolls = 0
    inFlightLtr.clear()
  }

  private fun resetStateLocked() {
    invalidateCodecLocked()
    deferredKeyframe = null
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

/**
 * Tracks queued MediaCodec input frames by presentation timestamp (`ptsUs`) so 1–2 frame hardware
 * pipeline latency confirms each frame's `ltrToken` strictly when that exact frame renders.
 */
internal class InFlightLtrTracker(private val maxEntries: Int = 32) {
  private data class Entry(val ptsUs: Long, val frameId: Int, val ltrToken: Int)

  private val queue = ArrayDeque<Entry>(maxEntries + 2)

  fun clear() = queue.clear()

  fun recordInput(ptsUs: Long, frameId: Int, ltrToken: Int) {
    while (queue.size >= maxEntries) {
      queue.removeFirst()
    }
    queue.addLast(Entry(ptsUs = ptsUs, frameId = frameId, ltrToken = ltrToken))
  }

  fun onOutputRendered(outputPtsUs: Long): Pair<Int, Int>? {
    if (queue.isEmpty()) return null
    if (outputPtsUs <= 0L) {
      val head = queue.removeFirst()
      return if (head.ltrToken != 0) head.frameId to head.ltrToken else null
    }
    var hasExact = false
    for (entry in queue) {
      if (entry.ptsUs == outputPtsUs) {
        hasExact = true
        break
      }
    }
    if (hasExact) {
      while (queue.isNotEmpty()) {
        val head = queue.removeFirst()
        if (head.ptsUs == outputPtsUs) {
          return if (head.ltrToken != 0) head.frameId to head.ltrToken else null
        }
      }
      return null
    }
    val oldest = queue.peekFirst() ?: return null
    if (outputPtsUs < oldest.ptsUs - 500L) return null
    var bestIdx = -1
    var bestDist = Long.MAX_VALUE
    var idx = 0
    for (entry in queue) {
      val dist = kotlin.math.abs(entry.ptsUs - outputPtsUs)
      if (dist <= 500L && dist < bestDist) {
        bestDist = dist
        bestIdx = idx
      }
      idx += 1
    }
    if (bestIdx >= 0) {
      var matched: Entry? = null
      repeat(bestIdx + 1) {
        matched = queue.removeFirst()
      }
      val m = matched
      return if (m != null && m.ltrToken != 0) m.frameId to m.ltrToken else null
    }
    return null
  }
}
