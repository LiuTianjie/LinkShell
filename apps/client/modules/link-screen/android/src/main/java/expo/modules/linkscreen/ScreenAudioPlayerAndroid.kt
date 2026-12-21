package expo.modules.linkscreen

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.MediaCodec
import android.media.MediaFormat
import android.os.Build
import android.os.Process
import android.os.SystemClock
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.roundToInt
import kotlin.math.sqrt

internal object ScreenAudioSpec {
  const val VERSION = 1
  const val CODEC_OPUS = 1
  const val CODEC_PCM16 = 2
  const val CODEC_OPUS_MONO = 3
  const val CODEC_PCM16_MONO = 4
  const val SAMPLE_RATE = 48_000
  const val CHANNELS = 2
  const val MIC_CHANNELS = 1
  const val FRAME_SAMPLES = 960
  const val HEADER_BYTES = 8
  const val MAX_PACKET_BYTES = 4096
  const val MAX_PENDING_PACKETS = 12
  const val MAX_REORDER_WAIT_PACKETS = 3
  const val MAX_REORDER_BUFFER_SIZE = 12
  const val REORDER_DRAIN_DELAY_MS = 30L

  /** Signed 16-bit sequence delta handling wraparound at 65535 -> 0 without false flushes. */
  internal fun seqDiff(a: Int, b: Int): Int = ((a - b) and 0xFFFF).toShort().toInt()
}

internal data class ScreenAudioPacketData(
  val codec: Int,
  val seq: Int,
  val timestampMs: Long,
  val payload: ByteArray,
)

internal fun parseScreenAudioPacket(bytes: ByteArray): ScreenAudioPacketData? {
  if (bytes.size <= ScreenAudioSpec.HEADER_BYTES || bytes.size > ScreenAudioSpec.MAX_PACKET_BYTES) {
    return null
  }
  val version = bytes[0].toInt() and 0xFF
  val codec = bytes[1].toInt() and 0xFF
  if (version != ScreenAudioSpec.VERSION) return null
  if (
    codec != ScreenAudioSpec.CODEC_OPUS &&
    codec != ScreenAudioSpec.CODEC_PCM16 &&
    codec != ScreenAudioSpec.CODEC_OPUS_MONO &&
    codec != ScreenAudioSpec.CODEC_PCM16_MONO
  ) {
    return null
  }

  val seq = ((bytes[2].toInt() and 0xFF) shl 8) or (bytes[3].toInt() and 0xFF)
  val timestampMs =
    ((bytes[4].toLong() and 0xFFL) shl 24) or
      ((bytes[5].toLong() and 0xFFL) shl 16) or
      ((bytes[6].toLong() and 0xFFL) shl 8) or
      (bytes[7].toLong() and 0xFFL)
  val payload = bytes.copyOfRange(ScreenAudioSpec.HEADER_BYTES, bytes.size)
  if (codec == ScreenAudioSpec.CODEC_PCM16 && payload.size % (ScreenAudioSpec.CHANNELS * 2) != 0) {
    return null
  }
  if (codec == ScreenAudioSpec.CODEC_PCM16_MONO && payload.size % 2 != 0) {
    return null
  }
  return ScreenAudioPacketData(codec = codec, seq = seq, timestampMs = timestampMs, payload = payload)
}

/**
 * Bounded 16-bit sequence reorder buffer matching iOS `ScreenAudioPlayer` so minor UDP reordering
 * (1–3 packets) plays cleanly in order without flushing Opus or playing packets backwards.
 */
internal class ScreenAudioReorderBuffer {
  private var nextExpectedSeq: Int = -1
  private val buffered = HashMap<Int, ScreenAudioPacketData>()

  data class PushOutcome(
    val ready: List<ScreenAudioPacketData>,
    val flushDecoder: Boolean = false,
    val needsDrainTimer: Boolean = false,
    val skippedPackets: Int = 0,
  )

  data class GapDrainOutcome(
    val ready: List<ScreenAudioPacketData>,
    val skippedPackets: Int,
  )

  fun reset() {
    nextExpectedSeq = -1
    buffered.clear()
  }

  fun push(packet: ScreenAudioPacketData): PushOutcome {
    val expected = nextExpectedSeq
    if (expected < 0) {
      nextExpectedSeq = (packet.seq + 1) and 0xFFFF
      return PushOutcome(ready = listOf(packet))
    }

    val diff = ScreenAudioSpec.seqDiff(packet.seq, expected)
    if (diff == 0) {
      val out = ArrayList<ScreenAudioPacketData>(4)
      out.add(packet)
      nextExpectedSeq = (expected + 1) and 0xFFFF
      drainConsecutiveInto(out)
      return PushOutcome(ready = out, needsDrainTimer = buffered.isNotEmpty())
    }

    if (diff < 0) {
      // Large backwards jump indicates a fresh stream; otherwise drop late duplicates cleanly.
      if (diff < -300) {
        reset()
        nextExpectedSeq = (packet.seq + 1) and 0xFFFF
        return PushOutcome(ready = listOf(packet), flushDecoder = true)
      }
      return PushOutcome(ready = emptyList(), needsDrainTimer = buffered.isNotEmpty())
    }

    if (diff > 300) {
      reset()
      nextExpectedSeq = (packet.seq + 1) and 0xFFFF
      return PushOutcome(ready = listOf(packet), flushDecoder = true)
    }

    if (buffered.size < ScreenAudioSpec.MAX_REORDER_BUFFER_SIZE) {
      buffered[packet.seq] = packet
    }
    if (diff > ScreenAudioSpec.MAX_REORDER_WAIT_PACKETS || buffered.size > ScreenAudioSpec.MAX_REORDER_WAIT_PACKETS) {
      val gap = advancePastGapWithStats()
      return PushOutcome(
        ready = gap.ready,
        needsDrainTimer = buffered.isNotEmpty(),
        skippedPackets = gap.skippedPackets,
      )
    }
    return PushOutcome(ready = emptyList(), needsDrainTimer = buffered.isNotEmpty())
  }

  fun advancePastGap(): List<ScreenAudioPacketData> = advancePastGapWithStats().ready

  fun advancePastGapWithStats(): GapDrainOutcome {
    val expected = nextExpectedSeq
    if (expected < 0 || buffered.isEmpty()) return GapDrainOutcome(emptyList(), 0)
    var earliestSeq = -1
    var earliestDiff = Int.MAX_VALUE
    for (seq in buffered.keys) {
      val d = ScreenAudioSpec.seqDiff(seq, expected)
      if (d < earliestDiff) {
        earliestDiff = d
        earliestSeq = seq
      }
    }
    if (earliestSeq < 0) return GapDrainOutcome(emptyList(), 0)
    val skipped = maxOf(0, earliestDiff)
    nextExpectedSeq = earliestSeq
    val out = ArrayList<ScreenAudioPacketData>(buffered.size)
    drainConsecutiveInto(out)
    return GapDrainOutcome(out, skipped)
  }

  fun hasBuffered(): Boolean = buffered.isNotEmpty()

  private fun drainConsecutiveInto(out: MutableList<ScreenAudioPacketData>) {
    while (nextExpectedSeq >= 0) {
      val next = buffered.remove(nextExpectedSeq) ?: break
      nextExpectedSeq = (nextExpectedSeq + 1) and 0xFFFF
      out.add(next)
    }
  }
}

/**
 * Click-free boundary edge ramps (3 ms raised-cosine) and mirrored cosine-decay concealment tails
 * matching iOS `LiveAudioEdgeSmoother` so Wi-Fi packet loss never produces audible clicks/pops.
 */
internal object LiveAudioEdgeSmootherAndroid {
  const val DEFAULT_RAMP_DURATION_MS = 3.0
  const val DEFAULT_CONCEALMENT_SAMPLES = 480 // 10 ms at 48 kHz

  fun rampSamples(
    sampleRate: Int = ScreenAudioSpec.SAMPLE_RATE,
    durationMs: Double = DEFAULT_RAMP_DURATION_MS,
  ): Int {
    if (sampleRate <= 0 || durationMs <= 0.0) return 0
    return maxOf(1, (sampleRate * durationMs / 1000.0).roundToInt())
  }

  fun decodePcm16LeToShorts(bytes: ByteArray): ShortArray {
    val count = bytes.size / 2
    if (count <= 0) return ShortArray(0)
    val out = ShortArray(count)
    for (i in 0 until count) {
      val lo = bytes[i * 2].toInt() and 0xFF
      val hi = bytes[i * 2 + 1].toInt()
      out[i] = ((hi shl 8) or lo).toShort()
    }
    return out
  }

  fun applyFadeInMono(
    samples: ShortArray,
    count: Int = samples.size,
    rampSamples: Int = rampSamples(),
  ) {
    val n = minOf(rampSamples, minOf(count, samples.size))
    if (n <= 0) return
    if (n == 1) {
      samples[0] = 0
      return
    }
    val denom = n.toDouble()
    for (i in 0 until n) {
      val gain = 0.5 * (1.0 - cos(PI * i.toDouble() / denom))
      samples[i] = (samples[i] * gain).roundToInt()
        .coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
        .toShort()
    }
  }

  fun applyFadeInStereoInterleaved(
    samples: ShortArray,
    shortCount: Int = samples.size,
    rampFrames: Int = rampSamples(),
  ) {
    val frames = minOf(shortCount, samples.size) / 2
    val n = minOf(rampFrames, frames)
    if (n <= 0) return
    if (n == 1) {
      samples[0] = 0
      samples[1] = 0
      return
    }
    val denom = n.toDouble()
    for (i in 0 until n) {
      val gain = 0.5 * (1.0 - cos(PI * i.toDouble() / denom))
      val lIdx = i * 2
      val rIdx = lIdx + 1
      samples[lIdx] = (samples[lIdx] * gain).roundToInt()
        .coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
        .toShort()
      samples[rIdx] = (samples[rIdx] * gain).roundToInt()
        .coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
        .toShort()
    }
  }

  fun makeConcealmentMonoShorts(
    previousTail: ShortArray,
    outputSamples: Int = DEFAULT_CONCEALMENT_SAMPLES,
  ): ShortArray {
    val tailCount = previousTail.size
    if (tailCount <= 0 || outputSamples <= 0) return ShortArray(0)
    val out = ShortArray(outputSamples)
    if (outputSamples == 1) {
      out[0] = 0
      return out
    }
    val period = if (tailCount > 1) 2 * (tailCount - 1) else 1
    val denom = (outputSamples - 1).toDouble()
    for (i in 0 until outputSamples) {
      val srcIndex = if (tailCount == 1) {
        0
      } else {
        val pos = i % period
        if (pos < tailCount) tailCount - 1 - pos else pos - (tailCount - 1)
      }
      val weight = if (i == outputSamples - 1) 0.0 else 0.5 * (1.0 + cos(PI * i.toDouble() / denom))
      out[i] = (previousTail[srcIndex] * weight).roundToInt()
        .coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
        .toShort()
    }
    return out
  }
}

/**
 * Real-time far-end AI playback RMS envelope follower (5 ms attack / 140 ms room-reverb decay)
 * mirroring iOS `LiveFarEndEchoEnvelope` so echo protection tracks instantaneous AI loudness
 * and opens immediately during silent pauses between AI syllables.
 */
internal class LiveFarEndEchoEnvelopeAndroid(
  private val attackTauMs: Double = DEFAULT_ATTACK_TAU_MS,
  private val decayTauMs: Double = DEFAULT_DECAY_TAU_MS,
  private val frameDurationMs: Double = 20.0,
  private val loudspeakerFloor: Float = DEFAULT_LOUDSPEAKER_FLOOR,
  private val aecScale: Float = DEFAULT_AEC_SCALE,
  private val nonAecScale: Float = DEFAULT_NON_AEC_SCALE,
  private val maxAecThreshold: Float = DEFAULT_MAX_AEC_THRESHOLD,
  private val maxNonAecThreshold: Float = DEFAULT_MAX_NON_AEC_THRESHOLD,
) {
  companion object {
    const val DEFAULT_ATTACK_TAU_MS = 5.0
    const val DEFAULT_DECAY_TAU_MS = 140.0
    const val DEFAULT_LOUDSPEAKER_FLOOR = 0.006f
    const val DEFAULT_AEC_SCALE = 0.16f
    const val DEFAULT_NON_AEC_SCALE = 0.42f
    const val DEFAULT_MAX_AEC_THRESHOLD = 0.075f
    const val DEFAULT_MAX_NON_AEC_THRESHOLD = 0.140f
    const val DEFAULT_SPEAKING_RMS_FLOOR = 0.012f
    const val SILENCE_FLOOR_RMS = 0.0001f

    fun computeMonoPcm16Rms(samples: ShortArray, count: Int = samples.size): Float {
      val n = minOf(count, samples.size)
      if (n <= 0) return 0f
      var sumSq = 0.0
      for (i in 0 until n) {
        val norm = samples[i].toDouble() / 32768.0
        sumSq += norm * norm
      }
      return sqrt(sumSq / n.toDouble()).toFloat()
    }
  }

  private val lock = Any()
  private var envelope = 0f
  private var lastUpdateMs = Long.MIN_VALUE

  fun reset() {
    synchronized(lock) {
      envelope = 0f
      lastUpdateMs = Long.MIN_VALUE
    }
  }

  fun record(rms: Float, nowMs: Long, leadMs: Long = 0L): Float {
    val clampedRms = if (rms.isFinite() && rms > 0f) rms else 0f
    val effectiveNow = nowMs + maxOf(0L, leadMs)
    synchronized(lock) {
      if (lastUpdateMs != Long.MIN_VALUE && effectiveNow < lastUpdateMs - 2_000L) {
        envelope = 0f
        lastUpdateMs = Long.MIN_VALUE
      }
      if (lastUpdateMs == Long.MIN_VALUE) {
        val alpha = attackCoefficient(frameDurationMs)
        envelope = clampedRms * alpha
        lastUpdateMs = effectiveNow
      } else {
        val dtMs = maxOf(0L, effectiveNow - lastUpdateMs).toDouble()
        val decayed = decayValue(envelope, dtMs)
        envelope = if (clampedRms > decayed) {
          val alpha = attackCoefficient(maxOf(dtMs, frameDurationMs))
          decayed + alpha * (clampedRms - decayed)
        } else {
          decayed
        }
        lastUpdateMs = maxOf(lastUpdateMs, effectiveNow)
      }
      if (envelope < SILENCE_FLOOR_RMS) envelope = 0f
      return envelope
    }
  }

  fun level(nowMs: Long): Float {
    synchronized(lock) {
      if (lastUpdateMs == Long.MIN_VALUE || envelope <= 0f) return 0f
      if (nowMs < lastUpdateMs - 2_000L) return 0f
      val dtMs = maxOf(0L, nowMs - lastUpdateMs).toDouble()
      val value = decayValue(envelope, dtMs)
      return if (value < SILENCE_FLOOR_RMS) 0f else value
    }
  }

  fun adaptiveThreshold(
    nowMs: Long,
    farEndActive: Boolean,
    isLoudspeaker: Boolean,
    hasHardwareAec: Boolean = true,
    baseThreshold: Float = 0.005f,
  ): Float {
    val safeBase = maxOf(0f, baseThreshold)
    if (!isLoudspeaker) return safeBase
    val currentEnv = level(nowMs)
    if (!farEndActive && currentEnv <= SILENCE_FLOOR_RMS) return safeBase
    val floor = if (farEndActive) maxOf(safeBase, loudspeakerFloor) else safeBase
    val scale = if (hasHardwareAec) aecScale else nonAecScale
    val cap = maxOf(floor, if (hasHardwareAec) maxAecThreshold else maxNonAecThreshold)
    return minOf(cap, maxOf(floor, currentEnv * scale))
  }

  private fun attackCoefficient(dtMs: Double): Float {
    if (attackTauMs <= 0.0) return 1.0f
    return (1.0 - exp(-dtMs / attackTauMs)).toFloat()
  }

  private fun decayValue(value: Float, dtMs: Double): Float {
    if (dtMs <= 0.0 || value <= 0f) return value
    return value * exp(-dtMs / decayTauMs).toFloat()
  }
}

/**
 * Bounded stereo PCM16 ring buffer used by the single-AudioTrack software mixer so desktop sound
 * and Live AI speech mix cleanly without spinning up a second AudioTrack or breaking DSP AEC.
 */
internal class StereoPcmRing(private val capacityShorts: Int = 48_000) {
  private val lock = Any()
  private val data = ShortArray(capacityShorts)
  private var readPos = 0
  private var writePos = 0
  private var count = 0

  fun writeStereoBytes(pcmLe: ByteArray) {
    val samples = pcmLe.size / 2
    if (samples <= 0) return
    synchronized(lock) {
      for (i in 0 until samples) {
        val lo = pcmLe[i * 2].toInt() and 0xFF
        val hi = pcmLe[i * 2 + 1].toInt()
        val sample = ((hi shl 8) or lo).toShort()
        pushSampleLocked(sample)
      }
    }
  }

  fun writeStereoShorts(samples: ShortArray, shortCount: Int = samples.size) {
    val n = minOf(shortCount, samples.size)
    if (n <= 0) return
    synchronized(lock) {
      for (i in 0 until n) {
        pushSampleLocked(samples[i])
      }
    }
  }

  fun writeMonoBytesAsStereo(pcmLe: ByteArray) {
    val monoSamples = pcmLe.size / 2
    if (monoSamples <= 0) return
    synchronized(lock) {
      for (i in 0 until monoSamples) {
        val lo = pcmLe[i * 2].toInt() and 0xFF
        val hi = pcmLe[i * 2 + 1].toInt()
        val sample = ((hi shl 8) or lo).toShort()
        pushSampleLocked(sample)
        pushSampleLocked(sample)
      }
    }
  }

  fun writeMonoShortsAsStereo(samples: ShortArray, monoCount: Int = samples.size) {
    val n = minOf(monoCount, samples.size)
    if (n <= 0) return
    synchronized(lock) {
      for (i in 0 until n) {
        val sample = samples[i]
        pushSampleLocked(sample)
        pushSampleLocked(sample)
      }
    }
  }

  private fun pushSampleLocked(sample: Short) {
    if (count >= capacityShorts) {
      readPos = (readPos + 1) % capacityShorts
      count -= 1
    }
    data[writePos] = sample
    writePos = (writePos + 1) % capacityShorts
    count += 1
  }

  fun readInto(dst: ShortArray, maxShorts: Int): Int {
    synchronized(lock) {
      val n = minOf(maxShorts, count)
      for (i in 0 until n) {
        dst[i] = data[readPos]
        readPos = (readPos + 1) % capacityShorts
      }
      count -= n
      return n
    }
  }

  fun available(): Int = synchronized(lock) { count }

  fun clear() {
    synchronized(lock) {
      readPos = 0
      writePos = 0
      count = 0
    }
  }
}

/**
 * Decodes screen desktop audio (`ch=0`, stereo Opus/PCM16) and Live AI voice (`ch=2`, mono
 * Opus/PCM16) off dedicated threads and software-mixes both into ONE `PERFORMANCE_MODE_LOW_LATENCY`
 * `AudioTrack` (40 ms buffer) with -14 dB ducking and <5 ms `flushLiveAiAudio()`.
 */
internal class ScreenAudioPlayerAndroid(initialMuted: Boolean = true) {
  companion object {
    private const val OPUS_INITIAL_RETRY_MS = 250L
    private const val OPUS_MAX_RETRY_MS = 5_000L
    private const val MIX_FRAME_SHORTS = ScreenAudioSpec.FRAME_SAMPLES * ScreenAudioSpec.CHANNELS // 1920 shorts = 20ms stereo
    private const val AI_DUCK_GAIN = 0.20f // -14 dB
    private const val PTT_DUCK_GAIN = 0.25f
    private const val AI_DUCK_HOLD_MS = 280L
  }

  private val muted = AtomicBoolean(initialMuted)
  private val stopped = AtomicBoolean(false)
  private val pendingCount = AtomicInteger(0)
  private val aiPendingCount = AtomicInteger(0)
  private val liveAiGeneration = AtomicLong(0L)
  private val voiceMode = AtomicBoolean(false)
  private val ducked = AtomicBoolean(false)
  @Volatile private var aiDuckHoldUntilMs = 0L

  private val desktopRing = StereoPcmRing(48_000)
  private val liveAiRing = StereoPcmRing(48_000)
  private val liveAiWriteLock = Any()
  private val liveAiEchoEnvelope = LiveFarEndEchoEnvelopeAndroid()
  private var liveAiLastMonoTail = ShortArray(0)
  private var liveAiNeedsFadeIn = true
  private var desktopNeedsFadeIn = false
  private val mixSignal = Object()

  private val executor = Executors.newSingleThreadScheduledExecutor { runnable ->
    Thread({
      runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO) }
      runnable.run()
    }, "LinkShellScreenAudio").apply {
      isDaemon = true
    }
  }

  private val aiExecutor = Executors.newSingleThreadScheduledExecutor { runnable ->
    Thread({
      runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO) }
      runnable.run()
    }, "LinkShellLiveAiAudio").apply {
      isDaemon = true
    }
  }

  private var mixerThread: Thread? = null
  private var audioTrack: AudioTrack? = null
  private var opusDecoder: MediaCodec? = null
  private var liveAiOpusDecoder: MediaCodec? = null
  private var opusConsecutiveErrors = 0
  private var opusRetryAfterMs = 0L
  private val reorderBuffer = ScreenAudioReorderBuffer()
  private val liveAiReorderBuffer = ScreenAudioReorderBuffer()
  private var reorderDrainFuture: ScheduledFuture<*>? = null
  private var liveAiReorderDrainFuture: ScheduledFuture<*>? = null
  private var trackSampleRate = ScreenAudioSpec.SAMPLE_RATE
  private var trackChannels = ScreenAudioSpec.CHANNELS
  private var trackVoiceMode = false

  fun isMuted(): Boolean = muted.get()

  /**
   * Returns `true` while audible Live AI acoustic energy (or its 140 ms room-reverb tail) is
   * active, dropping immediately during silent inter-word pauses or after `flushLiveAiAudio()` so
   * human voice barge-in stays responsive.
   */
  fun isLiveAiSpeaking(): Boolean =
    liveAiEchoEnvelope.level(SystemClock.elapsedRealtime()) >= LiveFarEndEchoEnvelopeAndroid.DEFAULT_SPEAKING_RMS_FLOOR

  fun currentLiveAiEnvelopeRms(nowMs: Long = SystemClock.elapsedRealtime()): Float =
    liveAiEchoEnvelope.level(nowMs)

  fun adaptiveLiveAiVadThreshold(
    isLoudspeaker: Boolean,
    hasHardwareAec: Boolean = true,
    baseThreshold: Float = 0.005f,
    nowMs: Long = SystemClock.elapsedRealtime(),
  ): Float = liveAiEchoEnvelope.adaptiveThreshold(
    nowMs = nowMs,
    farEndActive = liveAiRing.available() > 0 || nowMs < aiDuckHoldUntilMs,
    isLoudspeaker = isLoudspeaker,
    hasHardwareAec = hasHardwareAec,
    baseThreshold = baseThreshold,
  )

  /** Switches AudioTrack to USAGE_VOICE_COMMUNICATION while phone mic / Live voice is active so Android DSP AEC sees it. */
  fun setVoiceCommunicationMode(enabled: Boolean) {
    val prev = voiceMode.getAndSet(enabled)
    if (prev == enabled || stopped.get()) return
    synchronized(mixSignal) {
      mixSignal.notifyAll()
    }
  }

  fun setDucking(duck: Boolean) {
    ducked.set(duck)
  }

  fun setMuted(value: Boolean) {
    val previous = muted.getAndSet(value)
    if (previous == value || stopped.get()) return
    if (value) {
      desktopRing.clear()
      runCatching {
        executor.execute {
          if (stopped.get()) return@execute
          resetJitterBuffer()
          runCatching { opusDecoder?.flush() }
        }
      }
    } else {
      opusConsecutiveErrors = 0
      opusRetryAfterMs = 0L
      startMixerIfNeeded()
    }
  }

  fun enqueue(rawPacket: ByteArray) {
    if (stopped.get() || muted.get()) return
    if (rawPacket.size <= ScreenAudioSpec.HEADER_BYTES || rawPacket.size > ScreenAudioSpec.MAX_PACKET_BYTES) {
      return
    }
    if (pendingCount.get() >= ScreenAudioSpec.MAX_PENDING_PACKETS) return
    val packet = parseScreenAudioPacket(rawPacket) ?: return
    pendingCount.incrementAndGet()
    try {
      executor.execute {
        pendingCount.decrementAndGet()
        if (stopped.get() || muted.get()) return@execute
        handlePacket(packet)
      }
    } catch (_: Throwable) {
      pendingCount.decrementAndGet()
    }
  }

  /** Enqueues Live AI speech (`ch=2`, `codec=3/4` 48 kHz mono) independently of desktop mute. */
  fun enqueueLiveAi(rawPacket: ByteArray) {
    if (stopped.get()) return
    if (rawPacket.size <= ScreenAudioSpec.HEADER_BYTES || rawPacket.size > ScreenAudioSpec.MAX_PACKET_BYTES) {
      return
    }
    if (aiPendingCount.get() >= ScreenAudioSpec.MAX_PENDING_PACKETS * 2) return
    val packet = parseScreenAudioPacket(rawPacket) ?: return
    aiPendingCount.incrementAndGet()
    try {
      synchronized(liveAiWriteLock) {
        if (stopped.get()) {
          aiPendingCount.decrementAndGet()
          return
        }
        val enqueuedGen = liveAiGeneration.get()
        aiExecutor.execute {
          aiPendingCount.decrementAndGet()
          if (stopped.get() || liveAiGeneration.get() != enqueuedGen) return@execute
          handleLiveAiPacket(packet, enqueuedGen)
        }
      }
    } catch (_: Throwable) {
      aiPendingCount.decrementAndGet()
    }
  }

  /** Cuts Live AI audio within <5 ms without pausing/rebuilding the shared AudioTrack. */
  fun flushLiveAiAudio() {
    synchronized(liveAiWriteLock) {
      val flushedGen = liveAiGeneration.incrementAndGet()
      liveAiRing.clear()
      aiDuckHoldUntilMs = 0L
      liveAiEchoEnvelope.reset()
      liveAiLastMonoTail = ShortArray(0)
      liveAiNeedsFadeIn = true
      runCatching {
        aiExecutor.execute {
          if (stopped.get() || liveAiGeneration.get() != flushedGen) return@execute
          cancelLiveAiReorderDrain()
          liveAiReorderBuffer.reset()
          runCatching { liveAiOpusDecoder?.flush() }
        }
      }
    }
  }

  fun stop() {
    if (!stopped.compareAndSet(false, true)) return
    muted.set(true)
    desktopRing.clear()
    synchronized(liveAiWriteLock) {
      liveAiGeneration.incrementAndGet()
      liveAiRing.clear()
      aiDuckHoldUntilMs = 0L
      liveAiEchoEnvelope.reset()
      liveAiLastMonoTail = ShortArray(0)
      liveAiNeedsFadeIn = true
    }
    synchronized(mixSignal) { mixSignal.notifyAll() }
    runCatching {
      executor.execute {
        resetJitterBuffer()
        releaseOpus()
      }
      executor.shutdown()
    }
    runCatching {
      aiExecutor.execute {
        cancelLiveAiReorderDrain()
        liveAiReorderBuffer.reset()
        releaseLiveAiOpus()
      }
      aiExecutor.shutdown()
    }
    mixerThread?.interrupt()
    mixerThread = null
  }

  private fun startMixerIfNeeded() {
    if (stopped.get()) return
    synchronized(mixSignal) {
      if (mixerThread == null) {
        val thread = Thread({
          runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
          runMixerLoop()
        }, "LinkShellAudioMixer").apply {
          isDaemon = true
        }
        mixerThread = thread
        thread.start()
      }
      mixSignal.notifyAll()
    }
  }

  private fun runMixerLoop() {
    val desktopBuf = ShortArray(MIX_FRAME_SHORTS)
    val aiBuf = ShortArray(MIX_FRAME_SHORTS)
    val outBytes = ByteArray(MIX_FRAME_SHORTS * 2)
    try {
      while (!stopped.get()) {
        val wantVoice = voiceMode.get()
        val hasDesktop = !muted.get() && desktopRing.available() > 0
        val hasAi = liveAiRing.available() > 0
        if (!hasDesktop && !hasAi) {
          synchronized(mixSignal) {
            if (!stopped.get() && (muted.get() || desktopRing.available() == 0) && liveAiRing.available() == 0) {
              try {
                mixSignal.wait(25L)
              } catch (_: InterruptedException) {
              }
            }
          }
          continue
        }
        if (trackVoiceMode != wantVoice && audioTrack != null) {
          releaseTrack()
        }
        val track = ensureTrackStarted(ScreenAudioSpec.SAMPLE_RATE, ScreenAudioSpec.CHANNELS) ?: continue
        val nDesk = if (hasDesktop) desktopRing.readInto(desktopBuf, MIX_FRAME_SHORTS) else 0
        val aiGenBeforeRead = liveAiGeneration.get()
        var nAi = if (hasAi) liveAiRing.readInto(aiBuf, MIX_FRAME_SHORTS) else 0
        if (nAi > 0 && liveAiGeneration.get() != aiGenBeforeRead) {
          // Drop stale samples cleanly if `flushLiveAiAudio()` fired concurrently.
          nAi = 0
        }
        val n = maxOf(nDesk, nAi)
        if (n <= 0) continue

        val now = SystemClock.elapsedRealtime()
        if (nAi > 0 && liveAiGeneration.get() == aiGenBeforeRead) {
          aiDuckHoldUntilMs = now + AI_DUCK_HOLD_MS
        }
        val deskGain = when {
          muted.get() -> 0f
          now < aiDuckHoldUntilMs -> AI_DUCK_GAIN
          ducked.get() -> PTT_DUCK_GAIN
          else -> 1.0f
        }
        for (i in 0 until n) {
          val d = if (i < nDesk) desktopBuf[i] * deskGain else 0f
          val a = if (i < nAi) aiBuf[i].toFloat() else 0f
          val mixed = (d + a).toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
          outBytes[i * 2] = (mixed and 0xFF).toByte()
          outBytes[i * 2 + 1] = ((mixed ushr 8) and 0xFF).toByte()
        }
        writePcm(track, outBytes, n * 2)
      }
    } finally {
      releaseTrack()
    }
  }

  private fun handlePacket(packet: ScreenAudioPacketData) {
    val outcome = reorderBuffer.push(packet)
    if (outcome.flushDecoder) {
      desktopNeedsFadeIn = true
      runCatching { opusDecoder?.flush() }
    } else if (outcome.skippedPackets > 0) {
      desktopNeedsFadeIn = true
    }
    for (ordered in outcome.ready) {
      playOrderedPacket(ordered)
    }
    if (outcome.needsDrainTimer) {
      scheduleReorderDrain()
    } else {
      cancelReorderDrain()
    }
  }

  private fun scheduleReorderDrain() {
    if (reorderDrainFuture != null || !reorderBuffer.hasBuffered() || stopped.get() || executor.isShutdown) return
    reorderDrainFuture = runCatching {
      executor.schedule(
        {
          reorderDrainFuture = null
          if (stopped.get() || muted.get()) return@schedule
          val gap = reorderBuffer.advancePastGapWithStats()
          if (gap.skippedPackets > 0) {
            desktopNeedsFadeIn = true
          }
          for (ordered in gap.ready) {
            playOrderedPacket(ordered)
          }
          if (reorderBuffer.hasBuffered()) {
            scheduleReorderDrain()
          }
        },
        ScreenAudioSpec.REORDER_DRAIN_DELAY_MS,
        TimeUnit.MILLISECONDS,
      )
    }.getOrNull()
  }

  private fun cancelReorderDrain() {
    reorderDrainFuture?.cancel(false)
    reorderDrainFuture = null
  }

  private fun resetJitterBuffer() {
    cancelReorderDrain()
    reorderBuffer.reset()
    desktopNeedsFadeIn = true
  }

  private fun playOrderedPacket(packet: ScreenAudioPacketData) {
    if (stopped.get() || muted.get()) return
    when (packet.codec) {
      ScreenAudioSpec.CODEC_PCM16 -> {
        writeDesktopStereoPcmBytes(packet.payload)
      }
      ScreenAudioSpec.CODEC_OPUS -> decodeDesktopOpus(packet)
      ScreenAudioSpec.CODEC_PCM16_MONO -> {
        val mono = LiveAudioEdgeSmootherAndroid.decodePcm16LeToShorts(packet.payload)
        if (mono.isNotEmpty()) {
          if (desktopNeedsFadeIn) {
            LiveAudioEdgeSmootherAndroid.applyFadeInMono(mono)
            desktopNeedsFadeIn = false
          }
          desktopRing.writeMonoShortsAsStereo(mono)
          startMixerIfNeeded()
        }
      }
      else -> {}
    }
  }

  private fun writeDesktopStereoPcmBytes(pcmBytes: ByteArray) {
    if (desktopNeedsFadeIn) {
      val shorts = LiveAudioEdgeSmootherAndroid.decodePcm16LeToShorts(pcmBytes)
      if (shorts.isNotEmpty()) {
        LiveAudioEdgeSmootherAndroid.applyFadeInStereoInterleaved(shorts)
        desktopNeedsFadeIn = false
        desktopRing.writeStereoShorts(shorts)
        startMixerIfNeeded()
      }
    } else {
      desktopRing.writeStereoBytes(pcmBytes)
      startMixerIfNeeded()
    }
  }

  private fun handleLiveAiPacket(packet: ScreenAudioPacketData, expectedGen: Long) {
    if (stopped.get() || liveAiGeneration.get() != expectedGen) return
    val outcome = liveAiReorderBuffer.push(packet)
    if (outcome.flushDecoder) {
      synchronized(liveAiWriteLock) {
        if (liveAiGeneration.get() == expectedGen) {
          liveAiLastMonoTail = ShortArray(0)
          liveAiNeedsFadeIn = true
        }
      }
      runCatching { liveAiOpusDecoder?.flush() }
    } else if (outcome.skippedPackets > 0) {
      enqueueLiveAiConcealmentGap(outcome.skippedPackets, expectedGen)
    }
    for (ordered in outcome.ready) {
      if (stopped.get() || liveAiGeneration.get() != expectedGen) return
      playOrderedLiveAiPacket(ordered, expectedGen)
    }
    if (outcome.needsDrainTimer) {
      scheduleLiveAiReorderDrain(expectedGen)
    } else {
      cancelLiveAiReorderDrain()
    }
  }

  private fun playOrderedLiveAiPacket(ordered: ScreenAudioPacketData, expectedGen: Long) {
    if (stopped.get() || liveAiGeneration.get() != expectedGen) return
    when (ordered.codec) {
      ScreenAudioSpec.CODEC_PCM16_MONO -> {
        val mono = LiveAudioEdgeSmootherAndroid.decodePcm16LeToShorts(ordered.payload)
        enqueueLiveAiMonoShorts(mono, expectedGen)
      }
      ScreenAudioSpec.CODEC_PCM16 -> {
        val stereo = LiveAudioEdgeSmootherAndroid.decodePcm16LeToShorts(ordered.payload)
        enqueueLiveAiStereoShorts(stereo, expectedGen)
      }
      ScreenAudioSpec.CODEC_OPUS_MONO -> decodeLiveAiOpus(ordered, expectedGen)
      else -> {}
    }
  }

  private fun enqueueLiveAiMonoShorts(samples: ShortArray, expectedGen: Long) {
    if (samples.isEmpty() || stopped.get()) return
    val now = SystemClock.elapsedRealtime()
    synchronized(liveAiWriteLock) {
      if (stopped.get() || liveAiGeneration.get() != expectedGen) return
      if (liveAiNeedsFadeIn) {
        LiveAudioEdgeSmootherAndroid.applyFadeInMono(samples)
        liveAiNeedsFadeIn = false
      }
      val tailLen = minOf(LiveAudioEdgeSmootherAndroid.DEFAULT_CONCEALMENT_SAMPLES, samples.size)
      liveAiLastMonoTail = samples.copyOfRange(samples.size - tailLen, samples.size)
      val queuedFramesBefore = liveAiRing.available() / (ScreenAudioSpec.FRAME_SAMPLES * ScreenAudioSpec.CHANNELS)
      val leadMs = minOf(100L, queuedFramesBefore.toLong() * 20L)
      val rms = LiveFarEndEchoEnvelopeAndroid.computeMonoPcm16Rms(samples)
      liveAiEchoEnvelope.record(rms = rms, nowMs = now, leadMs = leadMs)
      liveAiRing.writeMonoShortsAsStereo(samples)
      aiDuckHoldUntilMs = now + AI_DUCK_HOLD_MS
    }
    startMixerIfNeeded()
  }

  private fun enqueueLiveAiStereoShorts(stereo: ShortArray, expectedGen: Long) {
    if (stereo.size < 2 || stopped.get()) return
    val now = SystemClock.elapsedRealtime()
    synchronized(liveAiWriteLock) {
      if (stopped.get() || liveAiGeneration.get() != expectedGen) return
      if (liveAiNeedsFadeIn) {
        LiveAudioEdgeSmootherAndroid.applyFadeInStereoInterleaved(stereo)
        liveAiNeedsFadeIn = false
      }
      val frameCount = stereo.size / 2
      val tailCount = minOf(LiveAudioEdgeSmootherAndroid.DEFAULT_CONCEALMENT_SAMPLES, frameCount)
      val tail = ShortArray(tailCount)
      val startFrame = frameCount - tailCount
      for (i in 0 until tailCount) {
        tail[i] = stereo[(startFrame + i) * 2]
      }
      liveAiLastMonoTail = tail
      val queuedFramesBefore = liveAiRing.available() / (ScreenAudioSpec.FRAME_SAMPLES * ScreenAudioSpec.CHANNELS)
      val leadMs = minOf(100L, queuedFramesBefore.toLong() * 20L)
      val rms = LiveFarEndEchoEnvelopeAndroid.computeMonoPcm16Rms(tail)
      liveAiEchoEnvelope.record(rms = rms, nowMs = now, leadMs = leadMs)
      liveAiRing.writeStereoShorts(stereo)
      aiDuckHoldUntilMs = now + AI_DUCK_HOLD_MS
    }
    startMixerIfNeeded()
  }

  private fun enqueueLiveAiConcealmentGap(skippedPackets: Int, expectedGen: Long) {
    if (skippedPackets <= 0 || stopped.get()) return
    val now = SystemClock.elapsedRealtime()
    var wrote = false
    synchronized(liveAiWriteLock) {
      if (stopped.get() || liveAiGeneration.get() != expectedGen) return
      if (skippedPackets <= 3 && liveAiLastMonoTail.isNotEmpty()) {
        val plc = LiveAudioEdgeSmootherAndroid.makeConcealmentMonoShorts(liveAiLastMonoTail)
        if (plc.isNotEmpty()) {
          val rms = LiveFarEndEchoEnvelopeAndroid.computeMonoPcm16Rms(plc)
          liveAiEchoEnvelope.record(rms = rms, nowMs = now)
          liveAiRing.writeMonoShortsAsStereo(plc)
          aiDuckHoldUntilMs = now + AI_DUCK_HOLD_MS
          wrote = true
        }
      }
      liveAiLastMonoTail = ShortArray(0)
      liveAiNeedsFadeIn = true
    }
    if (wrote) {
      startMixerIfNeeded()
    }
  }

  private fun scheduleLiveAiReorderDrain(expectedGen: Long = liveAiGeneration.get()) {
    if (liveAiReorderDrainFuture != null || !liveAiReorderBuffer.hasBuffered() || stopped.get() || aiExecutor.isShutdown) return
    liveAiReorderDrainFuture = runCatching {
      aiExecutor.schedule(
        {
          liveAiReorderDrainFuture = null
          if (stopped.get() || liveAiGeneration.get() != expectedGen) return@schedule
          val gap = liveAiReorderBuffer.advancePastGapWithStats()
          if (gap.skippedPackets > 0) {
            enqueueLiveAiConcealmentGap(gap.skippedPackets, expectedGen)
          }
          for (ordered in gap.ready) {
            if (stopped.get() || liveAiGeneration.get() != expectedGen) return@schedule
            playOrderedLiveAiPacket(ordered, expectedGen)
          }
          if (liveAiReorderBuffer.hasBuffered() && liveAiGeneration.get() == expectedGen) {
            scheduleLiveAiReorderDrain(expectedGen)
          }
        },
        ScreenAudioSpec.REORDER_DRAIN_DELAY_MS,
        TimeUnit.MILLISECONDS,
      )
    }.getOrNull()
  }

  private fun cancelLiveAiReorderDrain() {
    liveAiReorderDrainFuture?.cancel(false)
    liveAiReorderDrainFuture = null
  }

  private fun decodeDesktopOpus(packet: ScreenAudioPacketData) {
    val codec = ensureOpusDecoder() ?: return
    decodeOpusInto(codec, packet, isLiveAi = false, expectedGen = 0L)
  }

  private fun decodeLiveAiOpus(packet: ScreenAudioPacketData, expectedGen: Long) {
    if (stopped.get() || liveAiGeneration.get() != expectedGen) return
    val codec = ensureLiveAiOpusDecoder() ?: return
    decodeOpusInto(codec, packet, isLiveAi = true, expectedGen = expectedGen)
  }

  private fun decodeOpusInto(
    codec: MediaCodec,
    packet: ScreenAudioPacketData,
    isLiveAi: Boolean,
    expectedGen: Long,
  ) {
    try {
      val inputIndex = codec.dequeueInputBuffer(10_000L)
      if (inputIndex >= 0) {
        val inputBuffer = codec.getInputBuffer(inputIndex)
        if (inputBuffer != null) {
          inputBuffer.clear()
          if (packet.payload.size <= inputBuffer.capacity()) {
            inputBuffer.put(packet.payload)
            codec.queueInputBuffer(inputIndex, 0, packet.payload.size, packet.timestampMs * 1000L, 0)
          } else {
            codec.queueInputBuffer(inputIndex, 0, 0, packet.timestampMs * 1000L, 0)
          }
        }
      }

      val info = MediaCodec.BufferInfo()
      while (true) {
        val outIndex = codec.dequeueOutputBuffer(info, 2_000L)
        when {
          outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {}
          outIndex >= 0 -> {
            try {
              val outBuffer = codec.getOutputBuffer(outIndex)
              if (outBuffer != null && info.size > 0) {
                if (!isLiveAi) {
                  opusConsecutiveErrors = 0
                  opusRetryAfterMs = 0L
                }
                outBuffer.position(info.offset)
                outBuffer.limit(info.offset + info.size)
                val pcm = ByteArray(info.size)
                outBuffer.get(pcm)
                if (isLiveAi) {
                  if (liveAiGeneration.get() == expectedGen) {
                    val mono = LiveAudioEdgeSmootherAndroid.decodePcm16LeToShorts(pcm)
                    enqueueLiveAiMonoShorts(mono, expectedGen)
                  }
                } else {
                  writeDesktopStereoPcmBytes(pcm)
                }
              }
            } finally {
              codec.releaseOutputBuffer(outIndex, false)
            }
          }
          else -> break
        }
      }
    } catch (_: Throwable) {
      if (isLiveAi) {
        enqueueLiveAiConcealmentGap(1, expectedGen)
        releaseLiveAiOpus()
      } else {
        desktopNeedsFadeIn = true
        releaseOpus()
        recordOpusFailure()
      }
    }
  }

  private fun recordOpusFailure() {
    opusConsecutiveErrors += 1
    val shift = minOf(opusConsecutiveErrors - 1, 5)
    val delayMs = minOf(OPUS_MAX_RETRY_MS, OPUS_INITIAL_RETRY_MS shl shift)
    opusRetryAfterMs = SystemClock.elapsedRealtime() + delayMs
  }

  private fun writePcm(initialTrack: AudioTrack, pcm: ByteArray, length: Int = pcm.size) {
    if (length <= 0 || stopped.get()) return
    var track = initialTrack
    var retriedAfterDeadObject = false
    runCatching {
      var offset = 0
      while (offset < length && !stopped.get()) {
        val written = track.write(pcm, offset, length - offset, AudioTrack.WRITE_BLOCKING)
        if (written > 0) {
          offset += written
          continue
        }
        val dead = written == AudioTrack.ERROR_DEAD_OBJECT || written == AudioTrack.ERROR_INVALID_OPERATION
        if (dead && !retriedAfterDeadObject) {
          retriedAfterDeadObject = true
          releaseTrack()
          val rebuilt = ensureTrackStarted(trackSampleRate, trackChannels) ?: break
          track = rebuilt
          continue
        }
        break
      }
    }
  }

  private fun ensureLiveAiOpusDecoder(): MediaCodec? {
    if (liveAiOpusDecoder != null) return liveAiOpusDecoder
    var codec: MediaCodec? = null
    return try {
      codec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
      val format = MediaFormat.createAudioFormat(
        MediaFormat.MIMETYPE_AUDIO_OPUS,
        ScreenAudioSpec.SAMPLE_RATE,
        ScreenAudioSpec.MIC_CHANNELS,
      )
      val opusHead = ByteBuffer.allocate(19).order(ByteOrder.LITTLE_ENDIAN).apply {
        put("OpusHead".toByteArray(Charsets.US_ASCII))
        put(1.toByte())
        put(ScreenAudioSpec.MIC_CHANNELS.toByte())
        putShort(0)
        putInt(ScreenAudioSpec.SAMPLE_RATE)
        putShort(0)
        put(0.toByte())
        flip()
      }
      format.setByteBuffer("csd-0", opusHead)
      format.setByteBuffer("csd-1", ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(0L).apply { flip() })
      format.setByteBuffer("csd-2", ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(80_000_000L).apply { flip() })
      codec.configure(format, null, null, 0)
      codec.start()
      liveAiOpusDecoder = codec
      codec
    } catch (_: Throwable) {
      runCatching { codec?.release() }
      null
    }
  }

  private fun releaseLiveAiOpus() {
    val codec = liveAiOpusDecoder ?: return
    liveAiOpusDecoder = null
    runCatching { codec.stop() }
    runCatching { codec.release() }
  }

  private fun ensureOpusDecoder(): MediaCodec? {
    if (opusDecoder != null) return opusDecoder
    if (opusRetryAfterMs > 0L && SystemClock.elapsedRealtime() < opusRetryAfterMs) return null
    var codec: MediaCodec? = null
    return try {
      codec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
      val format = MediaFormat.createAudioFormat(
        MediaFormat.MIMETYPE_AUDIO_OPUS,
        ScreenAudioSpec.SAMPLE_RATE,
        ScreenAudioSpec.CHANNELS,
      )
      // RFC 7845 OpusHead + Matroska/MediaCodec codec-specific pre-skip & seek pre-roll.
      val opusHead = ByteBuffer.allocate(19).order(ByteOrder.LITTLE_ENDIAN).apply {
        put("OpusHead".toByteArray(Charsets.US_ASCII))
        put(1.toByte())
        put(ScreenAudioSpec.CHANNELS.toByte())
        putShort(0)
        putInt(ScreenAudioSpec.SAMPLE_RATE)
        putShort(0)
        put(0.toByte())
        flip()
      }
      val preSkipNs = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(0L).apply { flip() }
      val seekPreRollNs = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(80_000_000L).apply { flip() }
      format.setByteBuffer("csd-0", opusHead)
      format.setByteBuffer("csd-1", preSkipNs)
      format.setByteBuffer("csd-2", seekPreRollNs)
      codec.configure(format, null, null, 0)
      codec.start()
      opusDecoder = codec
      codec
    } catch (_: Throwable) {
      runCatching { codec?.release() }
      recordOpusFailure()
      null
    }
  }

  private fun ensureTrackStarted(
    sampleRate: Int = ScreenAudioSpec.SAMPLE_RATE,
    channels: Int = ScreenAudioSpec.CHANNELS,
  ): AudioTrack? {
    if (stopped.get()) return null
    val wantVoice = voiceMode.get()
    val existing = audioTrack
    if (
      existing != null &&
      existing.state == AudioTrack.STATE_INITIALIZED &&
      trackSampleRate == sampleRate &&
      trackChannels == channels &&
      trackVoiceMode == wantVoice
    ) {
      val ok = runCatching {
        if (existing.playState != AudioTrack.PLAYSTATE_PLAYING) {
          existing.play()
        }
        true
      }.getOrDefault(false)
      if (ok) return existing
      releaseTrack()
    } else if (existing != null) {
      releaseTrack()
    }
    val channelMask = if (channels == 1) AudioFormat.CHANNEL_OUT_MONO else AudioFormat.CHANNEL_OUT_STEREO
    val minBufferBytes = AudioTrack.getMinBufferSize(sampleRate, channelMask, AudioFormat.ENCODING_PCM_16BIT)
    if (minBufferBytes <= 0) return null
    val frameBytes = channels * 2
    // 40 ms target buffer (2 x 20 ms frames) for crisp full-duplex voice & barge-in response.
    val targetBufferBytes = maxOf(minBufferBytes, ScreenAudioSpec.FRAME_SAMPLES * frameBytes * 2)
    var builtTrack: AudioTrack? = null
    return try {
      val builder = AudioTrack.Builder()
        .setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(if (wantVoice) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA)
            .setContentType(if (wantVoice) AudioAttributes.CONTENT_TYPE_SPEECH else AudioAttributes.CONTENT_TYPE_MOVIE)
            .build()
        )
        .setAudioFormat(
          AudioFormat.Builder()
            .setSampleRate(sampleRate)
            .setChannelMask(channelMask)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .build()
        )
        .setBufferSizeInBytes(targetBufferBytes)
        .setTransferMode(AudioTrack.MODE_STREAM)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
      }
      builtTrack = builder.build()
      if (builtTrack.state != AudioTrack.STATE_INITIALIZED) {
        runCatching { builtTrack.release() }
        return null
      }
      builtTrack.setVolume(1.0f)
      builtTrack.play()
      audioTrack = builtTrack
      trackSampleRate = sampleRate
      trackChannels = channels
      trackVoiceMode = wantVoice
      builtTrack
    } catch (_: Throwable) {
      runCatching { builtTrack?.release() }
      null
    }
  }

  private fun releaseOpus() {
    val codec = opusDecoder ?: return
    opusDecoder = null
    runCatching { codec.stop() }
    runCatching { codec.release() }
  }

  private fun releaseTrack() {
    val track = audioTrack ?: return
    audioTrack = null
    runCatching {
      track.pause()
      track.flush()
    }
    runCatching { track.release() }
  }
}
